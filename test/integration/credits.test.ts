import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dbRetries } from '../../src/metrics.ts';
import { type Service, startService } from '../helpers.ts';

let service: Service;
beforeEach(async () => {
  service = await startService({ dailyBudgetCents: 50_000 });
});
afterEach(() => service.close());

const rows = async (sql: string) => (await service.admin.query(sql))[0] as Record<string, unknown>[];

describe('asking and deciding', () => {
  it('R3: a small credit is approved by policy and paid', async () => {
    const { status, body } = await service.ask('hana', 1_000);
    expect(status).toBe(201);
    expect(body.credit).toMatchObject({ status: 'approved', requestedBy: 'hana', decidedBy: 'policy:auto-approve' });
    await service.drain();
    expect((await service.get('hana', `/api/credits/${body.credit.id}`)).body.credit.status).toBe('paid');
    expect(service.wallet.payments).toEqual([{ key: body.credit.id, customerId: 'cus_1', amountCents: 1_000 }]);
  });

  it('R3: a larger credit waits for an approver, and one over the maximum is refused', async () => {
    const { body } = await service.ask('hana', 1_001);
    expect(body.credit.status).toBe('pending');
    await service.drain();
    expect(service.wallet.payments).toHaveLength(0);
    expect((await service.post('sara', `/api/credits/${body.credit.id}/approve`)).body.credit).toMatchObject({
      status: 'approved',
      decidedBy: 'sara',
    });
    expect((await service.ask('hana', 20_001)).body.error.code).toBe('amount_too_large');
  });

  it('R1: roles decide what each person can do', async () => {
    const { id } = (await service.ask('hana', 5_000)).body.credit;
    expect((await service.post('dawit', `/api/credits/${id}/approve`)).status).toBe(403);
    expect((await service.ask('omar', 500)).status).toBe(403);
    expect((await service.get('guest', '/api/credits')).status).toBe(403);
    expect((await service.get('guest', '/api/me')).body).toMatchObject({ id: 'guest', roles: [] });
    expect((await service.app.inject('/api/credits')).statusCode).toBe(401);
  });

  it('R2: nobody decides their own request, not even through the database', async () => {
    const { id } = (await service.ask('sara', 5_000)).body.credit;
    expect((await service.post('sara', `/api/credits/${id}/approve`)).body.error.code).toBe('own_request');
    expect((await service.post('sara', `/api/credits/${id}/reject`)).body.error.code).toBe('own_request');
    await expect(service.pool.query("UPDATE credits SET decided_by = 'sara' WHERE id = ?", [id])).rejects.toMatchObject(
      { code: 'ER_CHECK_CONSTRAINT_VIOLATED' },
    );
  });

  it('one of two simultaneous decisions wins, and the budget is taken once', async () => {
    const { id } = (await service.ask('hana', 5_000)).body.credit;
    const results = await Promise.all([
      service.post('sara', `/api/credits/${id}/approve`),
      service.post('omar', `/api/credits/${id}/approve`),
      service.post('omar', `/api/credits/${id}/reject`),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
    const approved = results[2]?.status !== 200;
    expect((await service.credits.budget()).spentCents).toBe(approved ? 5_000 : 0);
  });

  it('a rejected credit is never paid', async () => {
    const { id } = (await service.ask('hana', 5_000)).body.credit;
    expect((await service.post('sara', `/api/credits/${id}/reject`)).body.credit.status).toBe('rejected');
    await service.drain();
    expect(service.wallet.payments).toHaveLength(0);
  });

  it('lists, filters and reports an id that doesn’t exist', async () => {
    await service.ask('hana', 500);
    await service.ask('hana', 5_000);
    expect((await service.get('hana', '/api/credits')).body.credits).toHaveLength(2);
    expect((await service.get('hana', '/api/credits?status=pending')).body.credits).toHaveLength(1);
    expect((await service.get('hana', `/api/credits/${randomUUID()}`)).status).toBe(404);
    expect((await service.post('sara', `/api/credits/${randomUUID()}/approve`)).status).toBe(404);
    expect((await service.get('hana', '/api/budget')).body).toEqual({ limitCents: 50_000, spentCents: 500 });
  });
});

describe('R4: the daily budget holds under concurrency', () => {
  it('40 approvals at once spend exactly what the budget allows', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) ids.push((await service.ask('hana', 2_000)).body.credit.id);
    dbRetries.reset();
    const results = await Promise.all(ids.map((id) => service.post('sara', `/api/credits/${id}/approve`)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(25);
    expect(results.filter((r) => r.body.error?.code === 'budget_spent')).toHaveLength(15);
    expect(await service.credits.budget()).toEqual({ limitCents: 50_000, spentCents: 50_000 });
    // They queue on the budget row. If they deadlock and rely on retries, the lock order is wrong.
    expect((await dbRetries.get()).values).toEqual([]);
    // The refused ones are still waiting, so they can be approved tomorrow.
    expect(await rows("SELECT id FROM credits WHERE status = 'pending'")).toHaveLength(15);
  });
});

describe('R5: a repeated request changes nothing', () => {
  it('20 copies at once create one credit', async () => {
    const results = await Promise.all(Array.from({ length: 20 }, () => service.ask('hana', 800, 'same-key-1')));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(19);
    expect(new Set(results.map((r) => r.body.credit.id)).size).toBe(1);
    expect((await service.credits.budget()).spentCents).toBe(800);
    await service.drain();
    expect(service.wallet.payments).toHaveLength(1);
  });

  it('refuses the key for a different request, and keeps keys apart per person', async () => {
    await service.ask('hana', 800, 'same-key-1');
    expect((await service.ask('hana', 900, 'same-key-1')).body.error.code).toBe('key_reused');
    expect((await service.ask('dawit', 900, 'same-key-1')).status).toBe(201);
  });
});

describe('R8: the audit log', () => {
  it('records each step with who did it and in which request', async () => {
    const { id } = (await service.ask('hana', 5_000)).body.credit;
    await service.post('sara', `/api/credits/${id}/approve`, undefined, { 'x-request-id': 'request-5678' });
    await service.drain();
    const { history } = (await service.get('hana', `/api/credits/${id}`)).body;
    expect(history.map((h: { action: string; actor: string }) => [h.action, h.actor])).toEqual([
      ['requested', 'hana'],
      ['approved', 'sara'],
      ['paid', 'worker'],
    ]);
    expect(await rows("SELECT 1 FROM audit_log WHERE request_id = 'request-5678'")).toHaveLength(1);
  });

  it.each([
    "UPDATE audit_log SET actor = 'someone else'",
    'DELETE FROM audit_log',
    'TRUNCATE audit_log',
    'DELETE FROM credits',
    'ALTER TABLE credits ADD COLUMN x INT',
  ])('the app’s database user can’t run: %s', async (sql) => {
    await expect(service.pool.query(sql)).rejects.toMatchObject({ code: 'ER_TABLEACCESS_DENIED_ERROR' });
  });
});
