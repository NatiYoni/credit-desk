import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import mysql from 'mysql2/promise';
import { inject } from 'vitest';
import { createFakeWallet, type Faults } from '../dev/wallet.ts';
import { buildApp } from '../src/app.ts';
import { createAuthenticator } from '../src/auth.ts';
import { loadMigrateConfig } from '../src/config.ts';
import { createCreditService, type Limits } from '../src/credits.ts';
import { createPool } from '../src/db.ts';
import { createDeliverer, type DeliveryOptions } from '../src/deliver.ts';
import { createLogger } from '../src/log.ts';
import { migrate } from '../src/migrate.ts';
import { createWallet } from '../src/wallet.ts';

export const log = createLogger('test', 'silent');
export const RULES = { issuer: 'https://sign-in.test', audience: 'credit-desk', rolesClaim: 'roles' };
export const LIMITS: Limits = { dailyBudgetCents: 500_000, autoApproveCents: 1_000, maxCreditCents: 20_000 };

export async function createIssuer() {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'test', alg: 'RS256' }] });
  const token = (sub: string, roles: unknown, change: { iss?: string; aud?: string; exp?: string } = {}) =>
    new SignJWT({ roles })
      .setProtectedHeader({ alg: 'RS256', kid: 'test' })
      .setSubject(sub)
      .setIssuer(change.iss ?? RULES.issuer)
      .setAudience(change.aud ?? RULES.audience)
      .setExpirationTime(change.exp ?? '5m')
      .sign(privateKey);
  return { keys, token };
}

export async function startWallet() {
  const wallet = createFakeWallet('wallet-token');
  await new Promise<void>((resolve) => wallet.server.listen(0, '127.0.0.1', resolve));
  const { port } = wallet.server.address() as AddressInfo;
  return {
    ...wallet,
    url: `http://127.0.0.1:${port}`,
    close: () => {
      wallet.server.closeAllConnections();
      wallet.server.close();
    },
  };
}

/** A new database, migrated the way a deploy does it, and a pool signed in as the limited app user. */
export async function createDatabase() {
  const suffix = randomBytes(6).toString('hex');
  const name = `credit_desk_${suffix}`;
  const server = inject('mysql');
  const root = { host: server.host, port: server.port, user: 'root', password: 'root-password-for-tests' };
  const admin = await mysql.createConnection({ ...root, ssl: { ca: readFileSync(server.caFile, 'utf8') } });
  await admin.query('CREATE DATABASE ??', [name]);
  const env = {
    DB_HOST: root.host,
    DB_PORT: String(root.port),
    DB_NAME: name,
    DB_CA_FILE: server.caFile,
    DB_USER: root.user,
    DB_PASSWORD: root.password,
    APP_DB_USER: `app_${suffix}`,
    APP_DB_PASSWORD: randomUUID(),
  };
  const config = loadMigrateConfig(env);
  await migrate(config, log);
  await admin.changeUser({ database: name });
  const pool = createPool({ ...config, DB_USER: env.APP_DB_USER, DB_PASSWORD: env.APP_DB_PASSWORD, DB_POOL_SIZE: 20 });
  return {
    admin,
    config,
    pool,
    close: async () => {
      await pool.end();
      await admin.query('DROP DATABASE ??', [name]);
      await admin.end();
    },
  };
}

/** The whole service in one process: API, worker, MySQL and a fake wallet. */
export async function startService(limits: Partial<Limits> = {}, delivery: Partial<DeliveryOptions> = {}) {
  const [db, wallet, issuer] = await Promise.all([createDatabase(), startWallet(), createIssuer()]);
  const credits = createCreditService(db.pool, { ...LIMITS, ...limits });
  const app = await buildApp({ log, credits, authenticate: createAuthenticator(issuer.keys, RULES) });
  const createWorker = (more: Partial<DeliveryOptions> = {}, timeoutMs = 1_000) =>
    createDeliverer(
      db.pool,
      createWallet({ url: wallet.url, token: 'wallet-token', timeoutMs }),
      { batch: 10, maxAttempts: 5, backoffMs: 1, leaseMs: 5_000, ...delivery, ...more },
      log,
    );
  const worker = createWorker();
  const tokens = {
    hana: await issuer.token('hana', ['agent']),
    dawit: await issuer.token('dawit', ['agent']),
    sara: await issuer.token('sara', ['agent', 'approver']),
    omar: await issuer.token('omar', ['approver']),
    guest: await issuer.token('guest', []),
  };
  type Person = keyof typeof tokens;

  const post = async (person: Person, url: string, body?: object, headers: Record<string, string> = {}) => {
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${tokens[person]}`, ...headers },
      ...(body && { payload: body }),
    });
    return { status: response.statusCode, body: response.json(), headers: response.headers };
  };
  const get = async (person: Person, url: string) => {
    const response = await app.inject({ url, headers: { authorization: `Bearer ${tokens[person]}` } });
    return { status: response.statusCode, body: response.json() };
  };

  return {
    ...db,
    app,
    credits,
    wallet,
    worker,
    createWorker,
    post,
    get,
    setFaults: (faults: Partial<Faults>) => wallet.setFaults(faults),
    ask: (person: Person, amountCents: number, key: string = randomUUID(), reason = 'Parcel arrived late') =>
      post(person, '/api/credits', { customerId: 'cus_1', amountCents, reason }, { 'idempotency-key': key }),
    /** Runs the worker until nothing is waiting. */
    async drain() {
      for (let i = 0; i < 200; i++) {
        await worker.runOnce();
        const [rows] = await db.admin.query('SELECT 1 FROM outbox WHERE next_attempt_at IS NOT NULL LIMIT 1');
        if (Array.isArray(rows) && rows.length === 0) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error('The outbox did not empty');
    },
    close: async () => {
      await app.close();
      wallet.close();
      await db.close();
    },
  };
}

export type Service = Awaited<ReturnType<typeof startService>>;
