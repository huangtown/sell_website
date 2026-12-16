'use strict';
const {fetchProducts}=require('./supplier-products');

const cacheMs=30000;
const failureMs=5000;

// The cache belongs to one API instance and one supplier credential. Only
// non-sensitive inventory counts are cached. No network I/O inside SQLite.
function supplierInventory(db,{enabled=false,apiKey,settings,fetchImpl,clock=Date.now}={}) {
  let snapshot=null,inFlight=null,previousConfig;
  const defaultConfig={revision:0,enabled,apiKey:typeof apiKey==='string'?apiKey.trim():''};

  function config() {
    const current=settings?settings():defaultConfig;
    if (previousConfig!==current) {
      previousConfig=current;
      snapshot=null;
      inFlight=null;
    }
    return current;
  }

  function status() {
    const {enabled,apiKey,keySource}=config();
    if (!enabled) return {enabled:false,state:'off',checkedAt:null};
    if (!apiKey) return {enabled:true,state:keySource==='unavailable'?'key_unavailable':'missing_key',checkedAt:null};
    if (!snapshot) return {enabled:true,state:'idle',checkedAt:null};
    const age=clock()-snapshot.checkedAt;
    return {enabled:true,checkedAt:snapshot.checkedAt,
      state:!snapshot.counts?'failed':age<0 || age>=cacheMs?'stale':'ready'};
  }

  async function refresh({productId,force=false,allowUnmapped=false}={}) {
    const {enabled,apiKey}=config();
    if (!enabled || !apiKey) return;
    const mapped=productId===undefined ? db.get('SELECT 1 FROM upstream_variants LIMIT 1') :
      typeof productId==='string' && db.get('SELECT 1 FROM upstream_variants WHERE product_id=? LIMIT 1',productId);
    if (!mapped && !allowUnmapped) return;
    if (inFlight) return inFlight;
    const current=status();
    if (!force && (current.state==='ready' ||
      current.state==='failed' && clock()-current.checkedAt<failureMs)) return;
    // New successes may arrive while the supplier request is in flight. Keep
    // those units reserved until a later read can see the sale upstream.
    const sequence=db.get('SELECT COALESCE(max(id),0) AS n FROM upstream_purchase_archive').n;
    const save=counts=>{if (inFlight===request) snapshot={counts,checkedAt:clock(),sequence};};
    const request=fetchProducts({apiKey,fetchImpl}).then(save,()=>save(null))
      .finally(()=>{if (inFlight===request) inFlight=null;});
    inFlight=request;
    return request;
  }

  function quote(id,manualAvailable,paused) {
    const {state,checkedAt}=status();
    const supplierAvailable=state==='ready'?snapshot.counts.get(id) ?? null:null;
    const stockStatus=state==='ready' && supplierAvailable===null?'missing':state;
    const {reserved}=db.get(`SELECT COALESCE(sum(c.quantity),0) AS reserved
      FROM pickup_codes c LEFT JOIN upstream_purchase_jobs j ON c.order_id=j.order_id
      LEFT JOIN order_refunds r ON c.order_id=r.order_id
      WHERE c.upstream_product_id=? AND r.order_id IS NULL AND
        NOT EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=c.order_id) AND
        (j.state IS NULL OR j.state<>'succeeded' OR EXISTS(
          SELECT 1 FROM upstream_purchase_archive a WHERE a.order_id=c.order_id
            AND a.id>? AND a.state='succeeded'))`,id,snapshot?.sequence ?? 0);
    const remaining=Math.max(0,(supplierAvailable ?? 0)-reserved);
    return {stockStatus,checkedAt,supplierAvailable,
      available:paused?0:Math.min(remaining,manualAvailable ?? remaining)};
  }
  return {get enabled() {return config().enabled;},status,refresh,quote};
}

module.exports={supplierInventory};
