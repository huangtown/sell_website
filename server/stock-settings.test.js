'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createShop}=require('./http');

const path='/staff/upstream/stock/settings';
const supplierId='DEMO-STOCK-SETTINGS';
const environmentKey='fixture-environment-key';
const replacementKey='fixture-replacement-key';

async function fixture(t,{sandbox=false,respond=()=>Response.json({products:[]})}={}) {
  const keys=[];
  const shop=createShop({filename:':memory:',sandbox,publicOrigin:'',upstreamOptions:{
    purchaseMode:'off',stockSync:false,apiKey:environmentKey,
    fetchImpl:()=>assert.fail('Stock settings must never contact the purchase API'),
    stockFetchImpl:async(url,{method})=>{
      const address=new URL(url);
      assert.equal(method,'GET');
      assert.equal(address.pathname,'/api/v2/telegram-buyer/products');
      const key=address.searchParams.get('key');
      keys.push(key);
      return respond(key);
    }
  }});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(async()=>{
    await new Promise(resolve=>shop.server.close(resolve));
    shop.db.close();
  });
  async function client(role) {
    const user=role?await shop.users.create('Test-'+role,'fixture-password',role):null;
    const token=user?(await shop.users.login(user.username,'fixture-password')).token:null;
    return {user,call:async(route,method='GET',input,expected=200)=>{
      const response=await fetch('http://127.0.0.1:'+shop.server.address().port+'/api'+route,{
        method,headers:{...(token?{cookie:'fold_session='+token}:{}),'x-fold-request':'1','content-type':'application/json'},
        body:input===undefined?undefined:JSON.stringify(input)
      });
      const data=await response.json();
      assert.equal(response.status,expected,JSON.stringify(data));
      assert.doesNotMatch(JSON.stringify(data),/fixture-environment-key|fixture-replacement-key/);
      return data;
    }};
  }
  return {shop,keys,client};
}

test('owners can enable, verify and reset stock settings independently of purchasing',async t=>{
  const {shop,keys,client}=await fixture(t);
  const {call}=await client('owner');
  const operator=await client('operations');
  for (const [route,method,input] of [[path,'GET'],[path,'PUT',{}],[path+'/check','POST',{}]]) {
    await operator.call(route,method,input,403);
  }
  const initial=await call(path);
  assert.deepEqual(initial,{enabled:false,state:'off',checkedAt:null,revision:0,override:null,keySource:'environment',available:true});
  await call(path+'/check','POST',{});
  assert.deepEqual(keys,[]);
  const saved=await call(path,'PUT',{revision:0,enabled:true,apiKey:replacementKey});
  assert.equal(saved.keySource,'saved');
  assert.equal(saved.state,'idle');
  assert.equal(shop.upstream.mode(),'off');
  assert.equal(shop.inventory.enabled,true);
  const {data}=shop.db.get("SELECT data FROM store_options WHERE key='supplier_stock_settings'");
  assert.ok(JSON.parse(data).sealedKey);
  assert.doesNotMatch(data,/fixture-replacement-key/);
  const connected=await call(path+'/check','POST',{});
  assert.equal(connected.state,'ready');
  assert.ok(connected.checkedAt>0);
  assert.deepEqual(keys,[replacementKey]);
  await call(path,'PUT',{revision:0,enabled:false},409);
  const reset=await call(path,'PUT',{revision:1,enabled:null,clearApiKey:true});
  assert.equal(reset.state,'off');
  assert.equal(reset.keySource,'environment');
  const enabled=await call(path,'PUT',{revision:2,enabled:true});
  assert.equal(enabled.state,'idle');
  assert.equal((await call(path+'/check','POST',{})).state,'ready');
  assert.deepEqual(keys,[replacementKey,environmentKey]);
  const logs=shop.db.all("SELECT action,details FROM audit_log WHERE action='store.stock_sync'");
  assert.equal(logs.length,3);
  assert.doesNotMatch(JSON.stringify(logs),/fixture-environment-key|fixture-replacement-key|sealedKey/);
});

test('rotating the inventory key discards a pending response from the original credential',async t=>{
  const started=Promise.withResolvers(),oldResponse=Promise.withResolvers();
  const response=available=>Response.json({products:[{productId:supplierId,availability:{available}}]});
  const {shop,client,keys}=await fixture(t,{respond:key=>{
    if (key===replacementKey) return response(2);
    started.resolve();
    return oldResponse.promise;
  }});
  const {call,user}=await client('owner');
  const product=shop.goods.save(user,{name:'库存测试',category:'测试',listed:true,variants:[{name:'标准',priceCents:100}]});
  shop.upstream.setProduct(user,product.id,{revision:product.revision,upstreamProductId:supplierId});
  await call(path,'PUT',{revision:0,enabled:true});
  const older=call(path+'/check','POST',{});
  try {
    await Promise.race([started.promise,older.then(()=>assert.fail('Expected the original request to wait'))]);
    await call(path,'PUT',{revision:1,enabled:true,apiKey:replacementKey});
    await call(path+'/check','POST',{});
  } finally {oldResponse.resolve(response(10));}
  await older;
  assert.deepEqual(keys,[environmentKey,replacementKey]);
  assert.equal((await call('/catalog/'+product.id)).variants[0].available,2);
  assert.equal(shop.upstream.stock()[0].supplierAvailable,2);
});

test('stock settings cannot enable real inventory queries in sandbox mode',async t=>{
  const {client,keys}=await fixture(t,{sandbox:true});
  const {call}=await client('owner');
  assert.equal((await call(path)).available,false);
  await call(path,'PUT',{revision:0,enabled:true},409);
  await call(path+'/check','POST',{},409);
  assert.deepEqual(keys,[]);
});
