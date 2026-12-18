'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {createShop}=require('./http');
const {purchaseArchive,migrateReceipts,saveReceipt}=require('./purchase-archive');
const {verifiedResult}=require('./upstream-result');

const archive='/api/staff/upstream/purchases';
const fixtureKey='only-a-synthetic-supplier-credential';
const productId='ARCHIVE-SKU';
const success=ref=>({success:true,product_id:productId,purchase_id:ref,quantity:1,
  items:[{code:'VOUCHER-'+ref,extra:'staff-only-item'}],supplier:{settlement:'staff-only-price'}});

async function setup(t,{retrySafe=false}={}) {
  const calls=[];
  let response;
  // No external connection. Even the supplier adapter consumes local Response objects.
  const shop=createShop({filename:':memory:',sandbox:true,publicOrigin:'',upstreamOptions:{
    purchaseMode:'live',retrySafe,apiKey:fixtureKey,pickupSecrets:{v1:'archive-test-only-'.repeat(3)},
    activePickupSecretVersion:'v1',fetchImpl:async(_url,request)=>{
      calls.push(request.headers['idempotency-key']);
      return response;
    }
  }});
  const {users,goods,upstream,pay,financial,server}=shop;
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(()=>{shop.db.close();resolve();})));
  const base='http://127.0.0.1:'+server.address().port;
  const owner=await users.create('ArchiveOwner','fixtures-demo','owner');
  const buyer=await users.create('ArchiveBuyer','fixtures-demo');
  financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:5000,note:'test credit',requestId:'credit-only'});
  const product=goods.save(owner,{name:'采购样品',category:'测试',listed:true,variants:[{name:'标准版',priceCents:100}]});
  upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:productId});
  async function client(account) {
    const token=account?(await users.login(account.username,'fixtures-demo')).token:null;
    return async(path,status=200,body)=>{
      const reply=await fetch(base+path,{method:body?'POST':'GET',redirect:'error',
        headers:{...(token?{cookie:'fold_session='+token}:{}),'content-type':'application/json','x-fold-request':'1'},
        body:body?JSON.stringify(body):undefined});
      const data=await reply.json();
      assert.equal(reply.status,status,path+' returned '+reply.status);
      return data;
    };
  }
  const staff=await client(owner);
  function queue() {
    const checkout=pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
    const order=pay.purchase(buyer,{requestId:checkout.requestId,productId:product.id,sku:product.variants[0].id,
      revision:checkout.product.revision,quantity:1,amountCents:100});
    pay.acknowledgePurchase(buyer,order.number);
    upstream.redeem(order.pickupCode);
    return order;
  }
  async function respond(raw,status=200) {
    response=new Response(typeof raw==='string'?raw:JSON.stringify(raw),{status,headers:{'content-type':'application/json'}});
    return upstream.runOne();
  }
  return {queue,respond,client,staff,users,buyer,owner,calls,shop};
}

test('legacy migration keeps original delivery evidence separate from the older failure summary',async t=>{
  const {queue,shop,owner}=await setup(t);
  const {db,goods}=shop;
  const {number}=queue();
  const evidence={purchaseReference:'INITIAL-REF',responseHash:'original-digest',httpStatus:503};
  const projection={success:true,items:[{code:'SAMPLE'}],manualReview:{note:'private-note'}};
  db.run(`UPDATE upstream_purchase_jobs SET state='succeeded',attempts=1,started_at=1000,completed_at=3000,
    response_json=?,evidence=?,resolution='manual' WHERE order_id=?`,JSON.stringify(projection),JSON.stringify(evidence),number);
  goods.audit(owner,'upstream.purchase_review_resolved',number,{purchaseReference:'FOUND-IN-AUDIT'});
  db.transaction(()=>migrateReceipts(db));
  const archive=purchaseArchive(db,goods);
  const page=archive.list({q:number});
  assert.equal(page.total,2);
  const saved=archive.detail(owner,page.rows[0].id);
  assert.equal(saved.source,'legacy');
  assert.equal(saved.actor,owner.username);
  assert.equal(saved.purchaseReference,'FOUND-IN-AUDIT');
  assert.equal(JSON.parse(saved.jsonText).items[0].code,'SAMPLE');
  assert.doesNotMatch(saved.jsonText,/private-note/);
  const summary=archive.detail(owner,archive.list({q:'INITIAL-REF'}).rows[0].id);
  assert.equal(shop.upstream.jobs(number)[0].httpStatus,503);
  assert.equal(summary.jsonText,null);
  assert.equal(summary.responseHash,evidence.responseHash);
  assert.throws(()=>db.run("UPDATE upstream_purchase_archive SET state='unknown' WHERE id=?",saved.id),/immutable/);
  assert.throws(()=>db.run('DELETE FROM upstream_purchase_archive WHERE id=?',saved.id),/immutable/);
  assert.equal(archive.list().total,2);
});

test('redaction preserves long order IDs, nested fields and all other response text',async t=>{
  const {queue,shop,owner}=await setup(t);
  const {number}=queue(),archive=purchaseArchive(shop.db,shop.goods);
  const raw='{ "api_key": {"nested":[1,2]}, "purchase_id":12345678901234567890123, "other":[{"token":"A"}], "value":0.0300 }';
  saveReceipt(shop.db,{order_id:number,attempts:1},{source:'upstream',state:'review',raw});
  const record=archive.detail(owner,archive.list({q:'12345678901234567890123'}).rows[0].id);
  assert.equal(record.jsonText,raw.replace('{"nested":[1,2]}','"[已遮盖]"').replace('"A"','"[已遮盖]"'));
  assert.equal(record.redacted,true);
  assert.equal(record.responseHash,createHash('sha256').update(raw).digest('hex'));
});

test('purchased accounts reach the buyer through pickup and order details',async t=>{
  const {queue,respond,staff,client,buyer,shop}=await setup(t);
  const customer=await client(buyer);
  for (const accounts of ['buyer@example.test----sample-password',
    [{user:'buyer@example.test',password:'sample-password',verifyEmail:'verify@example.test',
      otherInfo:{token:'purchased-account-token'}}]]) {
    const paid=queue();
    const raw={success:true,order:{orderCode:'ACCOUNT-'+paid.number,status:'completed',
      productId,quantity:1,finalQuantity:1},payment:{balance:191.47},delivery:{accounts}};
    assert.equal((await respond(raw)).state,'succeeded');
    const expected=typeof accounts==='string'?accounts:JSON.stringify(accounts[0]);
    const status=await customer('/api/pickup/status',200,{code:paid.pickupCode});
    assert.equal(status.state,'succeeded');
    assert.equal(status.result.items[0].code,expected);
    const view=await customer('/api/orders/purchase/'+paid.number);
    assert.ok(JSON.stringify(view).includes(JSON.stringify(expected).slice(1,-1)));
    assert.doesNotMatch(JSON.stringify([status,view]),/191\.47|ACCOUNT-/);
    const record=(await staff(archive+'?q='+paid.number)).rows[0];
    const detail=await staff(archive+'/'+record.id);
    assert.deepEqual(JSON.parse(detail.jsonText).delivery.accounts,accounts);
    assert.doesNotMatch(JSON.stringify(shop.db.all('SELECT * FROM audit_log')),/sample-password/);
  }
});

test('account deliveries require matching completed orders and complete distinct contents',()=>{
  const job={upstream_product_id:productId,quantity:1};
  const raw={success:true,order:{orderCode:'ACCOUNT-TEST',status:'completed',productId,quantity:1},
    delivery:{accounts:'sample-account----sample-password'}};
  for (const order of [{status:'processing'},{productId:'other'},{quantity:2},{finalQuantity:2}]) {
    assert.throws(()=>verifiedResult(job,{...raw,order:{...raw.order,...order}}),{status:400});
  }
  for (const accounts of ['',null,{},[], '[已遮盖]',[{password:'[已遮盖]'}]]) {
    assert.throws(()=>verifiedResult(job,{...raw,delivery:{accounts}}),{status:400});
  }
  assert.throws(()=>verifiedResult({...job,quantity:2},{...raw,order:{...raw.order,quantity:2},
    delivery:{accounts:['same-account','same-account']}}),{status:400});
});

test('legacy details are masked on read without rewriting the historical receipt',async t=>{
  const {queue,staff,shop}=await setup(t);
  const {number}=queue();
  const raw=JSON.stringify({order:{orderCode:'DEMO'},delivery:{accounts:[{password:'PRIVATE-TEST'}]},
    extra:{Verify_Email:'PRIVATE-VERIFY',user:'PRIVATE-USER'}});
  const row=shop.db.run(`INSERT INTO upstream_purchase_archive(order_id,attempt,source,state,response_json,recorded_at)
    VALUES(?,1,'legacy','review',?,1)`,number,raw);
  const detail=await staff(archive+'/'+row.lastInsertRowid);
  assert.equal(detail.redacted,true);
  assert.deepEqual(JSON.parse(detail.jsonText).delivery.accounts,[{password:'PRIVATE-TEST'}]);
  assert.doesNotMatch(JSON.stringify(detail),/PRIVATE-VERIFY|PRIVATE-USER/);
  assert.equal(JSON.parse(detail.jsonText).order.orderCode,'DEMO');
  assert.equal(shop.db.get('SELECT response_json FROM upstream_purchase_archive WHERE id=?',detail.id).response_json,raw);
});

test('order.orderCode identifies a missing delivery in the archive and review without marking it delivered',async t=>{
  const {queue,respond,staff,client,buyer,calls}=await setup(t);
  const paid=queue();
  const orderCode='SUPPLIER-ORDER-A001';
  const metadata={success:true,order:{orderCode,status:'completed',productId,quantity:1}};
  assert.equal((await respond(metadata)).state,'review');
  const page=await staff(archive+'?state=review&q='+orderCode.toLowerCase());
  assert.equal(page.total,1);
  const record=page.rows[0];
  assert.equal(record.number,paid.number);
  assert.equal(record.purchaseReference,orderCode);
  const job=(await staff('/api/staff/upstream/products?number='+paid.number)).jobs[0];
  assert.equal(job.evidence.purchaseReference,orderCode);
  const reviewLog=await staff('/api/staff/audit?action=upstream.purchase_review');
  assert.equal(reviewLog.rows[0].details.purchaseReference,orderCode);
  const customer=await client(buyer);
  const status=await customer('/api/pickup/status',200,{code:paid.pickupCode});
  assert.deepEqual(status,{number:paid.number,state:'review'});

  const corrected={...success(undefined),order:{orderCode:'SUPPLIER-ORDER-A002'}};
  await staff('/api/staff/upstream/orders/'+paid.number+'/resolve',200,{
    confirmedPurchase:true,result:corrected,note:'verified simulated replacement'
  });
  const original=await staff(archive+'/'+record.id);
  assert.equal(original.purchaseReference,orderCode);
  assert.deepEqual(JSON.parse(original.jsonText),metadata);
  assert.equal(original.state,'review');
  assert.equal(original.orderState,'succeeded');
  const manual=(await staff(archive+'?q=SUPPLIER-ORDER-A002')).rows[0];
  assert.equal(manual.source,'manual');
  assert.equal(manual.number,paid.number);
  const log=await staff('/api/staff/audit?action=upstream.purchase_review_resolved');
  assert.equal(log.rows[0].details.purchaseReference,'SUPPLIER-ORDER-A002');
  assert.equal((await staff(archive+'?q='+orderCode)).total,1);
  assert.equal(calls.length,1);
});

test('nested order number takes precedence over flat references in merchant searches and audit only',async t=>{
  const {queue,respond,staff,client,buyer}=await setup(t);
  const paid=queue();
  const result={...success('LEGACY-REF'),order_id:'OLDER-REF',order:{orderCode:'NEW-REF',status:'completed'},
    extra:{orderCode:'IGNORE-NESTED-METADATA'}};
  assert.equal((await respond(result)).state,'succeeded');
  const page=await staff(archive+'?q=NEW-REF');
  assert.equal(page.total,1);
  assert.equal(page.rows[0].purchaseReference,'NEW-REF');
  const detail=await staff(archive+'/'+page.rows[0].id);
  assert.equal(detail.purchaseReference,'NEW-REF');
  for (const ref of ['new-ref','LEGACY-REF']) {
    const jobs=(await staff('/api/staff/upstream/products?number='+ref)).jobs;
    assert.equal(jobs.length,1);
    assert.equal(jobs[0].number,paid.number);
    assert.equal(jobs[0].purchaseReference,'NEW-REF');
    assert.equal((await staff(archive+'?q='+ref)).rows[0].purchaseReference,'NEW-REF');
  }
  const log=await staff('/api/staff/audit?action=upstream.purchase_succeeded');
  assert.equal(log.rows[0].subject,paid.number);
  assert.equal(log.rows[0].details.purchaseReference,'NEW-REF');
  const customer=await client(buyer);
  const status=await customer('/api/pickup/status',200,{code:paid.pickupCode});
  const purchase=await customer('/api/orders/purchase/'+paid.number);
  assert.equal(status.state,'succeeded');
  assert.doesNotMatch(JSON.stringify([status,purchase]),/NEW-REF|OLDER-REF|IGNORE-NESTED-METADATA|orderCode/);
});

test('numeric order.orderCode remains exact on failed responses and unrelated fields cannot become references',async t=>{
  const {queue,respond,staff}=await setup(t);
  const paid=queue();
  const code='98765432101234567891';
  const raw='{"success":false,"order":{"orderCode":'+code+'},"error":"unavailable"}';
  assert.equal((await respond(raw,409)).state,'review');
  const matches=await staff(archive+'?q='+code);
  assert.equal(matches.total,1);
  assert.equal(matches.rows[0].purchaseReference,code);
  const detail=await staff(archive+'/'+matches.rows[0].id);
  assert.equal(detail.jsonText,raw);
  assert.equal(detail.purchaseReference,code);
  const job=(await staff('/api/staff/upstream/products?number='+paid.number)).jobs[0];
  assert.equal(job.evidence.purchaseReference,code);
  queue();
  await respond({success:false,order:{orderCode:' '},order_id:'FLAT-FALLBACK',
    auxiliary:{order:{orderCode:'IGNORE-REF'}}});
  assert.equal((await staff(archive+'?q=FLAT-FALLBACK')).rows[0].purchaseReference,'FLAT-FALLBACK');
  assert.equal((await staff(archive+'?q=IGNORE-REF')).total,0);
});

test('supplier JSON preserves extra fields and exact numbers, with no response body in search or buyer data',async t=>{
  const {queue,respond,client,staff,buyer,calls}=await setup(t);
  const order=queue();
  const raw=JSON.stringify({...success('ORDER-EXACT'),batch:'placeholder'},null,2)
    .replace('"placeholder"','12345678901234567890');
  assert.equal((await respond(raw)).state,'succeeded');
  const page=await staff(archive+'?q=ORDER-EXACT');
  assert.equal(page.total,1);
  assert.doesNotMatch(JSON.stringify(page),/jsonText|staff-only|VOUCHER|requestKey|12345678901234567890/);
  const row=page.rows[0];
  assert.equal(row.number,order.number);
  assert.equal(row.source,'upstream');
  assert.equal(row.hasJson,true);
  assert.equal(row.httpStatus,200);
  assert.equal(row.purchaseReference,'ORDER-EXACT');
  const detail=await staff(archive+'/'+row.id);
  assert.equal(detail.jsonText,raw);
  assert.equal(detail.redacted,false);
  assert.equal(detail.responseHash,createHash('sha256').update(raw).digest('hex'));
  assert.equal(detail.requestKey,calls[0]);
  const customer=await client(buyer);
  const status=await customer('/api/pickup/status',200,{code:order.pickupCode});
  const purchase=await customer('/api/orders/purchase/'+order.number);
  assert.equal(status.result.items[0].code,'VOUCHER-ORDER-EXACT');
  assert.doesNotMatch(JSON.stringify([purchase,status]),/staff-only|jsonText|responseHash|12345678901234567890/);
  assert.equal(calls.length,1);
});

test('HTTP 500 remains visible for a failed purchase without a supplier order code',async t=>{
  const {queue,respond,staff,calls}=await setup(t);
  const {number}=queue();
  const response={success:false,lang:'vi',message:'Khong the xu ly giao dich luc nay'};
  assert.equal((await respond(response,500)).state,'review');
  const {jobs}=await staff('/api/staff/upstream/products?number='+number);
  assert.equal(jobs[0].httpStatus,500);
  assert.equal(jobs[0].purchaseReference,null);
  const {rows}=await staff(archive+'?q='+number);
  assert.equal(rows[0].httpStatus,500);
  const detail=await staff(archive+'/'+rows[0].id);
  assert.equal(detail.httpStatus,500);
  assert.deepEqual(JSON.parse(detail.jsonText),response);
  assert.equal(calls.length,1);
});

test('the original error response remains available after a separate manual delivery is recorded',async t=>{
  const {queue,respond,staff,owner,calls}=await setup(t);
  const order=queue();
  const failure={success:false,order_id:'UP-DENIED',message:'supplier investigation',lines:[{reason:'out of stock'}]};
  assert.equal((await respond(failure,409)).state,'review');
  const first=(await staff(archive+'?state=review')).rows[0];
  assert.equal(first.httpStatus,409);
  assert.equal(first.purchaseReference,'UP-DENIED');
  const result=success('UP-REPLACEMENT');
  const path='/api/staff/upstream/orders/'+order.number+'/resolve';
  await staff(path,200,{confirmedPurchase:true,result,note:'internal operator note'});
  const list=await staff(archive+'?q='+order.number);
  assert.equal(list.total,2);
  const original=await staff(archive+'/'+first.id);
  assert.deepEqual(JSON.parse(original.jsonText),failure);
  assert.equal(original.state,'review');
  assert.equal(original.orderState,'succeeded');
  const corrected=list.rows.find(row=>row.source==='manual');
  const manual=await staff(archive+'/'+corrected.id);
  assert.equal(manual.httpStatus,null);
  const {jobs}=await staff('/api/staff/upstream/products?number='+order.number);
  assert.equal(jobs[0].httpStatus,409);
  assert.equal(manual.actor,owner.username);
  assert.equal(manual.state,'succeeded');
  assert.deepEqual(JSON.parse(manual.jsonText),result);
  assert.equal((await staff(archive+'?q=UP-DENIED&state=review')).total,1);
  assert.equal((await staff(archive+'?q=UP-REPLACEMENT&state=succeeded')).total,1);
  assert.equal(calls.length,1);
});

test('automatic retries retain each separate response with a stable request key',async t=>{
  const {queue,respond,staff,calls}=await setup(t,{retrySafe:true});
  const order=queue();
  const first={message:'temporary outage',trace:'fixture-trace'};
  assert.equal((await respond(first,503)).state,'queued');
  const failed=(await staff(archive+'?state=retry')).rows[0];
  assert.equal(failed.attempt,1);
  assert.equal(failed.httpStatus,503);
  const jobs=async()=> (await staff('/api/staff/upstream/products?number='+order.number)).jobs;
  assert.equal((await jobs())[0].httpStatus,503);
  const confirmation=success('RETRY-SUCCESS');
  // Let the real retry delay elapse without altering private queue tables.
  await delay(2100);
  assert.equal((await respond(confirmation)).state,'succeeded');
  const rows=(await staff(archive+'?q='+order.number)).rows;
  assert.equal(rows.length,2);
  const latest=rows.find(row=>row.attempt===2);
  assert.equal(latest.httpStatus,200);
  assert.equal((await jobs())[0].httpStatus,200);
  const before=await staff(archive+'/'+failed.id);
  const after=await staff(archive+'/'+latest.id);
  assert.deepEqual(JSON.parse(before.jsonText),first);
  assert.deepEqual(JSON.parse(after.jsonText),confirmation);
  assert.equal(before.requestKey,after.requestKey);
  assert.deepEqual(calls,[before.requestKey,before.requestKey]);
});

test('review records remain searchable after refund and invalid responses cannot masquerade as JSON',async t=>{
  const {queue,respond,staff,calls}=await setup(t);
  const order=queue();
  const raw='{"success":false,"purchase_id":12345678901234567890,"error":"not available"}';
  assert.equal((await respond(raw)).state,'review');
  await staff('/api/staff/orders/purchase/'+order.number+'/refund',200,
    {reason:'demo cancellation after verification',confirmedNotPurchased:true});
  const matches=await staff(archive+'?q=12345678901234567890');
  assert.equal(matches.total,1);
  assert.equal(matches.rows[0].purchaseReference,'12345678901234567890');
  assert.equal(matches.rows[0].orderState,'refunded');
  assert.equal((await staff(archive+'/'+matches.rows[0].id)).jsonText,raw);

  const invalid=queue();
  const html='<html>unexpected reply</html>';
  assert.equal((await respond(html)).state,'review');
  const {rows}=await staff(archive+'?q='+invalid.number);
  assert.equal(rows.length,1);
  const detail=await staff(archive+'/'+rows[0].id);
  assert.equal(detail.hasJson,false);
  assert.equal(detail.jsonText,null);
  assert.equal(detail.errorCode,'upstream_invalid_json');
  assert.equal(detail.responseHash,createHash('sha256').update(html).digest('hex'));
  assert.equal(calls.length,2);
});

test('search covers all matching supplier records and paginates without duplicates',async t=>{
  const {queue,respond,staff}=await setup(t);
  const numbers=[];
  for (let i=0;i<21;i++) {
    numbers.push(queue().number);
    assert.equal((await respond(success('REF-'+String(i).padStart(3,'0')))).state,'succeeded');
  }
  const first=await staff(archive+'?q=ref-&page=1');
  const second=await staff(archive+'?q=ref-&page=2');
  assert.equal(first.total,21);
  assert.equal(first.pages,2);
  assert.equal(first.rows.length,20);
  assert.equal(second.rows.length,1);
  assert.deepEqual([...first.rows,...second.rows].map(row=>row.number).sort(),numbers.sort());
  for (const q of ['采购样品',productId,'ArchiveBuyer']) {
    assert.equal((await staff(archive+'?q='+encodeURIComponent(q))).total,21);
  }
  assert.equal((await staff(archive+'?q=REF-017')).total,1);
  assert.equal((await staff(archive+'?q=staff-only-price')).total,0);
  assert.equal((await staff(archive+'?state=review')).total,0);
});

test('only operators and owners see purchase details, with sensitive fields masked and reads audited',async t=>{
  const {queue,respond,client,staff,users,buyer,owner}=await setup(t);
  queue();
  const raw={...success('SENSITIVE'),api_key:fixtureKey,metadata:{authorization:'Bearer mock-secret'}};
  assert.equal((await respond(raw)).state,'succeeded');
  const row=(await staff(archive)).rows[0],detailPath=archive+'/'+row.id;
  const ops=await users.create('ArchiveOps','fixtures-demo','operations');
  const support=await users.create('ArchiveSupport','fixtures-demo','support');
  const finance=await users.create('ArchiveFinance','fixtures-demo','finance');
  for (const account of [null,buyer,support,finance]) {
    const get=await client(account);
    for (const path of [archive,detailPath]) {
      const rejected=await get(path,account?403:401);
      assert.doesNotMatch(JSON.stringify(rejected),/staff-only|VOUCHER|SENSITIVE|mock-secret/);
    }
  }
  for (const get of [staff,await client(ops)]) {
    const detail=await get(detailPath);
    assert.equal(detail.redacted,true);
    assert.ok(!JSON.stringify(detail).includes(fixtureKey));
    assert.doesNotMatch(detail.jsonText,/mock-secret/);
    assert.equal(JSON.parse(detail.jsonText).supplier.settlement,'staff-only-price');
  }
  const audit=await staff('/api/staff/audit?action=upstream.archive_read');
  assert.equal(audit.total,2);
  assert.deepEqual(audit.rows.map(row=>row.actor).sort(),[owner.username,ops.username].sort());
  assert.ok(audit.rows.every(row=>row.date>0));
  assert.doesNotMatch(JSON.stringify(audit.rows),/staff-only|VOUCHER|mock-secret|jsonText|synthetic-supplier/);
});
