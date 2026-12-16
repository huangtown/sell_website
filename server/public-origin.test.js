'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const http=require('node:http');
const {once}=require('node:events');
const {createShop}=require('./http');

const host='shop.example.com',origin='https://'+host;
const account={username:'site-buyer',password:'site-test-password'};

async function start(t,options) {
  const shop=createShop({filename:':memory:',upstreamOptions:{purchaseMode:'off'},...options});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(()=>new Promise(resolve=>shop.server.close(()=>{shop.db.close();resolve();})));
  const port=shop.server.address().port;
  // Set Host independently of the TCP destination. All requests stay on loopback.
  return (path,headers,body)=>new Promise((resolve,reject)=>{
    const req=http.request({hostname:'127.0.0.1',port,path:'/api'+path,method:body?'POST':'GET',
      headers:{'content-type':'application/json','x-fold-request':'1',...headers}},async res=>{
      try {
        let raw='';
        res.setEncoding('utf8');
        for await (const chunk of res) raw+=chunk;
        resolve({status:res.statusCode,data:JSON.parse(raw),cookie:res.headers['set-cookie']?.[0]});
      } catch (error) { reject(error); }
    });
    req.on('error',reject);
    req.end(body?JSON.stringify(body):undefined);
  });
}

test('manual credit mode supports both preserved and rewritten Host without enabling payments',async t=>{
  const previous=process.env.FOLD_PUBLIC_ORIGIN;
  process.env.FOLD_PUBLIC_ORIGIN='https://Shop.Example.com:443/';
  t.after(()=>{
    if (previous===undefined) delete process.env.FOLD_PUBLIC_ORIGIN;
    else process.env.FOLD_PUBLIC_ORIGIN=previous;
  });
  const request=await start(t);
  const direct={host:'Shop.Example.com:443',origin},proxied={host:'127.0.0.1:4173',origin};
  const session=await request('/session',{host});
  assert.equal(session.data.mode,'payments_off');
  assert.deepEqual(session.data.channels,[]);
  for (const [method,login,logout] of [['register',direct,proxied],['login',proxied,direct]]) {
    const signedIn=await request('/session/'+method,login,account);
    assert.equal(signedIn.status,200);
    assert.match(signedIn.cookie,/; HttpOnly; SameSite=Lax; Secure; Path=\/; Max-Age=[1-9]/);
    const cookie=signedIn.cookie.split(';')[0];
    assert.equal((await request('/session',{host,cookie})).data.account.id,signedIn.data.account.id);
    const blocked=await request('/recharges',{...login,cookie},{amountCents:500,channel:'alipay',requestId:'test'});
    assert.equal(blocked.status,409);
    assert.equal(blocked.data.code,'manual_credit_only');
    const signedOut=await request('/session/logout',{...logout,cookie},{});
    assert.equal(signedOut.status,200);
    assert.equal(signedOut.cookie,'fold_session=; HttpOnly; SameSite=Lax; Secure; Path=/; Max-Age=0');
    assert.equal((await request('/session',{host,cookie})).data.account,null);
  }
});

test('only the configured HTTPS host, port and origin or a matching local site are accepted',async t=>{
  const request=await start(t,{publicOrigin:origin+':8443'});
  const site={host:host+':8443',origin:origin+':8443'};
  assert.equal((await request('/session/logout',site,{})).status,200);
  for (const badHost of [host,host+'.invalid:8443','localhost:99999']) {
    const result=await request('/session/logout',{...site,host:badHost,'x-forwarded-host':site.host},{});
    assert.equal(result.status,400);
    assert.equal(result.cookie,undefined);
  }
  for (const badOrigin of [origin,'http://'+site.host,'https://other.example.com','http://localhost','null','']) {
    const result=await request('/session/logout',{...site,origin:badOrigin},{});
    assert.equal(result.status,403);
    assert.equal(result.cookie,undefined);
  }
  assert.equal((await request('/session/logout',{...site,'x-fold-request':'0'},{})).status,403);
  for (const local of ['localhost:4173','127.0.0.1:4173']) {
    const result=await request('/session/logout',{host:local,origin:'http://'+local},{});
    assert.equal(result.status,200);
    assert.match(result.cookie,/SameSite=Strict/);
    assert.doesNotMatch(result.cookie,/Secure/);
    assert.equal((await request('/session/logout',{host:local,origin,'x-forwarded-proto':'https'},{})).status,403);
  }
});

test('invalid HTTPS origins and conflicting Alipay callback addresses fail at startup',()=>{
  for (const publicOrigin of ['http://'+host,'*','https://*.example.com',origin+'/path',origin+'?q',origin+'#',
    'https://user:pass@'+host,origin+':99999',origin+',other.example.com']) {
    assert.throws(()=>createShop({filename:':memory:',publicOrigin}),/FOLD_PUBLIC_ORIGIN/);
  }
  assert.throws(()=>createShop({filename:':memory:',publicOrigin:origin,alipay:{publicOrigin:origin+':8443'}}),/不一致/);
});

test('loopback remains the default, simulated payments stay local, and Alipay keeps its configured origin',async t=>{
  for (const options of [{publicOrigin:''},{sandbox:true,publicOrigin:origin}]) {
    const request=await start(t,options);
    assert.equal((await request('/health',{host})).status,400);
    assert.equal((await request('/session/logout',{host:'localhost',origin},{})).status,403);
    assert.equal((await request('/session/logout',{host:'localhost'},{})).status,200);
  }
  for (const publicOrigin of ['',origin+'/']) {
    const request=await start(t,{publicOrigin,alipay:{publicOrigin:origin}});
    assert.equal((await request('/health',{host})).data.mode,'alipay-sandbox');
    assert.match((await request('/session/logout',{host,origin},{})).cookie,/SameSite=Lax; Secure/);
  }
});
