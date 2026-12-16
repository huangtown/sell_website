'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createShop}=require('./http');
const {upstreamFulfillment}=require('./upstream-fulfillment');

const purchasePath='/staff/upstream/purchase-settings';
const stockPath='/staff/upstream/stock/settings';
const keys={first:'fixture-purchase-account-A',second:'fixture-purchase-account-B'};
const signingKey='fixture-only-pickup-signing-value';
const supplierId='FIXTURE-SUPPLIER-PRODUCT';

async function fixture(t,{sandbox=false,signing=true,stockSync=false,send}={}) {
  const requests=[],stockRequests=[];
  const options={purchaseMode:'off',requireWorker:true,pickupSecrets:signing?{v1:signingKey}:{},
    activePickupSecretVersion:'v1',apiKey:'',retrySafe:false,stockSync,
    fetchImpl:async(_url,{body,headers})=>{
      const {key,product_id:productId}=JSON.parse(body);
      requests.push({key,requestKey:headers['idempotency-key']});
      const result=()=>Response.json({success:true,product_id:productId,
        purchase_id:'TEST-ORDER-'+requests.length,items:[{code:'TEST-ITEM-'+requests.length}]});
      return send?send(result):result();
    },stockFetchImpl:async(url,{method})=>{
      assert.equal(method,'GET');
      stockRequests.push(new URL(url).searchParams.get('key'));
      return Response.json({products:[{productId:supplierId,availability:{available:10,sold:12}}]});
    }
  };
  const shop=createShop({filename:':memory:',sandbox,publicOrigin:'',upstreamOptions:options});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>shop.server.close(resolve));
    shop.db.close();
  });
  async function client(role) {
    const user=await shop.users.create('Settings-'+role,'fixture-password',role);
    const {token}=await shop.users.login(user.username,'fixture-password');
    return {user,call:async(path,method='GET',input,expected=200)=>{
      const response=await fetch('http://127.0.0.1:'+shop.server.address().port+'/api'+path,{
        method,headers:{cookie:'fold_session='+token,'x-fold-request':'1','content-type':'application/json'},
        body:input===undefined?undefined:JSON.stringify(input)
      });
      const data=await response.json();
      assert.equal(response.status,expected,JSON.stringify(data));
      assert.doesNotMatch(JSON.stringify(data),/fixture-purchase-account-|fixture-only-pickup-signing-value/);
      return data;
    }};
  }
  const {user:owner,call}=await client('owner');
  const save=(revision,mode,extra,expected)=>call(purchasePath,'PUT',{revision,mode,retrySafe:false,...extra},expected);
  const product=shop.goods.save(owner,{name:'测试商品',category:'测试',listed:true,variants:[{name:'标准',priceCents:100}]});
  shop.upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:supplierId});
  const buyer=await shop.users.create('Settings-buyer','fixture-password');
  shop.financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:500,note:'测试余额',requestId:'fixture-credit'});
  function buy() {
    const checkout=shop.pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
    const paid=shop.pay.purchase(buyer,{productId:product.id,sku:product.variants[0].id,quantity:1,
      revision:checkout.product.revision,requestId:checkout.requestId,amountCents:100});
    shop.pay.acknowledgePurchase(buyer,paid.number);
    return paid;
  }
  const worker=(key)=>upstreamFulfillment(shop.db,shop.goods,{...options,purchaseMode:'live',apiKey:key});
  return {shop,client,call,save,buy,requests,stockRequests,worker};
}

test('the owner can switch purchase credentials without rebinding queued orders',async t=>{
  const {shop,call,client,save,buy,worker,requests}=await fixture(t);
  const operation=await client('operations');
  await operation.call(purchasePath,'GET',undefined,403);
  await operation.call(purchasePath,'PUT',{revision:0,mode:'live',retrySafe:false},403);
  assert.equal((await call(purchasePath)).mode,'off');
  assert.equal((await save(0,'live',{},400)).code,'purchase_key_missing');
  const first=await save(0,'live',{apiKey:keys.first});
  assert.equal(first.keySource,'saved');
  assert.equal(first.ready,true);
  assert.equal(first.health.state,'offline');
  const firstWorker=worker(keys.first);
  firstWorker.health.heartbeat();
  const old=buy();
  shop.upstream.redeem(old.pickupCode);
  const changed=await save(1,'live',{apiKey:keys.second});
  assert.equal(changed.health.state,'mismatch');
  assert.equal(changed.health.accountBlocked,1);
  assert.equal(await firstWorker.runOne(),null);
  assert.throws(buy,{code:'upstream_worker_unavailable'});
  const secondWorker=worker(keys.second);
  secondWorker.health.heartbeat();
  assert.equal((await call(purchasePath)).health.state,'ready');
  assert.equal(await secondWorker.runOne(),null);
  assert.deepEqual(requests,[]);
  const next=buy();
  shop.upstream.redeem(next.pickupCode);
  assert.equal((await secondWorker.runOne()).number,next.number);
  assert.deepEqual(requests.map(r=>r.key),[keys.second]);
  assert.equal(shop.upstream.jobs(old.number)[0].attempts,0);
  assert.equal(shop.upstream.pickupForOrder(old.number).code,old.pickupCode);
  const stored=shop.db.all('SELECT data FROM store_options');
  const audit=shop.db.all("SELECT details FROM audit_log WHERE action='store.purchase_settings'");
  assert.equal(audit.length,2);
  assert.doesNotMatch(JSON.stringify([stored,audit]),/fixture-purchase-account-|fixture-only-pickup-signing-value/);
  assert.equal((await save(1,'off',{},409)).code,'purchase_settings_changed');
  const disabled=await save(2,'off',{clearApiKey:true});
  assert.equal(disabled.mode,'off');
  assert.equal(disabled.keySource,'none');
  assert.throws(buy,{code:'upstream_not_configured'});
});

test('a running request retains its configuration and blocks a conflicting save',async t=>{
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const {shop,save,buy,worker,requests}=await fixture(t,{send:async result=>{
    started.resolve();
    await finish.promise;
    return result();
  }});
  await save(0,'live',{apiKey:keys.first});
  const process=worker(keys.first);
  process.health.heartbeat();
  const order=buy();
  shop.upstream.redeem(order.pickupCode);
  const work=process.runOne();
  try {
    await Promise.race([started.promise,work.then(()=>assert.fail('Expected an in-flight request'))]);
    assert.equal((await save(1,'off',{},409)).code,'purchase_settings_busy');
    assert.equal((await save(1,'live',{apiKey:keys.second},409)).code,'purchase_settings_busy');
    assert.equal((await save(1,'live',{retrySafe:true},409)).code,'purchase_settings_busy');
  } finally {finish.resolve();}
  assert.equal((await work).state,'succeeded');
  assert.equal((await save(1,'off')).mode,'off');
  assert.deepEqual(requests.map(r=>r.key),[keys.first]);
});

test('signing and environment guards reject activation without storing the rejected settings',async t=>{
  const {shop,call,save}=await fixture(t,{signing:false});
  assert.equal((await save(0,'live',{apiKey:keys.first},409)).code,'purchase_signing_unavailable');
  assert.equal((await call(purchasePath)).revision,0);
  assert.equal(shop.db.get("SELECT 1 FROM store_options WHERE key='supplier_purchase_settings'"),undefined);
  assert.equal((await save(0,'off',{apiKey:keys.first})).keySource,'saved');
  const sandbox=await fixture(t,{sandbox:true});
  assert.equal((await sandbox.call(purchasePath)).available,false);
  assert.equal((await sandbox.save(0,'live',{apiKey:keys.first},409)).code,'purchase_settings_unavailable');
});

test('inventory uses the current saved purchase key when no separate stock key is set',async t=>{
  const previous=process.env.FOLD_UPSTREAM_STOCK_SYNC;
  delete process.env.FOLD_UPSTREAM_STOCK_SYNC;
  t.after(()=>{
    if (previous!==undefined) process.env.FOLD_UPSTREAM_STOCK_SYNC=previous;
  });
  const {call,save,stockRequests,requests}=await fixture(t,{stockSync:null});
  assert.equal((await call(stockPath)).enabled,false);
  await save(0,'live',{apiKey:keys.first});
  assert.equal((await call(stockPath)).keySource,'purchase');
  assert.equal((await call(stockPath+'/check','POST',{})).state,'ready');
  await save(1,'live',{apiKey:keys.second});
  assert.equal((await call(stockPath)).state,'idle');
  assert.equal((await call(stockPath+'/check','POST',{})).state,'ready');
  assert.deepEqual(stockRequests,[keys.first,keys.second]);
  assert.deepEqual(requests,[]);
});

test('a configurable idempotency prefix leaves prior orders and their retries unchanged',async t=>{
  let attempts=0;
  const {shop,save,buy,requests}=await fixture(t,{send:result=>
    ++attempts===1?Response.json({error:'temporary fixture failure'},{status:503}):result()});
  const prefix='seller-stock-v1';
  const first=await save(0,'live',{apiKey:keys.first,retrySafe:true,idempotencyPrefix:prefix});
  assert.equal(first.idempotencyPrefixConfigured,true);
  assert.match(first.keyPreview,/^fixt.+nt-A$/);
  assert.match(first.idempotencyKeyPreview,/^sell.+k-v1$/);
  assert.ok(!JSON.stringify(first).includes(keys.first));
  assert.ok(!JSON.stringify(first).includes(prefix));
  shop.upstream.health.heartbeat();
  const old=buy();
  shop.upstream.redeem(old.pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'queued');
  const rejected=await save(1,'live',{retrySafe:true,idempotencyPrefix:'bad prefix containing spaces'},400);
  assert.equal(rejected.code,'purchase_idempotency_prefix_invalid');
  await save(1,'live',{retrySafe:true,idempotencyPrefix:'seller-stock-v2'});
  shop.db.run('UPDATE upstream_purchase_jobs SET run_after=0 WHERE order_id=?',old.number);
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  assert.match(requests[0].requestKey,/^seller-stock-v1_[0-9a-f]{64}$/);
  assert.equal(requests[1].requestKey,requests[0].requestKey);

  const newer=buy();
  shop.upstream.redeem(newer.pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  assert.match(requests[2].requestKey,/^seller-stock-v2_[0-9a-f]{64}$/);
  assert.notEqual(requests[2].requestKey,requests[0].requestKey);
  const restored=await save(2,'live',{retrySafe:true,resetIdempotencyPrefix:true});
  assert.equal(restored.idempotencyPrefixConfigured,false);
  const standard=buy();
  shop.upstream.redeem(standard.pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  assert.match(requests[3].requestKey,/^fold_[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(shop.db.all("SELECT details FROM audit_log WHERE action='store.purchase_settings'")),/seller-stock-v[12]/);
});

test('the next paid order sends the exact configured header once per order and reuses it for retries',async t=>{
  let attempts=0;
  const {shop,call,save,buy,requests}=await fixture(t,{send:result=>
    ++attempts===1?Response.json({error:'temporary fixture failure'},{status:503}):result()});
  const exact='manual-request-ABCD9';
  const saved=await save(0,'live',{apiKey:keys.first,retrySafe:true,nextIdempotencyKey:exact});
  assert.equal(saved.nextIdempotencyKeyState,'saved');
  assert.match(saved.nextIdempotencyKeyPreview,/^manu.+BCD9$/);
  assert.ok(!JSON.stringify(saved).includes(exact));
  const stored=()=>shop.db.get("SELECT data FROM store_options WHERE key='supplier_purchase_settings'").data;
  assert.ok(!stored().includes(exact));
  shop.upstream.health.heartbeat();

  // A failed commit must leave the manual header available for the next successful order.
  shop.db.run(`CREATE TRIGGER fixture_checkout_failure BEFORE INSERT ON delivery_jobs
    BEGIN SELECT RAISE(ABORT,'fixture checkout failed'); END`);
  assert.throws(buy,/fixture checkout failed/);
  assert.equal((await call(purchasePath)).nextIdempotencyKeyState,'saved');
  shop.db.run('DROP TRIGGER fixture_checkout_failure');

  const first=buy();
  assert.equal(shop.db.get('SELECT idempotency_key AS key FROM pickup_codes WHERE order_id=?',first.number).key,exact);
  const consumed=await call(purchasePath);
  assert.equal(consumed.nextIdempotencyKeyState,'auto');
  assert.equal(consumed.nextIdempotencyKeyPreview,null);
  assert.ok(consumed.revision>saved.revision);
  assert.equal((await save(saved.revision,'live',{retrySafe:true,nextIdempotencyKey:exact},409)).code,'purchase_settings_changed');
  assert.equal((await save(consumed.revision,'live',{retrySafe:true,nextIdempotencyKey:exact},409)).code,'purchase_idempotency_key_reused');

  shop.upstream.redeem(first.pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'queued');
  shop.db.run('UPDATE upstream_purchase_jobs SET run_after=0 WHERE order_id=?',first.number);
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  assert.deepEqual(requests.slice(0,2),[{key:keys.first,requestKey:exact},{key:keys.first,requestKey:exact}]);

  const second=buy();
  shop.upstream.redeem(second.pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  assert.match(requests[2].requestKey,/^fold_[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(shop.db.all("SELECT details FROM audit_log WHERE action='store.purchase_settings'")),/manual-request-ABCD9/);
});
