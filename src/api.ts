import { buildApp } from './app.ts';
import { createAuthenticator, remoteKeys } from './auth.ts';
import { loadApiConfig } from './config.ts';
import { createCreditService } from './credits.ts';
import { createPool } from './db.ts';
import { onShutdown, waitUntil } from './lifecycle.ts';
import { createLogger } from './log.ts';
import { startOpsServer } from './metrics.ts';
import { REQUIRED_SCHEMA, schemaVersion } from './schema.ts';

const config = loadApiConfig();
const log = createLogger('api', config.LOG_LEVEL);
const pool = createPool(config);

let ready = false;
const ops = await startOpsServer(
  config.METRICS_PORT,
  () => ready,
  () => true,
);

const app = await buildApp({
  log,
  credits: createCreditService(pool, {
    dailyBudgetCents: config.DAILY_BUDGET_CENTS,
    autoApproveCents: config.AUTO_APPROVE_CENTS,
    maxCreditCents: config.MAX_CREDIT_CENTS,
  }),
  authenticate: createAuthenticator(remoteKeys(config.TOKEN_JWKS_URL), {
    issuer: config.TOKEN_ISSUER,
    audience: config.TOKEN_AUDIENCE,
    rolesClaim: config.TOKEN_ROLES_CLAIM,
  }),
});

// R10: Kubernetes has already stopped sending new connections by now (see preStop in k8s/base/app/api.yaml).
onShutdown(log, 20_000, async () => {
  ready = false;
  await app.close();
  await pool.end();
  ops.close();
});

await app.listen({ host: '0.0.0.0', port: config.PORT });

// R10: a release with a wrong password or a missing migration never becomes ready, so the old pods keep serving.
// After this, a database outage doesn't make pods unready. It would remove every pod at once, and callers
// would get a connection error instead of the 503 that says what is wrong.
await waitUntil(async () => (await schemaVersion(pool)) >= REQUIRED_SCHEMA, log, 'database schema');
ready = true;
log.info({ port: config.PORT }, 'ready');
