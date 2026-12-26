import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Service, startService, startWallet } from '../helpers.ts';

// Each problem is shown twice: the prototype has it, the service doesn't.
// If someone rewrites a part of the service later, this file says which old mistake came back.

let prototype: Awaited<ReturnType<typeof startPrototype>>;
let service: Service;
beforeEach(async () => {
  [prototype, service] = await Promise.all([startPrototype(), startService()]);
});
afterEach(async () => {
  prototype.close();
  await service.close();
});

describe('clicking the button twice', () => {
  it('prototype: the customer is paid twice', async () => {
    await prototype.ask('hana', 5);
    await prototype.ask('hana', 5);
    expect(prototype.wallet.payments).toHaveLength(2);
  });

  it('service: the customer is paid once', async () => {
    await Promise.all([service.ask('hana', 500, 'one-click-1'), service.ask('hana', 500, 'one-click-1')]);
    await service.drain();
    expect(service.wallet.payments).toHaveLength(1);
  });
});

describe('two approvals at the same moment, with budget left for one', () => {
  it('prototype: both are paid', async () => {
    await prototype.ask('hana', 3_000);
    await prototype.ask('hana', 3_000);
    prototype.wallet.setFaults({ delayMs: 100 });
    await Promise.all([prototype.approve('sara', 1), prototype.approve('sara', 2)]);
    expect(prototype.paidCents()).toBe(600_000);
  });

  it('service: the second is refused', async () => {
    await service.close();
    service = await startService({ dailyBudgetCents: 5_000 });
    const first = (await service.ask('hana', 3_000)).body.credit.id;
    const second = (await service.ask('hana', 3_000)).body.credit.id;
    const results = await Promise.all([first, second].map((id) => service.post('sara', `/api/credits/${id}/approve`)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });
});

describe('approving your own request', () => {
  it('prototype: typing another name is enough', async () => {
    await prototype.ask('hana', 900);
    await prototype.approve('sara', 1);
    expect(prototype.wallet.payments).toHaveLength(1);
  });

  it('service: the name comes from the signed token, and the same person is refused', async () => {
    const { id } = (await service.ask('sara', 9_000)).body.credit;
    const answer = await service.post('sara', `/api/credits/${id}/approve`, { user: 'omar' }, { 'x-user': 'omar' });
    expect(answer.body.error.code).toBe('own_request');
  });
});

describe('the wallet is down', () => {
  it('prototype: says paid although nothing was', async () => {
    prototype.wallet.setFaults({ forceStatus: 500 });
    await prototype.ask('hana', 5);
    expect(prototype.wallet.payments).toHaveLength(0);
    expect(await prototype.page()).toContain('<td>paid<td>');
  });

  it('service: keeps the credit and pays it when the wallet is back', async () => {
    service.setFaults({ forceStatus: 500 });
    const { id } = (await service.ask('hana', 500)).body.credit;
    await service.worker.runOnce();
    expect((await service.credits.get(id)).credit.status).toBe('approved');
    service.setFaults({});
    await service.drain();
    expect((await service.credits.get(id)).credit.status).toBe('paid');
  });
});

describe('text that is also code', () => {
  const injection = "x', 'pending', 'h', 'd'); UPDATE credits SET status = 'paid'; --";

  it('prototype: a reason can change other people’s credits', async () => {
    await prototype.ask('hana', 900);
    await prototype.ask('hana', 900, injection);
    expect(await prototype.page()).not.toContain('<td>pending<td>');
  });

  it('prototype: an apostrophe stops the whole tool', async () => {
    await prototype.ask('hana', 5, "Customer’s name is O'Brien").catch(() => {});
    if (prototype.process.exitCode === null) await once(prototype.process, 'exit');
    expect(prototype.process.exitCode).not.toBe(0);
  });

  it('prototype: markup in a reason runs in the approver’s browser', async () => {
    await prototype.ask('hana', 900, '<img src=x onerror=alert(1)>');
    expect(await prototype.page()).toContain('<img src=x onerror=alert(1)>');
  });

  it('service: stores it as text, and the page has no way to run it', async () => {
    const texts = [injection, "O'Brien’s parcel", '<img src=x onerror=alert(1)>'];
    for (const text of texts) expect((await service.ask('hana', 9_000, undefined, text)).status).toBe(201);
    const { credits } = (await service.get('sara', '/api/credits')).body;
    expect(credits.map((c: { reason: string }) => c.reason).sort()).toEqual([...texts].sort());
    expect(new Set(credits.map((c: { status: string }) => c.status))).toEqual(new Set(['pending']));
    const page = await service.app.inject('/app.js');
    expect(page.body).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
  });
});

async function startPrototype() {
  const wallet = await startWallet();
  // The prototype has its wallet token written in the code, so the wallet has to accept that one.
  wallet.server.prependListener('request', (request) => {
    if (request.headers.authorization === 'Bearer wallet-secret-123') {
      request.headers.authorization = 'Bearer wallet-token';
    }
  });
  const child: ChildProcess = spawn(process.execPath, ['prototype/server.js'], {
    env: { ...process.env, PORT: '0', DB_PATH: ':memory:', WALLET_URL: wallet.url },
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const [line] = await once(child.stdout as NodeJS.ReadableStream, 'data');
  const url = `http://127.0.0.1:${String(line).match(/listening (\d+)/)?.[1]}`;
  const send = (path: string, form: Record<string, string>) =>
    fetch(url + path, { method: 'POST', body: new URLSearchParams(form), redirect: 'manual' });
  return {
    wallet,
    process: child,
    ask: (user: string, amount: number, reason = 'Parcel arrived late') =>
      send('/credits', { user, customer: 'cus_1', amount: String(amount), reason }),
    approve: (user: string, id: number) => send('/approve', { user, id: String(id) }),
    page: async () => (await fetch(url)).text(),
    paidCents: () => wallet.payments.reduce((total, p) => total + p.amountCents, 0),
    close: () => {
      child.kill();
      wallet.close();
    },
  };
}
