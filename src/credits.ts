import { createHash, randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { errorCode, type Pool, type PoolConnection, withTransaction } from './db.ts';
import { ApiError } from './errors.ts';

export type Status = 'pending' | 'approved' | 'rejected' | 'paid' | 'failed';

export interface Credit {
  id: string;
  customerId: string;
  amountCents: number;
  reason: string;
  status: Status;
  requestedBy: string;
  decidedBy: string | null;
  createdAt: string;
  decidedAt: string | null;
  paidAt: string | null;
}

export interface AuditEntry {
  action: string;
  actor: string;
  at: string;
  detail: unknown;
}

export interface NewCredit {
  customerId: string;
  amountCents: number;
  reason: string;
}

export interface Limits {
  dailyBudgetCents: number;
  autoApproveCents: number;
  maxCreditCents: number;
}

/** Who is acting, and in which request. Goes into every audit row. */
export interface Actor {
  id: string;
  requestId: string;
}

/** Decides small credits. The colon keeps it apart from real user ids. */
export const POLICY = 'policy:auto-approve';

interface CreditRow extends RowDataPacket {
  id: string;
  customer_id: string;
  amount_cents: number;
  reason: string;
  status: Status;
  requested_by: string;
  decided_by: string | null;
  request_hash: string;
  created_at: Date;
  decided_at: Date | null;
  paid_at: Date | null;
}

const toCredit = (row: CreditRow): Credit => ({
  id: row.id,
  customerId: row.customer_id,
  amountCents: row.amount_cents,
  reason: row.reason,
  status: row.status,
  requestedBy: row.requested_by,
  decidedBy: row.decided_by,
  createdAt: row.created_at.toISOString(),
  decidedAt: row.decided_at?.toISOString() ?? null,
  paidAt: row.paid_at?.toISOString() ?? null,
});

const hashRequest = (input: NewCredit) =>
  createHash('sha256')
    .update(JSON.stringify([input.customerId, input.amountCents, input.reason]))
    .digest('hex');

/** R8: called inside the transaction that makes the change, so neither exists without the other. */
export async function audit(
  tx: PoolConnection,
  creditId: string,
  action: string,
  actor: { id: string; requestId?: string },
  detail?: Record<string, unknown>,
): Promise<void> {
  await tx.query('INSERT INTO audit_log (credit_id, action, actor, request_id, detail) VALUES (?, ?, ?, ?, ?)', [
    creditId,
    action,
    actor.id,
    actor.requestId ?? null,
    detail ? JSON.stringify(detail) : null,
  ]);
}

export function createCreditService(pool: Pool, limits: Limits) {
  /**
   * R4: takes the money from today's budget. FOR UPDATE makes simultaneous approvals
   * queue on the day's row, so each one sees what the one before it spent.
   */
  async function spendBudget(tx: PoolConnection, amountCents: number): Promise<void> {
    const [clock] = await tx.query<RowDataPacket[]>("SELECT DATE_FORMAT(UTC_DATE(), '%Y-%m-%d') AS today");
    const today: string = clock[0]?.today;
    // Not INSERT IGNORE: on an existing row that takes a shared lock. Two approvals then both hold one, both want
    // the exclusive lock below, and MySQL kills one as a deadlock. ON DUPLICATE KEY UPDATE locks exclusively at once.
    await tx.query('INSERT INTO budget_days (day, limit_cents) VALUES (?, ?) ON DUPLICATE KEY UPDATE day = day', [
      today,
      limits.dailyBudgetCents,
    ]);
    const [rows] = await tx.query<RowDataPacket[]>(
      'SELECT limit_cents - spent_cents AS remaining FROM budget_days WHERE day = ? FOR UPDATE',
      [today],
    );
    if (Number(rows[0]?.remaining ?? 0) < amountCents) {
      throw new ApiError(409, 'budget_spent', 'Today’s budget doesn’t cover this credit. It resets at 00:00 UTC.');
    }
    await tx.query('UPDATE budget_days SET spent_cents = spent_cents + ? WHERE day = ?', [amountCents, today]);
  }

  /** R6: the approval and the instruction to pay commit together. The worker does the paying. */
  async function approveInside(tx: PoolConnection, id: string, amountCents: number, actor: Actor): Promise<void> {
    await spendBudget(tx, amountCents);
    await tx.query(
      "UPDATE credits SET status = 'approved', decided_by = ?, decided_at = UTC_TIMESTAMP(3) WHERE id = ?",
      [actor.id, id],
    );
    await tx.query('INSERT INTO outbox (credit_id, next_attempt_at) VALUES (?, UTC_TIMESTAMP(3))', [id]);
    await audit(tx, id, 'approved', actor);
  }

  async function lockCredit(tx: PoolConnection, id: string): Promise<CreditRow> {
    const [rows] = await tx.query<CreditRow[]>('SELECT * FROM credits WHERE id = ? FOR UPDATE', [id]);
    if (!rows[0]) throw new ApiError(404, 'not_found', 'There is no credit with this id.');
    return rows[0];
  }

  /** Locks a waiting credit for a decision. Of two approvers clicking at once, the second gets a 409. */
  async function lockForDecision(tx: PoolConnection, id: string, actor: Actor): Promise<CreditRow> {
    const row = await lockCredit(tx, id);
    // R2
    if (row.requested_by === actor.id) {
      throw new ApiError(403, 'own_request', 'You asked for this credit, so someone else has to decide.');
    }
    if (row.status !== 'pending') {
      throw new ApiError(409, 'already_decided', `This credit is already ${row.status}.`);
    }
    return row;
  }

  async function get(id: string): Promise<{ credit: Credit; history: AuditEntry[] }> {
    const [rows] = await pool.query<CreditRow[]>('SELECT * FROM credits WHERE id = ?', [id]);
    if (!rows[0]) throw new ApiError(404, 'not_found', 'There is no credit with this id.');
    const [entries] = await pool.query<RowDataPacket[]>(
      'SELECT action, actor, at, detail FROM audit_log WHERE credit_id = ? ORDER BY id LIMIT 100',
      [id],
    );
    const history = entries.map((e) => ({
      action: e.action,
      actor: e.actor,
      at: e.at.toISOString(),
      detail: e.detail,
    }));
    return { credit: toCredit(rows[0]), history };
  }

  async function request(
    input: NewCredit,
    idempotencyKey: string,
    actor: Actor,
  ): Promise<{ credit: Credit; replayed: boolean }> {
    if (input.amountCents > limits.maxCreditCents) {
      throw new ApiError(422, 'amount_too_large', `One credit can be at most ${limits.maxCreditCents} cents.`);
    }
    const id = randomUUID();
    const hash = hashRequest(input);
    try {
      await withTransaction(pool, async (tx) => {
        await tx.query(
          `INSERT INTO credits (id, customer_id, amount_cents, reason, status, requested_by, idempotency_key, request_hash)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
          [id, input.customerId, input.amountCents, input.reason, actor.id, idempotencyKey, hash],
        );
        await audit(tx, id, 'requested', actor, { amountCents: input.amountCents });
        // R3
        if (input.amountCents <= limits.autoApproveCents) {
          await approveInside(tx, id, input.amountCents, { id: POLICY, requestId: actor.requestId });
        }
      });
      return { credit: (await get(id)).credit, replayed: false };
    } catch (error) {
      if (errorCode(error) !== 'ER_DUP_ENTRY') throw error;
      // R5: the unique key says this request was stored before. Answer with what it created.
      const [rows] = await pool.query<CreditRow[]>(
        'SELECT * FROM credits WHERE requested_by = ? AND idempotency_key = ?',
        [actor.id, idempotencyKey],
      );
      if (!rows[0]) throw error;
      if (rows[0].request_hash !== hash) {
        throw new ApiError(422, 'key_reused', 'This Idempotency-Key was already used for a different request.');
      }
      return { credit: toCredit(rows[0]), replayed: true };
    }
  }

  async function approve(id: string, actor: Actor): Promise<Credit> {
    await withTransaction(pool, async (tx) => {
      const row = await lockForDecision(tx, id, actor);
      await approveInside(tx, id, row.amount_cents, actor);
    });
    return (await get(id)).credit;
  }

  async function reject(id: string, actor: Actor): Promise<Credit> {
    await withTransaction(pool, async (tx) => {
      await lockForDecision(tx, id, actor);
      await tx.query(
        "UPDATE credits SET status = 'rejected', decided_by = ?, decided_at = UTC_TIMESTAMP(3) WHERE id = ?",
        [actor.id, id],
      );
      await audit(tx, id, 'rejected', actor);
    });
    return (await get(id)).credit;
  }

  /** R7: gives a failed payment a new set of attempts. The budget is still reserved, so it isn't taken again. */
  async function retry(id: string, actor: Actor): Promise<Credit> {
    await withTransaction(pool, async (tx) => {
      const row = await lockCredit(tx, id);
      if (row.status !== 'failed') throw new ApiError(409, 'not_failed', `This credit is ${row.status}, not failed.`);
      await tx.query("UPDATE credits SET status = 'approved' WHERE id = ?", [id]);
      await tx.query('UPDATE outbox SET attempts = 0, next_attempt_at = UTC_TIMESTAMP(3) WHERE credit_id = ?', [id]);
      await audit(tx, id, 'retried', actor);
    });
    return (await get(id)).credit;
  }

  async function list(filter: { status?: Status | undefined; limit: number }): Promise<Credit[]> {
    const where = filter.status ? 'WHERE status = ?' : '';
    const [rows] = await pool.query<CreditRow[]>(
      `SELECT * FROM credits ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      filter.status ? [filter.status, filter.limit] : [filter.limit],
    );
    return rows.map(toCredit);
  }

  async function budget(): Promise<{ limitCents: number; spentCents: number }> {
    const [rows] = await pool.query<RowDataPacket[]>(
      'SELECT limit_cents, spent_cents FROM budget_days WHERE day = UTC_DATE()',
    );
    return {
      limitCents: rows[0]?.limit_cents ?? limits.dailyBudgetCents,
      spentCents: rows[0]?.spent_cents ?? 0,
    };
  }

  return { limits, request, approve, reject, retry, get, list, budget };
}

export type CreditService = ReturnType<typeof createCreditService>;
