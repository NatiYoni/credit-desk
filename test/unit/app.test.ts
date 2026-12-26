import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../src/app.ts';
import type { CreditService } from '../../src/credits.ts';
import { registry, startOpsServer } from '../../src/metrics.ts';
import { log } from '../helpers.ts';

const list = vi.fn();
const request = vi.fn();
const credits = { list, request } as unknown as CreditService;
const authenticate = async () => ({ id: 'hana', roles: new Set(['agent'] as const) });
const app = await buildApp({ credits, authenticate, log });
const valid = { customerId: 'cus_1', amountCents: 500, reason: 'Parcel arrived late' };
const send = (payload: unknown, headers: Record<string, string> = { 'idempotency-key': 'key-12345' }) =>
  app.inject({
    method: 'POST',
    url: '/api/credits',
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(payload),
  });

beforeEach(() => {
  list.mockReset().mockResolvedValue([]);
  request.mockReset().mockResolvedValue({ credit: { id: 'c1' }, replayed: false });
});

describe('request checks', () => {
  it.each([
    ['a fraction of a cent', { ...valid, amountCents: 10.5 }],
    ['zero', { ...valid, amountCents: 0 }],
    ['a negative amount', { ...valid, amountCents: -500 }],
    ['an amount as text', { ...valid, amountCents: '500' }],
    ['a customer id with markup', { ...valid, customerId: '<b>' }],
    ['a short reason', { ...valid, reason: ' ok ' }],
    ['a field that doesn’t exist', { ...valid, status: 'paid' }],
    ['no body', null],
  ])('R3: refuses %s', async (_name, body) => {
    expect((await send(body)).statusCode).toBe(400);
    expect(request).not.toHaveBeenCalled();
  });

  it('R5: requires an Idempotency-Key', async () => {
    const response = await send(valid, {});
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toMatch(/Idempotency-Key/);
  });

  it('R9: refuses a large body and a list over 100', async () => {
    expect((await send({ ...valid, reason: 'x'.repeat(20_000) })).statusCode).toBe(413);
    expect((await app.inject('/api/credits?limit=101')).statusCode).toBe(400);
  });

  it('refuses a body that isn’t JSON, which is what a form on another site can send', async () => {
    const response = await send(valid, { 'content-type': 'text/plain', 'idempotency-key': 'key-12345' });
    expect(response.statusCode).toBe(415);
  });
});

describe('errors', () => {
  it('answers 503 with Retry-After when the database is down', async () => {
    list.mockRejectedValue(Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }));
    const response = await app.inject('/api/credits');
    expect(response.statusCode).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
  });

  it('hides the cause of an unexpected error and gives an id to look it up', async () => {
    list.mockRejectedValue(new Error('column secret_thing is missing'));
    const response = await app.inject({ url: '/api/credits', headers: { 'x-request-id': 'request-1234' } });
    expect(response.statusCode).toBe(500);
    expect(response.body).toContain('request-1234');
    expect(response.body).not.toContain('secret_thing');
  });

  it('replaces a request id that could forge a log line', async () => {
    const response = await app.inject({ url: '/api/credits', headers: { 'x-request-id': 'a b\\n{"level":50}' } });
    expect(response.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('answers unknown addresses with JSON', async () => {
    expect((await app.inject('/api/nothing')).json().error.code).toBe('not_found');
  });
});

it('serves the page with a policy that allows no inline script', async () => {
  const response = await app.inject('/');
  expect(response.statusCode).toBe(200);
  expect(response.headers['content-security-policy']).toContain("script-src 'self'");
  expect(response.body).not.toMatch(/<script>|style=/);
});

it('labels metrics with the route pattern, never with an id', async () => {
  await app.inject('/api/credits/6a0c5cde-8d5a-4a1f-9d3a-0f6d1c1b2a3e');
  const text = await registry.metrics();
  expect(text).toContain('route="/api/credits/:id"');
  expect(text).not.toContain('6a0c5cde');
});

it('the ops port reports health and metrics', async () => {
  let ready = false;
  const server = await startOpsServer(
    0,
    () => ready,
    () => true,
  );
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const status = async (path: string) => (await fetch(`http://127.0.0.1:${port}${path}`)).status;
  expect(await status('/livez')).toBe(200);
  expect(await status('/readyz')).toBe(503);
  ready = true;
  expect(await status('/readyz')).toBe(200);
  expect(await status('/metrics')).toBe(200);
  expect(await status('/other')).toBe(404);
  server.close();
});
