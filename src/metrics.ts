import { createServer, type Server } from 'node:http';
import { Counter, collectDefaultMetrics, Gauge, Histogram, Registry } from 'prom-client';

export const registry = new Registry();
collectDefaultMetrics({ register: registry });

const registers = [registry];

export const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'Time to answer an HTTP request.',
  labelNames: ['method', 'route', 'status'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers,
});
export const dbRetries = new Counter({
  name: 'credit_desk_db_retries_total',
  help: 'Transactions run again after a deadlock or lock timeout.',
  labelNames: ['code'],
  registers,
});
export const walletCalls = new Counter({
  name: 'credit_desk_wallet_calls_total',
  help: 'Calls to the wallet by result.',
  labelNames: ['result'],
  registers,
});
export const outboxWaiting = new Gauge({
  name: 'credit_desk_outbox_waiting',
  help: 'Approved credits that have not reached the wallet.',
  registers,
});
export const outboxOldest = new Gauge({
  name: 'credit_desk_outbox_oldest_seconds',
  help: 'Age of the oldest approved credit that has not reached the wallet.',
  registers,
});
export const creditsFailed = new Gauge({
  name: 'credit_desk_credits_failed',
  help: 'Credits that ran out of attempts and need a person.',
  registers,
});
export const budgetUsed = new Gauge({
  name: 'credit_desk_budget_used_ratio',
  help: "Share of today's budget that is spent.",
  registers,
});

/** Metrics and health have their own port, so nothing in front of the public port can reach them. */
export function startOpsServer(port: number, isReady: () => boolean, isAlive: () => boolean): Promise<Server> {
  const server = createServer(async (request, response) => {
    const answer = (ok: boolean) => response.writeHead(ok ? 200 : 503).end(ok ? 'ok\n' : 'not ok\n');
    if (request.url === '/livez') return answer(isAlive());
    if (request.url === '/readyz') return answer(isReady());
    if (request.url === '/metrics') {
      response.writeHead(200, { 'content-type': registry.contentType });
      return response.end(await registry.metrics());
    }
    return response.writeHead(404).end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve(server));
  });
}
