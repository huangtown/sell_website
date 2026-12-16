CREATE TABLE checkout_attempts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  product_id TEXT NOT NULL REFERENCES products(id),
  created_at INTEGER NOT NULL,
  seen_at INTEGER
) STRICT;
CREATE UNIQUE INDEX active_checkout_attempt ON checkout_attempts(user_id,product_id) WHERE seen_at IS NULL;

ALTER TABLE delivery_rules ADD COLUMN stock_key_column TEXT;
ALTER TABLE stock ADD COLUMN unit_key TEXT;
CREATE INDEX stock_unit_history ON stock(product_id,unit_key,state);
CREATE UNIQUE INDEX stock_available_unit ON stock(product_id,unit_key) WHERE state='available' AND unit_key IS NOT NULL;
