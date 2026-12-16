'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID,createHmac}=require('node:crypto');
const {once}=require('node:events');
const {createShop}=require('./http');

const secret='local-test-secret';

async function start(t,{sandbox=true,upstreamOptions}={}) {
  const shop=createShop({filename:':memory:',sandbox,seed:sandbox,testSecret:secret,upstreamOptions});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(()=>new Promise(resolve=>shop.server.close(()=>{shop.db.close();resolve();})));
  const address='http://127.0.0.1:'+shop.server.address().port;
  function client() {
    let cookie='';
    return async (suffix,method='GET',body,headers={})=>{
      const reply=await fetch(address+suffix,{method,headers:{
        ...(cookie?{cookie}:{}),...(method==='GET'?{}:{'content-type':'application/json','x-fold-request':'1'}),...headers
      },body:body===undefined?undefined:JSON.stringify(body)});
      const token=reply.headers.get('set-cookie');
      if (token) cookie=token.split(';')[0];
      const binary=reply.headers.get('content-type')==='application/pdf';
      const data=binary?Buffer.from(await reply.arrayBuffer()):await reply.json();
      return {status:reply.status,data,headers:reply.headers};
    };
  }
  return {shop,client};
}
async function signed(client,value) {
  const time=String(Date.now());
  const signature=createHmac('sha256',secret).update(time+'.'+JSON.stringify(value)).digest('hex');
  return client('/api/payments/test/notify','POST',value,{'x-fold-test-time':time,'x-fold-test-signature':signature});
}
const signUp=(client,user)=>client('/api/session/register','POST',{username:user,password:'fixtures-demo'});
const login=(client,user)=>client('/api/session/login','POST',{username:user,password:'fixtures-demo'});
const checkout=(client,buyer,productId)=>client('/api/checkout','POST',{buyerId:buyer.id,productId});
async function funding(client,amountCents) {
  const {data}=await client('/api/recharges','POST',{amountCents,channel:'wechat',requestId:randomUUID()});
  return client('/api/recharges/'+data.number+'/simulate','POST',{});
}

test('purchase notice waits for the current checkout and requires confirmation before debiting',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client();
  await shop.users.create('NoticeOwner','fixtures-demo','owner');
  await login(owner,'NoticeOwner');
  const {data:{account}}=await signUp(buyer,'NoticeBuyer');
  await funding(buyer,5000);
  const catalogPath='/api/staff/catalog/sun';
  const original=(await owner('/api/staff/catalog')).data.find(p=>p.id==='sun');
  const old=(await checkout(buyer,account,original.id)).data;
  assert.equal(old.noticeWaitMs,undefined);
  const notice='首次使用时请先阅读。\n\n第二段 <b>普通文本</b>';
  const saved=(await owner(catalogPath,'PUT',{...original,purchaseNotice:' '+notice+' '})).data;
  assert.equal(saved.purchaseNotice,notice);
  const buyPath='/api/purchases';
  const input={requestId:old.requestId,productId:saved.id,revision:saved.revision,
    sku:saved.variants[0].id,quantity:1,amountCents:saved.variants[0].priceCents};
  const reject=async(extra,code)=>{
    const response=await buyer(buyPath,'POST',{...input,...extra});
    assert.equal(response.status,409);
    assert.equal(response.data.code,code);
  };
  await reject({noticeAccepted:true},'purchase_notice_reload');
  const prepared=(await checkout(buyer,account,saved.id)).data;
  assert.equal(prepared.requestId,input.requestId);
  assert.equal(prepared.product.purchaseNotice,notice);
  assert.equal(prepared.noticeWaitMs,5000);
  await reject({noticeAccepted:true},'purchase_notice_wait');
  const ageAttempt=()=>shop.db.run('UPDATE checkout_attempts SET notice_started_at=? WHERE id=?',
    Date.now()-prepared.noticeWaitMs-1000,input.requestId);
  ageAttempt();
  await reject({noticeAccepted:'true'},'purchase_notice_required');
  assert.equal((await checkout(buyer,account,saved.id)).data.requestId,input.requestId);
  await reject({noticeAccepted:true},'purchase_notice_wait');
  assert.equal((await buyer('/api/wallet')).data.balanceCents,5000);
  assert.equal(shop.db.get('SELECT count(*) AS n FROM orders').n,0);
  ageAttempt();
  const paid=await buyer(buyPath,'POST',{...input,noticeAccepted:true});
  assert.equal(paid.status,201);
  assert.equal(paid.data.balanceCents,5000-input.amountCents);
  const order=JSON.parse(shop.db.get('SELECT snapshot FROM orders WHERE id=?',paid.data.number).snapshot);
  assert.equal(order.purchaseNotice,notice);
  assert.equal(order.purchaseNoticeAcceptedAt,order.date);
  assert.equal((await owner(catalogPath,'PUT',{...saved,purchaseNotice:'新须知'})).status,200);
  assert.equal((await buyer(buyPath,'POST',{...input,noticeAccepted:true})).data.number,paid.data.number);
  assert.equal((await checkout(buyer,account,saved.id)).data.number,paid.data.number);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,5000-input.amountCents);
});

test('product updates preserve a missing purchase notice, allow clearing and record the change',async t=>{
  const {shop,client}=await start(t);
  const owner=client();
  await shop.users.create('NoticeEditor','fixtures-demo','owner');
  await login(owner,'NoticeEditor');
  const listing={name:'须知样品',category:'验收',variants:[{name:'标准',priceCents:100}]};
  assert.equal((await owner('/api/staff/catalog','POST',{...listing,purchaseNotice:'字'.repeat(3001)})).status,400);
  const notice='下单须知\n第二行';
  const created=await owner('/api/staff/catalog','POST',{...listing,purchaseNotice:notice});
  assert.equal(created.status,201);
  const {purchaseNotice,...otherFields}=created.data;
  const path='/api/staff/catalog/'+otherFields.id;
  const preserved=await owner(path,'PUT',{...otherFields,subtitle:'更新摘要'});
  assert.equal(preserved.status,200);
  assert.equal(preserved.data.purchaseNotice,purchaseNotice);
  const cleared=await owner(path,'PUT',{...preserved.data,purchaseNotice:'  '});
  assert.equal(cleared.status,200);
  assert.equal(cleared.data.purchaseNotice,'');
  const entry=shop.db.get(`SELECT details FROM audit_log
    WHERE subject=? AND action='catalog.update' ORDER BY id DESC LIMIT 1`,otherFields.id);
  assert.equal(JSON.parse(entry.details).before.purchaseNotice,notice);
  assert.equal(JSON.parse(entry.details).after.purchaseNotice,'');
});

test('authorized shop publication, roles, private attachments and immutable delivery',async t=>{
  const {shop,client}=await start(t);
  const owner=client(), first=client(), second=client(), accountant=client();
  await shop.users.create('Owner','fixtures-demo','owner');
  await shop.users.create('Finance','fixtures-demo','finance');
  assert.match((await login(owner,'Owner')).headers.get('set-cookie'),/HttpOnly; SameSite=Strict/);
  assert.equal((await login(accountant,'Finance')).status,200);
  const buyer=(await signUp(first,'First')).data.account;
  await signUp(second,'Second');
  const created=await owner('/api/staff/catalog','POST',{name:'交付测试',category:'测试',listed:false,variants:[{name:'标准',priceCents:2500}]});
  assert.equal(created.status,201);
  const p=created.data;
  assert.equal((await first('/api/catalog/'+p.id)).status,404);
  assert.equal((await first('/api/staff/catalog')).status,403);
  assert.equal((await accountant('/api/staff/catalog')).status,403);
  const {data:listed}=await owner('/api/staff/catalog/'+p.id,'PUT',{...p,listed:true,fields:[
    {id:'choice',type:'radio',label:'用途',options:['商用','个人'],required:true},
    {id:'name',type:'text',label:'机构',required:true,visibleWhen:{fieldId:'choice',equals:'商用'}},
    {id:'file',type:'file',label:'说明',required:true,maxFileKB:5,accept:['application/pdf']}
  ]});
  assert.equal((await second('/api/catalog/'+p.id)).data.revision,2);
  const sku=listed.variants[0].id;
  const rule={revision:0,title:'按份交付',note:'说明',mode:'stock',columns:['兑换码'],rows:[['STOCK-001'],['STOCK-002']]};
  assert.equal((await owner('/api/staff/catalog/'+p.id+'/delivery/'+sku,'PUT',rule)).status,200);
  assert.doesNotMatch(JSON.stringify((await first('/api/catalog/'+p.id)).data),/STOCK-001/);
  assert.equal((await funding(first,5000)).data.status,'paid');
  const pdf=Buffer.from('%PDF-1.4\n%%EOF\n');
  const answer={name:'参考.pdf',data:'data:application/pdf;base64,'+pdf.toString('base64')};
  const {data:{requestId}}=await checkout(first,buyer,p.id);
  const input={productId:p.id,sku,quantity:2,amountCents:5000,revision:2,requestId,
    answers:{choice:'个人',name:'隐藏内容',file:answer}};
  assert.equal((await first('/api/purchases','POST',{...input,amountCents:1})).status,409);
  assert.equal((await first('/api/purchases','POST',{...input,answers:{choice:'商用',file:answer}})).status,400);
  const purchased=(await first('/api/purchases','POST',input)).data;
  assert.equal(purchased.balanceCents,0);
  const number=purchased.number;
  assert.equal((await first('/api/purchases','POST',input)).data.number,number);
  const before=(await first('/api/orders/purchase/'+number)).data;
  assert.equal(before.snapshot.fulfillment.status,'processing');
  assert.doesNotMatch(JSON.stringify(before),/隐藏内容|STOCK-001/);
  assert.equal((await second('/api/orders/purchase/'+number)).status,404);
  const url=before.snapshot.buyerAnswers[1].value.url;
  assert.equal((await second(url)).status,404);
  assert.equal((await accountant(url)).status,403);
  assert.deepEqual((await first(url)).data,pdf);
  assert.equal((await owner(url)).status,200);
  assert.equal(shop.db.get('SELECT user_id FROM orders WHERE id=?',number).user_id,buyer.id);
  shop.db.run('UPDATE delivery_jobs SET run_after=0 WHERE order_id=?',number);
  assert.equal(shop.delivery.runOne().state,'delivered');
  assert.equal(shop.delivery.runOne(),null);
  const completed=(await owner('/api/staff/orders/purchase/'+number)).data.snapshot;
  assert.deepEqual(completed.fulfillment.rows,rule.rows);
  const financeCopy=(await accountant('/api/staff/orders/purchase/'+number)).data;
  assert.equal(financeCopy.allowDetails,false);
  assert.doesNotMatch(JSON.stringify(financeCopy),/STOCK-|参考.pdf/);
  assert.equal((await owner('/api/staff/catalog/'+p.id+'/delivery/'+sku,'PUT',rule)).status,409);
  assert.equal((await first('/api/orders/purchase?q=交付&status=delivered')).data.count,1);
  assert.equal((await second('/api/orders/purchase')).data.count,0);
  const date=Date.now();
  shop.db.run("INSERT INTO support_cases(id,user_id,order_id,state,message,created_at,updated_at) VALUES(?,?,?,'open',?,?,?)",
    'legacy-case',buyer.id,number,'历史售后资料',date,date);
  assert.equal((await first('/api/orders/purchase/'+number+'/support','POST',{message:'核对货物'})).status,404);
  assert.equal((await owner('/api/staff/support')).status,404);
  assert.equal(shop.db.get("SELECT message FROM support_cases WHERE id='legacy-case'").message,'历史售后资料');
});

test('contact handoff publishes one owner-configured channel without exposing draft settings',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client(),visitor=client();
  await shop.users.create('ContactOwner','fixtures-demo','owner');
  await login(owner,'ContactOwner');
  await signUp(buyer,'ContactBuyer');
  assert.deepEqual((await visitor('/api/contact')).data,{contact:null});
  assert.equal((await buyer('/api/staff/contact')).status,403);
  const input={label:'折页客服',enabled:true,channel:'link',value:'https://example.com/customer-help',note:'周一至周五',revision:0};
  assert.equal((await buyer('/api/staff/contact','PUT',input)).status,403);
  assert.equal((await owner('/api/staff/contact','PUT',{...input,value:'javascript:void(0)'})).status,400);
  assert.equal((await owner('/api/staff/contact','PUT',{...input,value:'https://owned@example.com/customer-help'})).status,400);
  const {data:first}=await owner('/api/staff/contact','PUT',input);
  assert.equal(first.revision,1);
  assert.deepEqual((await visitor('/api/contact')).data,{contact:{label:input.label,channel:input.channel,value:input.value,note:input.note}});
  assert.equal((await owner('/api/staff/contact','PUT',input)).status,409);
  const {data:disabled}=await owner('/api/staff/contact','PUT',{...first,enabled:false});
  assert.equal(disabled.value,input.value);
  assert.deepEqual((await visitor('/api/contact')).data,{contact:null});
  assert.equal(shop.db.get("SELECT count(*) AS n FROM audit_log WHERE action='store.contact'").n,2);
});

test('signed payment confirmation is idempotent, late and mismatched funds are held for review',async t=>{
  const {shop,client}=await start(t);
  const buyer=client(), another=client();
  await signUp(buyer,'Buyer');
  await signUp(another,'Another');
  const make=async amountCents=>(await buyer('/api/recharges','POST',{amountCents,channel:'alipay',requestId:randomUUID()})).data.number;
  const number=await make(3100);
  const event={number,channel:'alipay',amountCents:3100,providerRef:'provider-01'};
  assert.equal((await buyer('/api/payments/test/notify','POST',event)).status,401);
  assert.equal((await another('/api/recharges/'+number+'/simulate','POST',{})).status,404);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,0);
  const results=await Promise.all([signed(buyer,event),signed(buyer,event)]);
  assert.deepEqual(results.map(r=>r.data.outcome),['credited','credited']);
  const wrong=await make(500);
  assert.equal((await signed(buyer,{...event,number:wrong,providerRef:'provider-02'})).data.outcome,'review');
  const late=await make(2500);
  shop.db.run('UPDATE recharges SET expires_at=0 WHERE id=?',late);
  assert.equal((await signed(buyer,{...event,number:late,amountCents:2500,providerRef:'provider-03'})).data.outcome,'review');
  const state=(await buyer('/api/wallet')).data;
  assert.equal(state.balanceCents,3100);
  assert.equal(state.entries.length,1);
  const totals=shop.orders.reconciliation();
  assert.equal(totals.creditDifference,0);
  assert.equal(totals.walletDifference,0);
  assert.equal(totals.review.length,2);
  assert.equal((await buyer('/api/orders/topup?status=review')).data.totalCents,0);
});

test('upstream review survives local retry requests and stale delivery queue entries',async t=>{
  const {shop,client}=await start(t,{upstreamOptions:{purchaseMode:'mock'}});
  const staff=client(),buyer=client();
  const operator=await shop.users.create('RetryOperator','fixtures-demo','operations');
  await login(staff,'RetryOperator');
  const account=(await signUp(buyer,'RetryBuyer')).data.account;
  const owner=await shop.users.create('CreditOwner','fixtures-demo','owner');
  shop.financial.adjustBalance(owner,account.id,{operation:'add',amountCents:5000,note:'测试预付',requestId:randomUUID()});
  const product=shop.goods.read('sun');
  shop.upstream.setProduct(operator,product.id,{revision:product.revision,upstreamProductId:'DEMO-REVIEW'});
  const {data:{requestId,product:quote}}=await checkout(buyer,account,product.id);
  const {data:{number,pickupCode}}=await buyer('/api/purchases','POST',{requestId,productId:product.id,
    revision:quote.revision,sku:product.variants[0].id,quantity:1,amountCents:2500});
  shop.upstream.redeem(pickupCode);
  // Simulate an interrupted worker with an uncertain result. No transport is called.
  shop.db.run("UPDATE upstream_purchase_jobs SET state='processing',started_at=0,attempts=1 WHERE order_id=?",number);
  assert.equal(await shop.upstream.runOne(),null);
  const retry=()=>staff('/api/staff/orders/purchase/'+number+'/retry','POST',{});
  const task=()=>shop.db.get('SELECT * FROM delivery_jobs WHERE order_id=?',number);
  const before=task();
  assert.equal(before.state,'failed');
  const blocked=await retry();
  assert.equal(blocked.status,409);
  assert.match(blocked.data.error,/上游提货/);
  assert.deepEqual(task(),before);
  for (const state of ['failed','queued']) {
    // Previously the generic retry could reset only the local queue, leaving the purchase on hold.
    if (state==='queued') shop.db.run("UPDATE delivery_jobs SET state='queued',last_error=NULL,run_after=0 WHERE order_id=?",number);
    for (const [read,prefix] of [[staff,'/api/staff'],[buyer,'/api']]) {
      const orders=prefix+'/orders/purchase';
      const {data:review}=await read(orders+'?status=review');
      assert.equal(review.count,1);
      assert.equal(review.totalCents,2500);
      assert.equal(review.rows[0].status,'review');
      assert.equal((await read(orders+'?status=processing')).data.count,0);
      const {data:record}=await read(orders+'/'+number);
      assert.equal(record.summary.status,'review');
      assert.equal(record.snapshot.fulfillment.status,'review');
      assert.equal(record.snapshot.fulfillment.provider,'upstream');
      assert.match(record.snapshot.fulfillment.error,/待核对/);
      if (read===staff) assert.equal(record.snapshot.pickup,undefined);
      else assert.equal(record.snapshot.pickup.state,'review');
    }
    assert.equal((await retry()).status,409);
    assert.equal(shop.delivery.runOne(),null);
    assert.equal(await shop.upstream.runOne(),null);
    assert.equal(task().state,state);
  }
  assert.equal(shop.upstream.redeem(pickupCode).state,'review');
  assert.equal(shop.db.get('SELECT attempts FROM upstream_purchase_jobs WHERE order_id=?',number).attempts,1);
  assert.equal(shop.db.get("SELECT COUNT(*) AS n FROM audit_log WHERE action='delivery.retry'").n,0);
  assert.equal(shop.pay.wallet(account).balanceCents,2500);
});

test('a concurrent sale can reserve its last unit only once, and a restarted job keeps the original reservation',async t=>{
  const {shop,client}=await start(t);
  const a=client(), b=client();
  const {data:{account:buyerA}}=await signUp(a,'BuyerA');
  const {data:{account:buyerB}}=await signUp(b,'BuyerB');
  await funding(a,5000);await funding(b,5000);
  const p=shop.goods.read('sun'),sku=p.variants[0].id;
  const rule={mode:'stock',title:'初版',note:'',columns:['编号'],rows:[['LAST-1']]};
  shop.goods.saveRule(null,p.id,sku,{...rule,revision:0});
  const firstSku=async()=> (await a('/api/catalog/'+p.id)).data.variants[0];
  assert.equal((await firstSku()).stockType,'local');
  assert.equal((await firstSku()).available,1);
  const input={productId:p.id,sku,quantity:1,amountCents:2500,revision:p.revision,answers:{}};
  const [first,second]=await Promise.all([checkout(a,buyerA,p.id),checkout(b,buyerB,p.id)]);
  const results=await Promise.all([a('/api/purchases','POST',{...input,requestId:first.data.requestId}),
    b('/api/purchases','POST',{...input,requestId:second.data.requestId})]);
  assert.deepEqual(results.map(r=>r.status).sort(),[201,409]);
  const number=results.find(r=>r.status===201).data.number;
  assert.equal(shop.db.get("SELECT count(*) AS n FROM wallet_entries WHERE kind='purchase'").n,1);
  assert.equal(shop.db.get("SELECT count(*) AS n FROM stock WHERE state='reserved'").n,1);
  assert.equal((await firstSku()).available,0);
  shop.goods.saveRule(null,p.id,sku,{...rule,title:'再版',revision:2,rows:[['NEXT']]});
  assert.equal((await firstSku()).available,1);
  for(let n=0;n<5;n++) {
    shop.db.run('UPDATE delivery_jobs SET run_after=0');
    shop.delivery.runOne({render:()=>{throw new Error('test failure');}});
  }
  assert.equal(shop.db.get('SELECT state FROM delivery_jobs').state,'failed');
  const buyer=results[0].status===201?buyerA:buyerB;
  const failed=shop.orders.record(buyer,'purchase',number).snapshot.fulfillment;
  assert.equal(failed.status,'failed');
  assert.equal(failed.provider,'local');
  shop.delivery.retry(null,number);
  assert.equal(shop.delivery.runOne().state,'delivered');
  assert.equal(shop.db.get("SELECT count(*) AS n FROM stock WHERE state='issued'").n,1);
  assert.equal(JSON.parse(shop.db.get('SELECT result FROM delivery_jobs').result).title,'初版');
});

test('a checkout is owned by its original buyer and pending success can be recovered exactly once',async t=>{
  const {shop,client}=await start(t);
  const a=client(),b=client();
  const {data:{account:first}}=await signUp(a,'CheckoutAlice');
  const {data:{account:second}}=await signUp(b,'CheckoutBob');
  await funding(a,10000);await funding(b,10000);
  const p=shop.goods.read('sun');
  const request=(requestId,quantity=1)=>({requestId,productId:p.id,sku:p.variants[0].id,quantity,
    revision:p.revision,amountCents:2500*quantity,answers:{}});
  const original=(await checkout(a,first,p.id)).data;
  assert.equal((await checkout(a,first,p.id)).data.requestId,original.requestId);
  assert.equal((await checkout(b,first,p.id)).data.code,'checkout_account_changed');
  assert.equal((await b('/api/purchases','POST',request(original.requestId))).data.code,'checkout_account_changed');
  assert.equal((await b('/api/checkout/'+original.requestId)).status,409);
  assert.equal((await b('/api/wallet')).data.balanceCents,10000);
  assert.equal(shop.db.get('SELECT count(*) AS n FROM orders').n,0);

  const paid=(await a('/api/purchases','POST',request(original.requestId))).data;
  const reopened=(await checkout(a,first,p.id)).data;
  assert.deepEqual(reopened,{requestId:original.requestId,number:paid.number});
  assert.deepEqual((await a('/api/checkout/'+original.requestId)).data,reopened);
  assert.equal((await a('/api/purchases','POST',request(original.requestId,2))).data.code,'checkout_submitted');
  assert.equal((await a('/api/purchases','POST',request(original.requestId))).data.number,paid.number);
  assert.equal((await b('/api/purchases/'+paid.number+'/seen','POST',{})).status,404);
  assert.equal((await a('/api/wallet')).data.balanceCents,7500);

  assert.equal((await a('/api/purchases/'+paid.number+'/seen','POST',{})).status,200);
  const intentional=(await checkout(a,first,p.id)).data;
  assert.ok(intentional.product);
  assert.notEqual(intentional.requestId,original.requestId);
  const purchasedAgain=(await a('/api/purchases','POST',request(intentional.requestId))).data;
  assert.notEqual(purchasedAgain.number,paid.number);
  assert.equal((await a('/api/purchases','POST',request(original.requestId))).data.number,paid.number);
  assert.equal((await a('/api/wallet')).data.balanceCents,5000);
  assert.equal((await b('/api/wallet')).data.balanceCents,10000);
  assert.notEqual((await checkout(b,second,p.id)).data.requestId,original.requestId);
});

test('stock guards the selected field across notes, batches and specifications',async t=>{
  const {shop,client}=await start(t);
  const a=client(),{data:{account:buyer}}=await signUp(a,'InventoryBuyer');
  await funding(a,5000);
  const p=shop.goods.read('sun'), [first,second]=p.variants;
  const rule={mode:'stock',title:'物品',note:'',stockKeyColumn:'票据',columns:['备注','票据'],rows:[['第一批','ITEM-01']],revision:0};
  assert.throws(()=>shop.goods.saveRule(null,p.id,first.id,{...rule,rows:[...rule.rows,['备注已改',' ITEM-01 ']]}),/唯一标识.*重复/);
  assert.throws(()=>shop.goods.saveRule(null,p.id,first.id,{...rule,rows:[['缺码','']]}),/唯一标识为空/);
  shop.goods.saveRule(null,p.id,first.id,rule);
  assert.throws(()=>shop.goods.saveRule(null,p.id,second.id,{...rule,rows:[['另一规格','ITEM-01']]}),/其他规格入库/);
  const {data:{requestId}}=await checkout(a,buyer,p.id);
  const {data:{number}}=await a('/api/purchases','POST',{productId:p.id,sku:first.id,quantity:1,
    amountCents:2500,revision:p.revision,answers:{},requestId});
  const changed={...rule,stockKeyColumn:'卡密',columns:['卡密','备注'],rows:[['ITEM-01','新备注']],revision:2};
  assert.throws(()=>shop.goods.saveRule(null,p.id,first.id,changed),/已被预留或交付/);
  shop.db.run('UPDATE delivery_jobs SET run_after=0 WHERE order_id=?',number);
  shop.delivery.runOne();
  assert.throws(()=>shop.goods.saveRule(null,p.id,second.id,{...changed,revision:0}),/已被预留或交付/);
  assert.deepEqual((await a('/api/orders/purchase/'+number)).data.snapshot.fulfillment.rows,rule.rows);
  assert.equal(shop.goods.saveRule(null,p.id,second.id,{...rule,rows:[['新库存','ITEM-02']]}).rows.length,1);
});

test('retiring a specification preserves its inventory and old reservations while blocking new sales',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),a=client(),b=client();
  await shop.users.create('InventoryOwner','fixtures-demo','owner');
  await login(owner,'InventoryOwner');
  const {data:{account:first}}=await signUp(a,'RetiredSkuBuyerA');
  const {data:{account:second}}=await signUp(b,'RetiredSkuBuyerB');
  await funding(a,5000);await funding(b,5000);
  const url='/api/staff/catalog/sun';
  const original=(await owner('/api/staff/catalog')).data.find(p=>p.id==='sun');
  const [paused,other]=original.variants;
  const deliveryUrl=url+'/delivery/'+paused.id;
  const rule={mode:'stock',title:'停售前批次',note:'',columns:['卡密'],rows:[['OLD-RESERVATION'],['STOCK-AFTER-PAUSE']],revision:0};
  assert.equal((await owner(deliveryUrl,'PUT',rule)).status,200);
  const attempt=(await checkout(a,first,'sun')).data;
  const openForSecond=(await checkout(b,second,'sun')).data;
  const request={productId:'sun',sku:paused.id,quantity:1,amountCents:2500,revision:original.revision,answers:{}};
  const bought=await a('/api/purchases','POST',{...request,requestId:attempt.requestId});
  assert.equal(bought.status,201);

  // The previous client omitted the removed variant rather than explicitly retiring it.
  const {data:retired}=await owner(url,'PUT',{...original,variants:[other]});
  const former=retired.variants.find(v=>v.id===paused.id);
  assert.equal(former.enabled,false);
  assert.deepEqual((await a('/api/catalog/sun')).data.variants.map(v=>v.id),[other.id]);
  assert.deepEqual((await owner(deliveryUrl)).data.rows,[['STOCK-AFTER-PAUSE']]);
  const denied=await b('/api/purchases','POST',{...request,revision:retired.revision,requestId:openForSecond.requestId});
  assert.equal(denied.data.code,'catalog_changed');
  assert.equal((await b('/api/wallet')).data.balanceCents,5000);

  shop.db.run('UPDATE delivery_jobs SET run_after=0 WHERE order_id=?',bought.data.number);
  assert.equal(shop.delivery.runOne().state,'delivered');
  assert.deepEqual((await a('/api/orders/purchase/'+bought.data.number)).data.snapshot.fulfillment.rows,[['OLD-RESERVATION']]);
  const stopped=(await owner(url,'PUT',{...retired,variants:retired.variants.map(v=>({...v,enabled:false}))})).data;
  assert.equal((await a('/api/catalog/sun')).status,404);
  assert.equal((await a('/api/catalog')).data.some(p=>p.id==='sun'),false);
  assert.deepEqual((await owner(deliveryUrl)).data.rows,[['STOCK-AFTER-PAUSE']]);

  const restored=(await owner(url,'PUT',{...stopped,variants:stopped.variants.map(v=>({...v,enabled:v.id===paused.id}))})).data;
  assert.deepEqual((await b('/api/catalog/sun')).data.variants.map(v=>v.id),[paused.id]);
  const resumed=await b('/api/purchases','POST',{...request,revision:restored.revision,requestId:openForSecond.requestId});
  assert.equal(resumed.status,201);
  assert.deepEqual(JSON.parse(shop.db.get('SELECT reserved FROM delivery_jobs WHERE order_id=?',resumed.data.number).reserved).rows,
    [['STOCK-AFTER-PAUSE']]);
});

test('without sandbox the server has no payment channels or simulated callbacks',async t=>{
  const {client}=await start(t,{sandbox:false});
  const browser=client();
  await signUp(browser,'Preview');
  assert.deepEqual((await browser('/api/session')).data.channels,[]);
  assert.equal((await browser('/api/payments/test/notify','POST',{})).status,404);
  assert.equal((await browser('/api/recharges/create/simulate','POST',{})).status,404);
  assert.equal((await browser('/api/recharges','POST',{requestId:'request',channel:'alipay',amountCents:100})).status,409);
  assert.equal((await browser('/api/orders/purchase','POST',{}, {origin:'https://example.com'})).status,403);
});
