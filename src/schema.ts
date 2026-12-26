import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import type { Pool } from './db.ts';

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/** The oldest schema this code can run on. Raise it when the code starts to need a migration. */
export const REQUIRED_SCHEMA = 1;

export function readMigrations(directory: string): Migration[] {
  const migrations = readdirSync(directory)
    .filter((file) => file.endsWith('.sql'))
    .sort()
    .map((name) => ({ version: Number(name.slice(0, 4)), name, sql: readFileSync(join(directory, name), 'utf8') }));
  migrations.forEach((migration, i) => {
    if (migration.version !== i + 1) throw new Error(`${migration.name}: expected version ${i + 1}`);
  });
  return migrations;
}

export async function schemaVersion(pool: Pool): Promise<number> {
  const [rows] = await pool.query<RowDataPacket[]>('SELECT MAX(version) AS version FROM schema_migrations');
  return Number(rows[0]?.version ?? 0);
}
