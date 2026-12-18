'use strict';
const {hash,now,requireThat}=require('./database');
const {text,integer}=require('./rules');
const {purchaseReference}=require('./upstream-identity');
const {shouldMask}=require('./receipt-privacy');

const pageSize=20;
const states=['succeeded','review','retry','interrupted','late','unknown'];
function containsKey(value,apiKey) {
  return apiKey && typeof value==='string' && (value===apiKey || apiKey.length>=8 && value.includes(apiKey));
}

// Never archive request headers or the purchase payload. Preserve the original
// response text (including long numeric IDs) unless a credential needs masking.
function prepareReceipt(raw,apiKey) {
  if (raw==null) return {body:null,redacted:false,reference:null};
  // The adapter has already validated JSON. Walk its tokens without converting
  // numeric identifiers, reordering fields, or recursing through nested results.
  const tokens=/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s"{}\[\],:]+/g;
  const parts=[];
  const containers=[];
  let offset=0,depth=0,skipUntil=null,field='',match,primary=null,fallback=null;
  let inOrder=false,orderCode=null;
  while ((match=tokens.exec(raw))) {
    const token=match[0],opens=token==='{' || token==='[',closes=token==='}' || token===']';
    if (closes) {
      depth--;
      containers.pop();
      if (depth===1) inOrder=false;
    }
    if (skipUntil!==null) {
      if (closes && depth===skipUntil) {offset=tokens.lastIndex;skipUntil=null;}
      if (opens) {containers.push(field);depth++;}
      continue;
    }
    if (closes || token===',') {field='';continue;}
    if (token===':') continue;
    const value=token[0]==='"'?JSON.parse(token):token;
    if (token[0]==='"') {
      let next=tokens.lastIndex;
      while (/\s/.test(raw[next] || '')) next++;
      if (raw[next]===':') {field=value;continue;}
    }
    // Account credentials are purchased goods in the restricted staff archive.
    const accountDelivery=containers[1]==='delivery' &&
      (containers[2]==='accounts' || depth===2 && field==='accounts');
    const secret=(!accountDelivery && shouldMask(field)) || containsKey(value,apiKey);
    if (secret) {
      parts.push(raw.slice(offset,match.index),'"[已遮盖]"');
      offset=tokens.lastIndex;
      if (opens) skipUntil=depth;
    }
    // Only the direct child of the root order object is a supplier order code.
    // Read number tokens as text to avoid rounding long identifiers.
    if (depth===1 && field==='order') {
      inOrder=token==='{';
      orderCode=null;
    }
    if ((depth===2 && inOrder && field==='orderCode') ||
        (depth===1 && (field==='purchase_id' || field==='order_id'))) {
      const ref=!secret && (token[0]==='"' || /^-?\d+$/.test(token))?purchaseReference(value):null;
      if (field==='orderCode') orderCode=ref;
      else if (field==='purchase_id') primary=ref;
      else fallback=ref;
    }
    if (opens) {containers.push(field);depth++;}
    field='';
  }
  const redacted=parts.length>0;
  const legacy=primary ?? fallback;
  return {body:redacted?parts.join('')+raw.slice(offset):raw,redacted,orderCode,legacy,reference:orderCode ?? legacy};
}

function storeOrderCode(db,id,code,alias) {
  db.run(`INSERT INTO upstream_order_codes(archive_id,order_code,legacy_reference) VALUES(?,?,?)
    ON CONFLICT(archive_id) DO NOTHING`,id,code,alias===code?null:alias);
}

function indexOrderCodes(db) {
  const rows=db.all(`SELECT id,order_id,state,purchase_reference FROM upstream_purchase_archive
    WHERE response_json IS NOT NULL ORDER BY id`);
  for (const row of rows) {
    const {body}=db.get('SELECT response_json AS body FROM upstream_purchase_archive WHERE id=?',row.id);
    const {orderCode,legacy}=prepareReceipt(body);
    if (!orderCode) continue;
    const prior=purchaseReference(row.purchase_reference);
    storeOrderCode(db,row.id,orderCode,prior && prior!==orderCode?prior:legacy);
    // Preserve the original claims too. Only already delivered orders own IDs.
    if (row.state==='succeeded') {
      db.run(`INSERT INTO upstream_delivery_keys(kind,fingerprint,order_id) VALUES('purchase',?,?)
        ON CONFLICT(kind,fingerprint) DO NOTHING`,hash(orderCode.normalize('NFC')),row.order_id);
    }
  }
}

function saveReceipt(db,job,{source,state,raw=null,apiKey,evidence={},errorCode=null,actor=null,at=now(),knownRef=null,prepared}) {
  const {body,redacted,reference,orderCode,legacy}=prepared ?? prepareReceipt(raw,apiKey);
  const ref=reference ?? (source==='legacy'?purchaseReference(evidence.purchaseReference):null) ??
    (containsKey(knownRef,apiKey)?null:purchaseReference(knownRef));
  const saved=db.run(`INSERT INTO upstream_purchase_archive(order_id,attempt,source,state,purchase_reference,http_status,
    error_code,response_json,response_hash,redacted,actor_id,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    job.order_id,job.attempts,source,state,ref==null?null:String(ref),evidence.httpStatus ?? null,
    errorCode,body,evidence.responseHash ?? (raw==null?null:hash(raw)),Number(redacted),actor?.id ?? null,at);
  // Version 15 imports run before the auxiliary table exists. Version 18 indexes them.
  if (orderCode && source!=='legacy') storeOrderCode(db,saved.lastInsertRowid,orderCode,legacy);
}

function migrateReceipts(db) {
  // Older versions retained a delivery projection and sometimes a failure digest.
  // Never recreate missing attempts or label this as the original HTTP body.
  const jobs=db.all(`SELECT order_id FROM upstream_purchase_jobs WHERE response_json IS NOT NULL
    OR evidence IS NOT NULL OR state IN ('succeeded','review','failed') ORDER BY completed_at,order_id`);
  const records=new Map(db.all(`SELECT subject,actor_id,details FROM audit_log
    WHERE action IN ('upstream.purchase_succeeded','upstream.purchase_review_resolved') ORDER BY id`)
    .map(row=>[row.subject,row]));
  for (const {order_id:number} of jobs) {
    const job=db.get('SELECT * FROM upstream_purchase_jobs WHERE order_id=?',number);
    const evidence=job.evidence?JSON.parse(job.evidence):{};
    const at=job.completed_at ?? job.started_at ?? job.run_after;
    if (job.evidence || !job.response_json) {
      saveReceipt(db,job,{source:'legacy',state:job.state==='review'?'review':'unknown',
        evidence,errorCode:job.error_code,at:job.started_at ?? at});
    }
    if (job.response_json) {
      const record=records.get(number);
      saveReceipt(db,job,{source:'legacy',state:job.state==='succeeded'?'succeeded':'unknown',
        raw:job.response_json,at,actor:record?.actor_id?{id:record.actor_id}:null,
        knownRef:record?.details?JSON.parse(record.details)?.purchaseReference:null});
    }
  }
}

const fields=`a.id,a.order_id AS number,a.resolved_reference AS purchaseReference,
  c.upstream_product_id AS upstreamProductId,c.quantity,u.username AS buyer,
  json_extract(o.snapshot,'$.title') AS title,json_extract(o.snapshot,'$.variantName') AS variant,
  a.recorded_at AS date,a.attempt,a.source,a.state,a.http_status AS httpStatus,a.error_code AS errorCode,
  a.response_json IS NOT NULL AS hasJson,CASE WHEN r.order_id IS NOT NULL THEN 'refunded'
    WHEN v.order_id IS NOT NULL AND j.state<>'succeeded' THEN 'revoked' ELSE j.state END AS orderState`;
const relations=` FROM upstream_archive_lookup a
  JOIN orders o ON o.id=a.order_id JOIN users u ON u.id=o.user_id
  JOIN pickup_codes c ON c.order_id=a.order_id JOIN upstream_purchase_jobs j ON j.order_id=a.order_id
  LEFT JOIN pickup_revocations v ON v.order_id=a.order_id
  LEFT JOIN order_refunds r ON r.order_id=a.order_id`;

function purchaseArchive(db,catalog) {
  function list({q='',state='',page=1}={}) {
    const search=text(q,'搜索词',160,{optional:true});
    requireThat(!state || states.includes(state),400,'采购记录状态无效。');
    integer(page,1,1000000,'页码');
    const filters=[],values=[];
    if (state) {filters.push('a.state=?');values.push(state);}
    if (search) {
      filters.push(`instr(lower(a.order_id||' '||COALESCE(a.resolved_reference,'')||' '||COALESCE(a.legacy_reference,'')||
        ' '||o.product_id||' '||c.upstream_product_id||
        ' '||c.idempotency_key||' '||u.username||' '||COALESCE(json_extract(o.snapshot,'$.title'),'')||
        ' '||COALESCE(json_extract(o.snapshot,'$.variantName'),'')),lower(?))>0`);
      values.push(search);
    }
    const from=relations+(filters.length?' WHERE '+filters.join(' AND '):'');
    const total=db.get('SELECT count(*) AS n'+from,...values).n;
    const pages=Math.max(1,Math.ceil(total/pageSize));
    page=Math.min(pages,page);
    const rows=db.all('SELECT '+fields+from+' ORDER BY a.recorded_at DESC,a.id DESC LIMIT ? OFFSET ?',
      ...values,pageSize,(page-1)*pageSize).map(row=>({...row,hasJson:!!row.hasJson}));
    return {rows,page,pages,total};
  }
  function detail(actor,id) {
    integer(id,1,Number.MAX_SAFE_INTEGER,'采购记录编号');
    const row=db.get(`SELECT ${fields},a.response_json AS jsonText,a.response_hash AS responseHash,
      a.redacted,c.idempotency_key AS requestKey,(SELECT username FROM users WHERE id=a.actor_id) AS actor
      ${relations} WHERE a.id=?`,id);
    requireThat(row,404,'未找到该采购记录。');
    catalog.audit(actor,'upstream.archive_read',row.number,{recordId:id,source:row.source,attempt:row.attempt});
    // Historical receipts are immutable. Apply current masking rules to every
    // read as well, before the browser can display or copy older content.
    const safe=prepareReceipt(row.jsonText);
    return {...row,jsonText:safe.body,redacted:!!row.redacted || safe.redacted,hasJson:!!row.hasJson};
  }
  return {list,detail};
}

module.exports={purchaseArchive,saveReceipt,migrateReceipts,prepareReceipt,indexOrderCodes};
