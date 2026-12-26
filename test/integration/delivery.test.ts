import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registry } from '../../src/metrics.ts';
import { type Service, startService } from '../helpers.ts';

let service: Service;
beforeEach(async () => {
  service = await startService();
});
afterEach(() => service.close());

const statusOf = async (id: string) => (await service.credits.get(id)).credit.status;
const askMany = async (count: number) => {
  for (let i = 0; i < count; i++) await service.ask('hana', 100);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('R6: every approved credit is paid once', () => {
  it('when half the calls fail and a third lose their answer', async () => {
    await askMany(30);
    service.setFaults({ failRate: 0.5, loseAnswerRate: 0.33 });
    const patient = service.createWorker({ maxAttempts: 50 });
    for (let i = 0; i < 100 && service.wallet.payments.length < 30; i++) {
      await patient.runOnce();
      await sleep(5);
    }
    service.setFaults({});
    await service.drain();
    expect(service.wallet.payments).toHaveLength(30);
    expect(await service.credits.list({ status: 'paid', limit: 100 })).toHaveLength(30);
  });

  it('when five workers compete for the same rows', async () => {
    await askMany(40);
    const workers = Array.from({ length: 5 }, () => service.createWorker({ batch: 3 }));
    const counts = await Promise.all(
      workers.map(async (worker) => {
        let total = 0;
        for (let n = await worker.runOnce(); n > 0; n = await worker.runOnce()) total += n;
        return total;
      }),
    );
    // No row was handed to two workers.
    expect(counts.reduce((a, b) => a + b)).toBe(40);
    expect(service.wallet.payments).toHaveLength(40);
  });

  it('when a worker dies after claiming, another takes over once the lease ends', async () => {
    const { id } = (await service.ask('hana', 100)).body.credit;
    // Too slow for this worker's timeout. Its result is late, and by then the row belongs to someone else.
    service.setFaults({ delayMs: 400 });
    const stuck = service.createWorker({ leaseMs: 100 }, 10_000).runOnce();
    await sleep(50);
    expect(await service.worker.runOnce()).toBe(0);
    await sleep(100);
    service.setFaults({});
    expect(await service.worker.runOnce()).toBe(1);
    expect(await statusOf(id)).toBe('paid');
    await stuck;
    expect(service.wallet.payments).toHaveLength(1);
    const { history } = await service.credits.get(id);
    expect(history.filter((h) => h.action === 'paid')).toHaveLength(1);
  });

  it('when a late failure arrives, it doesn’t take the row from the worker that has it now', async () => {
    const { id } = (await service.ask('hana', 100)).body.credit;
    service.setFaults({ delayMs: 400, forceStatus: 500 });
    const late = service.createWorker({ leaseMs: 100 }, 10_000).runOnce();
    await sleep(200);
    service.setFaults({ delayMs: 800 });
    const current = service.createWorker({}, 10_000).runOnce();
    await late;
    await sleep(50);
    // Without the check on `attempts`, the late result makes the row due again while it is being paid.
    expect(await service.worker.runOnce()).toBe(0);
    await current;
    expect(await statusOf(id)).toBe('paid');
  });
});

describe('R7: attempts are limited', () => {
  it('gives up after the last attempt, keeps the budget, and pays after a person retries', async () => {
    const { id } = (await service.ask('hana', 100)).body.credit;
    service.setFaults({ forceStatus: 500 });
    await service.drain();
    const { credit, history } = await service.credits.get(id);
    expect(credit.status).toBe('failed');
    expect(history.at(-1)).toMatchObject({ action: 'failed', detail: { attempts: 5, error: 'wallet answered 500' } });
    expect((await service.credits.budget()).spentCents).toBe(100);

    service.setFaults({});
    expect((await service.post('hana', `/api/credits/${id}/retry`)).status).toBe(403);
    expect((await service.post('omar', `/api/credits/${id}/retry`)).status).toBe(200);
    expect((await service.post('omar', `/api/credits/${id}/retry`)).status).toBe(409);
    await service.drain();
    expect(await statusOf(id)).toBe('paid');
    expect((await service.credits.budget()).spentCents).toBe(100);
  });

  it('stops at once when the wallet refuses', async () => {
    const { id } = (await service.ask('hana', 100)).body.credit;
    service.setFaults({ forceStatus: 422 });
    await service.worker.runOnce();
    expect(await statusOf(id)).toBe('failed');
    expect(await service.worker.runOnce()).toBe(0);
  });

  it('reports what is waiting and what failed', async () => {
    await askMany(3);
    service.setFaults({ forceStatus: 422 });
    await service.createWorker({ batch: 1 }).runOnce();
    await service.worker.measure();
    const metrics = await registry.metrics();
    expect(metrics).toMatch(/credit_desk_outbox_waiting 2/);
    expect(metrics).toMatch(/credit_desk_credits_failed 1/);
  });
});
