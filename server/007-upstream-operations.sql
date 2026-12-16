CREATE TABLE product_fulfillment (
  product_id TEXT PRIMARY KEY REFERENCES products(id),
  mode TEXT NOT NULL CHECK (mode IN ('local','upstream'))
) STRICT;
INSERT INTO product_fulfillment(product_id,mode)
SELECT product_id,'upstream' FROM upstream_products;

ALTER TABLE pickup_codes ADD COLUMN secret_version TEXT NOT NULL DEFAULT 'v1';
ALTER TABLE upstream_purchase_jobs ADD COLUMN resolution TEXT NOT NULL DEFAULT 'automatic'
  CHECK (resolution IN ('automatic','manual'));
