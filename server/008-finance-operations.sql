CREATE TABLE wallet_adjustments (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  request_hash TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  operation TEXT NOT NULL CHECK (operation IN ('add','overwrite','subtract')),
  requested_cents INTEGER NOT NULL CHECK (requested_cents >= 0),
  delta_cents INTEGER NOT NULL,
  balance_before INTEGER NOT NULL CHECK (balance_before >= 0),
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  note TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX wallet_adjustments_user ON wallet_adjustments(user_id,created_at DESC);
CREATE INDEX wallet_adjustments_actor ON wallet_adjustments(actor_id,created_at DESC);

CREATE TABLE channel_statement_batches (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('alipay','wechat')),
  file_name TEXT NOT NULL,
  file_hash TEXT NOT NULL,
  period_start INTEGER NOT NULL,
  period_end INTEGER NOT NULL,
  imported_by TEXT NOT NULL REFERENCES users(id),
  imported_at INTEGER NOT NULL,
  row_count INTEGER NOT NULL CHECK (row_count >= 0),
  state TEXT NOT NULL CHECK (state IN ('open','closed')),
  closed_by TEXT REFERENCES users(id),
  closed_at INTEGER,
  UNIQUE(channel,file_hash)
) STRICT;
CREATE INDEX statement_batches_period ON channel_statement_batches(channel,period_start,period_end);

CREATE TABLE channel_statement_rows (
  id INTEGER PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES channel_statement_batches(id),
  line_number INTEGER NOT NULL,
  transaction_type TEXT NOT NULL CHECK (transaction_type IN ('payment','refund','system_missing')),
  provider_ref TEXT NOT NULL,
  recharge_number TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  settlement_cents INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  is_duplicate INTEGER NOT NULL DEFAULT 0 CHECK (is_duplicate IN (0,1)),
  state TEXT NOT NULL CHECK (state IN ('matched','awaiting_credit','missing_recharge','amount_mismatch',
    'trade_mismatch','late_payment','receipt_review','refund_review','duplicate_statement','missing_from_statement','resolved')),
  recharge_id TEXT REFERENCES recharges(id),
  linked_adjustment_id TEXT UNIQUE REFERENCES wallet_adjustments(id),
  resolution_note TEXT,
  resolved_by TEXT REFERENCES users(id),
  resolved_at INTEGER,
  UNIQUE(batch_id,line_number)
) STRICT;
CREATE INDEX statement_rows_batch ON channel_statement_rows(batch_id,line_number);
CREATE INDEX statement_rows_reference ON channel_statement_rows(provider_ref);
