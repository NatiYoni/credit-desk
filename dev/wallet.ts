// A stand-in for the company's wallet service, for tests and the local cluster. Never part of the production image.
import { createServer, type Server } from 'node:http';
import { pathToFileURL } from 'node:url';

export interface Faults {
  /** Wait this long before answering. */
  delayMs: number;
  /** Share of calls that fail before anything is paid. */
  failRate: number;
  /** Share of calls that pay, then lose the answer. This is the case that causes double payments. */
  loseAnswerRate: number;
  /** Answer every call with this status and pay nothing. */
  forceStatus: number;
}

export function createFakeWallet(token: string) {
  const none: Faults = { delayMs: 0, failRate: 0, loseAnswerRate: 0, forceStatus: 0 };
  let faults = none;
  let calls = 0;
  let repeats = 0;
  const byKey = new Map<string, number>();
  const payments: { key: string | null; customerId: string; amountCents: number }[] = [];

  const server: Server = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const json = (status: number, value: unknown) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));

    if (request.url === '/healthz') return json(200, { ok: true });
    if (request.url === '/stats') {
      return json(200, { calls, repeats, totalCents: sum(payments), paid: payments.map((p) => p.key) });
    }
    if (request.url === '/faults' && request.method === 'POST') {
      faults = { ...none, ...JSON.parse(body) };
      return json(200, faults);
    }
    if (request.url !== '/v1/credits' || request.method !== 'POST') return json(404, {});
    if (request.headers.authorization !== `Bearer ${token}`) return json(401, {});

    calls++;
    const active = faults;
    if (active.delayMs) await new Promise((resolve) => setTimeout(resolve, active.delayMs));
    if (active.forceStatus) return json(active.forceStatus, {});
    if (Math.random() < active.failRate) return json(503, {});

    const { customerId, amountCents } = JSON.parse(body);
    const key = typeof request.headers['idempotency-key'] === 'string' ? request.headers['idempotency-key'] : null;
    if (key && byKey.has(key)) {
      repeats++;
      return json(200, { repeated: true });
    }
    if (key) byKey.set(key, amountCents);
    payments.push({ key, customerId, amountCents });
    if (Math.random() < active.loseAnswerRate) return request.socket.destroy();
    return json(201, { repeated: false });
  });
  return { server, payments, setFaults: (next: Partial<Faults>) => (faults = { ...none, ...next }) };
}

const sum = (list: { amountCents: number }[]) => list.reduce((total, p) => total + p.amountCents, 0);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT ?? 9000);
  const { server } = createFakeWallet(process.env.WALLET_TOKEN ?? 'local-wallet-token');
  server.listen(port, () => console.log(`fake wallet on ${port}`));
  process.on('SIGTERM', () => process.exit(0));
}
