import { readFileSync } from 'node:fs';
import mysql, { type Pool, type PoolConnection, type PoolOptions } from 'mysql2/promise';
import type { DatabaseConfig } from './config.ts';
import { dbRetries } from './metrics.ts';

export type { Pool, PoolConnection } from 'mysql2/promise';

export function connectionOptions(config: DatabaseConfig): PoolOptions {
  return {
    host: config.DB_HOST,
    port: config.DB_PORT,
    database: config.DB_NAME,
    user: config.DB_USER,
    password: config.DB_PASSWORD,
    connectTimeout: 5_000,
    timezone: 'Z',
    ...(config.DB_CA_FILE && {
      ssl: { ca: readFileSync(config.DB_CA_FILE, 'utf8'), rejectUnauthorized: true, verifyIdentity: true },
    }),
  };
}

export function createPool(config: DatabaseConfig): Pool {
  const pool = mysql.createPool({
    ...connectionOptions(config),
    connectionLimit: config.DB_POOL_SIZE,
    // R9: when every connection is busy, a bounded line forms. Past it, callers get an error at once.
    queueLimit: config.DB_POOL_SIZE * 10,
    enableKeepAlive: true,
  });
  // READ COMMITTED: a statement after a lock wait sees what the other transaction committed.
  pool.pool.on('connection', (connection) => {
    connection.query("SET SESSION transaction_isolation = 'READ-COMMITTED', innodb_lock_wait_timeout = 5");
  });
  return pool;
}

const RETRYABLE = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

export const errorCode = (error: unknown): string | undefined =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;

/** Runs `work` in a transaction. MySQL may pick it as a deadlock victim, so it can run up to three times. */
export async function withTransaction<T>(pool: Pool, work: (tx: PoolConnection) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const tx = await pool.getConnection();
    let broken = false;
    try {
      await tx.beginTransaction();
      const result = await work(tx);
      await tx.commit();
      return result;
    } catch (error) {
      await tx.rollback().catch(() => {
        broken = true;
      });
      const code = errorCode(error);
      if (!code || !RETRYABLE.has(code) || attempt === 3) throw error;
      dbRetries.inc({ code });
    } finally {
      // A connection that couldn't roll back may still hold locks, so it never goes back to the pool.
      if (broken) tx.destroy();
      else tx.release();
    }
  }
}

const CONNECTION_ERRORS = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'PROTOCOL_CONNECTION_LOST',
  'ER_SERVER_SHUTDOWN',
  'ER_CON_COUNT_ERROR',
]);

export function isDatabaseDown(error: unknown): boolean {
  const code = errorCode(error);
  if (code && CONNECTION_ERRORS.has(code)) return true;
  return error instanceof Error && /queue limit reached|closed state/i.test(error.message);
}
