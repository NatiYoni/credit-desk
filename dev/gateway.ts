// A stand-in for company sign-in, for the local cluster only. You pick a person, it signs a token for them,
// and it forwards your requests with that token. In production a real identity provider does this job.
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { exportJWK, generateKeyPair, jwtVerify, SignJWT } from 'jose';

const PORT = Number(process.env.PORT ?? 8081);
const UPSTREAM = new URL(process.env.UPSTREAM ?? 'http://localhost:8080');
const ISSUER = process.env.TOKEN_ISSUER ?? 'https://sign-in.local';
const AUDIENCE = process.env.TOKEN_AUDIENCE ?? 'credit-desk';

const PEOPLE: Record<string, { does: string; roles: string[] }> = {
  hana: { does: 'Support agent. Asks for credits.', roles: ['agent'] },
  dawit: { does: 'Support agent. Asks for credits.', roles: ['agent'] },
  sara: { does: 'Team lead. Approves credits, and can ask for them too.', roles: ['agent', 'approver'] },
};

const keys = await generateKeyPair('RS256');
const kid = crypto.randomUUID();
const jwks = JSON.stringify({ keys: [{ ...(await exportJWK(keys.publicKey)), kid, alg: 'RS256', use: 'sig' }] });

const signFor = (id: string) =>
  new SignJWT({ roles: PEOPLE[id]?.roles ?? [] })
    .setProtectedHeader({ alg: 'RS256', kid })
    .setSubject(id)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('8h')
    .sign(keys.privateKey);

async function sessionOf(request: IncomingMessage): Promise<string | undefined> {
  const token = request.headers.cookie?.match(/(?:^|; )session=([^;]+)/)?.[1];
  if (!token) return undefined;
  return jwtVerify(token, keys.publicKey, { issuer: ISSUER, audience: AUDIENCE }).then(
    () => token,
    () => undefined,
  );
}

const signInPage = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width"><title>Sign in to Credit Desk (local)</title>
<style>body{font:1rem/1.5 system-ui;max-width:32rem;margin:12vh auto;padding:0 1.25rem;color:#1d2b33}
button{font:inherit;display:block;width:100%;text-align:left;padding:.75rem 1rem;margin:.5rem 0;border:1px solid #8a9aa3;
border-radius:6px;background:#fff;cursor:pointer}button:hover{background:#eef3f5}button b{text-transform:capitalize}</style>
<h1>Who are you today?</h1><p>This page stands in for company sign-in. It exists only in the local cluster.</p>
<form method="post" action="/sign-in">${Object.entries(PEOPLE)
  .map(([id, p]) => `<button name="user" value="${id}"><b>${id}</b><br>${p.does}</button>`)
  .join('')}</form></html>`;

function forward(request: IncomingMessage, response: ServerResponse, token: string): void {
  const { cookie: _cookie, connection: _connection, ...headers } = request.headers;
  const upstream = httpRequest(
    {
      host: UPSTREAM.hostname,
      port: UPSTREAM.port,
      path: request.url,
      method: request.method,
      // Replaces whatever the browser sent, so nobody can pass a token of their own.
      headers: { ...headers, authorization: `Bearer ${token}` },
    },
    (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(response);
    },
  );
  upstream.on('error', () => {
    if (response.headersSent) return response.destroy();
    response.writeHead(502, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { code: 'bad_gateway', message: 'Credit Desk isn’t answering.' } }));
  });
  request.pipe(upstream);
}

const server = createServer(async (request, response) => {
  if (request.url === '/healthz') return response.end('ok');
  if (request.url === '/jwks.json') return response.writeHead(200, { 'content-type': 'application/json' }).end(jwks);
  if (request.url === '/sign-in' && request.method === 'POST') {
    let body = '';
    for await (const chunk of request) body += chunk;
    const user = new URLSearchParams(body).get('user') ?? '';
    if (!Object.hasOwn(PEOPLE, user)) return response.writeHead(400).end('Unknown person');
    const cookie = `session=${await signFor(user)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=28800`;
    return response.writeHead(303, { location: '/', 'set-cookie': cookie }).end();
  }
  if (request.url === '/sign-out') {
    return response.writeHead(303, { location: '/', 'set-cookie': 'session=; Path=/; Max-Age=0' }).end();
  }
  const token = await sessionOf(request);
  if (token) return forward(request, response, token);
  if (request.url?.startsWith('/api')) {
    response.writeHead(401, { 'content-type': 'application/json' });
    return response.end(JSON.stringify({ error: { code: 'not_signed_in', message: 'Sign in again.' } }));
  }
  return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(signInPage);
});
server.listen(PORT, () => console.log(`local sign-in on ${PORT}`));
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});
