-- One supplier, one unique purchase reference and one claimant per voucher.
CREATE TABLE upstream_delivery_keys (
  kind TEXT NOT NULL CHECK (kind IN ('purchase','code')),
  fingerprint TEXT NOT NULL,
  order_id TEXT NOT NULL REFERENCES orders(id),
  PRIMARY KEY(kind,fingerprint)
) STRICT;
ALTER TABLE upstream_purchase_jobs ADD COLUMN evidence TEXT CHECK (evidence IS NULL OR json_valid(evidence));
CREATE INDEX statement_refund_origin ON channel_statement_rows(related_provider_ref,batch_id) WHERE transaction_type='refund';
CREATE TABLE delivery_worker (
  id INTEGER PRIMARY KEY CHECK(id=1),
  updated_at INTEGER NOT NULL,
  mode TEXT NOT NULL,
  configured INTEGER NOT NULL,
  config_hash TEXT NOT NULL,
  backup_status TEXT
) STRICT;
