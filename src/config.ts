import { readFileSync } from 'node:fs';
import { z } from 'zod';

const int = (fallback: number, min: number, max: number) => z.coerce.number().int().min(min).max(max).default(fallback);

const Database = z.object({
  DB_HOST: z.string().min(1),
  DB_PORT: int(3306, 1, 65535),
  DB_NAME: z.string().regex(/^\w+$/).default('credit_desk'),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().min(1),
  DB_POOL_SIZE: int(10, 1, 100),
  /** PEM bundle to verify the server with. Set it whenever the database is not on this machine or cluster. */
  DB_CA_FILE: z.string().optional(),
});

const Common = Database.extend({
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  METRICS_PORT: int(9464, 0, 65535),
  DAILY_BUDGET_CENTS: int(500_000, 1, 1_000_000_000),
  AUTO_APPROVE_CENTS: int(1_000, 0, 1_000_000),
  MAX_CREDIT_CENTS: int(20_000, 1, 1_000_000),
});

const Api = Common.extend({
  PORT: int(8080, 0, 65535),
  TOKEN_ISSUER: z.string().min(1),
  TOKEN_AUDIENCE: z.string().min(1),
  TOKEN_JWKS_URL: z.url(),
  TOKEN_ROLES_CLAIM: z.string().min(1).default('roles'),
});

const Worker = Common.extend({
  WALLET_URL: z.url(),
  WALLET_TOKEN: z.string().min(1),
  WALLET_TIMEOUT_MS: int(5_000, 100, 60_000),
  WORKER_BATCH: int(10, 1, 100),
  WORKER_IDLE_MS: int(500, 10, 60_000),
  WORKER_MAX_ATTEMPTS: int(8, 1, 50),
  WORKER_BACKOFF_MS: int(1_000, 1, 600_000),
  WORKER_LEASE_MS: int(30_000, 500, 600_000),
}).refine((c) => c.WORKER_LEASE_MS > c.WALLET_TIMEOUT_MS * 2, {
  message: 'WORKER_LEASE_MS must be more than twice WALLET_TIMEOUT_MS, or a slow call outlives its lease',
});

const Migrate = Database.extend({
  LOG_LEVEL: Common.shape.LOG_LEVEL,
  APP_DB_USER: z.string().regex(/^\w+$/),
  APP_DB_PASSWORD: z.string().min(12),
});

export type DatabaseConfig = z.infer<typeof Database>;
export type ApiConfig = z.infer<typeof Api>;
export type WorkerConfig = z.infer<typeof Worker>;
export type MigrateConfig = z.infer<typeof Migrate>;

type Env = Record<string, string | undefined>;

/** `NAME_FILE=/path` sets NAME from a file, so secrets can be mounted instead of put in the environment. */
function withFiles(env: Env): Env {
  const out: Env = { ...env };
  for (const [name, path] of Object.entries(env)) {
    if (!name.endsWith('_FILE') || name === 'DB_CA_FILE' || !path) continue;
    out[name.slice(0, -'_FILE'.length)] = readFileSync(path, 'utf8').trim();
  }
  return out;
}

function load<T extends z.ZodType>(schema: T, env: Env): z.infer<T> {
  const result = schema.safeParse(withFiles(env));
  if (result.success) return result.data;
  // Names and rules only. The value could be a secret.
  const problems = result.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`);
  throw new Error(`Invalid configuration\n  ${problems.join('\n  ')}`);
}

export const loadApiConfig = (env: Env = process.env): ApiConfig => load(Api, env);
export const loadWorkerConfig = (env: Env = process.env): WorkerConfig => load(Worker, env);
export const loadMigrateConfig = (env: Env = process.env): MigrateConfig => load(Migrate, env);
