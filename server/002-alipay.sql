CREATE TABLE alipay_checks (
  recharge_id TEXT PRIMARY KEY REFERENCES recharges(id),
  app_id TEXT NOT NULL,
  seller_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  started_at INTEGER,
  next_check_at INTEGER NOT NULL,
  lease INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_result TEXT,
  refund_noticed_at INTEGER
) STRICT;
CREATE INDEX alipay_checks_due ON alipay_checks(environment,app_id,next_check_at);

ALTER TABLE payment_receipts ADD COLUMN paid_at INTEGER;
ALTER TABLE payment_receipts ADD COLUMN source TEXT NOT NULL DEFAULT 'test';
ALTER TABLE payment_receipts ADD COLUMN reason TEXT;
