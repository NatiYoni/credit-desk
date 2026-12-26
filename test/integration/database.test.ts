import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPool, withTransaction } from '../../src/db.ts';
import { MIGRATIONS, migrate } from '../../src/migrate.ts';
import { readMigrations, schemaVersion } from '../../src/schema.ts';
import { createDatabase, log } from '../helpers.ts';

let db: Awaited<ReturnType<typeof createDatabase>>;
beforeEach(async () => {
  db = await createDatabase();
});
afterEach(() => db.close());

describe('migrations', () => {
  it('two deploys at once apply each migration once, and running again does nothing', async () => {
    await db.admin.query('DELETE FROM schema_migrations');
    const counts = await Promise.all([migrate(db.config, log), migrate(db.config, log)]);
    expect(counts.sort()).toEqual([0, readMigrations(MIGRATIONS).length]);
    expect(await schemaVersion(db.pool)).toBe(readMigrations(MIGRATIONS).length);
  });

  it('refuses a gap in the numbering', () => {
    const directory = mkdtempSync(join(tmpdir(), 'migrations-'));
    writeFileSync(join(directory, '0002_late.sql'), 'SELECT 1');
    expect(() => readMigrations(directory)).toThrow('expected version 1');
  });

  it('a new password for the app user works after the next deploy', async () => {
    const APP_DB_PASSWORD = 'a-rotated-password';
    await migrate({ ...db.config, APP_DB_PASSWORD }, log);
    const pool = createPool({ ...db.config, DB_USER: db.config.APP_DB_USER, DB_PASSWORD: APP_DB_PASSWORD });
    expect(await schemaVersion(pool)).toBeGreaterThan(0);
    await pool.end();
  });
});

describe('transactions', () => {
  it('runs a deadlock victim again', async () => {
    await db.pool.query("INSERT INTO budget_days VALUES ('2026-01-01', 10, 0), ('2026-01-02', 10, 0)");
    const runs = vi.fn();
    const both = (first: string, second: string) =>
      withTransaction(db.pool, async (tx) => {
        runs();
        await tx.query('UPDATE budget_days SET spent_cents = spent_cents + 1 WHERE day = ?', [first]);
        await new Promise((resolve) => setTimeout(resolve, 200));
        await tx.query('UPDATE budget_days SET spent_cents = spent_cents + 1 WHERE day = ?', [second]);
      });
    await Promise.all([both('2026-01-01', '2026-01-02'), both('2026-01-02', '2026-01-01')]);
    const [rows] = await db.admin.query('SELECT spent_cents FROM budget_days ORDER BY day');
    expect(rows).toEqual([{ spent_cents: 2 }, { spent_cents: 2 }]);
    expect(runs).toHaveBeenCalledTimes(3);
  });

  it('refuses a server whose certificate isn’t signed by the given authority', async () => {
    const DB_CA_FILE = join(mkdtempSync(join(tmpdir(), 'ca-')), 'ca.pem');
    const { rootCertificates } = await import('node:tls');
    writeFileSync(DB_CA_FILE, rootCertificates[0] ?? '');
    const pool = createPool({ ...db.config, DB_CA_FILE });
    await expect(pool.query('SELECT 1')).rejects.toThrow(/certificate/i);
    await pool.end();
  });
});
