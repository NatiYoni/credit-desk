import { loadWorkerConfig } from './config.ts';
import { createPool } from './db.ts';
import { createDeliverer } from './deliver.ts';
import { onShutdown, sleep, waitUntil } from './lifecycle.ts';
import { createLogger } from './log.ts';
import { startOpsServer } from './metrics.ts';
import { REQUIRED_SCHEMA, schemaVersion } from './schema.ts';
import { createWallet } from './wallet.ts';

const config = loadWorkerConfig();
const log = createLogger('worker', config.LOG_LEVEL);
const pool = createPool(config);
const stop = new AbortController();

let ready = false;
let lastLoop = Date.now();
// Alive means the loop still turns. Failing on a database error doesn't stop it, so an outage causes no restarts.
const alive = () => Date.now() - lastLoop < config.WORKER_LEASE_MS * 2;
const ops = await startOpsServer(config.METRICS_PORT, () => ready, alive);

const deliverer = createDeliverer(
  pool,
  createWallet({ url: config.WALLET_URL, token: config.WALLET_TOKEN, timeoutMs: config.WALLET_TIMEOUT_MS }),
  {
    batch: config.WORKER_BATCH,
    maxAttempts: config.WORKER_MAX_ATTEMPTS,
    backoffMs: config.WORKER_BACKOFF_MS,
    leaseMs: config.WORKER_LEASE_MS,
  },
  log,
);

async function loop(): Promise<void> {
  let nextMeasure = 0;
  while (!stop.signal.aborted) {
    lastLoop = Date.now();
    let handled = 0;
    try {
      handled = await deliverer.runOnce();
      if (Date.now() >= nextMeasure) {
        await deliverer.measure();
        nextMeasure = Date.now() + 5_000;
      }
    } catch (error) {
      log.error({ err: error }, 'worker loop failed, trying again');
      await sleep(2_000, stop.signal);
    }
    if (handled === 0) await sleep(config.WORKER_IDLE_MS, stop.signal);
  }
}

const heartbeat = setInterval(() => {
  if (!ready) lastLoop = Date.now();
}, 1_000);
let running: Promise<void> = Promise.resolve();

onShutdown(log, 25_000, async () => {
  stop.abort();
  // Finishes the batch it has. Anything it can't finish is picked up when the lease runs out.
  await running;
  await pool.end();
  ops.close();
});

await waitUntil(async () => (await schemaVersion(pool)) >= REQUIRED_SCHEMA, log, 'database schema');
clearInterval(heartbeat);
lastLoop = Date.now();
ready = true;
log.info('ready');
running = loop();
