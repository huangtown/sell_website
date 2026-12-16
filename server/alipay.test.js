'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {generateKeyPairSync,sign,verify,randomUUID}=require('node:crypto');
const {createShop}=require('./http');
const {createAlipay,chinaTime}=require('./alipay');

const appId='2026000000000001',sellerId='2088000000000001';
const merchant=generateKeyPairSync('rsa',{modulusLength:2048});
const platform=generateKeyPairSync('rsa',{modulusLength:2048});
const signature=(raw,key)=>sign('RSA-SHA256',Buffer.from(raw),key).toString('base64');
const join=object=>Object.entries(object).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([key,value])=>key+'='+value).join('&');

async function setUp(t,remote,{checkoutEnabled=true}={}) {
  const provider=createAlipay({appId,sellerId,privateKey:merchant.privateKey,publicKey:platform.publicKey,
    publicOrigin:'https://shop.example.com'},{fetcher:async (url,options)=>{
    const request=new URL(url);
    assert.equal(request.origin+request.pathname,'https://openapi-sandbox.dl.alipaydev.com/gateway.do');
    const {sign:proof,...fields}={...Object.fromEntries(request.searchParams),...Object.fromEntries(options.body)};
    assert.equal(verify('RSA-SHA256',Buffer.from(join(fields)),merchant.publicKey,Buffer.from(proof,'base64')),true);
    const method=fields.method;
    const data=await remote(method,JSON.parse(fields.biz_content).out_trade_no);
    const raw=JSON.stringify(data.value ?? data,null,2);
    const signed=signature(raw,data.invalid?merchant.privateKey:platform.privateKey);
    return new Response(`{ "sign": "${signed}", "${method.replaceAll('.','_')}_response" : ${raw} }`);
  }});
  const shop=createShop({filename:':memory:',alipay:provider,alipaySandboxCheckout:checkoutEnabled,seed:true,logger:()=>{}});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(()=>new Promise(resolve=>shop.server.close(()=>{shop.db.close();resolve();})));
  const origin='http://127.0.0.1:'+shop.server.address().port;
  function browser() {
    let cookie;
    return async (url,method='GET',payload={},headers={})=>{
      const r=await fetch(origin+url,{method,redirect:'manual',headers:{
        ...(cookie?{cookie}:{}),...(method==='POST'?{'x-fold-request':'1','content-type':'application/json'}:{}),...headers
      },body:method==='POST'?(typeof payload==='string'?payload:JSON.stringify(payload)):undefined});
      const set=r.headers.get('set-cookie');
      if (set) cookie=set.split(';')[0];
      return {status:r.status,location:r.headers.get('location'),data:r.headers.get('content-type')?.includes('json')?await r.json():await r.text()};
    };
  }
  const buyer=browser(), other=browser(), guest=browser();
  for (const [actor,username] of [[buyer,'First'],[other,'Other']]) {
    assert.equal((await actor('/api/session/register','POST',{username,password:'payment-test-pass'})).status,200);
  }
  const create=async(amountCents=500)=>(await buyer('/api/recharges','POST',{channel:'alipay',requestId:randomUUID(),amountCents})).data.number;
  const start=number=>buyer('/api/recharges/'+number+'/alipay/start','POST',{});
  const read=number=>buyer('/api/recharges/'+number);
  const check=number=>{
    shop.db.run('UPDATE alipay_checks SET next_check_at=0 WHERE recharge_id=?',number);
    return buyer('/api/recharges/'+number+'/alipay/query','POST',{});
  };
  const notify=(params,make=fields=>signature(join(fields),platform.privateKey))=>{
    const body=new URLSearchParams({...params,sign_type:'RSA2',sign:make(params)}).toString();
    return guest('/api/payments/alipay/notify','POST',body,{'content-type':'application/x-www-form-urlencoded'});
  };
  const note=(number,extra={})=>({app_id:appId,seller_id:sellerId,out_trade_no:number,trade_status:'TRADE_SUCCESS',
    trade_no:'2026120800099900001',total_amount:'5.00',gmt_payment:chinaTime(Date.now()),subject:'CodingGreat + 账户充值 / A&B',...extra});
  return {shop,buyer,other,guest,create,start,read,check,notify,note};
}

test('online recharge remains closed until sandbox checkout is explicitly enabled',async t=>{
  const {buyer}=await setUp(t,async()=>{throw new Error('gateway must stay unused');},{checkoutEnabled:false});
  assert.deepEqual((await buyer('/api/session')).data.channels,[]);
  const blocked=await buyer('/api/recharges','POST',{channel:'alipay',requestId:randomUUID(),amountCents:500});
  assert.equal(blocked.status,409);
  assert.equal(blocked.data.code,'manual_credit_only');
});

test('official-sandbox checkout signs server order fields, and verified callbacks credit only the original buyer',async t=>{
  const {buyer,other,guest,create,start,read,notify,note}=await setUp(t,()=>{throw Error('query should not run');});
  assert.deepEqual((await buyer('/api/session')).data.channels,[{id:'alipay',name:'支付宝',demo:false}]);
  assert.equal((await buyer('/api/recharges','POST',{channel:'wechat',requestId:'other',amountCents:500})).status,409);
  const number=await create();
  const first=await read(number);
  assert.equal(first.data.payment.mode,'alipay-page');
  assert.equal(first.data.payment.demo,false);
  assert.equal((await buyer('/api/recharges/'+number+'/simulate','POST',{})).status,404);
  assert.equal((await notify(note(number))).status,409);
  assert.equal((await other('/api/recharges/'+number+'/alipay/start','POST',{})).status,404);
  const url=new URL((await start(number)).data.url);
  assert.equal(url.hostname,'openapi-sandbox.dl.alipaydev.com');
  const {sign:proof,...params}=Object.fromEntries(url.searchParams);
  assert.equal(verify('RSA-SHA256',Buffer.from(join(params)),merchant.publicKey,Buffer.from(proof,'base64')),true);
  assert.equal(params.method,'alipay.trade.page.pay');
  assert.equal(params.notify_url,'https://shop.example.com/api/payments/alipay/notify');
  assert.equal(params.return_url,'https://shop.example.com/payments/alipay/return');
  assert.deepEqual(JSON.parse(params.biz_content),{out_trade_no:number,total_amount:'5.00',subject:'CodingGreat 账户充值',
    product_code:'FAST_INSTANT_TRADE_PAY',time_expire:chinaTime(first.data.expiresAt)});
  const returning=await guest('/payments/alipay/return?out_trade_no='+number+'&trade_status=TRADE_SUCCESS&total_amount=900');
  assert.equal(returning.status,303);
  assert.equal(returning.location,'/#recharge/'+number);
  assert.equal((await read(number)).data.status,'pending');
  const invalid=await notify(note(number),()=>signature('invalid content',platform.privateKey));
  assert.equal(invalid.status,401);
  assert.equal(invalid.data,'failure');
  assert.equal((await notify(note(number,{seller_id:'2088000000000002'}))).status,403);
  assert.equal((await notify(note(number,{app_id:'2026000000000002'}))).status,403);
  const same=await Promise.all([notify(note(number)),notify(note(number),fields=>signature(join({...fields,sign_type:'RSA2'}),platform.privateKey))]);
  assert.deepEqual(same.map(x=>x.data),['success','success']);
  const wallet=(await buyer('/api/wallet')).data;
  assert.equal(wallet.balanceCents,500);
  assert.equal(wallet.entries.length,1);
  assert.equal((await other('/api/wallet')).data.balanceCents,0);
  assert.equal((await start(number)).status,409);
  assert.equal((await notify(note(number,{refund_fee:'5.00',trade_status:'TRADE_CLOSED'}))).data,'success');
  assert.equal((await buyer('/api/wallet')).data.balanceCents,500);
});

test('signed queries recover missing callbacks and delay or amount mismatches are classified correctly',async t=>{
  let response={};
  const {shop,buyer,create,start,read,check,notify,note}=await setUp(t,(_method,number)=>{
    return {invalid:response.bad,value:{code:'10000',out_trade_no:number,trade_no:'2026120800099900022',
      trade_status:'TRADE_SUCCESS',total_amount:'5.00',send_pay_date:chinaTime(Date.now()-50000),memo:'{ "sign": "文本" }',...response.fields}};
  });
  const missing=await create();
  await start(missing);
  shop.db.run('UPDATE recharges SET created_at=?,expires_at=? WHERE id=?',Date.now()-90000,Date.now()-25000,missing);
  assert.equal((await read(missing)).data.status,'verifying');
  assert.equal((await buyer('/api/wallet')).data.topups[0].status,'verifying');
  const checking=(await buyer('/api/orders/topup?status=verifying')).data;
  assert.equal(checking.rows[0].number,missing);
  assert.equal(checking.totalCents,0);
  assert.equal((await start(missing)).status,409);
  response={bad:true};
  assert.equal((await check(missing)).status,502);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,0);
  response={};
  assert.equal((await check(missing)).data.status,'paid');
  assert.equal((await buyer('/api/orders/topup?status=verifying')).data.count,0);
  assert.equal(shop.db.get('SELECT source FROM payment_receipts WHERE recharge_id=?',missing).source,'alipay_query');
  const wrong=await create();
  await start(wrong);
  assert.equal((await notify(note(wrong,{total_amount:'6.00'}))).data,'success');
  assert.equal((await read(wrong)).data.status,'review');
  const late=await create();
  await start(late);
  shop.db.run('UPDATE recharges SET expires_at=? WHERE id=?',Date.now()-5000,late);
  assert.equal((await notify(note(late,{trade_no:'2026120800099900033'}))).data,'success');
  assert.equal((await read(late)).data.status,'review');
  assert.equal((await buyer('/api/wallet')).data.balanceCents,500);
  assert.deepEqual(shop.orders.reconciliation().review.map(r=>r.reason).sort(),['amount_mismatch','late_payment']);
});

test('expired check closes an unpaid transaction and reconciles a payment that wins the close race',async t=>{
  const seen=[];
  let race=false;
  const {shop,buyer,create,start,read,check}=await setUp(t,(method,number)=>{
    seen.push(method);
    if (method.endsWith('.close')) return race?{code:'40004',sub_code:'ACQ.TRADE_HAS_SUCCESS'}:{code:'10000',out_trade_no:number};
    const status=race && seen.filter(m=>m.endsWith('.query')).length===2?'TRADE_SUCCESS':'WAIT_BUYER_PAY';
    return {code:'10000',out_trade_no:number,trade_status:status,trade_no:'2026120800099900044',total_amount:'5.00',
      send_pay_date:chinaTime(Date.now()-15000)};
  });
  const neverOpened=await create();
  shop.db.run('UPDATE recharges SET expires_at=? WHERE id=?',Date.now()-1000,neverOpened);
  assert.equal((await read(neverOpened)).data.status,'expired');
  const unpaid=await create();
  await start(unpaid);
  shop.db.run('UPDATE recharges SET created_at=?,expires_at=? WHERE id=?',Date.now()-45000,Date.now()-5000,unpaid);
  assert.equal((await check(unpaid)).data.status,'expired');
  assert.deepEqual(seen,['alipay.trade.query','alipay.trade.close']);
  seen.length=0;
  race=true;
  const winner=await create();
  await start(winner);
  shop.db.run('UPDATE recharges SET created_at=?,expires_at=? WHERE id=?',Date.now()-45000,Date.now()-5000,winner);
  assert.equal((await check(winner)).data.status,'paid');
  assert.equal((await read(winner)).data.status,'paid');
  assert.deepEqual(seen,['alipay.trade.query','alipay.trade.close','alipay.trade.query']);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,500);
});

test('configuration rejects using the merchant key pair as the platform verifier',()=>{
  assert.throws(()=>createAlipay({appId,sellerId,privateKey:merchant.privateKey,publicKey:merchant.publicKey}),
    /当前文件与应用私钥属于同一对密钥/);
});
