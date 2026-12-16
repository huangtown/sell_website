CREATE TABLE upstream_variants (
  product_id TEXT NOT NULL REFERENCES product_fulfillment(product_id) ON DELETE CASCADE,
  sku_id TEXT NOT NULL,
  upstream_product_id TEXT NOT NULL CHECK (length(trim(upstream_product_id)) BETWEEN 1 AND 100),
  PRIMARY KEY(product_id,sku_id)
) STRICT;

-- Keep the original binding for every existing SKU. New SKUs must be mapped
-- explicitly, even if all earlier SKUs pointed to the same supplier product.
INSERT INTO upstream_variants(product_id,sku_id,upstream_product_id)
SELECT p.id,json_extract(v.value,'$.id'),u.upstream_product_id
FROM products p JOIN upstream_products u ON u.product_id=p.id
JOIN product_fulfillment f ON f.product_id=p.id AND f.mode='upstream'
JOIN json_each(p.data,'$.variants') v
WHERE length(trim(u.upstream_product_id)) BETWEEN 1 AND 100;
