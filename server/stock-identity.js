'use strict';
const {createHash}=require('node:crypto');
const {FoldDeliveryFormat}=require('../delivery-format');

function unitKey(value) {
  const normalized=FoldDeliveryFormat.stockValue(value);
  return normalized?createHash('sha256').update(normalized).digest('hex'):null;
}
function archivedIdentity(row) {
  // The reservation snapshot has the headers in effect when the stock left inventory.
  if (!row.reserved) return null;
  const {columns}=JSON.parse(row.reserved);
  const selected=FoldDeliveryFormat.suggestedStockColumn(columns);
  return selected?unitKey(JSON.parse(row.payload)[columns.indexOf(selected)]):null;
}
const historySql=`SELECT s.product_id,s.id,s.payload,s.unit_key,j.reserved
  FROM stock s LEFT JOIN delivery_jobs j ON j.order_id=s.order_id
  WHERE s.state IN ('reserved','issued')`;

function usedUnitKeys(db,productId) {
  const keys=new Set();
  for (const row of db.all(historySql+' AND s.product_id=?',productId)) {
    const key=row.unit_key ?? archivedIdentity(row);
    if (key) keys.add(key);
    // When a pre-migration snapshot has no recognizable identifier, prevent
    // republishing values from it until the merchant can distinguish the stock.
    else for (const value of JSON.parse(row.payload)) {
      const candidate=unitKey(value);
      if (candidate) keys.add(candidate);
    }
  }
  return keys;
}

function migrateStockIdentity(db) {
  const products=new Map();
  const used=productId=>{
    if (!products.has(productId)) products.set(productId,new Set());
    return products.get(productId);
  };
  for (const row of db.all(historySql)) {
    const key=archivedIdentity(row);
    if (key) {
      used(row.product_id).add(key);
      db.run('UPDATE stock SET unit_key=? WHERE id=?',key,row.id);
    } else for (const value of JSON.parse(row.payload)) {
      const candidate=unitKey(value);
      if (candidate) used(row.product_id).add(candidate);
    }
  }
  for (const rule of db.all("SELECT product_id,sku_id,columns FROM delivery_rules WHERE mode='stock' ORDER BY product_id,sku_id")) {
    const columns=JSON.parse(rule.columns);
    const selected=FoldDeliveryFormat.suggestedStockColumn(columns);
    if (!selected) continue;
    db.run('UPDATE delivery_rules SET stock_key_column=? WHERE product_id=? AND sku_id=?',selected,rule.product_id,rule.sku_id);
    const occupied=used(rule.product_id), index=columns.indexOf(selected);
    for (const row of db.all("SELECT id,payload FROM stock WHERE product_id=? AND sku_id=? AND state='available' ORDER BY position,id",rule.product_id,rule.sku_id)) {
      const key=unitKey(JSON.parse(row.payload)[index]);
      if (key && !occupied.has(key)) {
        db.run('UPDATE stock SET unit_key=? WHERE id=?',key,row.id);
        occupied.add(key);
      }
    }
  }
}

module.exports={unitKey,usedUnitKeys,migrateStockIdentity};
