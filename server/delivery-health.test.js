'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createShop}=require('./http');
const {upstreamFulfillment}=require('./upstream-fulfillment');
const {verifySnapshot,privateDirectory,scheduleBackups}=require('./backups');

const options={purchaseMode:'mock',pickupSecrets:{v1:'local-merchant-healthcheck-test-only-v1'},
  activePickupSecretVersion:'v1',apiKey:'fake',retrySafe:false,requireWorker:true,
  fetchImpl:()=>assert.fail('no external requests')};

async function fixture(t) {
  const shop=createShop({filename:':memory:',upstreamOptions:options,publicOrigin:''});
  t.after(()=>shop.db.close());
  const {users,goods,upstream,pay,financial}=shop;
  const owner=await users.create('PulseOwner','fixtures-demo','owner');
  const buyer=await users.create('PulseBuyer','fixtures-demo');
  financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:5000,requestId:'fixture',note:'test'});
  const product=goods.save(owner,{name:'Fixture',category:'Demo',listed:true,variants:[{name:'One',priceCents:200}]});
  upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'TEST'});
  function buy() {
    const c=pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
    return pay.purchase(buyer,{productId:product.id,sku:product.variants[0].id,quantity:1,revision:c.product.revision,
      requestId:c.requestId,amountCents:200,answers:{}});
  }
  return {...shop,buy,buyer};
}

test('offline or mismatched workers block new upstream debits and are visible in health',async t=>{
  const {db,server,goods,upstream,buy,buyer,pay}=await fixture(t);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const get=path=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+path);
  try {
    assert.equal((await get('health')).status,503);
    assert.equal((await get('staff/delivery-health')).status,401);
    assert.throws(buy,{code:'upstream_worker_unavailable'});
    const other=upstreamFulfillment(db,goods,{...options,retrySafe:true});
    other.health.heartbeat();
    assert.equal(upstream.health.report().state,'mismatch');
    assert.throws(buy,{code:'upstream_worker_unavailable'});
    upstream.health.heartbeat();
    assert.equal((await get('health')).status,200);
    db.run('UPDATE delivery_worker SET updated_at=?',Date.now()-46000);
    assert.throws(buy,{code:'upstream_worker_unavailable'});
    assert.equal(pay.wallet(buyer).balanceCents,5000);
    assert.equal(db.get('SELECT count(*) AS n FROM orders').n,0);
    upstream.health.heartbeat();
    assert.ok(buy().pickupCode);
    assert.equal(pay.wallet(buyer).balanceCents,4800);
    upstream.health.heartbeat(null,false);
    const stopped=await get('health');
    assert.equal(stopped.status,503);
    assert.deepEqual(await stopped.json(),{status:'degraded',mode:'payments_off',delivery:'offline'});
  } finally {await new Promise(resolve=>server.close(resolve));}
});

test('unconfigured workers do not consume a queued purchase, late work is signalled and recoverable',async t=>{
  const {upstream,goods,db,buy}=await fixture(t);
  upstream.health.heartbeat();
  const paid=buy();
  upstream.redeem(paid.pickupCode);
  const disabled=upstreamFulfillment(db,goods,{...options,purchaseMode:'off'});
  disabled.health.heartbeat();
  assert.equal(await disabled.runOne(),null);
  assert.equal(upstream.health.report().state,'unconfigured');
  assert.equal(upstream.jobs()[0].attempts,0);
  assert.equal(upstream.jobs()[0].state,'queued');
  db.run('UPDATE upstream_purchase_jobs SET run_after=?',Date.now()-121000);
  upstream.health.heartbeat();
  assert.equal(upstream.health.report().overdue,true);
  assert.equal((await upstream.runOne()).state,'succeeded');
  assert.equal(upstream.health.report().status,'ok');
  assert.equal(upstream.jobs()[0].attempts,1);
  const wrong=upstreamFulfillment(db,goods,{...options,pickupSecrets:{v1:'wrong-signing-key-fixture-now-disabled'}});
  assert.equal(wrong.ready(),false);
  assert.throws(()=>wrong.pickupForOrder(paid.number),{code:'pickup_key_mismatch'});
});

test('backup checks include database mode, account ledgers, private path and visible failure state',async t=>{
  const {upstream,db,buyer}=await fixture(t);
  assert.throws(()=>privateDirectory(__dirname),{status:400});
  assert.throws(()=>privateDirectory('relative'),{status:400});
  const stop=scheduleBackups({},()=>assert.fail('no directory configured'));
  stop();
  const source={prepare:sql=>({get:()=>db.get(sql)})};
  assert.equal(verifySnapshot(source,'payments_off').buyers,1);
  assert.throws(()=>verifySnapshot(source,'sandbox'),{status:409});
  db.run('UPDATE users SET balance_cents=1 WHERE id=?',buyer.id);
  assert.throws(()=>verifySnapshot(source,'payments_off'),{status:409});
  upstream.health.heartbeat({state:'failed',at:Date.now()});
  assert.equal(upstream.health.report().status,'degraded');
  upstream.health.heartbeat({state:'verified',at:Date.now()});
  assert.equal(upstream.health.report().status,'ok');
});
