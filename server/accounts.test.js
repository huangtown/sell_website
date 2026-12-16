'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createShop}=require('./http');
const password='current-test-pass';
const changed='updated-test-pass';

async function start(t) {
  const shop=createShop({filename:':memory:',sandbox:true,seed:true});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(()=>new Promise(resolve=>shop.server.close(()=>{shop.db.close();resolve();})));
  const base='http://127.0.0.1:'+shop.server.address().port+'/api';
  function client() {
    let cookie='';
    return async (path,method='GET',body)=>{
      const res=await fetch(base+path,{method,headers:{cookie,'x-fold-request':'1','content-type':'application/json'},
        body:body===undefined?undefined:JSON.stringify(body)});
      const updated=res.headers.get('set-cookie');
      if(updated) cookie=updated.split(';')[0];
      return {status:res.status,data:await res.json()};
    };
  }
  return {shop,client};
}
const login=(req,username,pw=password)=>req('/session/login','POST',{username,password:pw});
const recover=(req,username,code,pw=password)=>req('/session/recover','POST',{username,code,password:pw});

test('self-service password and one-time recovery retain records and revoke old sessions',async t=>{
  const {shop,client}=await start(t);
  const buyer=client(),otherDevice=client(),restore=client();
  const {data:{account}}=await buyer('/session/register','POST',{username:'buyer',password});
  shop.db.run('UPDATE users SET balance_cents=12345 WHERE id=?',account.id);
  assert.equal((await login(otherDevice,'buyer')).status,200);
  const issued=await buyer('/account/recovery-code','POST',{currentPassword:password});
  assert.equal(issued.status,200);
  const first=issued.data.code;
  assert.doesNotMatch(shop.db.get('SELECT secret_hash FROM account_recovery WHERE user_id=?',account.id).secret_hash,
    new RegExp(first.replaceAll('-',''),'i'));
  const denied=await buyer('/account/recovery-code','POST',{currentPassword:'wrong-password'});
  assert.equal(denied.status,401);
  assert.equal((await buyer('/account/password','POST',{currentPassword:password,password:changed})).status,200);
  assert.equal((await buyer('/session')).data.account.id,account.id);
  assert.equal((await otherDevice('/wallet')).status,401);
  assert.equal((await login(otherDevice,'buyer')).status,401);
  assert.equal((await recover(restore,'buyer',first)).status,401);
  const {data:{code}}=await buyer('/account/recovery-code','POST',{currentPassword:changed});
  const attempts=await Promise.all([recover(restore,'buyer',code.toLowerCase()),recover(otherDevice,'buyer',code)]);
  assert.deepEqual(attempts.map(a=>a.status).sort(),[200,401]);
  assert.equal(attempts.find(a=>a.status===200).data.account.id,account.id);
  assert.equal(attempts.find(a=>a.status===200).data.account.balanceCents,12345);
  assert.equal((await buyer('/wallet')).status,401);
  assert.equal((await recover(client(),'buyer',code,changed)).status,401);
});

test('owner manages invitations and permissions while staff sessions are revoked on changes',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),staff=client(),guest=client(),buyer=client();
  const ownerAccount=await shop.users.create('merchant-owner',password,'owner');
  await login(owner,'merchant-owner');
  const {data:{account:buyerAccount}}=await buyer('/session/register','POST',{username:'buyer',password});
  assert.equal((await guest('/staff/team')).status,401);
  assert.equal((await buyer('/staff/team','POST',{username:'bad',role:'finance'})).status,403);
  assert.equal((await owner('/staff/team','POST',{username:'imposter',role:'owner'})).status,400);
  const invited=await owner('/staff/team','POST',{username:'employee',role:'operations'});
  assert.equal(invited.status,201);
  const {member,setup}=invited.data;
  assert.equal(member.setupPending,true);
  assert.equal((await owner('/staff/team')).data.members[0].setupPending,true);
  assert.doesNotMatch(JSON.stringify((await owner('/staff/team')).data),new RegExp(setup.code));
  const used=await recover(staff,'employee',setup.code);
  assert.equal(used.data.account.role,'operations');
  assert.equal((await staff('/staff/catalog')).status,200);
  assert.equal((await staff('/staff/reconciliation')).status,403);
  assert.equal((await staff('/staff/team')).status,403);
  assert.equal((await staff('/staff/team/'+member.id,'PUT',{role:'finance',enabled:true,version:0})).status,403);
  assert.equal((await owner('/staff/team/'+ownerAccount.id,'PUT',{role:'finance',enabled:false,version:0})).status,404);
  assert.equal((await owner('/staff/team/'+buyerAccount.id,'PUT',{role:'finance',enabled:true,version:0})).status,404);
  assert.equal((await owner('/staff/team/'+member.id,'PUT',{role:'finance',enabled:true,version:member.version})).status,409);
  const current=(await owner('/staff/team')).data.members[0];
  const moved=await owner('/staff/team/'+member.id,'PUT',{role:'finance',enabled:true,version:current.version});
  assert.equal(moved.data.role,'finance');
  assert.equal((await staff('/staff/catalog')).status,401);
  assert.equal((await login(staff,'employee')).status,200);
  assert.equal((await staff('/staff/catalog')).status,403);
  assert.equal((await staff('/staff/reconciliation')).status,200);
  const disabled=await owner('/staff/team/'+member.id,'PUT',{role:'finance',enabled:false,version:moved.data.version});
  assert.equal(disabled.data.enabled,false);
  assert.equal((await staff('/staff/reconciliation')).status,401);
  assert.equal((await login(staff,'employee')).status,401);
  assert.equal((await recover(staff,'employee',setup.code)).status,401);
  const enabled=await owner('/staff/team/'+member.id,'PUT',{role:'finance',enabled:true,version:disabled.data.version});
  const reset=await owner('/staff/team/'+member.id+'/setup','POST',{version:enabled.data.version});
  assert.equal(reset.data.member.setupPending,true);
  assert.equal((await login(staff,'employee')).status,401);
  const second=await owner('/staff/team/'+member.id+'/setup','POST',{version:reset.data.member.version});
  assert.equal((await recover(staff,'employee',reset.data.setup.code)).status,401);
  assert.equal((await recover(staff,'employee',second.data.setup.code,changed)).status,200);
  assert.equal((await staff('/staff/reconciliation')).status,200);
  const {data:team}=await owner('/staff/team');
  assert.ok(team.auditTrail.some(row=>row.action==='staff.disabled' && row.actor==='merchant-owner' && row.subject==='employee'));
  assert.equal(team.members[0].setupPending,false);
});

test('expired staff setup code requires owner reissue',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),staff=client();
  await shop.users.create('owner',password,'owner');
  await login(owner,'owner');
  const {data:invited}=await owner('/staff/team','POST',{username:'support',role:'support'});
  shop.db.run('UPDATE account_recovery SET expires_at=0 WHERE user_id=?',invited.member.id);
  assert.equal((await recover(staff,'support',invited.setup.code)).status,401);
  const {data:retry}=await owner('/staff/team/'+invited.member.id+'/setup','POST',{version:invited.member.version});
  assert.equal((await recover(staff,'support',retry.setup.code)).status,200);
  assert.equal((await staff('/staff/orders/purchase')).status,200);
  assert.equal((await staff('/staff/contact')).status,403);
  assert.equal((await staff('/staff/reconciliation')).status,403);
});
