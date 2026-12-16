CREATE TABLE upstream_products (
  product_id TEXT PRIMARY KEY REFERENCES products(id),
  upstream_product_id TEXT NOT NULL
) STRICT;

CREATE TABLE pickup_codes (
  code_hash TEXT PRIMARY KEY,
  order_id TEXT NOT NULL UNIQUE REFERENCES orders(id),
  upstream_product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  redeemed_at INTEGER
) STRICT;

CREATE TABLE upstream_purchase_jobs (
  order_id TEXT PRIMARY KEY REFERENCES orders(id),
  state TEXT NOT NULL CHECK (state IN ('queued','processing','succeeded','failed','review')),
  run_after INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  completed_at INTEGER,
  error_code TEXT,
  response_json TEXT CHECK (response_json IS NULL OR json_valid(response_json))
) STRICT;
CREATE INDEX upstream_jobs_ready ON upstream_purchase_jobs(state,run_after,order_id);
