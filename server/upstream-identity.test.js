'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {createShop}=require('./http');
const {indexPastDeliveries}=require('./upstream-identity');

const digest=value=>createHash('sha256').update(value).digest('hex');
const receipt=(purchase_id,...codes)=>({success:true,product_id:'FIXTURE',quantity:2,purchase_id,
  items:codes.map(code=>({code}))});

async function fixture(t) {
  const requests=[];
  let response;
  // Exercise the adapter through an in-process transport. No HTTP listener or supplier connection.
  const shop=createShop({filename:':memory:',sandbox:true,upstreamOptions:{
    purchaseMode:'live',apiKey:'private-fixture-key',retrySafe:true,
    pickupSecrets:{v1:'fixture-only-for-identity-tests-'.repeat(2)},activePickupSecretVersion:'v1',
    fetchImpl:async(_url,options)=>{
      requests.push(options.headers['idempotency-key']);
      return response;
    }
  }});
  const {users,goods,financial,pay,upstream,orders,db}=shop;
  t.after(()=>db.close());
  const owner=await users.create('IdentityOwner','fixtures-demo','owner');
  const buyers=await Promise.all(['Alpha','Beta'].map(name=>users.create(name,'fixtures-demo')));
  buyers.forEach(buyer=>financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:5000,
    requestId:'fund-'+buyer.id,note:'测试预付'}));
  const product=goods.save(owner,{name:'测试兑换码',category:'测试',listed:true,variants:[{name:'标准',priceCents:100}]});
  upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'FIXTURE'});
  function queue(buyer) {
    const checkout=pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
    const paid=pay.purchase(buyer,{requestId:checkout.requestId,productId:product.id,sku:product.variants[0].id,
      quantity:2,revision:checkout.product.revision,amountCents:200});
    pay.acknowledgePurchase(buyer,paid.number);
    assert.equal(upstream.redeem(paid.pickupCode).state,'queued');
    return paid;
  }
  async function submit(buyer,result,state='review',httpStatus=200) {
    const paid=queue(buyer);
    response=Response.json(result,{status:httpStatus});
    assert.deepEqual(await upstream.runOne(),{number:paid.number,state});
    return paid;
  }
  function resolve(order,result) {
    return upstream.resolveReview(owner,order.number,{result,confirmedPurchase:true,note:'private-review-note'});
  }
  function pending(order,code) {
    const {number,pickupCode}=order;
    assert.deepEqual(upstream.status(pickupCode),{number,state:'review'});
    assert.deepEqual(upstream.redeem(pickupCode),{number,state:'review'});
    const task=upstream.jobs(number)[0];
    assert.equal(task.errorCode,code);
    assert.equal(task.attempts,1);
    assert.equal(db.get('SELECT response_json FROM upstream_purchase_jobs WHERE order_id=?',number).response_json,null);
    const job=db.get('SELECT state,result FROM delivery_jobs WHERE order_id=?',number);
    assert.equal(job.state,'failed');
    assert.equal(job.result,null);
    assert.equal(db.get('SELECT count(*) AS n FROM upstream_delivery_keys WHERE order_id=?',number).n,0);
    assert.equal(db.get(`SELECT count(*) AS n FROM audit_log WHERE subject=?
      AND action IN ('upstream.purchase_succeeded','upstream.purchase_review_resolved')`,number).n,0);
    return task;
  }
  return {buyers,requests,upstream,orders,pay,db,queue,submit,resolve,pending};
}

test('repeated supplier references cannot serve another buyer via automatic or manual delivery',async t=>{
  const {buyers:[a,b],requests,upstream,pay,db,submit,resolve,pending}=await fixture(t);
  const first=await submit(a,receipt(12345,'A1','A2'),'succeeded');
  const second=await submit(b,{...receipt(undefined,'B1','B2'),order_id:' 12345 '});
  pending(second,'upstream_duplicate_purchase');
  assert.throws(()=>resolve(second,receipt('12345','B1','B2')),{status:409,code:'upstream_duplicate_purchase'});
  pending(second,'upstream_duplicate_purchase');
  // The reference and first item were inserted before the second item conflicted.
  assert.throws(()=>resolve(second,receipt('NEW','B1',' A2 ')),{status:409,code:'upstream_duplicate_code'});
  pending(second,'upstream_duplicate_purchase');
  assert.equal(resolve(second,receipt('NEW','B1','B2')).state,'succeeded');
  assert.deepEqual(upstream.status(first.pickupCode).result.items.map(i=>i.code),['A1','A2']);
  assert.deepEqual(upstream.status(second.pickupCode).result.items.map(i=>i.code),['B1','B2']);
  assert.equal(db.get('SELECT count(*) AS n FROM upstream_delivery_keys').n,6);
  assert.equal(pay.wallet(a).balanceCents,4800);
  assert.equal(pay.wallet(b).balanceCents,4800);
  assert.equal(await upstream.runOne(),null);
  assert.equal(requests.length,2);
});

test('nested and legacy numbers for one purchase cannot be used to deliver a different order',async t=>{
  const {buyers:[a,b],submit,pending,resolve}=await fixture(t);
  await submit(a,{...receipt('OLD-001','ONE','TWO'),order:{orderCode:'ORDER-001'}},'succeeded');
  const next=await submit(b,{...receipt('OLD-002','THREE','FOUR'),order:{orderCode:'ORDER-001'}});
  pending(next,'upstream_duplicate_purchase');
  assert.throws(()=>resolve(next,receipt('OLD-001','THREE','FOUR')),{code:'upstream_duplicate_purchase'});
  assert.equal(resolve(next,{...receipt('ORDER-002','THREE','FOUR'),order:{orderCode:'ORDER-002'}}).state,'succeeded');
});

test('manual correction without an explicit ID cannot discard a known duplicate reference',async t=>{
  const {buyers:[a,b],submit,resolve,pending}=await fixture(t);
  await submit(a,receipt('ORIGINAL','A1','A2'),'succeeded');
  const order=await submit(b,receipt('ORIGINAL','B1','B2'));
  pending(order,'upstream_duplicate_purchase');
  assert.throws(()=>resolve(order,receipt(undefined,'B1','B2')),{status:409,code:'upstream_duplicate_purchase'});
  assert.equal(resolve(order,receipt('CORRECTED','B1','B2')).state,'succeeded');
});

test('automatic delivery cannot reuse a manually delivered voucher, even under another supplier reference',async t=>{
  const {buyers:[a,b],orders,requests,upstream,submit,resolve,pending}=await fixture(t);
  const first=await submit(a,{success:false,error:'check purchase'},'review',409);
  assert.equal(resolve(first,receipt('ORDER-A','ALPHA','CAFÉ')).state,'succeeded');
  const second=await submit(b,receipt('ORDER-B','BETA','CAFE\u0301'));
  const task=pending(second,'upstream_duplicate_code');
  assert.equal(task.evidence.purchaseReference,'ORDER-B');
  assert.equal(await upstream.runOne(),null);
  assert.equal(resolve(second,receipt('ORDER-B','BETA','DELTA')).state,'succeeded');
  const detail=orders.record(b,'purchase',second.number);
  assert.deepEqual(detail.snapshot.fulfillment.rows,[['BETA'],['DELTA']]);
  assert.doesNotMatch(JSON.stringify(detail),/ALPHA|CAFÉ|private-review-note|responseHash|requestKey/);
  assert.equal(requests.length,2);
});

test('unconfirmed responses retain a bounded staff evidence summary and expose no supplier credentials',async t=>{
  const {buyers:[buyer],db,orders,requests,upstream,submit,resolve,pending}=await fixture(t);
  const raw={success:false,purchase_id:{key:'private-id'},order_id:'STAFF-REF',error:'private-failure',
    key:'private-fixture-key',manualReview:{note:'private-comment'},items:[{code:'private-token',cost:'private-cost'}]};
  const order=await submit(buyer,raw);
  const task=pending(order,'upstream_unconfirmed');
  assert.deepEqual(task.evidence,{httpStatus:200,responseHash:digest(JSON.stringify(raw)),purchaseReference:'STAFF-REF',
    receivedCount:1});
  assert.equal(task.requestKey,requests[0]);
  const internal=db.all('SELECT details FROM audit_log WHERE subject=?',order.number);
  assert.doesNotMatch(JSON.stringify({task,internal}),/private-/);
  function buyerData() {
    return JSON.stringify([upstream.status(order.pickupCode),orders.record(buyer,'purchase',order.number)]);
  }
  for (const phase of ['review','succeeded']) {
    if (phase==='succeeded') resolve(order,{...receipt('CORRECTED','ALLOWED-A','ALLOWED-B'),key:'private-key'});
    const data=buyerData();
    assert.doesNotMatch(data,/private-|evidence|STAFF-REF|responseHash|requestKey|receivedCount|httpStatus/);
    assert.ok(!data.includes(task.requestKey));
    assert.ok(!data.includes(task.evidence.responseHash));
  }
  assert.equal(requests.length,1);
});

test('legacy indexing preserves prior deliveries, flags duplicates and blocks re-use by future orders',async t=>{
  const {buyers:[a,b],db,queue,submit,pending}=await fixture(t);
  const prior=[queue(a),queue(b)];
  const legacy=[receipt('FIRST','VOUCHER','ONE'),receipt('FIRST','VOUCHER','TWO')];
  prior.forEach(({number},i)=>db.run(`UPDATE upstream_purchase_jobs SET state='succeeded',
    completed_at=?,response_json=? WHERE order_id=?`,i+1,JSON.stringify(legacy[i]),number));
  db.transaction(()=>indexPastDeliveries(db));
  prior.forEach(({number},i)=>{
    const row=db.get('SELECT state,response_json FROM upstream_purchase_jobs WHERE order_id=?',number);
    assert.equal(row.state,'succeeded');
    assert.deepEqual(JSON.parse(row.response_json),legacy[i]);
  });
  const keys=db.all('SELECT * FROM upstream_delivery_keys');
  assert.equal(keys.length,4);
  assert.ok(keys.every(row=>/^[a-f0-9]{64}$/.test(row.fingerprint)));
  assert.equal(keys.find(row=>row.fingerprint===digest('VOUCHER')).order_id,prior[0].number);
  const warnings=db.all("SELECT subject,details FROM audit_log WHERE action='upstream.legacy_duplicate'");
  assert.deepEqual(warnings.map(r=>JSON.parse(r.details).kind).sort(),['code','purchase']);
  assert.ok(warnings.every(r=>r.subject===prior[1].number && JSON.parse(r.details).firstOrder===prior[0].number));
  assert.doesNotMatch(JSON.stringify(warnings),/VOUCHER|FIRST/);
  const order=await submit(b,receipt('FRESH','UNUSED','TWO'));
  pending(order,'upstream_duplicate_code');
});

test('legacy indexing falls back to a supplier order ID when the primary reference is unusable',async t=>{
  const {buyers:[a,b],db,queue,submit,pending}=await fixture(t);
  const legacy=queue(a);
  const data={...receipt('  ','OLD-A','OLD-B'),order_id:'FALLBACK'};
  db.run("UPDATE upstream_purchase_jobs SET state='succeeded',response_json=? WHERE order_id=?",
    JSON.stringify(data),legacy.number);
  db.transaction(()=>indexPastDeliveries(db));
  const index=db.get("SELECT fingerprint FROM upstream_delivery_keys WHERE kind='purchase' AND order_id=?",legacy.number);
  assert.equal(index?.fingerprint,digest('FALLBACK'));
  pending(await submit(b,receipt('FALLBACK','NEW-A','NEW-B')),'upstream_duplicate_purchase');
});

test('malformed supplier references must be corrected or have a valid fallback before delivery',async t=>{
  const {buyers:[a,b],db,submit,resolve,pending}=await fixture(t);
  const invalid='X'.repeat(121);
  const order=await submit(a,receipt(invalid,'A','B'));
  const task=pending(order,'upstream_invalid_reference');
  assert.doesNotMatch(JSON.stringify(task),/X{121}/);
  for (const value of [invalid,' ',{secret:'private'},[]]) {
    assert.throws(()=>resolve(order,receipt(value,'A','B')),{status:400,code:'upstream_invalid_reference'});
    pending(order,'upstream_invalid_reference');
  }
  assert.equal(resolve(order,{...receipt(invalid,'A','B'),order_id:'VALID'}).state,'succeeded');
  const key=db.get("SELECT fingerprint FROM upstream_delivery_keys WHERE kind='purchase' AND order_id=?",order.number);
  assert.equal(key.fingerprint,digest('VALID'));
  pending(await submit(b,receipt('VALID','C','D')),'upstream_duplicate_purchase');
  await submit(a,receipt(null,'E','F'),'succeeded');
  await submit(b,receipt(undefined,'G','H'),'succeeded');
});
