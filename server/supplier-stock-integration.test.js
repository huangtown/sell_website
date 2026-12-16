'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createShop}=require('./http');

const supplierId='PRIVATE-SUPPLIER-ONE';
const stockPath='/staff/upstream/stock';
const productsPath='/staff/upstream/products';
const item=(available,productId=supplierId)=>({productId,name:'private supplier title',
  price:{amount:75.76,currency:'USD'},availability:{available,sold:52}});

async function fixture(t) {
  const requests=[];
  const supplier={respond:()=>Response.json({products:[item(21,'OTHER'),item(3)]})};
  const shop=createShop({filename:':memory:',publicOrigin:'',upstreamOptions:{
    purchaseMode:'mock',apiKey:'synthetic-key',stockSync:true,retrySafe:false,
    pickupSecrets:{v1:'test-only-stock-integration-'.repeat(2)},activePickupSecretVersion:'v1',
    fetchImpl:()=>assert.fail('No supplier purchases in stock tests'),
    stockFetchImpl:async(url,options)=>{
      requests.push([new URL(url).pathname,options?.method || 'GET']);
      return supplier.respond();
    }
  }});
  const {db,server,users,goods,financial,upstream}=shop;
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    db.close();
    for (const request of requests) assert.deepEqual(request,['/api/v2/telegram-buyer/products','GET']);
  });
  const address='http://127.0.0.1:'+server.address().port+'/api';
  async function client(actor) {
    const token=actor?(await users.login(actor.username,'fixtures-demo')).token:null;
    return async(path,method='GET',payload,expected=200)=>{
      const res=await fetch(address+path,{method,redirect:'error',
        headers:{...(token?{cookie:'fold_session='+token}:{}),'x-fold-request':'1','content-type':'application/json'},
        body:payload===undefined?undefined:JSON.stringify(payload)});
      const data=await res.json();
      assert.ok([expected].flat().includes(res.status),method+' '+path+' returned '+res.status+' '+(data.code || ''));
      assert.doesNotMatch(JSON.stringify(data),/synthetic-key|private supplier title|USD|75\.76|private error/);
      return data;
    };
  }
  const owner=await users.create('SupplyOwner','fixtures-demo','owner');
  const account=await users.create('SupplyBuyer','fixtures-demo');
  const staff=await client(owner),buyer=await client(account);
  financial.adjustBalance(owner,account.id,{operation:'add',requestId:'demo',amountCents:5000,note:'test'});
  function create(name) {
    const product=goods.save(owner,{name,category:'测试',listed:true,
      variants:[{name:'标准',priceCents:100},{name:'高级',priceCents:200}]});
    upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:supplierId});
    return product.id;
  }
  const primary=create('一号'),secondary=create('二号');
  async function quote(productId=primary,quantity=1,variant=0) {
    const {requestId,product}=await buyer('/checkout','POST',{buyerId:account.id,productId});
    assert.doesNotMatch(JSON.stringify(product),/PRIVATE-SUPPLIER|upstreamProductId|supplierAvailable|manualAvailable/);
    const sku=product.variants[variant];
    return {requestId,productId,sku:sku.id,quantity,amountCents:sku.priceCents*quantity,revision:product.revision};
  }
  const buy=(order,expected=201)=>buyer('/purchases','POST',order,expected);
  const refund=paid=>staff('/staff/orders/purchase/'+paid.number+'/refund','POST',{reason:'取消测试订单'});
  const stock=async()=> (await staff(stockPath)).rows[0];
  const refresh=()=>staff(stockPath+'/refresh','POST',{});
  async function set(input,status=200) {
    const {revision,pending}=await stock();
    return staff(stockPath,'PUT',{upstreamProductId:supplierId,revision,expectedPending:pending,...input},status);
  }
  return {db,shop,client,users,owner,primary,secondary,staff,buyer,supplier,requests,quote,buy,refund,stock,refresh,set};
}

test('catalog and checkout show mapped availability without exposing the supplier list or replacing shop prices',async t=>{
  const {primary,buyer,staff,supplier,requests}=await fixture(t);
  supplier.respond=()=>Response.json({products:[item(21,'OTHER'),{
    ...item(10),availability:{available:10,sold:12},productType:'account',promotions:[],purchaseRequirements:{}
  }]});
  const products=await buyer('/catalog');
  assert.equal(products.length,2);
  assert.deepEqual(products.flatMap(p=>p.variants.map(v=>v.available)),[10,10,10,10]);
  const detail=await buyer('/catalog/'+primary);
  assert.equal(detail.variants[0].stockType,'upstream');
  assert.equal(detail.variants[0].stockStatus,'ready');
  assert.equal(detail.variants[0].priceCents,100);
  const quote=await buyer('/checkout','POST',{buyerId:(await buyer('/wallet')).buyerId,productId:primary});
  assert.equal(quote.product.variants[1].available,10);
  assert.doesNotMatch(JSON.stringify([products,detail,quote]),/PRIVATE-SUPPLIER|upstreamProductId|supplierAvailable|manualAvailable|"sold"/);
  const merchant=await staff(productsPath);
  assert.equal(merchant.stockSync.state,'ready');
  assert.ok(merchant.stockSync.checkedAt>0);
  assert.equal(merchant.stock.length,1);
  assert.equal(merchant.stock[0].supplierAvailable,10);
  assert.equal(merchant.stock[0].manualAvailable,null);
  supplier.respond=()=>Response.json({products:[item(1)]});
  const count=requests.length;
  assert.equal((await buyer('/catalog/'+primary+'?refresh=1')).variants[0].available,1);
  assert.ok(requests.length>count);
});

test('without a manual ceiling shared supplier stock covers outstanding paid orders exactly once',async t=>{
  const {primary,secondary,quote,buy,refund,stock,refresh,buyer,db}=await fixture(t);
  const first=await quote(primary,2,1),second=await quote(secondary,2);
  const paid=await buy(first);
  assert.equal((await buy(first)).number,paid.number);
  const saved=await refresh();
  assert.equal(saved.rows[0].pending,2);
  assert.equal(saved.rows[0].available,1);
  assert.equal((await buy(second,409)).code,'stock');
  assert.equal((await buyer('/wallet')).balanceCents,4600);
  assert.equal(db.get('SELECT count(*) AS n FROM orders').n,1);
  assert.equal(db.get('SELECT count(*) AS n FROM upstream_purchase_jobs').n,0);
  await refund(paid);
  await refund(paid);
  assert.equal((await stock()).available,3);
  assert.equal((await stock()).pending,0);
  assert.equal((await buyer('/wallet')).balanceCents,5000);
  await buy(second);
  assert.equal((await stock()).available,1);
});

test('concurrent checkouts for different local products cannot claim the same final supplier unit',async t=>{
  const {quote,primary,secondary,buy,db,supplier,buyer,stock}=await fixture(t);
  supplier.respond=()=>Response.json({products:[item(1)]});
  const left=await quote(primary),right=await quote(secondary);
  // Race separate HTTP purchase requests, allowing either one to win.
  const outcomes=await Promise.all([left,right].map(order=>buy(order,[201,409])));
  assert.equal(outcomes.filter(result=>result.number).length,1);
  assert.equal(outcomes.filter(result=>result.code==='stock').length,1);
  assert.equal(db.get('SELECT count(*) AS n FROM orders').n,1);
  assert.equal((await buyer('/wallet')).balanceCents,4900);
  assert.equal((await stock()).available,0);
});

test('a revoked order leaves the pending pool while a manual cap stays debited until a verified refund',async t=>{
  const {shop,owner,quote,buy,stock,db,set,refresh}=await fixture(t);
  await set({available:3});
  const paid=await buy(await quote(undefined,2));
  shop.upstream.redeem(paid.pickupCode);
  db.run("UPDATE upstream_purchase_jobs SET state='processing',started_at=0,attempts=1 WHERE order_id=?",paid.number);
  await shop.upstream.runOne();
  assert.equal((await stock()).pending,2);
  shop.upstream.revokeCode(owner,paid.number,{reason:'结束本次提货'});
  const closed=(await refresh()).rows[0];
  assert.equal(closed.pending,0);
  assert.equal(closed.manualAvailable,1);
  assert.equal(closed.available,1);
  const audit={confirmedNotPurchased:true,reason:'核实上游未成交'};
  shop.refunds.refund(owner,paid.number,audit);
  assert.equal((await stock()).available,3);
  assert.equal(shop.refunds.refund(owner,paid.number,audit).replayed,true);
  assert.equal((await stock()).manualAvailable,3);
});

test('an older supplier snapshot cannot make fulfilled units available again when delivery finishes mid-refresh',async t=>{
  const {shop,quote,buy,refresh,stock,requests,supplier,primary}=await fixture(t);
  const paid=await buy(await quote(primary,2));
  shop.upstream.redeem(paid.pickupCode);
  const started=Promise.withResolvers(),release=Promise.withResolvers();
  supplier.respond=async()=>{
    started.resolve();
    await release.promise;
    return Response.json({products:[item(3)]});
  };
  const pending=refresh();
  try {
    await Promise.race([started.promise,pending.then(()=>assert.fail('expected a fresh stock read'))]);
    assert.equal((await shop.upstream.runOne()).state,'succeeded');
  } finally {release.resolve();}
  const result=(await pending).rows[0];
  assert.equal(result.pending,0);
  assert.equal(result.available,1);
  const reads=requests.length;
  assert.equal((await stock()).available,1);
  assert.equal(requests.length,reads);
  supplier.respond=()=>Response.json({products:[item(1)]});
  assert.equal((await refresh()).rows[0].available,1);
});

test('a failed inventory feed cannot prevent a local stock purchase or consume supplier units',async t=>{
  const {shop,owner,quote,buy,buyer,supplier,refresh,requests}=await fixture(t);
  const local=shop.goods.save(owner,{name:'本地样品',category:'测试',listed:true,
    variants:[{name:'标准',priceCents:300}]});
  shop.goods.saveRule(owner,local.id,local.variants[0].id,{revision:0,mode:'stock',
    title:'本地库存',columns:['编号'],rows:[['LOCAL-UNIT']]});
  supplier.respond=()=>Response.json({error:'private error'},{status:503});
  assert.equal((await refresh()).stockSync.state,'failed');
  const prior=requests.length;
  const input=await quote(local.id);
  assert.equal((await buy(input)).pickupCode,undefined);
  assert.equal((await buyer('/wallet')).balanceCents,4700);
  assert.equal(requests.length,prior);
  assert.equal(shop.db.get('SELECT count(*) AS n FROM pickup_codes').n,0);
});

test('a manual ceiling is independent of upstream changes and zero blocks a supplier restock and refund',async t=>{
  const {quote,buy,refund,set,refresh,stock,supplier,primary,secondary}=await fixture(t);
  assert.equal((await set({available:5})).available,3);
  assert.equal((await set({available:2})).available,2);
  const paid=await buy(await quote(primary));
  const waiting=await quote(secondary);
  const remaining=await stock();
  assert.equal(remaining.available,1);
  assert.equal(remaining.manualAvailable,1);
  assert.equal(remaining.pending,1);
  supplier.respond=()=>Response.json({products:[item(8)]});
  assert.equal((await refresh()).rows[0].available,1);
  assert.equal((await set({available:0})).paused,true);
  await refund(paid);
  const paused=(await refresh()).rows[0];
  assert.equal(paused.supplierAvailable,8);
  assert.equal(paused.paused,true);
  assert.equal(paused.available,0);
  assert.equal((await buy(waiting,409)).code,'stock');
  await set({followSupplier:true},409);
  assert.equal((await stock()).paused,true);
  assert.equal((await set({available:3})).available,3);
  const automatic=await set({followSupplier:true});
  assert.equal(automatic.manualAvailable,null);
  assert.equal(automatic.available,8);
});

test('a fresh supplier check before payment blocks a stale quote, incomplete lists and failed queries without debiting',async t=>{
  const {quote,buy,buyer,refresh,supplier,db,requests,set}=await fixture(t);
  await set({available:20});
  const order=await quote(undefined,2);
  const count=requests.length;
  supplier.respond=()=>Response.json({products:[item(1)]});
  assert.equal((await buy(order,409)).code,'stock');
  assert.ok(requests.length>count);
  for (const [response,status] of [
    [()=>Response.json({products:[item(0)]}),'ready'],
    [()=>Response.json({products:[item(20,'OTHER')]}),'missing'],
    [()=>Response.json({products:[item('3')]}),'missing'],
    [()=>Response.json({error:'private error'},{status:404}),'failed'],
    [()=>{throw new Error('private error synthetic-key');},'failed']
  ]) {
    supplier.respond=response;
    const {rows,stockSync}=await refresh();
    assert.equal(rows[0].stockStatus,status);
    assert.equal(rows[0].available,0);
    if (status==='failed') assert.equal(stockSync.state,'failed');
    assert.equal((await buy(order,409)).code,'stock');
  }
  assert.equal((await buyer('/wallet')).balanceCents,5000);
  assert.equal(db.get('SELECT count(*) AS n FROM orders').n,0);
  assert.equal(db.get('SELECT count(*) AS n FROM pickup_codes').n,0);
  assert.equal(db.get('SELECT available FROM upstream_stock').available,20);
  assert.doesNotMatch(JSON.stringify(db.all('SELECT * FROM audit_log')),/synthetic-key|private error/);
  supplier.respond=()=>Response.json({products:[item(2)]});
  await buy(order);
  assert.equal((await buyer('/wallet')).balanceCents,4800);
});

test('only owners and operators can inspect or force-refresh supplier inventory',async t=>{
  const {client,users,buyer,requests}=await fixture(t);
  const finance=await client(await users.create('SupplyFinance','fixtures-demo','finance'));
  const support=await client(await users.create('SupplySupport','fixtures-demo','support'));
  for (const [read,status] of [[await client(),401],[buyer,403],[finance,403],[support,403]]) {
    await read(stockPath,'GET',undefined,status);
    await read(stockPath+'/refresh','POST',{},status);
    await read(productsPath,'GET',undefined,status);
  }
  assert.equal(requests.length,0);
  const ops=await client(await users.create('SupplyOps','fixtures-demo','operations'));
  assert.equal((await ops(stockPath+'/refresh','POST',{})).rows[0].supplierAvailable,3);
  assert.equal((await ops(stockPath)).stockSync.enabled,true);
});
