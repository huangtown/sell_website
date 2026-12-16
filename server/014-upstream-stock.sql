-- One shared selling limit per upstream item across all linked products and variants.
-- A missing row means the merchant has not supplied a count.
CREATE TABLE upstream_stock (
  upstream_product_id TEXT PRIMARY KEY,
  available INTEGER NOT NULL CHECK (available >= 0),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX upstream_stock_links ON upstream_variants(upstream_product_id);
CREATE INDEX pickup_by_supplier ON pickup_codes(upstream_product_id,order_id);
ALTER TABLE pickup_codes ADD COLUMN stock_reserved INTEGER NOT NULL DEFAULT 0 CHECK (stock_reserved IN (0,1));
