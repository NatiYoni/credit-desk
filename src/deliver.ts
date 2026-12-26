import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { audit } from './credits.ts';
import { type Pool, type PoolConnection, withTransaction } from './db.ts';
import type { Logger } from './log.ts';
import { budgetUsed, creditsFailed, outboxOldest, outboxWaiting, walletCalls } from './metrics.ts';
import type { PayResult, Wallet } from './wallet.ts';

export interface DeliveryOptions {
  batch: number;
  maxAttempts: number;
  backoffMs: number;
  leaseMs: number;
}

interface Job extends RowDataPacket {
  credit_id: string;
  customer_id: string;
  amount_cents: number;
  /** Includes this attempt. */
  attempts: number;
}

const WORKER = { id: 'worker' };

/** Doubles each time up to ten minutes, with half of it random so that a backlog doesn't return all at once. */
export function backoff(attempt: number, baseMs: number, random = Math.random()): number {
  const ceiling = Math.min(baseMs * 2 ** (attempt - 1), 600_000);
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

export function createDeliverer(pool: Pool, wallet: Wallet, options: DeliveryOptions, log: Logger) {
  /**
   * Takes rows that are due and moves their next attempt past the lease. SKIP LOCKED lets several
   * workers claim at once without waiting for each other. If this worker dies, the lease runs out
   * and another worker picks the row up.
   */
  function claim(): Promise<Job[]> {
    return withTransaction(pool, async (tx) => {
      const [jobs] = await tx.query<Job[]>(
        `SELECT o.credit_id, o.attempts + 1 AS attempts, c.customer_id, c.amount_cents
           FROM outbox o JOIN credits c ON c.id = o.credit_id
          WHERE o.next_attempt_at <= UTC_TIMESTAMP(3)
          ORDER BY o.next_attempt_at LIMIT ? FOR UPDATE OF o SKIP LOCKED`,
        [options.batch],
      );
      if (jobs.length > 0) {
        await tx.query(
          `UPDATE outbox SET attempts = attempts + 1, next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND
            WHERE credit_id IN (?)`,
          [options.leaseMs * 1000, jobs.map((job) => job.credit_id)],
        );
      }
      return jobs;
    });
  }

  /**
   * Changes the row only if this worker still holds it. A worker that was paused past its lease finds a
   * higher attempt count, because someone else claimed the row, and leaves the result to them.
   */
  async function ifStillMine(tx: PoolConnection, job: Job, set: string, values: unknown[]): Promise<boolean> {
    const [result] = await tx.query<ResultSetHeader>(
      `UPDATE outbox SET ${set} WHERE credit_id = ? AND attempts = ? AND next_attempt_at IS NOT NULL`,
      [...values, job.credit_id, job.attempts],
    );
    return result.affectedRows === 1;
  }

  async function record(job: Job, result: PayResult): Promise<void> {
    await withTransaction(pool, async (tx) => {
      if (result.kind === 'paid') {
        if (!(await ifStillMine(tx, job, 'next_attempt_at = NULL, last_error = NULL', []))) return;
        await tx.query("UPDATE credits SET status = 'paid', paid_at = UTC_TIMESTAMP(3) WHERE id = ?", [job.credit_id]);
        await audit(tx, job.credit_id, 'paid', WORKER, { attempts: job.attempts });
        return;
      }
      // R7
      if (result.kind === 'refused' || job.attempts >= options.maxAttempts) {
        if (!(await ifStillMine(tx, job, 'next_attempt_at = NULL, last_error = ?', [result.error]))) return;
        await tx.query("UPDATE credits SET status = 'failed' WHERE id = ?", [job.credit_id]);
        await audit(tx, job.credit_id, 'failed', WORKER, { attempts: job.attempts, error: result.error });
        return;
      }
      await ifStillMine(tx, job, 'next_attempt_at = UTC_TIMESTAMP(3) + INTERVAL ? MICROSECOND, last_error = ?', [
        backoff(job.attempts, options.backoffMs) * 1000,
        result.error,
      ]);
    });
  }

  async function deliver(job: Job): Promise<void> {
    // R6: the wallet is called between transactions, never inside one. A slow wallet must not hold row locks.
    const result = await wallet({
      creditId: job.credit_id,
      customerId: job.customer_id,
      amountCents: job.amount_cents,
    });
    walletCalls.inc({ result: result.kind });
    await record(job, result);
    log.info({ credit: job.credit_id, attempt: job.attempts, result: result.kind }, 'delivery');
  }

  /** Handles one batch and returns its size. A result that can't be stored is retried once the lease runs out. */
  async function runOnce(): Promise<number> {
    const jobs = await claim();
    const results = await Promise.allSettled(jobs.map(deliver));
    for (const result of results) {
      if (result.status === 'rejected') log.error({ err: result.reason }, 'delivery result not stored');
    }
    return jobs.length;
  }

  async function measure(): Promise<void> {
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT (SELECT COUNT(*) FROM outbox WHERE next_attempt_at IS NOT NULL) AS waiting,
              (SELECT COALESCE(TIMESTAMPDIFF(SECOND, MIN(created_at), UTC_TIMESTAMP(3)), 0)
                 FROM outbox WHERE next_attempt_at IS NOT NULL) AS oldest,
              (SELECT COUNT(*) FROM credits WHERE status = 'failed') AS failed,
              (SELECT COALESCE(MAX(spent_cents / limit_cents), 0) FROM budget_days WHERE day = UTC_DATE()) AS budget`,
    );
    outboxWaiting.set(Number(rows[0]?.waiting));
    outboxOldest.set(Number(rows[0]?.oldest));
    creditsFailed.set(Number(rows[0]?.failed));
    budgetUsed.set(Number(rows[0]?.budget));
  }

  return { runOnce, measure };
}
