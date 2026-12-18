'use strict';
const {createHmac}=require('node:crypto');
const {encode,decode,hash,now,requireThat,ShopError}=require('./database');
const rules=require('./rules');
const {verifiedResult,purchaseReference,customerResult,deliveryTable}=require('./upstream-result');
const {claimDelivery}=require('./upstream-identity');
const {deliveryHealth}=require('./delivery-health');
const {upstreamStock,reserveUpstreamStock}=require('./upstream-stock');
const {saveReceipt,prepareReceipt}=require('./purchase-archive');
const {containsPrivateFields}=require('./receipt-privacy');

const endpoint='https://canboso.com/api/v2/telegram-buyer/purchase';
const maxAttempts=5;
const maxResponseBytes=2*1024*1024;
const mockPickupSecret='fold-sandbox-mock-pickup-secret-only-2026';

function configuredPurchaseMode({sandbox=false,alipay=false}={}) {
  const requested=process.env.FOLD_UPSTREAM_PURCHASE_MODE || 'off';
  if (sandbox) return requested==='mock'?'mock':'off';
  if (!alipay && requested==='live' && process.env.FOLD_UPSTREAM_PURCHASES_ENABLED==='1') return 'live';
  return 'off';
}

function upstreamFulfillment(db,catalog,{
  pickupSecret,
  pickupSecrets,
  activePickupSecretVersion,
  inventory,
  apiKey=process.env.FOLD_UPSTREAM_API_KEY,
  idempotencyPrefix='fold',
  reserveIdempotencyKey,
  purchaseMode=configuredPurchaseMode(),
  requireWorker=purchaseMode==='live',
  fetchImpl=globalThis.fetch,
  retrySafe=process.env.FOLD_UPSTREAM_IDEMPOTENCY_CONFIRMED==='1'
}={}) {
  let secrets=pickupSecrets;
  if (!secrets && process.env.FOLD_PICKUP_CODE_SECRETS) {
    try { secrets=JSON.parse(process.env.FOLD_PICKUP_CODE_SECRETS); }
    catch { requireThat(false,500,'提货码密钥组格式无效。'); }
  }
  if (!secrets) {
    const legacySecret=pickupSecret ?? process.env.FOLD_PICKUP_CODE_SECRET;
    secrets=typeof legacySecret==='string'?{v1:legacySecret}:purchaseMode==='mock'?{v1:mockPickupSecret}:{};
  }
  requireThat(rules.isObject(secrets),500,'提货码密钥组格式无效。');
  for (const [version,secret] of Object.entries(secrets)) {
    requireThat(/^[A-Za-z0-9_-]{1,40}$/.test(version) && typeof secret==='string' &&
      Buffer.byteLength(secret)>=32,500,'提货码密钥版本或长度无效。');
  }
  const activeVersion=activePickupSecretVersion || process.env.FOLD_PICKUP_CODE_ACTIVE_VERSION || 'v1';
  const activeSecret=Object.hasOwn(secrets,activeVersion)?secrets[activeVersion]:null;
  const key=typeof apiKey==='string'?apiKey.trim():'';
  requireThat(['off','mock','live'].includes(purchaseMode),500,'上游提货模式无效。');

  const existing=db.get('SELECT order_id,code_hash FROM pickup_codes WHERE secret_version=? LIMIT 1',activeVersion);
  const sameKey=!existing || (activeSecret && hash(pickupCode(existing.order_id))===existing.code_hash);
  function pickupKeyReady() {return Boolean(sameKey && activeSecret);}
  function ready() {
    return Boolean(pickupKeyReady() && (purchaseMode==='mock' || purchaseMode==='live' && key && typeof fetchImpl==='function'));
  }
  // The supplier does not expose a stable account ID. Treat a different API
  // credential as a different account. Signing key rotation must not rebind orders.
  const account=hash(encode(['fold-purchase-account-v1',endpoint,purchaseMode,purchaseMode==='live'?key:null]));
  const health=deliveryHealth(db,{mode:purchaseMode,ready,account,
    configHash:hash(encode([activeVersion,activeSecret,purchaseMode==='live'?key:null,retrySafe]))});
  function canIssue() {return !requireWorker || health.accepting();}

  function pickupCode(orderNumber,version=activeVersion) {
    const secret=Object.hasOwn(secrets,version)?secrets[version]:null;
    requireThat(secret,503,'此订单的提货码密钥版本未配置，请联系店主。','pickup_key_version_missing');
    const proof=createHmac('sha256',secret).update('fold-pickup-v1:'+orderNumber).digest('base64url');
    return 'FOLD1-'+proof;
  }

  function idempotencyKey(orderNumber) {
    return idempotencyPrefix+'_'+hash('upstream-purchase:'+orderNumber);
  }

  function products(productId) {
    const rows=db.all(`SELECT p.id AS productId,p.revision,json_extract(p.data,'$.name') AS name,
      json_extract(p.data,'$.variants') AS specs,COALESCE(f.mode,'local') AS fulfillmentMode,
      (SELECT json_group_object(sku_id,upstream_product_id) FROM upstream_variants WHERE product_id=p.id) AS links
      FROM products p LEFT JOIN product_fulfillment f ON f.product_id=p.id
      ${productId?'WHERE p.id=?':''} ORDER BY p.position,p.id`,...(productId?[productId]:[]));
    return rows.map(({specs,links,...product})=>{
      const ids=decode(links);
      const variants=decode(specs).map(v=>({sku:v.id,name:v.name,enabled:v.enabled!==false,
        upstreamProductId:Object.hasOwn(ids,v.id)?ids[v.id]:null}));
      const shared=variants[0]?.upstreamProductId ?? null;
      return {...product,variants,upstreamProductId:variants.every(v=>v.upstreamProductId===shared)?shared:null};
    });
  }

  function mode() { return purchaseMode; }

  const lastReference=`(SELECT a.resolved_reference FROM upstream_archive_lookup a
    WHERE a.order_id=j.order_id AND a.resolved_reference IS NOT NULL ORDER BY a.id DESC LIMIT 1)`;

  function jobs(orderNumber='') {
    const number=rules.text(orderNumber,'订单号',120,{optional:true});
    // Failure evidence can survive a later successful retry. Read the receipt
    // for this attempt and keep manual corrections separate from HTTP responses.
    return db.all(`SELECT j.order_id AS number,
      CASE WHEN r.order_id IS NOT NULL THEN 'refunded'
           WHEN v.order_id IS NOT NULL AND j.state<>'succeeded' THEN 'revoked' ELSE j.state END AS state,
      (r.order_id IS NULL AND j.state='queued' AND c.purchase_account IS NOT ?) AS accountBlocked,
      j.resolution,j.attempts,j.error_code AS errorCode,j.evidence,${lastReference} AS purchaseReference,j.started_at AS startedAt,
      receipt.http_status AS httpStatus,receipt.source AS httpSource,
      j.completed_at AS completedAt,c.idempotency_key AS requestKey,v.created_at AS pickupRevokedAt,v.closure_note AS closureNote,
      o.created_at AS date,u.username AS buyer,json_extract(o.snapshot,'$.title') AS title,
      json_extract(o.snapshot,'$.variantName') AS variant,c.quantity,c.upstream_product_id AS upstreamProductId
      FROM upstream_purchase_jobs j JOIN orders o ON o.id=j.order_id
      JOIN users u ON u.id=o.user_id JOIN pickup_codes c ON c.order_id=j.order_id
      LEFT JOIN order_refunds r ON r.order_id=j.order_id
      LEFT JOIN pickup_revocations v ON v.order_id=j.order_id
      LEFT JOIN upstream_purchase_archive receipt ON receipt.id=(
        SELECT a.id FROM upstream_purchase_archive a
        WHERE a.order_id=j.order_id AND a.attempt=j.attempts AND a.source<>'manual'
          AND (a.source<>'legacy' OR a.http_status IS NOT NULL)
        ORDER BY a.id DESC LIMIT 1)
      ${number?`WHERE j.order_id=? COLLATE NOCASE OR EXISTS (SELECT 1 FROM upstream_archive_lookup a WHERE a.order_id=j.order_id
        AND (a.resolved_reference=? COLLATE NOCASE OR a.legacy_reference=? COLLATE NOCASE))`:''}
      ORDER BY (r.order_id IS NULL AND j.state='review') DESC,accountBlocked DESC,o.created_at DESC,j.order_id DESC LIMIT 100`,
      account,...(number?[number,number,number]:[])).map(row=>{
        const evidence=row.evidence?decode(row.evidence):null;
        const reference=row.purchaseReference ?? evidence?.purchaseReference ?? null;
        return {...row,accountBlocked:!!row.accountBlocked,purchaseReference:reference,
          evidence:row.state==='review' && reference?{...evidence,purchaseReference:reference}:evidence};
      });
  }

  function setProduct(actor,productId,input) {
    const id=rules.text(productId,'本店商品编号',80);
    const binding=value=>rules.text(value ?? '','上游商品 ID',100,{optional:true}) || null;
    const shared=binding(input.upstreamProductId);
    const fulfillmentMode=input.fulfillmentMode ?? (shared || input.variants!==undefined?'upstream':'local');
    requireThat(['local','upstream'].includes(fulfillmentMode),400,'交付方式无效。');
    return db.transaction(()=>{
      const previous=products(id)[0];
      requireThat(previous,404,'商品不存在。');
      requireThat(input.revision===previous.revision,409,'商品或上游映射已变更，请刷新后重新核对。','catalog_changed');
      const mappings=new Map();
      if (fulfillmentMode==='upstream' && input.variants!==undefined) {
        requireThat(!shared,400,'请分别填写每个规格对应的上游商品 ID。');
        for (const variant of rules.list(input.variants,'商品规格',previous.variants.length)) {
          requireThat(rules.isObject(variant) && typeof variant.sku==='string' && !mappings.has(variant.sku),
            400,'规格编号无效或重复。');
          mappings.set(variant.sku,binding(variant.upstreamProductId));
        }
        requireThat(previous.variants.every(v=>mappings.has(v.sku)),400,'请核对商品的全部规格后再保存。');
      } else {
        // A single product-level ID explicitly binds only the current set of SKUs.
        for (const v of previous.variants) mappings.set(v.sku,fulfillmentMode==='upstream'?shared:null);
      }
      if (fulfillmentMode===previous.fulfillmentMode && previous.variants.every(v=>v.upstreamProductId===mappings.get(v.sku))) {
        return {...previous,configured:ready()};
      }
      if (fulfillmentMode==='upstream') {
        db.run(`INSERT INTO product_fulfillment(product_id,mode) VALUES(?,'upstream')
          ON CONFLICT(product_id) DO UPDATE SET mode='upstream'`,id);
        db.run('DELETE FROM upstream_variants WHERE product_id=?',id);
        for (const [sku,upstreamId] of mappings) {
          if (upstreamId) db.run('INSERT INTO upstream_variants(product_id,sku_id,upstream_product_id) VALUES(?,?,?)',
            id,sku,upstreamId);
        }
      } else {
        db.run('DELETE FROM product_fulfillment WHERE product_id=?',id);
      }
      db.run('UPDATE products SET revision=revision+1 WHERE id=?',id);
      const after=products(id)[0];
      catalog.audit(actor,'upstream.product',id,{before:previous,after});
      return {...after,configured:ready()};
    });
  }

  function issueForOrder(orderNumber,productId,sku,quantity) {
    const route=db.get('SELECT mode FROM product_fulfillment WHERE product_id=?',productId);
    if (route?.mode!=='upstream') return null;
    const mapping=db.get('SELECT upstream_product_id FROM upstream_variants WHERE product_id=? AND sku_id=?',productId,sku);
    requireThat(mapping,409,'此规格尚未设置上游商品 ID，暂时不能购买。','upstream_mapping_missing');
    requireThat(ready(),503,'上游提货尚未配置完成，请联系店主。','upstream_not_configured');
    requireThat(canIssue(),503,'提货服务暂不可用，请稍后再试。','upstream_worker_unavailable');
    const reserved=reserveUpstreamStock(db,mapping.upstream_product_id,quantity,inventory);
    const code=pickupCode(orderNumber);
    const codeHash=hash(code);
    const requestKey=(purchaseMode==='live'?reserveIdempotencyKey?.():null) ?? idempotencyKey(orderNumber);
    db.run(`INSERT INTO pickup_codes(code_hash,order_id,upstream_product_id,quantity,idempotency_key,created_at,
      secret_version,stock_reserved,purchase_account) VALUES(?,?,?,?,?,?,?,?,?)`,codeHash,orderNumber,
      mapping.upstream_product_id,quantity,requestKey,now(),activeVersion,Number(reserved),account);
    return {code};
  }

  function jobStatus(row) {
    if (!row.redeemed_at) return 'issued';
    return row.job_state || 'queued';
  }

  function pickupForOrder(orderNumber) {
    const row=db.get(`SELECT c.*,j.state AS job_state FROM pickup_codes c
      LEFT JOIN upstream_purchase_jobs j ON j.order_id=c.order_id WHERE c.order_id=?
      AND NOT EXISTS(SELECT 1 FROM pickup_revocations WHERE order_id=c.order_id)
      AND NOT EXISTS(SELECT 1 FROM order_refunds WHERE order_id=c.order_id)`,orderNumber);
    if (!row) return null;
    const code=pickupCode(orderNumber,row.secret_version);
    requireThat(hash(code)===row.code_hash,503,'本单提货码密钥与签发时不符，请联系店主。','pickup_key_mismatch');
    return {code,state:jobStatus(row),url:'/pickup#'+encodeURIComponent(code)};
  }

  function status(code) {
    const normalized=rules.text(code,'提货码',100);
    const row=db.get(`SELECT c.order_id,c.redeemed_at,j.state,j.response_json,
      r.order_id AS refunded,v.order_id AS revoked FROM pickup_codes c
      LEFT JOIN upstream_purchase_jobs j ON j.order_id=c.order_id
      LEFT JOIN order_refunds r ON r.order_id=c.order_id
      LEFT JOIN pickup_revocations v ON v.order_id=c.order_id WHERE c.code_hash=?`,hash(normalized));
    requireThat(row,404,'提货码无效或不存在。','pickup_code_invalid');
    if (row.refunded) return {number:row.order_id,state:'refunded'};
    if (row.revoked) return {number:row.order_id,state:'revoked'};
    const state=row.redeemed_at?row.state || 'queued':'issued';
    return {number:row.order_id,state,...(state==='succeeded'?{result:customerResult(decode(row.response_json))}:{})};
  }

  function redeem(code) {
    const normalized=rules.text(code,'提货码',100);
    const codeHash=hash(normalized);
    return db.transaction(()=>{
      const row=db.get(`SELECT c.*,j.state AS job_state,r.order_id AS refunded,v.order_id AS revoked FROM pickup_codes c
        LEFT JOIN upstream_purchase_jobs j ON j.order_id=c.order_id
        LEFT JOIN order_refunds r ON r.order_id=c.order_id
        LEFT JOIN pickup_revocations v ON v.order_id=c.order_id WHERE c.code_hash=?`,codeHash);
      requireThat(row,404,'提货码无效或不存在。','pickup_code_invalid');
      if (row.refunded) return {number:row.order_id,state:'refunded'};
      if (row.revoked) return {number:row.order_id,state:'revoked'};
      if (row.redeemed_at) return {number:row.order_id,state:row.job_state || 'queued'};
      const timestamp=now();
      const claimed=db.run('UPDATE pickup_codes SET redeemed_at=? WHERE code_hash=? AND redeemed_at IS NULL',timestamp,codeHash);
      if (claimed.changes!==1) {
        const current=db.get('SELECT state FROM upstream_purchase_jobs WHERE order_id=?',row.order_id);
        return {number:row.order_id,state:current?.state || 'queued'};
      }
      if (!row.purchase_account) {
        db.run(`INSERT INTO upstream_purchase_jobs(order_id,state,run_after,completed_at,error_code)
          VALUES(?,'review',?,?,'upstream_account_unverified')`,row.order_id,timestamp,timestamp);
        db.run("UPDATE delivery_jobs SET state='failed',last_error='原采购账户待核对。' WHERE order_id=?",row.order_id);
        catalog.audit(null,'upstream.purchase_review',row.order_id,{errorCode:'upstream_account_unverified',attempts:0});
        return {number:row.order_id,state:'review'};
      }
      db.run(`INSERT INTO upstream_purchase_jobs(order_id,state,run_after) VALUES(?,'queued',?)`,row.order_id,timestamp);
      db.run('UPDATE delivery_jobs SET run_after=? WHERE order_id=?',timestamp,row.order_id);
      catalog.audit(null,'upstream.purchase_queued',row.order_id,{quantity:row.quantity,
        upstreamProductId:row.upstream_product_id,source:'customer_redemption'});
      return {number:row.order_id,state:'queued'};
    });
  }

  function revokeCode(actor,orderNumber,input) {
    requireThat(['owner','operations'].includes(actor?.role),403,'仅店主或运营可作废提货码。');
    const number=rules.text(orderNumber,'订单号',120);
    const reason=rules.text(input?.reason,'作废原因',500);
    const closureNote=rules.text(input.closureNote ?? '','订单结束说明',500,{optional:true}) || '提货码已作废，订单已结束。';
    return db.transaction(()=>{
      requireThat(db.get('SELECT 1 FROM users WHERE id=? AND role=? AND enabled=1 AND setup_pending=0',actor.id,actor.role),
        403,'当前账户的操作权限已变更，请重新登录。');
      const prior=db.get('SELECT created_at AS pickupRevokedAt FROM pickup_revocations WHERE order_id=?',number);
      if (prior) return {number,state:'revoked',...prior,replayed:true};
      const job=db.get(`SELECT p.state,p.attempts FROM upstream_purchase_jobs p
        JOIN pickup_codes c ON c.order_id=p.order_id
        JOIN delivery_jobs d ON d.order_id=p.order_id
        WHERE p.order_id=? AND c.redeemed_at IS NOT NULL AND d.state<>'delivered' AND d.result IS NULL
          AND NOT EXISTS(SELECT 1 FROM order_refunds WHERE order_id=p.order_id)
          AND (p.state IN ('review','failed') OR (p.state='queued' AND p.attempts>0))`,number);
      requireThat(job,409,'仅可作废提货失败或待核对订单的提货码，请刷新任务后重试。','pickup_not_revocable');
      const pickupRevokedAt=now();
      db.run('INSERT INTO pickup_revocations(order_id,actor_id,reason,created_at,closure_note) VALUES(?,?,?,?,?)',
        number,actor.id,reason,pickupRevokedAt,closureNote);
      db.run("UPDATE upstream_purchase_jobs SET state='failed',completed_at=? WHERE order_id=?",pickupRevokedAt,number);
      db.run("UPDATE delivery_jobs SET state='failed',completed_at=?,last_error='提货码已作废，订单已结束。' WHERE order_id=?",
        pickupRevokedAt,number);
      db.run(`UPDATE checkout_attempts SET seen_at=? WHERE seen_at IS NULL AND (user_id,id)=
        (SELECT user_id,request_id FROM orders WHERE id=?)`,pickupRevokedAt,number);
      catalog.audit(actor,'upstream.pickup_revoked',number,{reason,closureNote,previousState:job.state,attempts:job.attempts});
      return {number,state:'revoked',pickupRevokedAt};
    });
  }

  // This only stops an already blocked queue entry. Never authorize a new
  // account to retry an order, even when the previous credential was revoked.
  function holdForReview(actor,number) {
    return db.transaction(()=>{
      const job=db.get(`SELECT j.attempts,j.error_code FROM upstream_purchase_jobs j
        JOIN pickup_codes c ON c.order_id=j.order_id WHERE j.order_id=? AND j.state='queued'
        AND c.purchase_account IS NOT ? AND NOT EXISTS(SELECT 1 FROM order_refunds WHERE order_id=j.order_id)`,
        number,account);
      requireThat(job && health.agreesWithStore(),409,'采购配置或订单状态已变更，请刷新后重新核对。');
      db.run(`UPDATE upstream_purchase_jobs SET state='review',completed_at=?,error_code='upstream_account_mismatch'
        WHERE order_id=?`,now(),number);
      db.run("UPDATE delivery_jobs SET state='failed',last_error='原采购账户待核对。' WHERE order_id=?",number);
      catalog.audit(actor,'upstream.purchase_review',number,{errorCode:'upstream_account_mismatch',
        previousError:job.error_code,attempts:job.attempts});
      return {number,state:'review'};
    });
  }

  function markUncertain(job,errorCode,transient,receipt) {
    db.transaction(()=>{
      const current=db.get('SELECT attempts FROM upstream_purchase_jobs WHERE order_id=? AND state=\'processing\'',job.order_id);
      const retry=current && transient && retrySafe && current.attempts<maxAttempts;
      saveReceipt(db,job,{...receipt,apiKey:key,state:!current?'late':retry?'retry':'review',errorCode});
      if (!current) return;
      db.run('UPDATE upstream_purchase_jobs SET evidence=? WHERE order_id=?',encode(receipt.evidence),job.order_id);
      if (retry) {
        db.run(`UPDATE upstream_purchase_jobs SET state='queued',run_after=?,started_at=NULL,error_code=?
          WHERE order_id=? AND state='processing'`,now()+Math.min(60000,1000*2**current.attempts),errorCode,job.order_id);
      } else {
        db.run(`UPDATE upstream_purchase_jobs SET state='review',completed_at=?,error_code=?
          WHERE order_id=? AND state='processing'`,now(),errorCode,job.order_id);
        db.run("UPDATE delivery_jobs SET state='failed',last_error='上游结果待核对。' WHERE order_id=?",job.order_id);
        catalog.audit(null,'upstream.purchase_review',job.order_id,{errorCode,attempts:current.attempts,
          purchaseReference:receipt.evidence.purchaseReference ?? null});
      }
    });
  }

  function complete(job,raw,receipt,actor=null,reviewNote=null) {
    const resolution=receipt.source==='manual'?'manual':'automatic';
    receipt.prepared??=prepareReceipt(receipt.raw,key);
    const result=verifiedResult(job,raw,receipt.prepared.reference);
    const deliveryResult=deliveryTable(result.items);
    // When a merchant supplies only the corrected items, retain the reference
    // from the original response for duplicate checks and the audit trail.
    const reference=receipt.prepared.reference ?? job.archiveReference ??
      (resolution==='manual' && job.evidence?purchaseReference(decode(job.evidence)?.purchaseReference):null);
    db.transaction(()=>{
      const updated=db.run(`UPDATE upstream_purchase_jobs SET state='succeeded',completed_at=?,error_code=NULL,response_json=?,resolution=?
        WHERE order_id=? AND state=? AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_id=upstream_purchase_jobs.order_id)
        AND NOT EXISTS (SELECT 1 FROM pickup_revocations WHERE order_id=upstream_purchase_jobs.order_id)`,
        now(),encode(result),resolution,job.order_id,resolution==='manual'?'review':'processing');
      requireThat(updated.changes===1,409,'此任务状态已变更，请刷新后重试。','upstream_state_changed');
      const conflict=claimDelivery(db,job.order_id,result,reference,receipt.prepared.legacy);
      requireThat(!conflict,409,conflict==='purchase'?'该上游采购单号已经交付给其他订单。':'交付内容包含已使用的兑换码。',
        conflict==='purchase'?'upstream_duplicate_purchase':'upstream_duplicate_code');
      const delivered=db.run(`UPDATE delivery_jobs SET state='delivered',completed_at=?,attempts=attempts+1,last_error=NULL,result=?
        WHERE order_id=?`,now(),encode(deliveryResult),job.order_id);
      requireThat(delivered.changes===1,409,'找不到本单交付任务，请核对订单。','upstream_delivery_missing');
      saveReceipt(db,job,{...receipt,apiKey:key,state:'succeeded',actor,knownRef:reference});
      catalog.audit(actor,resolution==='manual'?'upstream.purchase_review_resolved':'upstream.purchase_succeeded',job.order_id,
        {resolution,state:'succeeded',purchaseReference:reference,
          deliveryRowCount:deliveryResult.rows.length,reviewNote});
    });
  }

  function resolveReview(actor,orderNumber,input) {
    const number=rules.text(orderNumber,'订单号',120);
    requireThat(!db.get('SELECT 1 FROM pickup_revocations WHERE order_id=?',number),409,
      '提货码已作废，订单已结束。','pickup_revoked');
    requireThat(input.confirmedPurchase===true,400,'请确认已在上游核实采购成功。');
    requireThat(rules.isObject(input.result),400,'请填写上游返回的 JSON 对象。');
    const raw=encode(input.result);
    requireThat(Buffer.byteLength(raw)<=maxResponseBytes,413,'核对结果不能超过 2 MiB。');
    const note=rules.text(input.note,'核对说明',500);
    const job=db.get(`SELECT j.*,c.upstream_product_id,c.quantity,c.idempotency_key,${lastReference} AS archiveReference
      FROM upstream_purchase_jobs j JOIN pickup_codes c ON c.order_id=j.order_id
      WHERE j.order_id=? AND j.state='review' AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_id=j.order_id)`,number);
    requireThat(job,404,'找不到待核对的上游提货任务。');
    complete(job,input.result,{source:'manual',raw},actor,note);
    return {number,state:'succeeded',resolution:'manual'};
  }

  async function responseTextLimited(response) {
    const reader=response.body?.getReader();
    if (!reader) return '';
    const chunks=[];
    let size=0;
    try {
      while (true) {
        const {done,value}=await reader.read();
        if (done) break;
        size+=value.byteLength;
        if (size>maxResponseBytes) {
          await reader.cancel();
          requireThat(false,502,'上游返回内容超出大小限制。','upstream_response_too_large');
        }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    return Buffer.concat(chunks,size).toString('utf8');
  }

  async function requestPurchase(job,receipt) {
    const {evidence}=receipt;
    requireThat(ready(),500,'上游提货尚未配置完成。');
    requireThat(job.purchase_account===account && health.agreesWithStore(),409,
      '采购账户配置已改变，未发起采购。','upstream_account_mismatch');
    if (purchaseMode==='mock') {
      const batch=hash('mock-upstream:'+job.order_id).slice(0,12).toUpperCase();
      const mock={success:true,mode:'mock',purchase_id:'MOCK-'+batch,product_id:job.upstream_product_id,
        quantity:job.quantity,items:Array.from({length:job.quantity},(_,index)=>({
          index:index+1,code:'DEMO-'+batch+'-'+String(index+1).padStart(2,'0')
        }))};
      receipt.raw=encode(mock);
      return mock;
    }
    const response=await fetchImpl(endpoint,{
      method:'POST',
      redirect:'error',
      headers:{
        accept:'application/json',
        'content-type':'application/json',
        'idempotency-key':job.idempotency_key
      },
      body:JSON.stringify({key,product_id:job.upstream_product_id,quantity:job.quantity}),
      signal:AbortSignal.timeout(15000)
    });
    evidence.httpStatus=response.status;
    const raw=await responseTextLimited(response);
    evidence.responseHash=hash(raw);
    let result;
    try { result=JSON.parse(raw);receipt.raw=raw; } catch { result=null; }
    // Record only safe order metadata before validation, including failed
    // responses. A supplier reference is never proof of a successful delivery.
    if (rules.isObject(result)) {
      receipt.prepared=prepareReceipt(raw,key);
      evidence.purchaseReference=receipt.prepared.reference;
    }
    // Credentials outside the purchased delivery.accounts require review,
    // including when the supplier also reports HTTP 5xx.
    requireThat(!containsPrivateFields(result),502,'响应含账号认证信息，已停止自动交付。','upstream_private_delivery');
    if (rules.isObject(result)) {
      evidence.receivedCount=Array.isArray(result.items)?result.items.length:null;
    }
    requireThat(response.ok,502,'上游采购未确认成功。',
      response.status===429 || response.status>=500?'upstream_http_transient':'upstream_http_error');
    requireThat(rules.isObject(result),502,'上游返回数据格式无效。','upstream_invalid_json');
    return result;
  }

  async function runOne() {
    const staleBefore=now()-30000;
    db.transaction(()=>{
      if (!health.agreesWithStore()) return;
      const stale=db.all(`SELECT order_id,attempts FROM upstream_purchase_jobs j WHERE state='processing' AND started_at<?
        AND NOT EXISTS(SELECT 1 FROM order_refunds WHERE order_id=j.order_id)`,staleBefore);
      for (const row of stale) {
        saveReceipt(db,row,{source:purchaseMode==='mock'?'mock':'upstream',state:'interrupted',errorCode:'worker_interrupted'});
        db.run("UPDATE upstream_purchase_jobs SET state='review',completed_at=?,error_code='worker_interrupted' WHERE order_id=? AND state='processing'",now(),row.order_id);
        db.run("UPDATE delivery_jobs SET state='failed',last_error='上游结果待核对。' WHERE order_id=?",row.order_id);
        catalog.audit(null,'upstream.purchase_review',row.order_id,{errorCode:'worker_interrupted',
          previousState:'processing',resolutionRequired:true});
      }
    });
    if (!ready()) return null;
    const claimed=db.transaction(()=>{
      if (!health.agreesWithStore()) return null;
      const row=db.get(`SELECT j.order_id FROM upstream_purchase_jobs j JOIN pickup_codes c ON c.order_id=j.order_id
        WHERE j.state='queued' AND c.purchase_account=? AND j.run_after<=?
          AND NOT EXISTS(SELECT 1 FROM order_refunds WHERE order_id=j.order_id)
        ORDER BY j.run_after,j.order_id LIMIT 1`,account,now());
      if (!row) return null;
      const changed=db.run("UPDATE upstream_purchase_jobs SET state='processing',attempts=attempts+1,started_at=?,error_code=NULL WHERE order_id=? AND state='queued'",now(),row.order_id);
      return changed.changes===1?db.get('SELECT j.*,c.upstream_product_id,c.quantity,c.idempotency_key,c.purchase_account FROM upstream_purchase_jobs j JOIN pickup_codes c ON c.order_id=j.order_id WHERE j.order_id=?',row.order_id):null;
    });
    if (!claimed) return null;
    const receipt={source:purchaseMode==='mock'?'mock':'upstream',evidence:{}};
    let received=false;
    try {
      const result=await requestPurchase(claimed,receipt);
      received=true;
      complete(claimed,result,receipt);
      return {number:claimed.order_id,state:'succeeded'};
    } catch(error) {
      // An invalid or incomplete delivery is never a reason to place another order.
      const code=error instanceof ShopError?error.code || 'upstream_unconfigured':
        received?'upstream_delivery_error':'upstream_network_error';
      markUncertain(claimed,code,code==='upstream_network_error' || code==='upstream_http_transient',receipt);
      const current=db.get(`SELECT CASE WHEN r.order_id IS NULL THEN j.state ELSE 'refunded' END AS state
        FROM upstream_purchase_jobs j LEFT JOIN order_refunds r ON r.order_id=j.order_id WHERE j.order_id=?`,claimed.order_id);
      return {number:claimed.order_id,state:current?.state || 'review'};
    }
  }

  return {ready,pickupKeyReady,mode,products,jobs,setProduct,issueForOrder,pickupForOrder,status,redeem,revokeCode,holdForReview,resolveReview,runOne,health,
    ...upstreamStock(db,catalog,inventory)};
}

function managedUpstream(db,catalog,settings,options={}) {
  let loaded,service;
  function current() {
    const configuration=settings.current();
    if (configuration!==loaded) {
      service=upstreamFulfillment(db,catalog,{...options,purchaseMode:configuration.mode,
        apiKey:configuration.apiKey,retrySafe:configuration.retrySafe,idempotencyPrefix:configuration.idempotencyPrefix,
        reserveIdempotencyKey:settings.reserveIdempotencyKey});
      loaded=configuration;
    }
    return service;
  }
  // Each async purchase keeps the configuration it claimed with until its
  // receipt has been validated, redacted and saved.
  function forward(serviceForCall) {
    return Object.fromEntries(Object.entries(serviceForCall())
      .filter(([,method])=>typeof method==='function')
      .map(([name])=>[name,(...args)=>serviceForCall()[name](...args)]));
  }
  return {...forward(current),health:forward(()=>current().health)};
}

module.exports={upstreamFulfillment,managedUpstream,configuredPurchaseMode,endpoint};
