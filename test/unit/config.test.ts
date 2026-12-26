import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadApiConfig, loadWorkerConfig } from '../../src/config.ts';

const database = { DB_HOST: 'db', DB_USER: 'app', DB_PASSWORD: 'secret-value' };
const api = { ...database, TOKEN_ISSUER: 'x', TOKEN_AUDIENCE: 'y', TOKEN_JWKS_URL: 'https://sign-in.test/jwks' };
const worker = { ...database, WALLET_URL: 'http://wallet', WALLET_TOKEN: 'secret-token' };

describe('configuration', () => {
  it('fills in defaults', () => {
    expect(loadApiConfig(api)).toMatchObject({ PORT: 8080, DB_PORT: 3306, MAX_CREDIT_CENTS: 20_000 });
  });

  it('reads a secret from a mounted file', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'credit-desk-')), 'password');
    writeFileSync(file, 'from-a-file\n');
    expect(loadApiConfig({ ...api, DB_PASSWORD: undefined, DB_PASSWORD_FILE: file }).DB_PASSWORD).toBe('from-a-file');
  });

  it('names what is wrong without printing the value', () => {
    const load = () => loadApiConfig({ ...api, DB_HOST: undefined, TOKEN_JWKS_URL: 'hunter2' });
    expect(load).toThrow(/DB_HOST/);
    expect(load).toThrow(/TOKEN_JWKS_URL/);
    expect(load).not.toThrow(/hunter2/);
  });

  it('refuses a lease that a slow wallet call could outlive', () => {
    expect(() => loadWorkerConfig({ ...worker, WORKER_LEASE_MS: '6000', WALLET_TIMEOUT_MS: '5000' })).toThrow(/LEASE/);
  });
});
