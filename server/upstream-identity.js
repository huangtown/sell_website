'use strict';
const {createHash}=require('node:crypto');

function purchaseReference(value) {
  if (Number.isSafeInteger(value)) return value;
  if (typeof value!=='string' || value.length>120) return null;
  const ref=value.trim();
  return ref && ref!=='[已遮盖]' && !/[\u0000-\u001f\u007f]/.test(ref)?ref:null;
}

function supplierReference(result) {
  return purchaseReference(result?.order?.orderCode) ?? purchaseReference(result?.purchase_id) ??
    purchaseReference(result?.order_id);
}

function keys(result,reference,alias) {
  const rows=[];
  function add(kind,value) {
    if (typeof value!=='string' && !Number.isSafeInteger(value)) return;
    const normalized=String(value).normalize('NFC').trim();
    if (normalized) rows.push([kind,createHash('sha256').update(normalized).digest('hex')]);
  }
  const primary=reference ?? supplierReference(result);
  add('purchase',primary);
  // When a receipt includes both formats, reserve its former ID too.
  if (alias!=null && String(alias).normalize('NFC').trim()!==String(primary).normalize('NFC').trim()) {
    add('purchase',alias);
  }
  if (Array.isArray(result?.items)) for (const item of result.items) add('code',item?.code);
  return rows;
}

// Called inside the same transaction as delivery. A conflict must roll back all keys.
function claimDelivery(db,number,result,reference,alias) {
  for (const [kind,fingerprint] of keys(result,reference,alias)) {
    const inserted=db.run(`INSERT INTO upstream_delivery_keys(kind,fingerprint,order_id)
      VALUES(?,?,?) ON CONFLICT(kind,fingerprint) DO NOTHING`,kind,fingerprint,number);
    if (!inserted.changes) return kind;
  }
  return null;
}

function indexPastDeliveries(db) {
  // Preserve every historical delivery, including any pre-existing duplicate.
  const orders=db.all("SELECT order_id FROM upstream_purchase_jobs WHERE state='succeeded' ORDER BY completed_at,order_id");
  for (const {order_id:number} of orders) {
    const row=db.get('SELECT response_json FROM upstream_purchase_jobs WHERE order_id=?',number);
    for (const [kind,fingerprint] of keys(JSON.parse(row.response_json))) {
      const inserted=db.run(`INSERT INTO upstream_delivery_keys(kind,fingerprint,order_id)
        VALUES(?,?,?) ON CONFLICT(kind,fingerprint) DO NOTHING`,kind,fingerprint,number);
      if (!inserted.changes) {
        const prior=db.get('SELECT order_id FROM upstream_delivery_keys WHERE kind=? AND fingerprint=?',kind,fingerprint);
        db.run(`INSERT INTO audit_log(action,subject,created_at,details) VALUES('upstream.legacy_duplicate',?,?,?)`,
          number,Date.now(),JSON.stringify({kind,firstOrder:prior.order_id}));
      }
    }
  }
}

module.exports={claimDelivery,indexPastDeliveries,purchaseReference,supplierReference};
