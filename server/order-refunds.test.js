'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createShop}=require('./http');
const {orderRefunds}=require('./order-refunds');

const reason='内部核对记录，买家已申请取消';

async function fixture(t,{local=false}={}) {
  const shop=createShop({filename:':memory:',publicOrigin:'',upstreamOptions:{purchaseMode:'mock',
    pickupSecrets:{test:'order-refunds-test-secret-key-only-2026'},activePickupSecretVersion:'test',
    apiKey:'mock-only',fetchImpl:()=>assert.fail('No network purchases in refund tests')}});
  t.after(()=>shop.db.close());
  const {users,goods,upstream,pay,financial,db}=shop;
  const owner=await users.create('RefundOwner','fixtures-demo','owner');
  const buyer=await users.create('RefundBuyer','fixtures-demo');
  financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:5000,note:'初始测试额度',requestId:'test-initial'});
  const product=goods.save(owner,{name:'订单退额测试',category:'测试',listed:true,
    variants:[{name:'标准',priceCents:1000}],fees:[{name:'服务费',cents:300}]});
  const sku=product.variants[0].id;
  if (local) goods.saveRule(owner,product.id,sku,{revision:0,mode:'shared',title:'本地交付',columns:['内容'],rows:[['DEMO']]});
  else upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'REFUND-SKU'});
  const checkout=()=>pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
  const prepared=checkout();
  const input={requestId:prepared.requestId,productId:product.id,sku,revision:prepared.product.revision,
    quantity:2,amountCents:2300};
  const {number,pickupCode}=pay.purchase(buyer,input);
  const refund=(options={})=>orderRefunds(db,goods).refund(owner,number,{reason,...options});
  return {...shop,owner,buyer,input,number,pickupCode,checkout,refund};
}

test('an unredeemed order is reversed once with its fees and the old code cannot be used',async t=>{
  const {owner,buyer,number,pickupCode,input,orders,pay,db,checkout,refund,upstream}=await fixture(t);
  const detail=()=>orders.record(owner,'purchase',number,true);
  assert.equal(detail().canRefund,true);
  assert.equal(detail().requiresRefundConfirmation,false);
  assert.equal(checkout().number,number);
  assert.equal(pay.wallet(buyer).balanceCents,2700);
  assert.throws(()=>refund({reason:'  '}),{status:400});
  assert.throws(()=>refund({amountCents:1}),{status:409});
  const done=refund();
  assert.equal(done.replayed,false);
  assert.equal(done.amountCents,2300);
  assert.deepEqual(refund(),{...done,replayed:true});
  const wallet=pay.wallet(buyer);
  assert.equal(wallet.balanceCents,5000);
  assert.equal(wallet.entries.find(row=>row.ref===done.adjustmentId).deltaCents,2300);
  const buyerOrder=orders.record(buyer,'purchase',number);
  assert.equal(buyerOrder.summary.status,'refunded');
  assert.equal(buyerOrder.snapshot.fulfillment.status,'refunded');
  assert.deepEqual(buyerOrder.snapshot.refund,{amountCents:2300,adjustmentId:done.adjustmentId,createdAt:done.createdAt});
  assert.equal(buyerOrder.snapshot.pickup,undefined);
  assert.equal(buyerOrder.canRefund,undefined);
  assert.doesNotMatch(JSON.stringify({wallet,buyerOrder}),/内部核对记录/);
  assert.equal(detail().snapshot.refund.reason,reason);
  assert.equal(detail().snapshot.refund.actor,owner.username);
  assert.equal(detail().canRefund,false);
  assert.equal(orders.list(buyer,'purchase',{status:'refunded'}).count,1);
  assert.equal(orders.list(owner,'purchase',{},true).totalCents,0);
  const totals=orders.reconciliation();
  assert.equal(totals.ledgerPurchase,2300);
  assert.equal(totals.orderRefundCents,2300);
  assert.equal(totals.netPurchaseCents,0);
  assert.equal(totals.walletDifference,0);
  assert.equal(pay.purchase(buyer,input).pickupCode,undefined);
  assert.equal(upstream.pickupForOrder(number),null);
  assert.deepEqual(upstream.status(pickupCode),{number,state:'refunded'});
  assert.deepEqual(upstream.redeem(pickupCode),{number,state:'refunded'});
  assert.equal(db.get('SELECT count(*) AS n FROM upstream_purchase_jobs').n,0);
  assert.equal(await upstream.runOne(),null);
  assert.equal(checkout().number,undefined);
  assert.notEqual(checkout().requestId,input.requestId);
  const logs=db.all("SELECT * FROM audit_log WHERE action='orders.refund' AND subject=?",number);
  assert.equal(logs.length,1);
  assert.equal(logs[0].actor_id,owner.id);
  assert.ok(logs[0].created_at);
  assert.deepEqual(JSON.parse(logs[0].details),{adjustmentId:done.adjustmentId,buyerId:buyer.id,amountCents:2300,
    previousState:'issued',balanceBefore:2700,balanceAfter:5000,confirmedNotPurchased:false,reason});
});

test('the refund endpoint blocks unauthorized accounts and serializes two operators before worker pickup',async t=>{
  const {server,db,users,owner,buyer,upstream,number,pickupCode,pay,orders}=await fixture(t);
  const finance=await users.create('RefundFinance','fixtures-demo','finance');
  const operator=await users.create('RefundOps','fixtures-demo','operations');
  upstream.redeem(pickupCode);
  assert.equal(orders.record(finance,'purchase',number,true).canRefund,true);
  assert.equal(orders.record(operator,'purchase',number,true).canRefund,undefined);
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url='http://127.0.0.1:'+server.address().port+'/api/staff/orders/purchase/'+number+'/refund';
  async function submit(actor) {
    const {token}=await users.login(actor.username,'fixtures-demo');
    const reply=await fetch(url,{method:'POST',redirect:'error',body:JSON.stringify({reason}),
      headers:{cookie:'fold_session='+token,'x-fold-request':'1','content-type':'application/json'}});
    return {status:reply.status,data:await reply.json()};
  }
  assert.equal((await submit(buyer)).status,403);
  assert.equal((await submit(operator)).status,403);
  const results=await Promise.all([submit(finance),submit(owner)]);
  assert.deepEqual(results.map(r=>r.status),[200,200]);
  assert.equal(results[0].data.adjustmentId,results[1].data.adjustmentId);
  assert.equal(results.filter(r=>r.data.replayed).length,1);
  assert.equal(pay.wallet(buyer).balanceCents,5000);
  assert.equal(db.get('SELECT count(*) AS n FROM order_refunds').n,1);
  assert.equal(db.get('SELECT count(*) AS n FROM wallet_adjustments').n,2);
  assert.equal(orders.record(operator,'purchase',number,true).snapshot.refund.reason,undefined);
  assert.equal(orders.record(finance,'purchase',number,true).snapshot.refund.reason,reason);
  assert.equal(await upstream.runOne(),null);
  assert.equal(upstream.jobs(number)[0].state,'refunded');
  assert.equal(upstream.redeem(pickupCode).state,'refunded');
  assert.throws(()=>db.run("UPDATE upstream_purchase_jobs SET state='processing' WHERE order_id=?",number),/refunded order/);
});

test('orders in flight or awaiting a retry cannot be refunded, interrupted orders require verified non-purchase',async t=>{
  const {owner,buyer,number,pickupCode,orders,pay,db,refund,upstream}=await fixture(t);
  upstream.redeem(pickupCode);
  const detail=()=>orders.record(owner,'purchase',number,true);
  db.run("UPDATE upstream_purchase_jobs SET attempts=1 WHERE order_id=?",number);
  assert.equal(detail().canRefund,false);
  assert.throws(()=>refund({confirmedNotPurchased:true}),{status:409});
  db.run("UPDATE upstream_purchase_jobs SET state='processing',started_at=0 WHERE order_id=?",number);
  assert.equal(detail().canRefund,false);
  assert.throws(()=>refund({confirmedNotPurchased:true}),{status:409});
  await upstream.runOne();
  assert.equal(detail().canRefund,true);
  assert.equal(detail().requiresRefundConfirmation,true);
  assert.throws(()=>refund(),{code:'refund_confirmation_required'});
  assert.throws(()=>refund({confirmedNotPurchased:'true'}),{code:'refund_confirmation_required'});
  assert.equal(pay.wallet(buyer).balanceCents,2700);
  assert.equal(refund({confirmedNotPurchased:true}).state,'refunded');
  assert.equal(detail().snapshot.refund.confirmedNotPurchased,true);
  assert.equal(orders.list(owner,'purchase',{status:'review'},true).count,0);
  assert.throws(()=>upstream.resolveReview(owner,number,{confirmedPurchase:true,note:'模拟补录',
    result:{success:true,product_id:'REFUND-SKU',quantity:2,items:[{code:'demo-a'},{code:'demo-b'}]}}),
    error=>[404,409].includes(error.status));
  assert.equal(upstream.status(pickupCode).state,'refunded');
  assert.equal(pay.wallet(buyer).balanceCents,5000);
});

test('already delivered and local orders cannot be reversed via the upstream refund operation',async t=>{
  for (const local of [true,false]) {
    const {owner,buyer,number,pickupCode,orders,pay,refund,upstream}=await fixture(t,{local});
    if (!local) {
      upstream.redeem(pickupCode);
      assert.equal((await upstream.runOne()).state,'succeeded');
    }
    assert.equal(orders.record(owner,'purchase',number,true).canRefund,false);
    assert.throws(()=>refund({confirmedNotPurchased:true}),{status:409});
    assert.equal(pay.wallet(buyer).balanceCents,2700);
  }
});

test('a worker claim wins over an immediate refund and any late completion loses to a verified refund',async t=>{
  const {upstream,pickupCode,number,refund,db,buyer,orders,pay}=await fixture(t);
  upstream.redeem(pickupCode);
  // The mock worker claims the job synchronously, then yields to its pending response.
  const pending=upstream.runOne();
  assert.equal(upstream.status(pickupCode).state,'processing');
  assert.throws(()=>refund({confirmedNotPurchased:true}),{code:'order_not_refundable'});
  // Simulate another worker detecting that the original process timed out.
  db.run('UPDATE upstream_purchase_jobs SET started_at=0 WHERE order_id=?',number);
  const watchdog=upstream.runOne();
  assert.equal(upstream.status(pickupCode).state,'review');
  refund({confirmedNotPurchased:true});
  await Promise.all([pending,watchdog]);
  const record=orders.record(buyer,'purchase',number);
  assert.equal(record.summary.status,'refunded');
  assert.equal(record.snapshot.pickup,undefined);
  assert.equal(record.snapshot.fulfillment.rows,undefined);
  assert.deepEqual(upstream.status(pickupCode),{number,state:'refunded'});
  assert.equal(db.get('SELECT result FROM delivery_jobs WHERE order_id=?',number).result,null);
  assert.equal(db.get('SELECT response_json FROM upstream_purchase_jobs WHERE order_id=?',number).response_json,null);
  assert.equal(pay.wallet(buyer).balanceCents,5000);
});

test('an audit failure rolls back the refund, balance and code revocation together',async t=>{
  const {owner,buyer,number,pickupCode,db,upstream,pay,checkout}=await fixture(t);
  const faulty=orderRefunds(db,{audit(){throw new Error('simulated log failure');}});
  assert.throws(()=>faulty.refund(owner,number,{reason}),/simulated log failure/);
  assert.equal(pay.wallet(buyer).balanceCents,2700);
  assert.equal(db.get('SELECT count(*) AS n FROM wallet_adjustments').n,1);
  assert.equal(db.get('SELECT count(*) AS n FROM order_refunds').n,0);
  assert.equal(checkout().number,number);
  assert.equal(upstream.status(pickupCode).state,'issued');
});
