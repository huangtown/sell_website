'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fetchProducts}=require('./supplier-products');

const apiKey='fixture key ?#&=+/';
const product=(productId,available,sold=52)=>({productId,availability:{available,sold}});
const sample={...product('ITEM-A',10,12),name:'fixture product',description:'fixture details',price:{amount:87.59,currency:'USD'},
  productType:'account',promotions:[],purchaseRequirements:{}};
const read=data=>fetchProducts({apiKey,fetchImpl:async()=>Response.json(data)});
const expectFailure=promise=>assert.rejects(promise,error=>{
  assert.equal(error.status,502);
  assert.equal(error.code,'upstream_stock_unavailable');
  assert.equal(error.message,'上游库存暂时无法查询。');
  assert.equal(error.cause,undefined);
  assert.doesNotMatch(error.stack+JSON.stringify(error),/fixture|[?]key=|https:|private-message/);
  return true;
});

test('supplier stock performs a single read-only request and exposes only IDs and available quantities',async()=>{
  const requests=[];
  const result=await fetchProducts({apiKey,fetchImpl:async(url,options)=>{
    requests.push({url:new URL(url),options});
    return Response.json({products:[sample,product('ITEM-B',0)]});
  }});
  assert.equal(requests.length,1);
  const [{url,options}]=requests;
  assert.equal(url.origin+url.pathname,'https://canboso.com/api/v2/telegram-buyer/products');
  assert.deepEqual([...url.searchParams],[['key',apiKey]]);
  assert.equal(options.method,'GET');
  assert.equal(options.body,undefined);
  assert.equal(options.redirect,'error');
  assert.equal(options.cache,'no-store');
  assert.ok(options.signal instanceof AbortSignal);
  assert.deepEqual(options.headers,{accept:'application/json','content-type':'application/json'});
  assert.deepEqual(result,new Map([['ITEM-A',10],['ITEM-B',0]]));
});

test('duplicate and invalid products never clear valid unrelated counts or become available stock',async()=>{
  const products=[null,{},sample,product('DUP',3),product('DUP',5),product('DUP',1),
    product('CONFLICT',null),product('CONFLICT',4),product('BAD',7),product('BAD',undefined),
    product(' ',1),product(456,2),product(' PADDED ',2),product('UNIQUE',0)];
  for (const [index,invalid] of [null,-1,1.2,'10',true,Number.MAX_SAFE_INTEGER+1,{},[]].entries()) {
    products.push(product('INVALID-'+index,invalid));
  }
  assert.deepEqual(await read({success:true,products}),new Map([['ITEM-A',10],['UNIQUE',0]]));
  assert.deepEqual(await read({products:[]}),new Map());
});

test('configuration, transport, HTTP and supplier business failures expose only a fixed error',async()=>{
  let contacted=false;
  await expectFailure(fetchProducts({apiKey:' ',fetchImpl:async()=>{contacted=true;}}));
  assert.equal(contacted,false);
  await expectFailure(fetchProducts({apiKey,fetchImpl:async url=>{throw new Error(url+' private-message');}}));
  for (const response of [new Response('private-message'),new Response(null,{status:204}),
    Response.json({products:[sample]},{status:503}),new Response(new Uint8Array([0x80]))]) {
    await expectFailure(fetchProducts({apiKey,fetchImpl:async()=>response}));
  }
  for (const invalid of [{},null,{products:{}},{products:[sample],success:false},
    {products:[sample],ok:false,success:true},{products:[sample],status:'failed'},
    {products:[sample],error:'private-message'}]) await expectFailure(read(invalid));
});

test('streamed inventory stops at the byte limit and cancels the unread body',async()=>{
  let cancelled=false;
  const stream=new ReadableStream({
    pull(controller) {controller.enqueue(new Uint8Array(1024*1024));},
    cancel() {cancelled=true;}
  });
  await expectFailure(fetchProducts({apiKey,fetchImpl:async()=>new Response(stream)}));
  assert.equal(cancelled,true);
});

test('the products request has a bounded timeout and never reports the transport reason',async t=>{
  const controller=new AbortController();
  let timeout;
  t.mock.method(AbortSignal,'timeout',ms=>{timeout=ms;return controller.signal;});
  await expectFailure(fetchProducts({apiKey,fetchImpl:async(url,{signal})=>{
    controller.abort(new Error(url+' private-message'));
    signal.throwIfAborted();
  }}));
  assert.equal(timeout,5000);
});
