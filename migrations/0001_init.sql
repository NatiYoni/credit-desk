-- One row per UTC day. The row is what concurrent approvals lock (R4).
CREATE TABLE IF NOT EXISTS budget_days (
  day          DATE         NOT NULL PRIMARY KEY,
  limit_cents  INT UNSIGNED NOT NULL,
  spent_cents  INT UNSIGNED NOT NULL DEFAULT 0,
  CONSTRAINT budget_not_exceeded CHECK (spent_cents <= limit_cents)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS credits (
  id               CHAR(36)     NOT NULL PRIMARY KEY,
  customer_id      VARCHAR(64)  NOT NULL,
  amount_cents     INT UNSIGNED NOT NULL,
  reason           VARCHAR(500) NOT NULL,
  status           ENUM('pending', 'approved', 'rejected', 'paid', 'failed') NOT NULL,
  requested_by     VARCHAR(128) NOT NULL,
  decided_by       VARCHAR(128) NULL,
  idempotency_key  VARCHAR(100) NOT NULL,
  request_hash     CHAR(64)     NOT NULL,
  created_at       DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  decided_at       DATETIME(3)  NULL,
  paid_at          DATETIME(3)  NULL,
  -- R5: the same request can't be stored twice, whichever replica receives it.
  UNIQUE KEY credits_idempotency (requested_by, idempotency_key),
  KEY credits_recent (created_at, id),
  KEY credits_by_status (status, created_at, id),
  CONSTRAINT credits_amount_positive CHECK (amount_cents > 0),
  -- R2, as a last line of defence behind the check in the code.
  CONSTRAINT credits_not_self_decided CHECK (decided_by IS NULL OR decided_by <> requested_by)
) ENGINE=InnoDB;

-- Credits that still have to reach the wallet (R6). next_attempt_at is also the
-- lease: claiming a row moves it into the future, and NULL means finished.
CREATE TABLE IF NOT EXISTS outbox (
  credit_id        CHAR(36)     NOT NULL PRIMARY KEY,
  attempts         INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at  DATETIME(3)  NULL,
  last_error       VARCHAR(500) NULL,
  created_at       DATETIME(3)  NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY outbox_due (next_attempt_at),
  CONSTRAINT outbox_credit FOREIGN KEY (credit_id) REFERENCES credits (id)
) ENGINE=InnoDB;

-- The app's database user may only add and read rows here (R8).
CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  credit_id   CHAR(36)        NOT NULL,
  action      VARCHAR(32)     NOT NULL,
  actor       VARCHAR(128)    NOT NULL,
  request_id  VARCHAR(64)     NULL,
  detail      JSON            NULL,
  at          DATETIME(3)     NOT NULL DEFAULT (UTC_TIMESTAMP(3)),
  KEY audit_by_credit (credit_id, id)
) ENGINE=InnoDB;
