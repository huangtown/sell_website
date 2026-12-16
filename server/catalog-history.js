'use strict';

// Older catalog edits could remove a SKU while leaving its delivery rule behind.
// Keep the old SKU ID so staff can reach the inventory again.
function recoverRetiredSkus(db) {
  const missing=db.all(`SELECT r.product_id,r.sku_id FROM delivery_rules r
    JOIN products p ON p.id=r.product_id
    WHERE NOT EXISTS (
      SELECT 1 FROM json_each(p.data,'$.variants') v WHERE json_extract(v.value,'$.id')=r.sku_id
    ) ORDER BY r.product_id,r.sku_id`);
  const products=new Map();
  for (const row of missing) {
    if (!products.has(row.product_id)) {
      products.set(row.product_id,JSON.parse(db.get('SELECT data FROM products WHERE id=?',row.product_id).data));
    }
    const product=products.get(row.product_id);
    const previous=db.get(`SELECT json_extract(snapshot,'$.variantName') AS name FROM orders
      WHERE product_id=? AND json_extract(snapshot,'$.sku')=?
      ORDER BY created_at DESC,id DESC LIMIT 1`,row.product_id,row.sku_id);
    product.variants.push({id:row.sku_id,name:previous?.name || '历史规格 '+row.sku_id.slice(-8),
      priceCents:null,enabled:false});
  }
  for (const [id,product] of products) db.run('UPDATE products SET data=?,revision=revision+1 WHERE id=?',JSON.stringify(product),id);
}

module.exports={recoverRetiredSkus};
