'use strict';
const {now,encode,decode}=require('./database');

const maxSilenceMs=45000;
const maxQueueMs=120000;

function deliveryHealth(db,{mode,ready,configHash,account}) {
  // Only the storefront publishes the intended configuration. A stray worker
  // can update its heartbeat but cannot authorize its own configuration.
  const expected=encode({mode,configHash});
  function publishConfig() {
    db.run(`INSERT INTO store_options(key,data) VALUES('purchase_config',?)
      ON CONFLICT(key) DO UPDATE SET data=excluded.data WHERE data<>excluded.data`,expected);
  }
  function agreesWithStore() {
    return db.get("SELECT data FROM store_options WHERE key='purchase_config'")?.data===expected;
  }
  function heartbeat(backup=null,online=true) {
    db.run(`INSERT INTO delivery_worker(id,updated_at,mode,configured,config_hash,backup_status)
      VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,
      mode=excluded.mode,configured=excluded.configured,config_hash=excluded.config_hash,
      backup_status=excluded.backup_status`,online?now():0,mode,Number(ready()),configHash,encode(backup));
  }
  function workerState(row) {
    if (!row || row.updated_at<now()-maxSilenceMs) return 'offline';
    if (!row.configured || !ready()) return 'unconfigured';
    if (row.mode!==mode || row.config_hash!==configHash || !agreesWithStore()) return 'mismatch';
    return 'ready';
  }
  function accepting() {
    return workerState(db.get('SELECT * FROM delivery_worker WHERE id=1'))==='ready';
  }
  function report() {
    const worker=db.get('SELECT * FROM delivery_worker WHERE id=1');
    const state=workerState(worker);
    const pending=db.get(`SELECT count(*) AS outstanding,
      count(*) FILTER(WHERE j.state='review') AS review,
      count(*) FILTER(WHERE j.state='queued' AND c.purchase_account IS NOT ?) AS blocked,
      min(CASE WHEN j.state='queued' THEN j.run_after WHEN j.state='processing' THEN j.started_at END) AS oldest
      FROM pickup_codes c LEFT JOIN upstream_purchase_jobs j ON j.order_id=c.order_id
      WHERE (j.state IS NULL OR j.state<>'succeeded') AND NOT EXISTS
        (SELECT 1 FROM order_refunds r WHERE r.order_id=c.order_id)
        AND NOT EXISTS (SELECT 1 FROM pickup_revocations v WHERE v.order_id=c.order_id)`,account);
    const active=pending.outstanding>0 || !!db.get(`SELECT 1 FROM product_fulfillment f JOIN products p
      ON p.id=f.product_id WHERE p.listed=1 AND f.mode='upstream' LIMIT 1`);
    const local=db.get(`SELECT min(run_after) AS oldest FROM delivery_jobs
      WHERE state='queued' AND json_extract(reserved,'$.provider') IS NULL`);
    const overdue=[pending.oldest,local.oldest].some(n=>n!==null && n<now()-maxQueueMs);
    const backup=worker?.backup_status?decode(worker.backup_status):null;
    const degraded=active && state!=='ready' || state==='offline' && local.oldest!==null ||
      pending.blocked>0 || overdue || backup?.state==='failed';
    return {status:degraded?'degraded':'ok',state,active,lastSeen:worker?.updated_at || null,
      review:pending.review,accountBlocked:pending.blocked,overdue,backup};
  }
  return {heartbeat,report,accepting,publishConfig,agreesWithStore};
}

module.exports={deliveryHealth};
