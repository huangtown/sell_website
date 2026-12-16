'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {createShop}=require('./http');
const {configuredPurchaseMode,upstreamFulfillment}=require('./upstream-fulfillment');
const {verifiedResult}=require('./upstream-result');
const mappedId='6b18fa8ab2b8c46c9e3367b4';
const validResult={success:true,product_id:mappedId,quantity:2,items:[{code:'CHECKED-01'},{code:'CHECKED-02'}]};

test('purchase mode allows mock only in sandbox and live only after explicit enablement',()=>{
  const priorMode=process.env.FOLD_UPSTREAM_PURCHASE_MODE;
  const priorEnabled=process.env.FOLD_UPSTREAM_PURCHASES_ENABLED;
  try {
    process.env.FOLD_UPSTREAM_PURCHASE_MODE='mock';
    process.env.FOLD_UPSTREAM_PURCHASES_ENABLED='1';
    assert.equal(configuredPurchaseMode({sandbox:true}),'mock');
    assert.equal(configuredPurchaseMode({sandbox:false}),'off');
    process.env.FOLD_UPSTREAM_PURCHASE_MODE='live';
    assert.equal(configuredPurchaseMode({sandbox:true}),'off');
    assert.equal(configuredPurchaseMode({sandbox:false}),'live');
    assert.equal(configuredPurchaseMode({sandbox:false,alipay:true}),'off');
    process.env.FOLD_UPSTREAM_PURCHASES_ENABLED='0';
    assert.equal(configuredPurchaseMode({sandbox:false}),'off');
  } finally {
    if (priorMode===undefined) delete process.env.FOLD_UPSTREAM_PURCHASE_MODE;
    else process.env.FOLD_UPSTREAM_PURCHASE_MODE=priorMode;
    if (priorEnabled===undefined) delete process.env.FOLD_UPSTREAM_PURCHASES_ENABLED;
    else process.env.FOLD_UPSTREAM_PURCHASES_ENABLED=priorEnabled;
  }
});

async function start(t,{fetchImpl,purchaseMode='mock',pickupSecret='pickup-secret-for-tests-that-is-long-enough',retrySafe=false}={}) {
  const calls=[];
  const shop=createShop({filename:':memory:',sandbox:true,seed:true,testSecret:'local-test-secret',
    upstreamOptions:{purchaseMode,pickupSecret,retrySafe,apiKey:'mock-api-key',fetchImpl:async(...args)=>{
      calls.push(args);
      return fetchImpl?fetchImpl(...args):new Response(JSON.stringify({purchase_id:'UP-001',items:[{code:'DEMO-123'}]}),
        {status:200,headers:{'content-type':'application/json'}});
    }}});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(()=>new Promise(resolve=>shop.server.close(()=>{shop.db.close();resolve();})));
  const address='http://127.0.0.1:'+shop.server.address().port;
  function client() {
    let cookie='';
    return async (suffix,method='GET',body)=>{
      const reply=await fetch(address+suffix,{method,headers:{...(cookie?{cookie}:{}),...(method==='GET'?{}:
        {'content-type':'application/json','x-fold-request':'1'})},body:body===undefined?undefined:JSON.stringify(body)});
      const token=reply.headers.get('set-cookie');
      if (token) cookie=token.split(';')[0];
      return {status:reply.status,data:await reply.json()};
    };
  }
  return {shop,calls,client,address};
}

async function purchaseMappedOrder(client) {
  const product=(await client('/api/staff/catalog','POST',{name:'上游测试商品',category:'测试',listed:true,
    variants:[{name:'标准',priceCents:1000}]})).data;
  const mapping=await client('/api/staff/upstream/products/'+product.id,'PUT',{revision:product.revision,upstreamProductId:mappedId});
  assert.equal(mapping.status,200);
  const buyer=(await client('/api/session/register','POST',{username:'UpstreamBuyer',password:'fixtures-demo'})).data.account;
  const recharge=(await client('/api/recharges','POST',{amountCents:5000,channel:'wechat',requestId:randomUUID()})).data;
  await client('/api/recharges/'+recharge.number+'/simulate','POST',{});
  const checkout=(await client('/api/checkout','POST',{buyerId:buyer.id,productId:product.id})).data;
  const paid=await client('/api/purchases','POST',{requestId:checkout.requestId,productId:product.id,
    sku:product.variants[0].id,quantity:2,revision:checkout.product.revision,amountCents:2000,answers:{}});
  return {product:checkout.product,paid,requestId:checkout.requestId};
}

test('paid order issues a one-time pickup code and only redemption queues mocked upstream purchase',async t=>{
  const {shop,calls,client,address}=await start(t);
  const pickupPage=await fetch(address+'/pickup');
  assert.equal(pickupPage.status,200);
  assert.match(await pickupPage.text(),/专属提货/);
  assert.equal((await fetch(address+'/pickup.js')).status,200);
  assert.equal((await fetch(address+'/pickup.css')).status,200);
  assert.equal((await fetch(address+'/store.css')).status,200);
  assert.equal((await fetch(address+'/delivery.css')).status,200);
  assert.equal((await fetch(address+'/index.html')).status,200);
  const owner=client();
  await shop.users.create('UpstreamOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'UpstreamOwner',password:'fixtures-demo'});
  const {product,paid}=await purchaseMappedOrder(owner);
  assert.equal(paid.status,201);
  assert.equal(typeof paid.data.pickupCode,'string');
  assert.equal((await owner('/api/catalog/'+product.id)).data.variants[0].available,null);
  assert.equal(shop.db.get('SELECT mode FROM product_fulfillment WHERE product_id=?',product.id).mode,'upstream');
  assert.equal(calls.length,0);
  assert.equal(shop.delivery.runOne(),null);

  const buyer=client();
  await buyer('/api/session/login','POST',{username:'UpstreamBuyer',password:'fixtures-demo'});
  const order=(await buyer('/api/orders/purchase/'+paid.data.number)).data.snapshot;
  assert.equal(order.pickup.code,paid.data.pickupCode);
  assert.equal(order.quantity,2);
  assert.equal((await buyer('/api/pickup/redeem','POST',{code:'invalid'})).status,404);
  assert.equal((await buyer('/api/pickup/'+encodeURIComponent(paid.data.pickupCode))).status,404);
  const queued=await buyer('/api/pickup/redeem','POST',{code:paid.data.pickupCode});
  assert.equal(queued.status,202);
  assert.equal(queued.data.state,'queued');
  assert.equal(calls.length,0);

  const completed=await shop.upstream.runOne();
  assert.equal(completed.state,'succeeded');
  assert.equal(calls.length,0);
  const status=await buyer('/api/pickup/status','POST',{code:paid.data.pickupCode});
  assert.equal(status.data.state,'succeeded');
  assert.deepEqual(status.data.result,{success:true,mode:'mock',purchase_id:status.data.result.purchase_id,
    product_id:'6b18fa8ab2b8c46c9e3367b4',quantity:2,items:[
      {index:1,code:status.data.result.items[0].code},{index:2,code:status.data.result.items[1].code}
    ]});
  const repeated=await buyer('/api/pickup/redeem','POST',{code:paid.data.pickupCode});
  assert.equal(repeated.data.state,'succeeded');
  assert.equal(calls.length,0);
  assert.equal(shop.db.get('SELECT state FROM delivery_jobs WHERE order_id=?',paid.data.number).state,'delivered');
  assert.equal(shop.db.get('SELECT code_hash FROM pickup_codes WHERE order_id=?',paid.data.number).code_hash,
    require('node:crypto').createHash('sha256').update(paid.data.pickupCode).digest('hex'));
  assert.doesNotMatch(shop.db.get('SELECT code_hash FROM pickup_codes WHERE order_id=?',paid.data.number).code_hash,
    new RegExp(paid.data.pickupCode));
  assert.equal(shop.goods.list(true).some(item=>item.id===product.id),true);
});

test('only confirmed delivery of the exact ordered product and distinct codes is accepted',()=>{
  const job={upstream_product_id:mappedId,quantity:2};
  assert.throws(()=>verifiedResult(job,{success:true}),{status:400});
  for (const bad of [
    {success:false,ok:true},{success:true,status:'processing'},{success:true,error:'failed'},
    {success:undefined},{product_id:undefined},{product_id:'other'},{quantity:1},{quantity:'2'},
    {items:[]},{items:[{code:'x'}]},{items:[...validResult.items,{code:'C'}]},
    {items:[{code:'A'},null]},{items:[{code:'A'},{code:'  '}]},{items:[{code:'A'},{code:' A'}]},
    {items:[{code:'A'},{code:'B',status:'failed'}]},
    {items:[{code:'A'},{code:{value:'B'}}]},{items:[{code:'A'},{code:'B',product_id:'other'}]}
  ]) {
    assert.throws(()=>verifiedResult(job,{...validResult,...bad}),{status:400});
  }
  for (const flags of [{ok:true},{status:'completed'}]) {
    const result=verifiedResult(job,{...validResult,success:undefined,quantity:undefined,...flags});
    assert.equal(result.quantity,2);
  }
});

test('ambiguous upstream failure is held for review and never blindly purchased twice',async t=>{
  const {shop,calls,client}=await start(t,{purchaseMode:'live',fetchImpl:async()=>{throw new Error('simulated timeout');}});
  const owner=client();
  await shop.users.create('ReviewOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'ReviewOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(owner);
  await owner('/api/session/login','POST',{username:'ReviewOwner',password:'fixtures-demo'});
  await owner('/api/pickup/redeem','POST',{code:paid.data.pickupCode});
  const first=await shop.upstream.runOne();
  assert.equal(first.state,'review');
  assert.equal(calls.length,1);
  assert.equal(await shop.upstream.runOne(),null);
  assert.equal(calls.length,1);
  assert.equal((await owner('/api/pickup/status','POST',{code:paid.data.pickupCode})).data.state,'review');
  const number=paid.data.number;
  assert.equal((await owner('/api/staff/upstream/orders/'+number+'/resolve','POST',{
    confirmedPurchase:false,result:{success:true,items:[]},note:'未确认'
  })).status,400);
  const buyer=client();
  await buyer('/api/session/login','POST',{username:'UpstreamBuyer',password:'fixtures-demo'});
  const note='内部记录，已在上游后台核对订单 VERIFIED-01';
  const resolve=result=>owner('/api/staff/upstream/orders/'+number+'/resolve','POST',{confirmedPurchase:true,result,note});
  for (const bad of [{success:true},{...validResult,items:[{code:'CHECKED-01'}]},{...validResult,product_id:'other'}]) {
    assert.equal((await resolve(bad)).status,400);
    assert.equal(shop.upstream.status(paid.data.pickupCode).state,'review');
    assert.equal(shop.db.get('SELECT result FROM delivery_jobs WHERE order_id=?',number).result,null);
  }
  // A previously misqueued local job can still be resolved through the upstream review.
  shop.db.run("UPDATE delivery_jobs SET state='queued' WHERE order_id=?",number);
  const resolved=await resolve({...validResult,purchase_id:'VERIFIED-01',manualReview:{note:'forged'}});
  assert.equal(resolved.status,200);
  assert.equal(resolved.data.resolution,'manual');
  assert.equal((await resolve(validResult)).status,404);
  const status=(await client()('/api/pickup/status','POST',{code:paid.data.pickupCode})).data;
  const detail=(await buyer('/api/orders/purchase/'+number)).data;
  assert.equal(status.state,'succeeded');
  assert.equal(status.result.items.length,2);
  assert.equal(detail.summary.status,'delivered');
  assert.deepEqual(detail.snapshot.fulfillment.rows,[['CHECKED-01'],['CHECKED-02']]);
  const stored=shop.db.get('SELECT resolution,response_json,result FROM upstream_purchase_jobs JOIN delivery_jobs USING(order_id) WHERE order_id=?',number);
  assert.equal(stored.resolution,'manual');
  assert.doesNotMatch(JSON.stringify({status,detail,stored}),/manualReview|内部记录|forged/);
  const audits=shop.db.all("SELECT * FROM audit_log WHERE action='upstream.purchase_review_resolved' AND subject=?",number);
  assert.equal(audits.length,1);
  assert.ok(audits[0].actor_id && audits[0].created_at);
  assert.deepEqual(JSON.parse(audits[0].details),{resolution:'manual',state:'succeeded',purchaseReference:'VERIFIED-01',
    deliveryRowCount:2,reviewNote:note});
  assert.equal(calls.length,1);
});

test('live adapter contract is checked with a local mock transport only',async t=>{
  let request;
  const {shop,client}=await start(t,{purchaseMode:'live',fetchImpl:async(url,options)=>{
    request={url,options};
    return new Response(JSON.stringify({...validResult,purchase_id:'UP-MOCK-1',key:'private-key',balance:125,
      manualReview:{note:'private-note'},items:[{code:'FIRST',cost:'private-cost'},{code:'SECOND',account:'private-id'}]}),
      {status:200,headers:{'content-type':'application/json'}});
  }});
  const owner=client();
  await shop.users.create('ContractOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'ContractOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(owner);
  await owner('/api/pickup/redeem','POST',{code:paid.data.pickupCode});
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  const status=shop.upstream.status(paid.data.pickupCode);
  assert.deepEqual(status.result,{success:true,purchase_id:'UP-MOCK-1',product_id:mappedId,quantity:2,
    items:[{index:1,code:'FIRST'},{index:2,code:'SECOND'}]});
  const audit=shop.db.get("SELECT details FROM audit_log WHERE action='upstream.purchase_succeeded' AND subject=?",paid.data.number);
  assert.deepEqual(JSON.parse(audit.details),{resolution:'automatic',state:'succeeded',purchaseReference:'UP-MOCK-1',
    deliveryRowCount:2,reviewNote:null});
  assert.equal(request.url,'https://canboso.com/api/v2/telegram-buyer/purchase');
  assert.equal(request.options.method,'POST');
  assert.equal(request.options.redirect,'error');
  assert.match(request.options.headers['idempotency-key'],/^fold_[a-f0-9]{64}$/);
  assert.deepEqual(JSON.parse(request.options.body),{key:'mock-api-key',product_id:mappedId,quantity:2});
});

test('short delivery goes to review even when the supplier supports retries',async t=>{
  const {shop,client,calls}=await start(t,{purchaseMode:'live',retrySafe:true,
    fetchImpl:async()=>Response.json({...validResult,items:[{code:'ONLY-ONE'}]})});
  const buyer=client();
  const owner=await shop.users.create('ShortOwner','fixtures-demo','owner');
  await buyer('/api/session/login','POST',{username:'ShortOwner',password:'fixtures-demo'});
  const {paid,product}=await purchaseMappedOrder(buyer);
  shop.upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'changed-after-checkout'});
  const {number,pickupCode}=paid.data;
  shop.upstream.redeem(pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'review');
  const job=shop.upstream.jobs()[0];
  assert.equal(job.upstreamProductId,mappedId);
  assert.equal(job.errorCode,'upstream_quantity_mismatch');
  assert.deepEqual(shop.upstream.status(pickupCode),{number,state:'review'});
  assert.equal(shop.upstream.redeem(pickupCode).state,'review');
  assert.equal(await shop.upstream.runOne(),null);
  assert.equal(calls.length,1);
  assert.equal(shop.db.get('SELECT state FROM delivery_jobs WHERE order_id=?',number).state,'failed');
});

test('confirmed idempotency permits a transient retry with the original key, then stops on success',async t=>{
  let attempts=0;
  const {shop,client,calls}=await start(t,{purchaseMode:'live',retrySafe:true,fetchImpl:async()=>{
    if (++attempts===1) throw new Error('simulated disconnect');
    return Response.json(validResult);
  }});
  const buyer=client();
  await shop.users.create('NetworkOwner','fixtures-demo','owner');
  await buyer('/api/session/login','POST',{username:'NetworkOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(buyer);
  const {number,pickupCode}=paid.data;
  shop.upstream.redeem(pickupCode);
  assert.equal((await shop.upstream.runOne()).state,'queued');
  assert.equal(await shop.upstream.runOne(),null);
  shop.db.run('UPDATE upstream_purchase_jobs SET run_after=0 WHERE order_id=?',number);
  assert.equal((await shop.upstream.runOne()).state,'succeeded');
  assert.equal(await shop.upstream.runOne(),null);
  assert.equal(calls.length,2);
  assert.equal(calls[0][1].headers['idempotency-key'],calls[1][1].headers['idempotency-key']);
  assert.equal(calls[0][1].body,calls[1][1].body);
  assert.equal(shop.db.get("SELECT count(*) AS n FROM wallet_entries WHERE kind='purchase' AND ref=?",number).n,1);
});

test('revoking a failed retry closes the order once, with a separate verified refund still possible',async t=>{
  const {shop,client,calls}=await start(t,{purchaseMode:'live',retrySafe:true,
    fetchImpl:async()=>Response.json({error:'fixture timeout'},{status:503})});
  const owner=client(),operations=client(),buyer=client();
  await shop.users.create('RevokeOwner','fixtures-demo','owner');
  await shop.users.create('RevokeOps','fixtures-demo','operations');
  const login=(caller,username)=>caller('/api/session/login','POST',{username,password:'fixtures-demo'});
  await login(owner,'RevokeOwner');
  const {paid,product,requestId}=await purchaseMappedOrder(owner);
  const {number,pickupCode}=paid.data;
  const revokePath='/api/staff/upstream/orders/'+number+'/revoke-code';
  const reason='已记录失败原因，暂停旧码';
  await login(owner,'RevokeOwner');
  await login(operations,'RevokeOps');
  await login(buyer,'UpstreamBuyer');
  assert.equal((await buyer(revokePath,'POST',{reason})).status,403);
  assert.equal((await owner(revokePath,'POST',{reason})).status,409);
  await buyer('/api/pickup/redeem','POST',{code:pickupCode});
  assert.equal((await owner(revokePath,'POST',{reason})).status,409);
  assert.equal((await shop.upstream.runOne()).state,'queued');
  assert.equal((await owner(revokePath,'POST',{reason:' '})).status,400);
  assert.equal((await owner(revokePath,'POST',{reason,closureNote:'x'.repeat(501)})).status,400);
  const closureNote='本次提货已结束。\n请保留订单号。';
  const results=await Promise.all([owner(revokePath,'POST',{reason,closureNote}),operations(revokePath,'POST',{reason,closureNote})]);
  assert.deepEqual(results.map(result=>result.status),[200,200]);
  assert.equal(results.filter(result=>result.data.replayed).length,1);
  const revokedAt=results[0].data.pickupRevokedAt;
  assert.equal(results[1].data.pickupRevokedAt,revokedAt);
  assert.ok(Number.isSafeInteger(revokedAt));
  const job=shop.upstream.jobs(number)[0];
  assert.equal(job.state,'revoked');
  assert.equal(job.closureNote,closureNote);
  assert.equal(job.completedAt,revokedAt);
  assert.equal(job.pickupRevokedAt,revokedAt);
  assert.equal(job.attempts,1);
  assert.equal(job.errorCode,'upstream_http_transient');
  assert.throws(()=>shop.db.run("UPDATE upstream_purchase_jobs SET state='queued' WHERE order_id=?",number),/pickup code revoked/);
  assert.throws(()=>shop.db.run("UPDATE upstream_purchase_jobs SET state='succeeded' WHERE order_id=?",number),/pickup code revoked/);
  assert.throws(()=>shop.db.run("UPDATE delivery_jobs SET state='delivered' WHERE order_id=?",number),/pickup code revoked/);
  assert.equal(shop.upstream.health.report().review,0);
  assert.equal(shop.upstream.stock()[0].pending,0);
  const archived=(await owner('/api/staff/upstream/purchases?q='+number)).data.rows;
  assert.equal(archived.length,1);
  assert.equal(archived[0].state,'retry');
  assert.equal(archived[0].orderState,'revoked');
  assert.equal(await shop.upstream.runOne(),null);
  assert.equal(calls.length,1);
  for (const route of ['status','redeem']) {
    const result=await buyer('/api/pickup/'+route,'POST',{code:pickupCode});
    assert.deepEqual(result.data,{number,state:'revoked'});
  }
  const record=await buyer('/api/orders/purchase/'+number);
  assert.equal(record.data.summary.status,'revoked');
  assert.equal(record.data.snapshot.fulfillment.status,'revoked');
  assert.equal(record.data.snapshot.closureNote,closureNote);
  assert.equal(record.data.snapshot.fulfillment.error,undefined);
  assert.equal(record.data.snapshot.pickup,undefined);
  assert.equal(record.data.snapshot.pickupRevokedAt,revokedAt);
  assert.ok(!JSON.stringify(record.data).includes(reason));
  assert.equal((await buyer('/api/orders/purchase?status=review')).data.count,0);
  assert.equal((await buyer('/api/orders/purchase?status=revoked')).data.totalCents,2000);
  assert.equal((await owner('/api/staff/orders/purchase?status=revoked')).data.count,1);
  const staffView=(await owner('/api/staff/orders/purchase/'+number)).data;
  assert.equal(staffView.snapshot.pickupRevocationReason,reason);
  assert.equal(staffView.requiresRefundConfirmation,true);
  const account=(await buyer('/api/session')).data.account;
  const next=await buyer('/api/checkout','POST',{buyerId:account.id,productId:product.id});
  assert.equal(next.status,200);
  assert.notEqual(next.data.requestId,requestId);
  assert.equal(next.data.number,undefined);
  const replay=await buyer('/api/purchases','POST',{requestId,productId:product.id,sku:product.variants[0].id,
    quantity:2,revision:product.revision,amountCents:2000,answers:{}});
  assert.deepEqual(replay.data,{number});
  assert.equal((await buyer('/api/wallet')).data.balanceCents,3000);
  const logs=shop.db.all("SELECT actor_id,created_at,details FROM audit_log WHERE action='upstream.pickup_revoked' AND subject=?",number);
  assert.equal(logs.length,1);
  assert.ok(logs[0].actor_id && logs[0].created_at);
  assert.equal(JSON.parse(logs[0].details).reason,reason);
  assert.equal(JSON.parse(logs[0].details).closureNote,closureNote);
  const refundPath='/api/staff/orders/purchase/'+number+'/refund';
  assert.equal((await owner(refundPath,'POST',{reason:'退额'})).data.code,'refund_confirmation_required');
  assert.equal((await owner(refundPath,'POST',{reason:'核实上游未成交',confirmedNotPurchased:true})).status,200);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,5000);
  assert.deepEqual(shop.upstream.status(pickupCode),{number,state:'refunded'});
  const completed=(await buyer('/api/orders/purchase/'+number)).data;
  assert.equal(completed.summary.status,'refunded');
  assert.equal(completed.snapshot.closureNote,closureNote);
  assert.equal(completed.snapshot.pickupRevocationReason,undefined);
});

test('revocation waits for an in-flight attempt and permanently ends delivery even with an old review form',async t=>{
  const started=Promise.withResolvers(),finish=Promise.withResolvers();
  const {shop,client,calls}=await start(t,{purchaseMode:'live',fetchImpl:async()=>{
    started.resolve();
    return finish.promise;
  }});
  const owner=client(),buyer=client();
  await shop.users.create('RevokeReview','fixtures-demo','owner');
  const login=(caller,username)=>caller('/api/session/login','POST',{username,password:'fixtures-demo'});
  await login(owner,'RevokeReview');
  const {paid}=await purchaseMappedOrder(owner);
  const {number,pickupCode}=paid.data;
  await login(owner,'RevokeReview');
  await login(buyer,'UpstreamBuyer');
  await buyer('/api/pickup/redeem','POST',{code:pickupCode});
  const revokePath='/api/staff/upstream/orders/'+number+'/revoke-code';
  const active=shop.upstream.runOne();
  try {
    await Promise.race([started.promise,active.then(()=>assert.fail('Expected a processing job'))]);
    assert.equal((await owner(revokePath,'POST',{reason:'作废申请'})).status,409);
  } finally {
    finish.resolve(Response.json({...validResult,items:[]}));
  }
  assert.equal((await active).state,'review');
  assert.equal(shop.upstream.health.report().review,1);
  assert.equal((await owner(revokePath,'POST',{reason:'停止使用原码'})).status,200);
  assert.equal(shop.upstream.health.report().review,0);
  const resolution=await owner('/api/staff/upstream/orders/'+number+'/resolve','POST',{
    confirmedPurchase:true,result:validResult,note:'已核实完整出货'
  });
  assert.equal(resolution.status,409);
  assert.equal(resolution.data.code,'pickup_revoked');
  const detail=(await buyer('/api/orders/purchase/'+number)).data;
  assert.equal(detail.summary.status,'revoked');
  assert.equal(detail.snapshot.closureNote,'提货码已作废，订单已结束。');
  assert.equal(detail.snapshot.pickup,undefined);
  assert.equal(detail.snapshot.fulfillment.rows,undefined);
  const publicView=await client()('/api/pickup/status','POST',{code:pickupCode});
  assert.deepEqual(publicView.data,{number,state:'revoked'});
  assert.equal((await client()('/api/orders/purchase/'+number)).status,401);
  assert.equal(calls.length,1);
});

test('merchant can find a pending review beyond the default 100 jobs by order number',async t=>{
  const {shop,client,calls}=await start(t);
  const owner=await shop.users.create('SearchOwner','fixtures-demo','owner');
  const buyer=await shop.users.create('SearchBuyer','fixtures-demo');
  shop.financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:10100,note:'测试额度',requestId:randomUUID()});
  const product=shop.goods.save(owner,{name:'测试商品',category:'测试',listed:true,variants:[{name:'标准',priceCents:100}]});
  const mapped=shop.upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'SEARCH-DEMO'});
  const numbers=[];
  for (let i=0;i<101;i++) {
    const {requestId}=shop.pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
    const {number,pickupCode}=shop.pay.purchase(buyer,{requestId,productId:product.id,sku:product.variants[0].id,
      quantity:1,revision:mapped.revision,amountCents:100});
    shop.pay.acknowledgePurchase(buyer,number);
    shop.upstream.redeem(pickupCode);
    numbers.push(number);
  }
  shop.db.run("UPDATE upstream_purchase_jobs SET state='processing',started_at=0");
  await shop.upstream.runOne();
  const visible=new Set(shop.upstream.jobs().map(job=>job.number));
  assert.equal(visible.size,100);
  const hidden=numbers.find(number=>!visible.has(number));
  const url='/api/staff/upstream/products?number='+hidden.toLowerCase();
  const staff=client();
  assert.equal((await staff(url)).status,401);
  await staff('/api/session/login','POST',{username:'SearchOwner',password:'fixtures-demo'});
  const {jobs}=(await staff(url)).data;
  assert.equal(jobs.length,1);
  assert.equal(jobs[0].number,hidden);
  assert.equal(jobs[0].state,'review');
  assert.equal(jobs[0].upstreamProductId,'SEARCH-DEMO');
  assert.equal(calls.length,0);
});

test('legacy JSON cells and pickup responses retain codes but hide private data on read',async t=>{
  const {shop,client}=await start(t);
  const buyer=client();
  await shop.users.create('LegacyOwner','fixtures-demo','owner');
  await buyer('/api/session/login','POST',{username:'LegacyOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(buyer);
  const {number,pickupCode}=paid.data;
  shop.upstream.redeem(pickupCode);
  await shop.upstream.runOne();
  const legacy=JSON.stringify({success:true,manualReview:{note:'internal-only'},key:'private-key',
    items:[{code:'OLD-1',secret:'hidden'},{code:'OLD-2'}]});
  shop.db.run('UPDATE upstream_purchase_jobs SET response_json=? WHERE order_id=?',legacy,number);
  shop.db.run('UPDATE delivery_jobs SET result=? WHERE order_id=?',
    JSON.stringify({title:'internal-only',columns:['JSON'],rows:[[legacy]]}),number);
  const status=(await client()('/api/pickup/status','POST',{code:pickupCode})).data;
  const detail=(await buyer('/api/orders/purchase/'+number)).data;
  assert.deepEqual(status.result.items,[{index:1,code:'OLD-1'},{index:2,code:'OLD-2'}]);
  assert.deepEqual(detail.snapshot.fulfillment.rows,[['OLD-1'],['OLD-2']]);
  assert.doesNotMatch(JSON.stringify({status,detail}),/manualReview|internal-only|private-key|hidden/);
});

test('HTTP success with an explicit upstream failure state is held for review',async t=>{
  const {shop,client}=await start(t,{purchaseMode:'live',fetchImpl:async()=>new Response(
    JSON.stringify({status:'failed',message:'inventory unavailable'}),{status:200})});
  const owner=client();
  await shop.users.create('FailureOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'FailureOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(owner);
  await owner('/api/session/login','POST',{username:'FailureOwner',password:'fixtures-demo'});
  await owner('/api/pickup/redeem','POST',{code:paid.data.pickupCode});
  assert.equal((await shop.upstream.runOne()).state,'review');
  assert.equal(shop.db.get('SELECT state FROM delivery_jobs WHERE order_id=?',paid.data.number).state,'failed');
});

test('oversized upstream response is rejected while streaming and held for review',async t=>{
  const body=new Uint8Array(2*1024*1024+1);
  const {shop,client}=await start(t,{purchaseMode:'live',fetchImpl:async()=>new Response(body,{status:200})});
  const owner=client();
  await shop.users.create('OversizeOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'OversizeOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(owner);
  await owner('/api/session/login','POST',{username:'OversizeOwner',password:'fixtures-demo'});
  await owner('/api/pickup/redeem','POST',{code:paid.data.pickupCode});
  assert.equal((await shop.upstream.runOne()).state,'review');
  assert.equal(shop.db.get('SELECT error_code FROM upstream_purchase_jobs WHERE order_id=?',paid.data.number).error_code,
    'upstream_response_too_large');
});

test('upstream products require an explicit mapping and do not fall back to local stock',async t=>{
  const {shop,client}=await start(t);
  const owner=client();
  await shop.users.create('MappingOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'MappingOwner',password:'fixtures-demo'});
  const product=(await owner('/api/staff/catalog','POST',{name:'映射待补商品',category:'测试',listed:true,
    variants:[{name:'标准',priceCents:1000}]})).data;
  await owner('/api/staff/upstream/products/'+product.id,'PUT',{revision:product.revision,fulfillmentMode:'upstream',upstreamProductId:''});
  assert.equal((await owner('/api/catalog/'+product.id)).data.variants[0].available,0);
  const buyer=client();
  const account=(await buyer('/api/session/register','POST',{username:'MappingBuyer',password:'fixtures-demo'})).data.account;
  const recharge=(await buyer('/api/recharges','POST',{amountCents:5000,channel:'wechat',requestId:randomUUID()})).data;
  await buyer('/api/recharges/'+recharge.number+'/simulate','POST',{});
  const checkout=(await buyer('/api/checkout','POST',{buyerId:account.id,productId:product.id})).data;
  const purchase=await buyer('/api/purchases','POST',{requestId:checkout.requestId,productId:product.id,
    sku:product.variants[0].id,quantity:1,revision:checkout.product.revision,amountCents:1000,answers:{}});
  assert.equal(purchase.status,409);
  assert.equal(shop.db.get('SELECT count(*) AS count FROM orders').count,0);
  assert.equal(shop.db.get('SELECT balance_cents FROM users WHERE id=?',account.id).balance_cents,5000);
});

test('pickup code remains stable after rotating the active signing key',async t=>{
  const oldSecret='old-pickup-secret-that-is-at-least-thirty-two-bytes';
  const nextSecret='next-pickup-secret-that-is-at-least-thirty-two-bytes';
  const {shop,client}=await start(t,{pickupSecret:oldSecret});
  const owner=client();
  await shop.users.create('RotationOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'RotationOwner',password:'fixtures-demo'});
  const {paid}=await purchaseMappedOrder(owner);
  const rotated=upstreamFulfillment(shop.db,shop.goods,{purchaseMode:'mock',
    pickupSecrets:{v1:oldSecret,v2:nextSecret},activePickupSecretVersion:'v2'});
  assert.equal(rotated.pickupForOrder(paid.data.number).code,paid.data.pickupCode);
  assert.equal(shop.db.get('SELECT secret_version FROM pickup_codes WHERE order_id=?',paid.data.number).secret_version,'v1');
});
