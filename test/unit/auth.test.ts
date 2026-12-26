import { errors, generateKeyPair, SignJWT } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { createAuthenticator, requireRole } from '../../src/auth.ts';
import { createIssuer, RULES } from '../helpers.ts';

let issuer: Awaited<ReturnType<typeof createIssuer>>;
let authenticate: ReturnType<typeof createAuthenticator>;
beforeAll(async () => {
  issuer = await createIssuer();
  authenticate = createAuthenticator(issuer.keys, RULES);
});

describe('R1: identity comes from a verified token', () => {
  it('accepts a valid token and reads the roles it knows', async () => {
    const user = await authenticate(`Bearer ${await issuer.token('hana', ['agent', 'superuser'])}`);
    expect(user.id).toBe('hana');
    expect([...user.roles]).toEqual(['agent']);
  });

  it('gives no roles when the claim has the wrong shape', async () => {
    const user = await authenticate(`Bearer ${await issuer.token('hana', 'approver')}`);
    expect(user.roles.size).toBe(0);
  });

  it.each([
    ['nothing', async () => undefined],
    ['another scheme', async () => 'Basic aGFuYTpwYXNz'],
    ['text that is no token', async () => 'Bearer hello'],
    ['another issuer', async () => `Bearer ${await issuer.token('hana', ['agent'], { iss: 'https://evil.test' })}`],
    ['another audience', async () => `Bearer ${await issuer.token('hana', ['agent'], { aud: 'payroll' })}`],
    ['an expired token', async () => `Bearer ${await issuer.token('hana', ['agent'], { exp: '-1m' })}`],
    ['a token signed with another key', async () => `Bearer ${await forged()}`],
    ['a token with no signature', async () => `Bearer ${unsigned()}`],
  ])('refuses %s', async (_name, header) => {
    await expect(authenticate(await header())).rejects.toMatchObject({ status: 401 });
  });

  it('answers 503, not 401, when the sign-in service can’t be reached', async () => {
    const header = `Bearer ${await issuer.token('hana', ['agent'])}`;
    for (const cause of [new errors.JWKSTimeout(), new TypeError('fetch failed')]) {
      const offline = createAuthenticator(async () => {
        throw cause;
      }, RULES);
      await expect(offline(header)).rejects.toMatchObject({ status: 503 });
    }
  });
});

it('requireRole refuses a user without the role', () => {
  expect(() => requireRole({ id: 'hana', roles: new Set(['agent']) }, 'approver')).toThrow('approver role');
});

const claims = { iss: RULES.issuer, aud: RULES.audience, sub: 'hana', roles: ['approver'], exp: 4_000_000_000 };

async function forged() {
  const { privateKey } = await generateKeyPair('RS256');
  return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test' }).sign(privateKey);
}

function unsigned() {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none' })}.${part(claims)}.`;
}
