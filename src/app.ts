import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import helmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyRequest, LogController } from 'fastify';
import { z } from 'zod';
import { requireRole, type User } from './auth.ts';
import type { Actor, CreditService } from './credits.ts';
import { isDatabaseDown } from './db.ts';
import { ApiError } from './errors.ts';
import type { Logger } from './log.ts';
import { httpDuration } from './metrics.ts';

export interface AppOptions {
  credits: CreditService;
  authenticate: (header: string | undefined) => Promise<User>;
  log: Logger;
}

const NewCredit = z.strictObject({
  customerId: z.string().regex(/^[\w-]{1,64}$/, 'Use letters, numbers, - and _ only.'),
  // R3: money is whole cents. Floats would lose some.
  amountCents: z.number().int().positive(),
  reason: z.string().trim().min(5, 'Say why in at least 5 characters.').max(500),
});
const IdempotencyKey = z.string().regex(/^[\w-]{8,100}$/);
const Id = z.uuid();
const ListQuery = z.object({
  status: z.enum(['pending', 'approved', 'rejected', 'paid', 'failed']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

function parse<T extends z.ZodType>(schema: T, value: unknown, what: string): z.infer<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const field = issue?.path.join('.') || what;
  throw new ApiError(400, 'invalid_request', `${field}: ${issue?.message ?? 'not valid'}`);
}

export async function buildApp({ credits, authenticate, log }: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: log as FastifyBaseLogger,
    // One line per request, written by the onResponse hook below.
    logController: new LogController({ disableRequestLogging: true }),
    // R9
    bodyLimit: 16 * 1024,
    requestTimeout: 10_000,
    // R10: a request that arrives on an open connection while the pod stops is answered, with `connection: close`.
    return503OnClosing: false,
    // A caller's id is kept only if it can't be used to forge log lines.
    genReqId: (request) => {
      const given = request.headers['x-request-id'];
      return typeof given === 'string' && /^[\w-]{8,64}$/.test(given) ? given : randomUUID();
    },
  });
  // JSON only. A form on another site can send text/plain without asking, so it isn't accepted.
  app.removeContentTypeParser('text/plain');

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        fontSrc: ["'self'"],
        imgSrc: ["'self'"],
        connectSrc: ["'self'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
  });
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../web', import.meta.url)) });

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  app.addHook('onResponse', async (request, reply) => {
    // The route pattern, not the URL. Ids in a label would create a new time series for every credit.
    const route = request.routeOptions.url ?? 'unmatched';
    const { method } = request;
    const status = reply.statusCode;
    httpDuration.observe({ method, route, status }, reply.elapsedTime / 1000);
    if (route.startsWith('/api')) {
      request.log.info({ method, route, status, ms: Math.round(reply.elapsedTime), user: request.user?.id }, 'request');
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
    }
    if (isDatabaseDown(error)) {
      request.log.error({ err: error }, 'database unavailable');
      return reply
        .status(503)
        .header('retry-after', '5')
        .send({ error: { code: 'unavailable', message: 'Credit Desk can’t reach its database. Try again shortly.' } });
    }
    const status = error instanceof Error && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) {
      return reply.status(status).send({ error: { code: 'invalid_request', message: (error as Error).message } });
    }
    request.log.error({ err: error }, 'unexpected error');
    return reply
      .status(500)
      .send({ error: { code: 'internal', message: `Something went wrong. Quote ${request.id} when you report it.` } });
  });
  app.setNotFoundHandler((_request, reply) =>
    reply.status(404).send({ error: { code: 'not_found', message: 'There is nothing at this address.' } }),
  );

  app.decorateRequest('user', null);
  const actor = (request: FastifyRequest): Actor => ({ id: signedIn(request).id, requestId: request.id });

  await app.register(
    async (api) => {
      api.addHook('onRequest', async (request) => {
        request.user = await authenticate(request.headers.authorization);
      });
      api.addHook('onSend', async (_request, reply) => {
        reply.header('cache-control', 'no-store');
      });

      api.get('/me', async (request) => {
        const user = signedIn(request);
        return { id: user.id, roles: [...user.roles], limits: credits.limits };
      });
      api.get('/budget', async (request) => {
        requireAny(signedIn(request));
        return credits.budget();
      });
      api.get('/credits', async (request) => {
        requireAny(signedIn(request));
        const query = parse(ListQuery, request.query, 'query');
        return { credits: await credits.list(query) };
      });
      api.get('/credits/:id', async (request) => {
        requireAny(signedIn(request));
        return credits.get(idOf(request));
      });
      api.post('/credits', async (request, reply) => {
        requireRole(signedIn(request), 'agent');
        const key = parse(IdempotencyKey, request.headers['idempotency-key'], 'Idempotency-Key');
        const input = parse(NewCredit, request.body, 'body');
        const { credit, replayed } = await credits.request(input, key, actor(request));
        if (replayed) reply.header('idempotent-replay', 'true');
        return reply.status(replayed ? 200 : 201).send({ credit });
      });
      for (const action of ['approve', 'reject', 'retry'] as const) {
        api.post(`/credits/:id/${action}`, async (request) => {
          requireRole(signedIn(request), 'approver');
          return { credit: await credits[action](idOf(request), actor(request)) };
        });
      }
    },
    { prefix: '/api' },
  );
  return app;
}

const idOf = (request: FastifyRequest) => parse(z.object({ id: Id }), request.params, 'id').id;

function signedIn(request: FastifyRequest): User {
  if (!request.user) throw new ApiError(401, 'not_signed_in', 'Sign in again.');
  return request.user;
}

function requireAny(user: User): void {
  if (user.roles.size === 0) throw new ApiError(403, 'not_allowed', 'Ask for the agent or approver role first.');
}

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
}
