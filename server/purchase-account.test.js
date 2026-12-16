'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createShop}=require('./http');
const {commerce}=require('./commerce');
const {upstreamFulfillment}=require('./upstream-fulfillment');

const credentials={A:'fake-supplier-account-A',B:'fake-supplier-account-B'};

async function fixture(t) {
  const requests=[];
  const replies=[];
  // Even the live adapter uses only an in-process transport and synthetic credentials.
  const options={
    purchaseMode:'live',requireWorker:true,retrySafe:true,apiKey:credentials.A,
    pickupSecrets:{v1:'test-only-first-pickup-signing-key',v2:'test-only-second-pickup-signing-key'},
    activePickupSecretVersion:'v1',
    fetchImpl:async(_url,{headers,body})=>{
      const payload=JSON.parse(body);
      const account=Object.keys(credentials).find(k=>credentials[k]===payload.key);
      requests.push({account,requestKey:headers['idempotency-key']});
      return replies.shift() || Response.json({success:true,product_id:payload.product_id,
        purchase_id:'RECEIPT-'+requests.length,items:[{code:'DEMO-'+requests.length}]});
    }
  };
  const shop=createShop({filename:':memory:',publicOrigin:'',upstreamOptions:options});
  const {db,goods,users,financial}=shop;
  t.after(()=>db.close());
  const make=(account,overrides={})=>upstreamFulfillment(db,goods,{...options,apiKey:credentials[account],...overrides});
  const owner=await users.create('AccountOwner','fixtures-demo','owner');
  const buyer=await users.create('AccountBuyer','fixtures-demo');
  financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:1000,note:'测试额度',requestId:'test-only'});
  const product=goods.save(owner,{name:'商品',category:'测试',listed:true,variants:[{name:'标准',priceCents:100}]});
  shop.upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'TEST-PRODUCT'});
  function buy(api=shop.upstream) {
    const pay=commerce(db,goods,{upstream:api});
    const quote=pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
    const paid=pay.purchase(buyer,{productId:product.id,sku:product.variants[0].id,quantity:1,
      revision:quote.product.revision,requestId:quote.requestId,amountCents:100});
    pay.acknowledgePurchase(buyer,paid.number);
    return paid;
  }
  const job=number=>db.get('SELECT * FROM upstream_purchase_jobs WHERE order_id=?',number);
  const a=make('A'),b=make('B');
  a.health.heartbeat();
  return {...shop,make,a,b,buy,buyer,owner,job,requests,replies};
}

test('switching both API and worker before redemption cannot rebind an already paid code',async t=>{
  const {a,b,buy,make,job,requests,db,buyer,orders,pay}=await fixture(t);
  const paid=buy();
  const binding=db.get('SELECT purchase_account FROM pickup_codes WHERE order_id=?',paid.number).purchase_account;
  assert.match(binding,/^[0-9a-f]{64}$/);
  assert.throws(()=>db.run('UPDATE pickup_codes SET purchase_account=NULL WHERE order_id=?',paid.number),/immutable/);
  const newApi=make('B');
  newApi.health.publishConfig();
  b.health.heartbeat();
  assert.equal(newApi.health.accepting(),true);
  assert.equal(newApi.redeem(paid.pickupCode).state,'queued');
  const queued=job(paid.number);
  assert.equal(queued.attempts,0);
  assert.equal(await b.runOne(),null);
  assert.deepEqual(job(paid.number),queued);
  assert.equal(requests.length,0);
  assert.equal(newApi.health.report().accountBlocked,1);
  assert.equal(newApi.health.report().status,'degraded');
  assert.equal(newApi.jobs(paid.number)[0].accountBlocked,true);
  a.health.publishConfig();
  a.health.heartbeat();
  assert.equal(a.health.report().accountBlocked,0);
  assert.equal(a.jobs(paid.number)[0].accountBlocked,false);
  assert.deepEqual(await a.runOne(),{number:paid.number,state:'succeeded'});
  assert.equal(a.health.report().status,'ok');
  assert.deepEqual(requests.map(r=>r.account),['A']);
  assert.equal(pay.wallet(buyer).balanceCents,900);
  const output=[paid,newApi.jobs(),newApi.health.report(),newApi.status(paid.pickupCode),
    orders.record(buyer,'purchase',paid.number),db.all('SELECT * FROM audit_log')];
  assert.ok(!JSON.stringify(output).includes(binding));
  output.push(db.all('SELECT * FROM pickup_codes'),db.all('SELECT * FROM upstream_purchase_archive'),job(paid.number),
    db.all('SELECT * FROM delivery_worker'),db.all('SELECT * FROM store_options'));
  assert.doesNotMatch(JSON.stringify(output),/fake-supplier-account-|test-only-(first|second)-pickup-signing-key/);
});

test('mismatched worker skips queued orders and still processes its own newer orders',async t=>{
  const {upstream,a,b,make,buy,requests,job,db}=await fixture(t);
  const old=buy();
  upstream.redeem(old.pickupCode);
  db.run('UPDATE upstream_purchase_jobs SET run_after=0 WHERE order_id=?',old.number);
  const queued=job(old.number);
  b.health.heartbeat();
  assert.equal(upstream.health.report().state,'mismatch');
  assert.equal(await b.runOne(),null);
  assert.throws(()=>buy(),{code:'upstream_worker_unavailable'});
  const newApi=make('B');
  newApi.health.publishConfig();
  const next=buy(newApi);
  newApi.redeem(next.pickupCode);
  assert.deepEqual(await b.runOne(),{number:next.number,state:'succeeded'});
  assert.deepEqual(job(old.number),queued);
  assert.equal(await b.runOne(),null);
  a.health.publishConfig();
  a.health.heartbeat();
  assert.deepEqual(await a.runOne(),{number:old.number,state:'succeeded'});
  assert.deepEqual(requests.map(r=>r.account),['B','A']);
  assert.equal(await a.runOne(),null);
});

test('a queued retry stays on the original account and reuses its idempotency key',async t=>{
  const {a,b,buy,job,db,requests,replies,pay,buyer}=await fixture(t);
  const paid=buy();
  a.redeem(paid.pickupCode);
  replies.push(Response.json({error:'temporary'},{status:503}));
  assert.equal((await a.runOne()).state,'queued');
  db.run('UPDATE upstream_purchase_jobs SET run_after=0 WHERE order_id=?',paid.number);
  const retry=job(paid.number);
  assert.equal(retry.attempts,1);
  b.health.publishConfig();
  b.health.heartbeat();
  assert.equal(await b.runOne(),null);
  assert.deepEqual(job(paid.number),retry);
  assert.equal(requests.length,1);
  assert.equal(db.get('SELECT count(*) AS n FROM upstream_purchase_archive').n,1);
  a.health.publishConfig();
  a.health.heartbeat();
  assert.equal((await a.runOne()).state,'succeeded');
  assert.deepEqual(requests.map(r=>r.account),['A','A']);
  assert.equal(requests[0].requestKey,requests[1].requestKey);
  assert.equal(pay.wallet(buyer).balanceCents,900);
});

test('rotating the signing key and changing the retry setting do not change the purchasing account',async t=>{
  const {buy,make,requests}=await fixture(t);
  const paid=buy();
  const rotated=make('A',{activePickupSecretVersion:'v2',retrySafe:false});
  rotated.health.publishConfig();
  rotated.health.heartbeat();
  assert.equal(rotated.pickupForOrder(paid.number).code,paid.pickupCode);
  rotated.redeem(paid.pickupCode);
  assert.equal((await rotated.runOne()).state,'succeeded');
  assert.deepEqual(requests.map(r=>r.account),['A']);
});

test('mock and supplier queues stay separate even if configured with the same dummy key',async t=>{
  const {a,buy,make,requests}=await fixture(t);
  const live=buy();
  a.redeem(live.pickupCode);
  const mock=make('A',{purchaseMode:'mock'});
  mock.health.publishConfig();
  mock.health.heartbeat();
  assert.equal(await mock.runOne(),null);
  const demo=buy(mock);
  mock.redeem(demo.pickupCode);
  a.health.publishConfig();
  a.health.heartbeat();
  assert.deepEqual(await a.runOne(),{number:live.number,state:'succeeded'});
  assert.equal(await a.runOne(),null);
  const secondMock=make('B',{purchaseMode:'mock'});
  secondMock.health.publishConfig();
  secondMock.health.heartbeat();
  assert.deepEqual(await secondMock.runOne(),{number:demo.number,state:'succeeded'});
  assert.equal(secondMock.status(demo.pickupCode).result.mode,'mock');
  assert.deepEqual(requests.map(r=>r.account),['A']);
});

test('a worker still on A stops when the API alone switches to B',async t=>{
  const {a,buy,make,job,requests}=await fixture(t);
  const paid=buy();
  a.redeem(paid.pickupCode);
  const original=job(paid.number);
  const newApi=make('B');
  newApi.health.publishConfig();
  // A reporting its own heartbeat must not overwrite the API declaration.
  a.health.heartbeat();
  assert.equal(newApi.health.report().state,'mismatch');
  assert.equal(await a.runOne(),null);
  assert.deepEqual(job(paid.number),original);
  assert.deepEqual(requests,[]);
  a.health.publishConfig();
  a.health.heartbeat();
  assert.deepEqual(await a.runOne(),{number:paid.number,state:'succeeded'});
  assert.deepEqual(requests.map(r=>r.account),['A']);
});

test('an account-blocked retry can be held for manual reconciliation without a new request',async t=>{
  const {owner,buyer,buy,a,b,upstream,db,job,requests,replies,refunds,pay}=await fixture(t);
  const paid=buy();
  upstream.redeem(paid.pickupCode);
  assert.throws(()=>a.holdForReview(owner,paid.number),{status:409});
  replies.push(Response.json({error:'temporary'},{status:503}));
  assert.equal((await a.runOne()).state,'queued');
  b.health.publishConfig();
  b.health.heartbeat();
  assert.equal(b.holdForReview(owner,paid.number).state,'review');
  assert.throws(()=>b.holdForReview(owner,paid.number),{status:409});
  assert.equal(job(paid.number).error_code,'upstream_account_mismatch');
  assert.equal(b.health.report().accountBlocked,0);
  assert.equal(b.health.report().review,1);
  assert.equal(b.status(paid.pickupCode).state,'review');
  const log=db.get("SELECT actor_id,details FROM audit_log WHERE subject=? AND action='upstream.purchase_review'",paid.number);
  assert.equal(log.actor_id,owner.id);
  assert.equal(JSON.parse(log.details).previousError,'upstream_http_transient');
  a.health.publishConfig();
  a.health.heartbeat();
  db.run('UPDATE upstream_purchase_jobs SET run_after=0 WHERE order_id=?',paid.number);
  assert.equal(await a.runOne(),null);
  assert.equal(requests.length,1);
  assert.throws(()=>refunds.refund(owner,paid.number,{reason:'unverified'}),{code:'refund_confirmation_required'});
  refunds.refund(owner,paid.number,{reason:'confirmed no sale',confirmedNotPurchased:true});
  assert.equal(pay.wallet(buyer).balanceCents,1000);
  assert.equal(a.status(paid.pickupCode).state,'refunded');
});
