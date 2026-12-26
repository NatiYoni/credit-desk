import { fileURLToPath } from 'node:url';
import mysql, { type Connection, type RowDataPacket } from 'mysql2/promise';
import { loadMigrateConfig, type MigrateConfig } from './config.ts';
import { connectionOptions, isDatabaseDown } from './db.ts';
import { sleep } from './lifecycle.ts';
import { createLogger, type Logger } from './log.ts';
import { readMigrations } from './schema.ts';

export const MIGRATIONS = fileURLToPath(new URL('../migrations', import.meta.url));

/** What the running service may do. It can't change the schema, and it can't rewrite the audit log (R8). */
const GRANTS: Record<string, string> = {
  schema_migrations: 'SELECT',
  budget_days: 'SELECT, INSERT, UPDATE',
  credits: 'SELECT, INSERT, UPDATE',
  outbox: 'SELECT, INSERT, UPDATE',
  audit_log: 'SELECT, INSERT',
};

/**
 * Keeps trying for a minute. Just after a pod starts, the network may still refuse it: the rules that let
 * a pod through are applied a moment after it gets its address.
 */
async function connect(config: MigrateConfig, log: Logger, limitMs = 60_000): Promise<Connection> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    try {
      return await mysql.createConnection({ ...connectionOptions(config), multipleStatements: true });
    } catch (error) {
      if (!isDatabaseDown(error) || Date.now() > deadline) throw error;
      log.warn({ err: error }, 'waiting for the database');
      await sleep(1_000);
    }
  }
}

export async function migrate(config: MigrateConfig, log: Logger, directory = MIGRATIONS): Promise<number> {
  const db = await connect(config, log);
  try {
    // Two deploys at once: the second waits here, then finds nothing left to do.
    const [lock] = await db.query<RowDataPacket[]>("SELECT GET_LOCK('credit_desk_migrate', 60) AS got");
    if (lock[0]?.got !== 1) throw new Error('Another migration has been running for over a minute');

    await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INT UNSIGNED NOT NULL PRIMARY KEY,
      name VARCHAR(200) NOT NULL,
      applied_at DATETIME(3) NOT NULL DEFAULT (UTC_TIMESTAMP(3))
    ) ENGINE=InnoDB`);
    const [done] = await db.query<RowDataPacket[]>('SELECT version FROM schema_migrations');
    const applied = new Set(done.map((row) => Number(row.version)));

    let count = 0;
    for (const migration of readMigrations(directory)) {
      if (applied.has(migration.version)) continue;
      // MySQL commits each DDL statement by itself, so files use IF NOT EXISTS and can run again after a failure.
      await db.query(migration.sql);
      await db.query('INSERT INTO schema_migrations (version, name) VALUES (?, ?)', [
        migration.version,
        migration.name,
      ]);
      log.info({ migration: migration.name }, 'migration applied');
      count++;
    }

    await db.query("CREATE USER IF NOT EXISTS ?@'%'", [config.APP_DB_USER]);
    await db.query("ALTER USER ?@'%' IDENTIFIED BY ?", [config.APP_DB_USER, config.APP_DB_PASSWORD]);
    for (const [table, privileges] of Object.entries(GRANTS)) {
      await db.query(`GRANT ${privileges} ON ??.?? TO ?@'%'`, [config.DB_NAME, table, config.APP_DB_USER]);
    }
    log.info({ applied: count }, 'schema is up to date');
    return count;
  } finally {
    await db.end();
  }
}

if (import.meta.main) {
  const config = loadMigrateConfig();
  await migrate(config, createLogger('migrate', config.LOG_LEVEL));
}
