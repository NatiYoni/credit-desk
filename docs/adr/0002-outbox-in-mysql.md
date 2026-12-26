# ADR-0002: Pay through an outbox in MySQL

**Status:** Accepted · **Date:** 2026-12-26

## Context

Approving a credit has two effects: a change in our database and a call to the wallet. The process can die between them.
Calling first can pay a credit that we have no record of. Saving first can record a payment that never happened. The
prototype had the second problem, and it also ignored errors from the wallet.

## Decision

- The approval, the budget and a row in `outbox` are written in one transaction.
- A worker claims rows that are due with `SELECT ... FOR UPDATE SKIP LOCKED` and moves `next_attempt_at` 30 seconds ahead.
  That is the lease. If the worker dies, the row becomes due again.
- The wallet is called **outside** any transaction, with the credit's id as the idempotency key on every attempt.
- The result is saved only if `attempts` is still the number this worker claimed with. A worker that was paused past its
  lease finds a higher number and leaves the row alone.
- The lease has to be more than twice the wallet timeout. The configuration refuses anything else.

## Alternatives considered

- **SQS or Kafka.** The message and the database row would again be two writes that can disagree, so an outbox would still
  be needed to feed the queue. At this volume, the table is enough.
- **Calling the wallet inside the transaction.** A slow wallet would hold the budget row and block every approval.

## Consequences

- Delivery is at least once. The wallet has to honour the key.
- After a crash, a credit waits up to 30 seconds for its next attempt.
- The outbox adds load to MySQL. Finished rows have `next_attempt_at` set to NULL, so the claim never reads them.
