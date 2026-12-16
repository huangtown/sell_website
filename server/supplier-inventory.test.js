'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createShop}=require('./http');
const {supplierInventory}=require('./supplier-inventory');

const productId='6b1d1c24160111bfb66a5d70';
const sample=available=>Response.json({products:[{productId,price:{amount:75.76,currency:'USD'},
  availability:{available,sold:52}}]});

async function mappedShop(t,options) {
  const shop=createShop({filename:':memory:',publicOrigin:'',...options});
  t.after(()=>shop.db.close());
  const owner=await shop.users.create('FixtureOwner','fixtures-demo','owner');
  const product=shop.goods.save(owner,{name:'Sample',listed:true,category:'Demo',
    variants:[{name:'Standard',priceCents:100}]});
  shop.upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:productId});
  return shop;
}

test('read-only inventory works with purchasing switched off and never contacts a purchase URL',async t=>{
  const keys=['FOLD_UPSTREAM_STOCK_SYNC','FOLD_UPSTREAM_PURCHASE_MODE','FOLD_UPSTREAM_PURCHASES_ENABLED'];
  const prior=keys.map(name=>process.env[name]);
  t.after(()=>keys.forEach((name,i)=>{
    if (prior[i]===undefined) delete process.env[name];
    else process.env[name]=prior[i];
  }));
  process.env.FOLD_UPSTREAM_STOCK_SYNC='1';
  process.env.FOLD_UPSTREAM_PURCHASE_MODE='off';
  process.env.FOLD_UPSTREAM_PURCHASES_ENABLED='0';
  const requests=[];
  const upstreamOptions={apiKey:'fixture-inventory-only',stockFetchImpl:async(url,options)=>{
    requests.push([options.method,new URL(url).pathname]);
    return sample(1);
  },fetchImpl:()=>assert.fail('No supplier purchases')};
  const shop=await mappedShop(t,{upstreamOptions});
  await shop.inventory.refresh();
  assert.equal(shop.upstream.mode(),'off');
  assert.equal(shop.upstream.ready(),false);
  assert.equal(shop.goods.list()[0].variants[0].available,1);
  assert.equal(shop.upstream.stock()[0].supplierAvailable,1);
  assert.deepEqual(requests,[['GET','/api/v2/telegram-buyer/products']]);
  const demo=await mappedShop(t,{sandbox:true,upstreamOptions});
  await demo.inventory.refresh({force:true});
  assert.equal(demo.inventory.status().state,'off');
  assert.equal(requests.length,1);
});

test('30-second inventory snapshots coalesce requests and expire without selling during an outage',async t=>{
  const {db}=await mappedShop(t,{upstreamOptions:{purchaseMode:'mock',apiKey:'demo',stockSync:false}});
  let clock=10000,reads=0,broken=false;
  const cache=supplierInventory(db,{apiKey:'demo',enabled:true,clock:()=>clock,
    fetchImpl:async()=>{
      reads++;
      if (broken) throw new Error('temporary');
      return sample(1);
    }});
  await Promise.all([cache.refresh(),cache.refresh(),cache.refresh({force:true})]);
  assert.equal(reads,1);
  const quote=()=>cache.quote(productId,5,false);
  assert.equal(quote().available,1);
  clock+=29999;
  await cache.refresh();
  assert.equal(reads,1);
  clock++;
  assert.equal(quote().stockStatus,'stale');
  assert.equal(quote().available,0);
  broken=true;
  await cache.refresh();
  assert.equal(reads,2);
  assert.equal(quote().stockStatus,'failed');
  assert.equal(quote().available,0);
  await cache.refresh();
  assert.equal(reads,2);
  broken=false;
  await cache.refresh({force:true});
  assert.equal(quote().available,1);
  assert.equal(quote().checkedAt,clock);
  assert.equal(reads,3);
  assert.equal(cache.quote(productId,10,true).available,0);
});

test('a missing key prevents new sales of linked items, without disabling local inventory',async t=>{
  const shop=await mappedShop(t,{upstreamOptions:{purchaseMode:'mock',stockSync:true,apiKey:'',
    stockFetchImpl:()=>assert.fail('No key configured')}});
  await shop.inventory.refresh({force:true});
  const v=shop.goods.list()[0].variants[0];
  assert.equal(v.stockStatus,'missing_key');
  assert.equal(v.available,0);
  assert.equal(shop.upstream.stock()[0].supplierAvailable,null);
  assert.equal(shop.db.get('PRAGMA user_version').user_version,18);
});
