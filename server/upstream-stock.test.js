'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {createShop}=require('./http');

const source='PRIVATE-SUPPLIER-ONE';
const other='PRIVATE-SUPPLIER-TWO';

async function setup(t) {
  const shop=createShop({filename:':memory:',publicOrigin:'',upstreamOptions:{
    purchaseMode:'mock',apiKey:'fixture',pickupSecrets:{v1:'test-only-stock-secret-'.repeat(2)},
    activePickupSecretVersion:'v1',fetchImpl:()=>assert.fail('unexpected supplier request')}});
  t.after(()=>shop.db.close());
  const {users,financial,goods,upstream,pay}=shop;
  const owner=await users.create('StockOwner','fixtures-demo','owner');
  const buyer=await users.create('StockBuyer','fixtures-demo');
  financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:5000,note:'测试余额',requestId:'test-credit'});
  function product(name) {
    const row=goods.save(owner,{name,category:'测试',listed:true,
      variants:[{name:'标准',priceCents:100},{name:'高级',priceCents:200}]});
    upstream.setProduct(owner,row.id,{revision:row.revision,upstreamProductId:source});
    return row.id;
  }
  const primary=product('一号商品'),secondary=product('二号商品');
  const stock=(id=source)=>upstream.stock().find(row=>row.upstreamProductId===id);
  const set=(available,id=source,revision=stock(id).revision)=>
    upstream.setStock(owner,{upstreamProductId:id,available,revision});
  function quote(productId,index=0,quantity=1) {
    const {requestId,product}=pay.prepareCheckout(buyer,{buyerId:buyer.id,productId});
    const variant=product.variants[index];
    return {productId,requestId,sku:variant.id,quantity,revision:product.revision,amountCents:variant.priceCents*quantity};
  }
  const buy=input=>pay.purchase(buyer,input);
  const cancel=order=>shop.refunds.refund(owner,order.number,{reason:'取消模拟订单'});
  return {...shop,owner,buyer,primary,secondary,stock,set,quote,buy,cancel};
}

test('one supplier ID shares availability across products and variants, and payment reserves only once',async t=>{
  const {goods,pay,upstream,buyer,primary,secondary,set,stock,quote,buy,db}=await setup(t);
  assert.equal(upstream.stock().length,1);
  assert.equal(stock().available,null);
  assert.equal(stock().revision,0);
  const saved=set(3);
  assert.equal(saved.available,3);
  assert.equal(saved.revision,stock().revision);
  const catalog=goods.list();
  assert.doesNotMatch(JSON.stringify(catalog),/PRIVATE-SUPPLIER|upstreamProductId/);
  assert.deepEqual(catalog.flatMap(p=>p.variants.map(v=>v.available)),[3,3,3,3]);
  assert.ok(catalog.every(p=>p.variants.every(v=>v.stockType==='upstream')));
  const first=quote(primary,1,2);
  const stale=quote(secondary,0,2);
  const paid=buy(first);
  assert.equal(stock().available,1);
  assert.equal(stock().pending,2);
  assert.equal(buy(first).number,paid.number);
  assert.equal(upstream.jobs().length,0);
  assert.equal(stock().available,1);
  assert.throws(()=>set(5,source,saved.revision),{status:409});
  assert.throws(()=>buy(stale),{status:409,code:'stock'});
  assert.equal(pay.wallet(buyer).balanceCents,4600);
  assert.equal(db.get('SELECT count(*) AS n FROM orders').n,1);
  assert.equal(db.get('SELECT count(*) AS n FROM pickup_codes').n,1);
  assert.deepEqual(goods.list().flatMap(p=>p.variants.map(v=>v.available)),[1,1,1,1]);
  upstream.redeem(paid.pickupCode);
  assert.equal((await upstream.runOne()).state,'succeeded');
  assert.equal(stock().pending,0);
  assert.equal(upstream.redeem(paid.pickupCode).state,'succeeded');
  assert.equal(stock().available,1);
  buy(quote(secondary));
  assert.equal(stock().available,0);
  pay.acknowledgePurchase(buyer,paid.number);
  assert.throws(()=>buy(quote(primary)),{status:409,code:'stock'});
  assert.equal(pay.wallet(buyer).balanceCents,4500);
});

test('manual zero keeps every linked variant paused through a refund until an explicit restock',async t=>{
  const {goods,pay,buyer,primary,secondary,stock,set,quote,buy,cancel,db}=await setup(t);
  const initial=set(4);
  const oldQuote=quote(secondary,1);
  const order=buy(quote(primary,0,3));
  assert.equal(stock().available,1);
  assert.equal(set(0).paused,true);
  assert.throws(()=>set(4,source,initial.revision),{code:'stock_changed'});
  assert.equal(cancel(order).replayed,false);
  assert.equal(cancel(order).replayed,true);
  assert.equal(stock().paused,true);
  assert.equal(stock().available,0);
  assert.equal(stock().pending,0);
  const variants=goods.list().flatMap(p=>p.variants);
  assert.equal(variants.length,4);
  assert.ok(variants.every(v=>v.paused && v.available===0));
  assert.throws(()=>buy(oldQuote),{status:409,code:'stock'});
  assert.throws(()=>buy(quote(primary)),{status:409,code:'stock'});
  assert.equal(pay.wallet(buyer).balanceCents,5000);
  assert.equal(db.get('SELECT count(*) AS n FROM orders').n,1);
  assert.equal(set(2).paused,false);
  assert.equal(stock().available,2);
  const changes=db.all("SELECT details FROM audit_log WHERE action='upstream.stock' AND subject=? ORDER BY id",source);
  assert.deepEqual(changes.map(({details})=>{
    const {previouslyPaused,paused}=JSON.parse(details);
    return [previouslyPaused,paused];
  }),[[false,false],[false,true],[true,false]]);
  buy(quote(secondary,1));
  assert.equal(stock().available,1);
  assert.equal(pay.wallet(buyer).balanceCents,4800);
});

test('explicit zero after a sellout keeps a reviewed supplier cancellation from restoring sales',async t=>{
  const {owner,buyer,pay,primary,secondary,stock,set,quote,buy,upstream,refunds,db}=await setup(t);
  set(1);
  const order=buy(quote(primary));
  assert.equal(stock().available,0);
  assert.equal(stock().paused,false);
  upstream.redeem(order.pickupCode);
  db.run("UPDATE upstream_purchase_jobs SET state='processing',started_at=0,attempts=1 WHERE order_id=?",order.number);
  assert.equal(await upstream.runOne(),null);
  assert.equal(upstream.status(order.pickupCode).state,'review');
  assert.equal(set(0).paused,true);
  const input={reason:'核实上游断货未成交',confirmedNotPurchased:true};
  assert.equal(refunds.refund(owner,order.number,input).state,'refunded');
  assert.equal(stock().paused,true);
  assert.equal(stock().available,0);
  assert.throws(()=>buy(quote(secondary)),{code:'stock'});
  assert.equal(pay.wallet(buyer).balanceCents,5000);
  assert.equal(upstream.redeem(order.pickupCode).state,'refunded');
});

test('natural sellout still returns the original units exactly once on cancellation',async t=>{
  const {primary,secondary,stock,set,quote,buy,cancel}=await setup(t);
  set(2);
  const order=buy(quote(primary,0,2));
  assert.equal(stock().paused,false);
  assert.equal(stock().available,0);
  cancel(order);
  cancel(order);
  assert.equal(stock().available,2);
  assert.equal(stock().paused,false);
  buy(quote(secondary,1,2));
  assert.equal(stock().available,0);
});

test('refunding a tracked order releases the original shared pool once even after remapping',async t=>{
  const {goods,pay,upstream,owner,buyer,primary,set,stock,quote,buy,cancel}=await setup(t);
  set(4);
  const order=buy(quote(primary,0,3));
  upstream.redeem(order.pickupCode);
  const beforeRefund=stock();
  assert.equal(beforeRefund.available,1);
  upstream.setProduct(owner,primary,{revision:goods.read(primary).revision,upstreamProductId:other});
  set(7,other);
  assert.equal(cancel(order).replayed,false);
  assert.equal(cancel(order).replayed,true);
  assert.equal(stock().available,4);
  assert.equal(stock().pending,0);
  assert.equal(stock(other).available,7);
  assert.throws(()=>set(9,source,beforeRefund.revision),{status:409});
  assert.equal(upstream.redeem(order.pickupCode).state,'refunded');
  assert.equal(await upstream.runOne(),null);
  assert.equal(pay.wallet(buyer).balanceCents,5000);
});

test('orders placed before stock tracking never inflate the later count on refund',async t=>{
  const {goods,primary,set,stock,quote,buy,cancel,owner,upstream}=await setup(t);
  const unknown=goods.present(goods.read(primary)).variants[0];
  assert.equal(unknown.stockType,'upstream');
  assert.equal(unknown.available,null);
  const order=buy(quote(primary,0,2));
  assert.equal(stock().pending,2);
  assert.throws(()=>upstream.setStock(owner,{upstreamProductId:source,available:4,revision:0,expectedPending:0}),
    {code:'stock_changed'});
  set(0);
  assert.equal(stock().available,0);
  cancel(order);
  assert.equal(stock().pending,0);
  assert.equal(stock().available,0);
  assert.throws(()=>buy(quote(primary)),{status:409,code:'stock'});
});

test('failed delivery setup or refund logging rolls back stock, its version and the wallet together',async t=>{
  const {owner,buyer,primary,secondary,set,stock,quote,buy,cancel,pay,db,upstream}=await setup(t);
  set(4);
  const paid=buy(quote(primary,0,2));
  const reserved=stock();
  assert.equal(reserved.available,2);
  const log=db.get("SELECT * FROM audit_log WHERE action='upstream.stock' AND subject=?",source);
  assert.equal(log.actor_id,owner.id);
  assert.ok(log.created_at);
  assert.equal(JSON.parse(log.details).after,4);
  db.run(`CREATE TRIGGER fail_delivery BEFORE INSERT ON delivery_jobs
    BEGIN SELECT RAISE(ABORT,'simulated delivery failure'); END`);
  assert.throws(()=>buy(quote(secondary)),/simulated delivery failure/);
  assert.deepEqual(stock(),reserved);
  assert.equal(pay.wallet(buyer).balanceCents,4800);
  db.run(`CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log WHEN NEW.action='orders.refund'
    BEGIN SELECT RAISE(ABORT,'simulated refund failure'); END`);
  assert.throws(()=>cancel(paid),/simulated refund failure/);
  assert.deepEqual(stock(),reserved);
  assert.equal(pay.wallet(buyer).balanceCents,4800);
  assert.equal(upstream.status(paid.pickupCode).state,'issued');
});

test('stock controls are staff-only, reject invalid counts and detect stale edits',async t=>{
  const {server,users,owner,buyer,stock}=await setup(t);
  const ops=await users.create('StockOps','fixtures-demo','operations');
  const finance=await users.create('StockFinance','fixtures-demo','finance');
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const url='http://127.0.0.1:'+server.address().port+'/api/staff/upstream/stock';
  async function client(actor) {
    const {token}=await users.login(actor.username,'fixtures-demo');
    return async input=>{
      const res=await fetch(url,{method:input?'PUT':'GET',redirect:'error',
        headers:{cookie:'fold_session='+token,'x-fold-request':'1','content-type':'application/json'},
        body:input?JSON.stringify(input):undefined});
      return {status:res.status,data:await res.json()};
    };
  }
  const edit={upstreamProductId:source,available:5,revision:0};
  for (const actor of [buyer,finance]) {
    const call=await client(actor);
    assert.equal((await call()).status,403);
    assert.equal((await call(edit)).status,403);
  }
  const manage=await client(owner),operate=await client(ops);
  assert.equal((await operate()).data.rows[0].available,null);
  for (const available of [-1,1.5,'3']) assert.equal((await manage({...edit,available})).status,400);
  assert.equal((await manage(edit)).status,200);
  assert.equal((await operate({...edit,available:10})).status,409);
  const row=(await manage()).data.rows[0];
  assert.equal(row.available,5);
  assert.equal((await operate({...edit,revision:row.revision,available:0})).status,200);
  assert.equal(stock().available,0);
});

test('merchant sees a single count for linked products, refreshes a stale edit and sees returned units',async t=>{
  const {goods,upstream,owner,primary,quote,buy,cancel,stock}=await setup(t);
  const slots=new Map();
  function node(key) {
    if (!slots.has(key)) slots.set(key,{dataset:{},querySelector:node,querySelectorAll:()=>[],setAttribute(){}});
    return slots.get(key);
  }
  const tab=node('tab'),limits=node('#stock-limits'),editor=node('editor');
  tab.dataset.tab='upstream';
  editor.dataset.limit='0';
  editor.elements={stockCount:{valueAsNumber:4}};
  editor.reportValidity=()=>true;
  limits.isConnected=true;
  limits.querySelectorAll=key=>key==='[data-limit]'?[editor]:[];
  const root=node('root');
  root.querySelectorAll=key=>key==='[data-tab]'?[tab]:[];
  const ctx={};ctx.window=ctx;
  for (const file of ['catalog-filters.js','online/merchant.js']) {
    runInNewContext(readFileSync(join(__dirname,'..',file),'utf8'),ctx,{filename:file});
  }
  ctx.FoldOnlineMerchant.mount(root,{account:owner,alive:()=>true,escape:String,call:async(path,method,input)=>{
    if (path==='/staff/catalog') return goods.list(true);
    if (path==='/staff/upstream/products') return {products:upstream.products(),stock:upstream.stock(),jobs:[]};
    if (path==='/staff/upstream/stock') return method==='PUT'?upstream.setStock(owner,input):{rows:upstream.stock()};
    throw new Error('Unexpected route '+path);
  }});
  await new Promise(resolve=>setImmediate(resolve));
  await tab.onclick();
  assert.equal((limits.innerHTML.match(/data-limit=/g)||[]).length,1);
  assert.match(limits.innerHTML,/一号商品/);
  assert.match(limits.innerHTML,/二号商品/);
  const amount=()=>node('[data-current]').textContent,submit=()=>editor.onsubmit({preventDefault(){}});
  assert.equal(amount(),'库存未知');
  await submit();
  assert.equal(amount(),'可售 4 份');
  const paid=buy(quote(primary,0,3));
  editor.elements.stockCount.valueAsNumber=5;
  await submit();
  assert.match(node('[role=status]').textContent,/刷新/);
  assert.equal(stock().available,1);
  await node('#reload-stock').onclick();
  assert.equal(amount(),'可售 1 份');
  assert.match(limits.innerHTML,/已售待提 3 份/);
  cancel(paid);
  await node('#reload-stock').onclick();
  assert.equal(amount(),'可售 4 份');
  assert.match(limits.innerHTML,/已售待提 0 份/);
});
