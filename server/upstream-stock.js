'use strict';
const {now,requireThat}=require('./database');
const {text,integer}=require('./rules');

function upstreamStock(db,catalog,inventory) {
  const pending=`SELECT COALESCE(sum(c.quantity),0) FROM pickup_codes c
    LEFT JOIN upstream_purchase_jobs j ON j.order_id=c.order_id
    LEFT JOIN order_refunds r ON r.order_id=c.order_id
    WHERE c.upstream_product_id=v.upstream_product_id AND r.order_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=c.order_id)
      AND (j.state IS NULL OR j.state<>'succeeded')`;
  function stock(onlyId) {
    return db.all(`SELECT v.upstream_product_id AS upstreamProductId,s.available,s.paused,s.follow_supplier AS automatic,
      COALESCE(s.revision,0) AS revision,s.updated_at AS updatedAt,count(*) AS variants,(${pending}) AS pending
      FROM upstream_variants v LEFT JOIN upstream_stock s ON s.upstream_product_id=v.upstream_product_id
      ${onlyId?'WHERE v.upstream_product_id=?':''}
      GROUP BY v.upstream_product_id ORDER BY v.upstream_product_id`,...(onlyId?[onlyId]:[])).map(({automatic,...row})=>{
        const manualAvailable=automatic?null:row.available;
        const quote=inventory?.enabled?inventory.quote(row.upstreamProductId,manualAvailable,row.paused):
          {stockStatus:'manual',supplierAvailable:null,checkedAt:null};
        return {...row,manualAvailable,...quote,paused:!!row.paused};
      });
  }

  function setStock(actor,input) {
    requireThat(['owner','operations'].includes(actor?.role),403,'当前账户无库存管理权限。');
    const id=text(input.upstreamProductId,'上游商品 ID',100);
    const automatic=input.followSupplier===true;
    requireThat(!automatic || inventory?.enabled && input.available===undefined,400,'请先启用上游库存同步。');
    const available=automatic?0:integer(input.available,0,Number.MAX_SAFE_INTEGER,'本店剩余可售量');
    const revision=integer(input.revision,0,Number.MAX_SAFE_INTEGER,'库存版本');
    return db.transaction(()=>{
      const previous=db.get(`SELECT s.available,s.paused,s.follow_supplier,COALESCE(s.revision,0) AS revision,(${pending}) AS pending
        FROM upstream_variants v LEFT JOIN upstream_stock s ON s.upstream_product_id=v.upstream_product_id
        WHERE v.upstream_product_id=? LIMIT 1`,id);
      requireThat(previous,409,'商品绑定已经改变，请刷新上游库存。','stock_changed');
      requireThat(!automatic || !previous.paused,409,'请先核对库存并填写正数恢复销售。','stock_paused');
      requireThat(previous.revision===revision && (input.expectedPending===undefined || previous.pending===input.expectedPending),
        409,'可售库存或待提数量已经变化，请刷新后重新核对。','stock_changed');
      requireThat(available<=Number.MAX_SAFE_INTEGER-previous.pending,400,'库存数量过大。');
      const updatedAt=now(),paused=!automatic && available===0;
      db.run(`INSERT INTO upstream_stock(upstream_product_id,available,revision,updated_at,paused,follow_supplier) VALUES(?,?,1,?,?,?)
        ON CONFLICT(upstream_product_id) DO UPDATE SET available=excluded.available,
        revision=revision+1,updated_at=excluded.updated_at,paused=excluded.paused,follow_supplier=excluded.follow_supplier`,
        id,available,updatedAt,Number(paused),Number(automatic));
      catalog.audit(actor,'upstream.stock',id,{before:previous.follow_supplier?null:previous.available,
        after:automatic?null:available,revision:revision+1,previouslyPaused:!!previous.paused,paused,followSupplier:automatic});
      return stock(id)[0];
    });
  }
  return {stock,setStock};
}

// Both operations run inside the order transaction. Never count a redemption twice.
function reserveUpstreamStock(db,id,quantity,inventory) {
  const local=db.get('SELECT available,paused,follow_supplier FROM upstream_stock WHERE upstream_product_id=?',id);
  if (inventory?.enabled) {
    const quote=inventory.quote(id,local?.follow_supplier?null:local?.available ?? null,local?.paused);
    requireThat(quote.stockStatus==='ready',409,'上游库存暂时无法确认，请稍后刷新。','stock');
    requireThat(quote.available>=quantity,409,'本规格可售库存不足，请调整数量。','stock');
    if (local?.follow_supplier) return false;
  }
  if (!local) return false;
  const row=db.run(`UPDATE upstream_stock SET available=available-?,revision=revision+1,updated_at=?
    WHERE upstream_product_id=? AND paused=0 AND available>=?`,quantity,now(),id,quantity);
  requireThat(row.changes===1,409,'本规格可售库存不足，请调整数量。','stock');
  return true;
}

function returnUpstreamStock(db,number) {
  const row=db.get('SELECT upstream_product_id,quantity FROM pickup_codes WHERE order_id=? AND stock_reserved=1',number);
  if (!row) return;
  // Release the order's hold, but only a positive manual stock count can resume sales.
  const restored=db.run(`UPDATE upstream_stock SET available=CASE WHEN paused=1 OR follow_supplier=1 THEN 0 ELSE available+? END,
    revision=revision+1,updated_at=?
    WHERE upstream_product_id=? AND available<=?`,row.quantity,now(),row.upstream_product_id,Number.MAX_SAFE_INTEGER-row.quantity);
  requireThat(restored.changes===1,409,'原库存记录异常，请核实后重试退额。');
}

module.exports={upstreamStock,reserveUpstreamStock,returnUpstreamStock};
