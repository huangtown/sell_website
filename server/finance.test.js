'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {createShop}=require('./http');

async function start(t) {
  const shop=createShop({filename:':memory:',sandbox:true,seed:true,testSecret:'local-test-secret'});
  shop.server.listen(0,'127.0.0.1');
  await once(shop.server,'listening');
  t.after(()=>new Promise(resolve=>shop.server.close(()=>{shop.db.close();resolve();})));
  const address='http://127.0.0.1:'+shop.server.address().port;
  function client() {
    let cookie='';
    return async (suffix,method='GET',body)=>{
      const reply=await fetch(address+suffix,{method,headers:{...(cookie?{cookie}:{}),...(method==='GET'?{}:
        {'content-type':'application/json','x-fold-request':'1'})},body:body===undefined?undefined:JSON.stringify(body)});
      const token=reply.headers.get('set-cookie');
      if (token) cookie=token.split(';')[0];
      return {status:reply.status,data:await reply.json()};
    };
  }
  return {shop,client};
}

test('finance balance adjustments are idempotent, logged and included in the wallet ledger',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client();
  await shop.users.create('FinanceOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'FinanceOwner',password:'fixtures-demo'});
  const product=await owner('/api/staff/catalog','POST',{name:'审计样例商品',category:'测试',listed:false,
    variants:[{name:'标准',priceCents:1000}]});
  assert.equal(product.status,201);
  const account=(await buyer('/api/session/register','POST',{username:'FinanceBuyer',password:'fixtures-demo'})).data.account;
  const first={operation:'add',amountCents:3000,note:'售后补偿',requestId:randomUUID()};
  const added=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',first);
  assert.equal(added.status,200);
  assert.equal(added.data.balanceCents,3000);
  const repeated=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',first);
  assert.equal(repeated.data.replayed,true);
  assert.equal(shop.db.get('SELECT count(*) AS count FROM wallet_adjustments').count,1);

  const overwritten=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',
    {operation:'overwrite',amountCents:5000,expectedBalanceCents:3000,note:'余额校正',requestId:randomUUID()});
  assert.equal(overwritten.data.balanceCents,5000);
  const deducted=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',
    {operation:'subtract',amountCents:1200,note:'退回差额',requestId:randomUUID()});
  assert.equal(deducted.data.balanceCents,3800);
  assert.equal((await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',
    {operation:'subtract',amountCents:4000,note:'超额扣除',requestId:randomUUID()})).status,409);
  const wallet=(await buyer('/api/wallet')).data;
  assert.equal(wallet.balanceCents,3800);
  assert.equal(wallet.entries.length,3);
  assert.equal(wallet.entries.every(entry=>entry.kind==='adjustment'),true);
  assert.equal(wallet.entries.some(entry=>entry.deltaCents===-1200),true);
  assert.doesNotMatch(JSON.stringify(wallet),/售后补偿|余额校正|退回差额/);
  const report=(await owner('/api/staff/reconciliation')).data;
  assert.equal(report.adjustmentNet,3800);
  assert.equal(report.walletDifference,0);
  assert.equal((await owner('/api/staff/finance/adjustments?userId='+account.id)).data.rows.length,3);
  const log=(await owner('/api/staff/audit?q=wallet.adjusted')).data;
  assert.equal(log.total,3);
  assert.equal(log.rows[0].actor,'FinanceOwner');
  assert.ok(log.rows[0].date);
  assert.equal(log.rows[0].details.operation,'subtract');
  assert.equal(log.rows[0].details.note,'退回差额');
  const catalogLog=(await owner('/api/staff/audit?action=catalog.create')).data;
  assert.equal(catalogLog.rows[0].details.after.name,'审计样例商品');
  assert.ok(catalogLog.rows[0].date);
  await shop.users.create('LogOperator','fixtures-demo','operations');
  const operator=client();
  await operator('/api/session/login','POST',{username:'LogOperator',password:'fixtures-demo'});
  const scoped=(await operator('/api/staff/audit')).data;
  assert.equal(scoped.rows.some(row=>row.action==='catalog.create'),true);
  assert.equal(scoped.rows.some(row=>row.action==='wallet.adjusted'),false);
  assert.throws(()=>shop.db.run("UPDATE audit_log SET subject='changed' WHERE action='wallet.adjusted'"));
  assert.throws(()=>shop.db.run("DELETE FROM audit_log WHERE action='wallet.adjusted'"));
});

test('statement import matches channel rows, repairs missed credits and requires closing every discrepancy',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client();
  await shop.users.create('StatementOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'StatementOwner',password:'fixtures-demo'});
  const account=(await buyer('/api/session/register','POST',{username:'StatementBuyer',password:'fixtures-demo'})).data.account;
  const missingNotice=(await buyer('/api/recharges','POST',{amountCents:4200,channel:'alipay',requestId:randomUUID()})).data;
  const omittedFromBill=(await buyer('/api/recharges','POST',{amountCents:7000,channel:'alipay',requestId:randomUUID()})).data;
  const lateReceipt=(await buyer('/api/recharges','POST',{amountCents:1000,channel:'alipay',requestId:randomUUID()})).data;
  await buyer('/api/recharges/'+omittedFromBill.number+'/simulate','POST',{});
  const now=Date.now();
  const localTime=new Date(now+8*60*60*1000).toISOString().slice(0,19).replace('T',' ');
  const day=localTime.slice(0,10);
  const csv=['provider_ref,recharge_number,amount_cents,settlement_cents,occurred_at,status',
    'ALI-STATEMENT-01,'+missingNotice.number+',4200,4200,'+localTime+',paid',
    'ALI-STATEMENT-01,'+missingNotice.number+',4200,4200,'+localTime+',paid'].join('\n');
  const imported=await owner('/api/staff/statements','POST',{channel:'alipay',fileName:'alipay.csv',
    periodStart:day,periodEnd:day,csv});
  assert.equal(imported.status,201);
  let batch=(await owner('/api/staff/statements/'+imported.data.id)).data;
  const creditRow=batch.rows.find(row=>row.state==='awaiting_credit');
  const missingRow=batch.rows.find(row=>row.state==='missing_from_statement');
  const duplicateRow=batch.rows.find(row=>row.state==='duplicate_statement');
  assert.ok(creditRow,JSON.stringify(batch.rows));
  assert.ok(missingRow,JSON.stringify(batch.rows));
  assert.ok(duplicateRow,JSON.stringify(batch.rows));
  assert.equal(batch.totals.paymentsCents,4200);
  assert.equal(batch.totals.settlementCents,4200);
  const outsideCsv='provider_ref,recharge_number,amount_cents,settlement_cents,occurred_at,status\n'+
    'OUTSIDE-01,'+missingNotice.number+',4200,4200,2001-01-01 12:00:00,paid';
  assert.equal((await owner('/api/staff/statements','POST',{channel:'alipay',fileName:'outside.csv',
    periodStart:day,periodEnd:day,csv:outsideCsv})).status,400);
  assert.equal((await owner('/api/staff/statements/'+imported.data.id+'/close','POST',{})).status,409);
  assert.equal((await owner('/api/staff/statements/rows/'+creditRow.id+'/credit','POST',{})).data.state,'matched');
  await owner('/api/staff/statements/rows/'+duplicateRow.id+'/resolve','POST',{note:'已确认是账单文件内的重复行'});
  await owner('/api/staff/statements/rows/'+missingRow.id+'/resolve','POST',{note:'渠道账单导出漏行，已在渠道后台核实成功'});
  batch=(await owner('/api/staff/statements/'+imported.data.id)).data;
  assert.equal(batch.canClose,true);
  await owner('/api/staff/statements/'+imported.data.id+'/close','POST',{});
  assert.equal((await owner('/api/staff/statements/'+imported.data.id)).data.state,'closed');
  assert.equal((await buyer('/api/wallet')).data.balanceCents,11200);
  shop.pay.receivePayment({channel:'alipay',number:lateReceipt.number,providerRef:'LATE-'+lateReceipt.number,
    amountCents:1000,source:'test'});
  const reopened=(await owner('/api/staff/statements/'+imported.data.id)).data;
  assert.equal(reopened.state,'open');
  assert.equal(reopened.summary.missing_from_statement,1);
  assert.equal((await owner('/api/staff/statements')).data.rows.find(row=>row.id===imported.data.id).state,'open');
  assert.equal((await owner('/api/staff/statements','POST',{channel:'alipay',fileName:'alipay.csv',
    periodStart:day,periodEnd:day,csv})).status,409);
  assert.equal(shop.db.get("SELECT count(*) AS count FROM payment_receipts WHERE source='statement_import'").count,1);
  assert.equal(shop.db.get('SELECT balance_cents FROM users WHERE id=?',account.id).balance_cents,12200);
});

test('refund rows can be reconciled against a logged customer balance deduction',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client();
  await shop.users.create('RefundOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'RefundOwner',password:'fixtures-demo'});
  const account=(await buyer('/api/session/register','POST',{username:'RefundBuyer',password:'fixtures-demo'})).data.account;
  const recharge=(await buyer('/api/recharges','POST',{amountCents:5000,channel:'alipay',requestId:randomUUID()})).data;
  const paid=await buyer('/api/recharges/'+recharge.number+'/simulate','POST',{});
  const localTime=new Date(paid.data.paidAt+8*60*60*1000).toISOString().slice(0,19).replace('T',' ');
  const day=localTime.slice(0,10);
  const csv=['provider_ref,recharge_number,amount_cents,settlement_cents,occurred_at,status',
    paid.data.providerRef+','+recharge.number+',5000,5000,'+localTime+',paid',
    'REFUND-01,'+recharge.number+',1000,-1000,'+localTime+',refund'].join('\n');
  const batch=(await owner('/api/staff/statements','POST',{channel:'alipay',fileName:'refund.csv',
    periodStart:day,periodEnd:day,csv})).data;
  const details=(await owner('/api/staff/statements/'+batch.id)).data;
  assert.equal(details.totals.settlementCents,4000);
  const refund=details.rows.find(row=>row.type==='refund');
  assert.equal(refund.state,'refund_review');
  assert.equal((await owner('/api/staff/statements/rows/'+refund.id+'/resolve','POST',
    {note:'缺少扣款关联'})).status,400);
  const adjustment=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',
    {operation:'subtract',amountCents:1000,note:'渠道退款 REFUND-01',requestId:randomUUID()});
  assert.equal(adjustment.data.balanceCents,4000);
  await owner('/api/staff/statements/rows/'+refund.id+'/resolve','POST',
    {note:'已扣减客户余额调整 '+adjustment.data.id,adjustmentId:adjustment.data.id});
  const closed=await owner('/api/staff/statements/'+batch.id+'/close','POST',{});
  assert.equal(closed.data.state,'closed');
  assert.equal((await owner('/api/staff/statements/'+batch.id)).data.rows.find(row=>row.id===refund.id).linkedAdjustmentId,
    adjustment.data.id);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,4000);
});

test('manual offline credits can be linked to bank transactions and reconciled without recharge orders',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client();
  await shop.users.create('OfflineOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'OfflineOwner',password:'fixtures-demo'});
  const account=(await buyer('/api/session/register','POST',{username:'OfflineBuyer',password:'fixtures-demo'})).data.account;
  const localTime=new Date(Date.now()-86400000+8*60*60*1000).toISOString().slice(0,19).replace('T',' ');
  const day=localTime.slice(0,10);
  const csv=['provider_ref,recharge_number,amount_cents,settlement_cents,occurred_at,status',
    'BANK-OFFLINE-01,,2600,2600,'+localTime+',paid'].join('\n');
  const batch=(await owner('/api/staff/statements','POST',{channel:'wechat',fileName:'manual-credit.csv',
    periodStart:day,periodEnd:day,csv})).data;
  let detail=(await owner('/api/staff/statements/'+batch.id)).data;
  assert.equal(detail.rows[0].state,'missing_recharge');
  const credited=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',{
    operation:'add',amountCents:2600,note:'线下收款，渠道流水 BANK-OFFLINE-01',sourceChannel:'wechat',
    providerRef:'BANK-OFFLINE-01',requestId:randomUUID()
  });
  assert.equal(credited.status,200,JSON.stringify(credited.data));
  assert.equal(credited.data.balanceCents,2600);
  const duplicate=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',{
    operation:'add',amountCents:2600,note:'重复线下收款',sourceChannel:'wechat',
    providerRef:'BANK-OFFLINE-01',requestId:randomUUID()
  });
  assert.equal(duplicate.status,409);
  detail=(await owner('/api/staff/statements/'+batch.id)).data;
  assert.equal(detail.rows[0].state,'matched');
  assert.equal(detail.rows[0].linkedAdjustmentId,credited.data.id);
  assert.equal((await owner('/api/staff/statements/'+batch.id+'/close','POST',{})).data.state,'closed');
  const refundTime=new Date(Date.now()-60000+8*60*60*1000).toISOString().slice(0,19).replace('T',' ');
  const refundDay=refundTime.slice(0,10);
  const refundCsv=['provider_ref,recharge_number,related_provider_ref,amount_cents,settlement_cents,occurred_at,status',
    'BANK-REFUND-01,,BANK-OFFLINE-01,1000,-1000,'+refundTime+',refund'].join('\n');
  const refundBatch=(await owner('/api/staff/statements','POST',{channel:'wechat',fileName:'manual-refund.csv',
    periodStart:refundDay,periodEnd:refundDay,csv:refundCsv})).data;
  const refundLine=(await owner('/api/staff/statements/'+refundBatch.id)).data.rows[0];
  assert.equal(refundLine.state,'refund_review');
  assert.equal(refundLine.buyerId,account.id);
  const debit=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',{
    operation:'subtract',amountCents:1000,note:'线下退款 BANK-REFUND-01',requestId:randomUUID()
  });
  assert.equal(debit.data.balanceCents,1600);
  await owner('/api/staff/statements/rows/'+refundLine.id+'/resolve','POST',{
    note:'已按原线下收款退回客户额度',adjustmentId:debit.data.id
  });
  const refundState=(await owner('/api/staff/statements/'+refundBatch.id)).data;
  assert.equal(refundState.canClose,true,JSON.stringify(refundState.rows));
  const closedRefund=await owner('/api/staff/statements/'+refundBatch.id+'/close','POST',{});
  assert.equal(closedRefund.status,200,JSON.stringify(closedRefund.data));
  assert.equal(closedRefund.data.state,'closed');
  assert.equal((await buyer('/api/wallet')).data.balanceCents,1600);
});

test('one provider transaction cannot credit the wallet once manually and again through a recharge callback',async t=>{
  const {shop,client}=await start(t);
  const owner=client(),buyer=client();
  await shop.users.create('CollisionOwner','fixtures-demo','owner');
  await owner('/api/session/login','POST',{username:'CollisionOwner',password:'fixtures-demo'});
  const account=(await buyer('/api/session/register','POST',{username:'CollisionBuyer',password:'fixtures-demo'})).data.account;
  const providerRef='SHARED-PROVIDER-REF-01';
  const manual=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',{
    operation:'add',amountCents:3300,note:'渠道人工核账',sourceChannel:'alipay',providerRef,requestId:randomUUID()
  });
  assert.equal(manual.data.balanceCents,3300);
  const recharge=(await buyer('/api/recharges','POST',{channel:'alipay',amountCents:3300,requestId:randomUUID()})).data;
  const handled=shop.pay.receivePayment({channel:'alipay',number:recharge.number,providerRef,amountCents:3300,
    paidAt:Date.now(),source:'alipay_query'});
  assert.equal(handled.outcome,'review');
  assert.equal((await buyer('/api/wallet')).data.balanceCents,3300);
  assert.equal(shop.db.get('SELECT reason FROM payment_receipts WHERE provider_ref=?',providerRef).reason,
    'manual_credit_already_applied');

  const secondRef='CALLBACK-THEN-MANUAL-01';
  const second=(await buyer('/api/recharges','POST',{channel:'alipay',amountCents:1200,requestId:randomUUID()})).data;
  shop.pay.receivePayment({channel:'alipay',number:second.number,providerRef:secondRef,amountCents:1200,
    paidAt:Date.now(),source:'alipay_query'});
  const duplicateManual=await owner('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',{
    operation:'add',amountCents:1200,note:'重复导入收款',sourceChannel:'alipay',providerRef:secondRef,requestId:randomUUID()
  });
  assert.equal(duplicateManual.status,409);
  assert.equal((await buyer('/api/wallet')).data.balanceCents,4500);
});

test('refund rows resolve against same-channel funding when provider references collide across channels',async t=>{
  const {shop,client}=await start(t);
  const staff=client(),buyer=client();
  await shop.users.create('CrossChannelOwner','fixtures-demo','owner');
  await staff('/api/session/login','POST',{username:'CrossChannelOwner',password:'fixtures-demo'});
  const account=(await buyer('/api/session/register','POST',{username:'CrossChannelBuyer',password:'fixtures-demo'})).data.account;
  const providerRef='SAME-REF-BOTH-CHANNELS';
  const timestamp=Date.now()-86400000;
  const fundingIds={};
  for (const [channel,amount] of [['alipay',3000],['wechat',5000]]) {
    const added=await staff('/api/staff/finance/buyers/'+account.id+'/adjustments','POST',{
      operation:'add',amountCents:amount,note:'手工核对收款 '+channel,sourceChannel:channel,
      providerRef,requestId:randomUUID()
    });
    assert.equal(added.status,200);
    fundingIds[channel]=added.data.id;
  }
  const occurred=new Date(timestamp+8*60*60*1000).toISOString().slice(0,19).replace('T',' ');
  const day=occurred.slice(0,10);
  const paymentCsv='provider_ref,recharge_number,amount_cents,settlement_cents,occurred_at,status\n'+
    providerRef+',,3000,3000,'+occurred+',paid\n';
  const alipayBatch=(await staff('/api/staff/statements','POST',{channel:'alipay',fileName:'a.csv',periodStart:day,periodEnd:day,csv:paymentCsv})).data;
  const wechatCsv='provider_ref,recharge_number,amount_cents,settlement_cents,occurred_at,status\n'+
    providerRef+',,5000,5000,'+occurred+',paid\n';
  const wechatBatch=(await staff('/api/staff/statements','POST',{channel:'wechat',fileName:'w.csv',periodStart:day,periodEnd:day,csv:wechatCsv})).data;
  const alipayMatched=(await staff('/api/staff/statements/'+alipayBatch.id)).data.rows[0];
  const wechatMatched=(await staff('/api/staff/statements/'+wechatBatch.id)).data.rows[0];
  assert.equal(alipayMatched.fundingAdjustmentId,fundingIds.alipay);
  assert.equal(wechatMatched.fundingAdjustmentId,fundingIds.wechat);
  assert.notEqual(alipayMatched.fundingAdjustmentId,wechatMatched.fundingAdjustmentId);

  const refundTime=new Date(timestamp+2*86400000+8*60*60*1000).toISOString().slice(0,19).replace('T',' ');
  const refundDay=refundTime.slice(0,10);
  const refundCsv='provider_ref,recharge_number,related_provider_ref,amount_cents,settlement_cents,occurred_at,status\n'+
    'REFUND-SAME-CHANNEL,,SAME-REF-BOTH-CHANNELS,1000,-1000,'+refundTime+',refund\n';
  const refundBatch=(await staff('/api/staff/statements','POST',{channel:'wechat',fileName:'refund-wechat.csv',
    periodStart:refundDay,periodEnd:refundDay,csv:refundCsv})).data;
  const refundLine=(await staff('/api/staff/statements/'+refundBatch.id)).data.rows[0];
  assert.equal(refundLine.state,'refund_review');
  assert.equal(refundLine.fundingAdjustmentId,wechatMatched.fundingAdjustmentId);
  assert.equal(refundLine.buyerId,account.id);
});

async function reconciliationFixture(t) {
  const {shop,client}=await start(t);
  const owner=await shop.users.create('ReconciliationOwner','fixtures-demo','owner');
  const buyer=await shop.users.create('ReconciliationBuyer','fixtures-demo','buyer');
  const staff=client();
  await staff('/api/session/login','POST',{username:owner.username,password:'fixtures-demo'});
  const channel='wechat';
  const occurredAt=Date.now();
  const fund=(providerRef,amountCents)=>shop.financial.adjustBalance(owner,buyer.id,{
    operation:'add',amountCents,note:'线下收款',sourceChannel:channel,providerRef,requestId:randomUUID()
  });
  const createRecharge=amountCents=>shop.pay.newRecharge(buyer,{channel,amountCents,requestId:randomUUID()}).number;
  async function importRows(rows,stamp=occurredAt) {
    const day=new Date(stamp+8*3600000).toISOString().slice(0,10);
    const csv=['provider_ref,recharge_number,related_provider_ref,amount_cents,settlement_cents,occurred_at,status',
      ...rows.map(([trade,number,original,amount])=>[trade,number,original,Math.abs(amount),amount,stamp,
        amount<0?'refund':'paid'].join(','))].join('\n');
    const reply=await staff('/api/staff/statements','POST',{channel,fileName:'test.csv',periodStart:day,periodEnd:day,csv});
    assert.equal(reply.status,201,JSON.stringify(reply.data));
    return reply.data;
  }
  return {shop,staff,owner,buyer,channel,fund,createRecharge,importRows};
}

test('stale or missing overwrite balances cannot undo purchases, and retries remain idempotent',async t=>{
  const {shop,staff,buyer,fund}=await reconciliationFixture(t);
  fund('START',5000);
  const path='/api/staff/finance/buyers/'+buyer.id+'/adjustments';
  const offer=shop.goods.read('sun');
  const {requestId}=shop.pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:offer.id});
  const overwrite={operation:'overwrite',amountCents:4000,expectedBalanceCents:5000,note:'内部校对',requestId:randomUUID()};
  shop.pay.purchase(buyer,{requestId,productId:offer.id,sku:offer.variants[0].id,quantity:1,
    revision:offer.revision,amountCents:2500});
  assert.equal((await staff(path,'POST',{...overwrite,expectedBalanceCents:undefined})).status,400);
  const stale=await staff(path,'POST',overwrite);
  assert.equal(stale.status,409);
  assert.equal(stale.data.code,'balance_changed');
  assert.equal(shop.pay.wallet(buyer).balanceCents,2500);
  assert.equal(shop.financial.adjustmentHistory(buyer.id).length,1);
  const confirmed={...overwrite,expectedBalanceCents:2500,requestId:randomUUID()};
  assert.equal((await staff(path,'POST',confirmed)).data.balanceCents,4000);
  fund('NEXT',500);
  assert.equal((await staff(path,'POST',confirmed)).data.replayed,true);
  assert.equal((await staff(path,'POST',{...confirmed,expectedBalanceCents:4500})).status,409);
  assert.equal(shop.pay.wallet(buyer).balanceCents,4500);
  assert.equal(shop.financial.adjustmentHistory(buyer.id).length,3);
});

test('a refund imported before its original payment must await a linked debit, including old note-only closures',async t=>{
  const {shop,owner,staff,buyer,fund,importRows}=await reconciliationFixture(t);
  const old=Date.now()-2*86400000;
  const credit=fund('LATER-PAY',3000);
  shop.db.run('UPDATE wallet_adjustments SET created_at=? WHERE id=?',old+1000,credit.id);
  const refund=await importRows([['FIRST-REFUND','','LATER-PAY',-1000]],old+86400000);
  const line=refund.rows[0];
  const base='/api/staff/statements/'+refund.id;
  const resolve='/api/staff/statements/rows/'+line.id+'/resolve';
  assert.equal(line.state,'trade_mismatch');
  assert.equal((await staff(resolve,'POST',{note:'待补原单'})).data.code,'refund_unverified');
  assert.equal((await staff(base+'/close','POST',{})).status,409);

  // Reproduce a legacy close without a debit. Importing the original payment
  // must reopen that file, even before anyone explicitly reloads it.
  shop.db.run("UPDATE channel_statement_rows SET state='resolved',resolution_note=?,resolved_by=?,resolved_at=? WHERE id=?",
    '旧版核对说明',owner.id,Date.now(),line.id);
  shop.db.run("UPDATE channel_statement_batches SET state='closed',closed_by=?,closed_at=? WHERE id=?",
    owner.id,Date.now(),refund.id);
  const payment=await importRows([['LATER-PAY','','',3000]],old);
  assert.equal(payment.rows[0].state,'matched');
  assert.equal(shop.db.get('SELECT state FROM channel_statement_batches WHERE id=?',refund.id).state,'open');
  const refreshed=(await staff(base)).data;
  assert.equal(refreshed.canClose,false);
  assert.equal(refreshed.rows[0].state,'refund_review');
  assert.equal(refreshed.rows[0].linkedAdjustmentId,null);
  assert.equal(refreshed.rows[0].resolutionNote,'旧版核对说明');
  assert.equal((await staff(resolve,'POST',{note:'只写说明'})).status,400);
  assert.equal(shop.financial.auditLog({action:'finance.statement_reopened',q:refund.id}).total,1);
  const debit=shop.financial.adjustBalance(owner,buyer.id,{operation:'subtract',amountCents:1000,
    note:'核对已退款',requestId:randomUUID()});
  assert.equal((await staff(resolve,'POST',{note:'已扣款',adjustmentId:debit.id})).status,200);
  assert.equal((await staff(base+'/close','POST',{})).status,200);
  assert.equal((await staff(base)).data.state,'closed');
  assert.equal(shop.pay.wallet(buyer).balanceCents,2000);
});

test('a split daily file clears the missing-payment flag only once the same funding is verified',async t=>{
  const {shop,owner,staff,buyer,fund,importRows}=await reconciliationFixture(t);
  fund('SPLIT',1000);
  const debit=shop.financial.adjustBalance(owner,buyer.id,
    {operation:'subtract',amountCents:1000,note:'退款扣除',requestId:randomUUID()});
  const original=await importRows([['SPLIT-REFUND','','SPLIT',-1000]]);
  assert.equal(original.summary.missing_from_statement,1);
  const path='/api/staff/statements/'+original.id;
  await importRows([['SPLIT','','',1000]]);
  const current=(await staff(path)).data;
  const refund=current.rows.find(row=>row.type==='refund');
  assert.equal(current.rows.find(row=>row.type==='system_missing').state,'matched');
  assert.equal(refund.state,'refund_review');
  assert.equal(current.canClose,false);
  assert.equal((await staff('/api/staff/statements/rows/'+refund.id+'/resolve','POST',
    {note:'退款扣款已关联',adjustmentId:debit.id})).status,200);
  assert.equal((await staff(path+'/close','POST',{})).status,200);
  assert.equal(shop.pay.wallet(buyer).balanceCents,0);
});

test('refund candidates include earlier debit pages, exclude other funding and cannot be reused',async t=>{
  const {shop,owner,staff,buyer,fund,importRows}=await reconciliationFixture(t);
  const other=await shop.users.create('DebitOther','fixtures-demo','buyer');
  const adjust=(user,amountCents,operation='subtract',expectedBalanceCents)=>shop.financial.adjustBalance(owner,user.id,
    {operation,amountCents,expectedBalanceCents,requestId:randomUUID(),note:'核对退款'});
  adjust(other,200,'add');
  const foreign=adjust(other,100);
  adjust(buyer,100,'add');
  const earlier=adjust(buyer,100);
  const stamp=Date.now()-3*86400000;
  const original=fund('EARLY-CREDIT',12000);
  shop.db.run('UPDATE wallet_adjustments SET created_at=? WHERE id=?',stamp-200,earlier.id);
  shop.db.run('UPDATE wallet_adjustments SET created_at=? WHERE id=?',stamp+200,original.id);
  const overwritten=adjust(buyer,11900,'overwrite',12000);
  const wrongAmount=adjust(buyer,50);
  const candidates=[];
  for (let i=0;i<101;i++) {
    const debit=adjust(buyer,100);
    shop.db.run('UPDATE wallet_adjustments SET created_at=? WHERE id=?',stamp+1000+i,debit.id);
    candidates.push(debit.id);
  }
  await importRows([['EARLY-CREDIT','','',12000]],stamp);
  const refund=await importRows([['RET1','','EARLY-CREDIT',-100],['RET2','','EARLY-CREDIT',-100]],stamp+86400000);
  const paths=refund.rows.map(line=>'/api/staff/statements/rows/'+line.id);
  const list=await staff(paths[0]+'/debits');
  assert.equal(list.data.pages,2);
  assert.equal(list.data.rows.length,100);
  const second=await staff(paths[0]+'/debits?page=2');
  assert.deepEqual(second.data.rows.map(entry=>entry.id),[candidates[0]]);
  assert.equal(shop.financial.adjustmentHistory(buyer.id).some(row=>row.id===candidates[0]),false);
  const associate=(index,adjustmentId)=>staff(paths[index]+'/resolve','POST',{adjustmentId,note:'已先扣款后退款'});
  for (const excluded of [earlier,foreign,overwritten,wrongAmount]) {
    assert.equal((await associate(0,excluded.id)).status,409);
  }
  const before=shop.pay.wallet(buyer).balanceCents;
  assert.equal((await associate(0,candidates[0])).status,200);
  assert.equal((await associate(1,candidates[0])).status,409);
  assert.equal((await staff(paths[1]+'/debits')).data.pages,1);
  assert.equal((await associate(1,candidates[1])).status,200);
  assert.equal((await staff('/api/staff/statements/'+refund.id+'/close','POST',{})).status,200);
  assert.equal(shop.pay.wallet(buyer).balanceCents,before);
});

test('a review receipt takes precedence over a manual credit with or without a CSV recharge number',async t=>{
  const {shop,staff,buyer,channel,fund,createRecharge,importRows}=await reconciliationFixture(t);
  const rows=[];
  for (const trade of ['WITH-NUMBER','WITHOUT-NUMBER']) {
    fund(trade,3300);
    const number=createRecharge(3300);
    const receipt=shop.pay.receivePayment({channel,number,providerRef:trade,amountCents:3300});
    assert.equal(receipt.outcome,'review');
    rows.push([trade,trade==='WITH-NUMBER'?number:'','',3300]);
  }
  const batch=await importRows(rows);
  assert.deepEqual(batch.summary,{receipt_review:2});
  assert.equal(batch.canClose,false);
  assert.equal((await staff('/api/staff/statements/'+batch.id+'/close','POST',{})).status,409);
  for (const row of batch.rows) {
    const path='/api/staff/statements/rows/'+row.id;
    assert.equal((await staff(path+'/credit','POST',{})).status,409);
    assert.equal((await staff(path+'/resolve','POST',{note:'已核实该笔仅手工入账一次'})).status,200);
  }
  assert.equal((await staff('/api/staff/statements/'+batch.id+'/close','POST',{})).status,200);
  assert.equal(shop.pay.wallet(buyer).balanceCents,6600);
});

test('a late review receipt reopens a closed match exactly once, even after a duplicate import',async t=>{
  const {shop,staff,channel,fund,createRecharge,importRows}=await reconciliationFixture(t);
  fund('LATE',2400);
  const original=await importRows([['LATE','','',2400]]);
  const path='/api/staff/statements/'+original.id;
  assert.equal((await staff(path+'/close','POST',{})).status,200);
  const duplicate=await importRows([['LATE','','',2400],['OTHER','','',200]]);
  assert.equal(duplicate.summary.duplicate_statement,1);
  const prior=(await staff(path)).data;
  assert.equal(prior.state,'closed');
  assert.equal(prior.summary.matched,1);
  assert.equal(prior.totals.paymentsCents,2400);
  shop.pay.receivePayment({number:createRecharge(2400),channel,providerRef:'LATE',amountCents:2400});
  const listing=(await staff('/api/staff/statements')).data.rows.find(row=>row.id===original.id);
  assert.equal(listing.state,'open');
  assert.equal(listing.openCount,1);
  assert.equal(listing.closedAt,null);
  assert.equal(listing.closedBy,null);
  assert.equal((await staff(path)).data.summary.receipt_review,1);
  assert.equal((await staff(path+'/close','POST',{})).status,409);
  const log=shop.financial.auditLog({action:'finance.statement_reopened',q:original.id});
  assert.equal(log.total,1);
});

test('offline funding cannot borrow another recharge from the same buyer or consume its refund limit',async t=>{
  const {shop,staff,buyer,fund,createRecharge,importRows}=await reconciliationFixture(t);
  const offline=fund('OFFLINE',2600);
  fund('OTHER-OFFLINE',2600);
  const number=createRecharge(5000);
  const paid=shop.pay.simulate(buyer,number);
  const batch=await importRows([
    ['OFFLINE','','',2600],
    [paid.providerRef,number,'',5000],
    ['OTHER-OFFLINE',number,'',2600],
    ['MIXED-REFUND',number,'OFFLINE',-2400],
    ['OFFLINE-REFUND','','OFFLINE',-2600],
    ['ONLINE-REFUND',number,paid.providerRef,-5000]
  ]);
  const byTrade=Object.fromEntries(batch.rows.map(row=>[row.providerRef,row]));
  const conflict=byTrade['MIXED-REFUND'];
  assert.equal(conflict.state,'trade_mismatch');
  assert.equal(conflict.fundingAdjustmentId,null);
  assert.equal(conflict.buyerId,null);
  assert.equal(conflict.expectedCents,null);
  const invalidLink=await staff('/api/staff/statements/rows/'+conflict.id+'/resolve','POST',{
    note:'关联了错误充值单',adjustmentId:offline.id
  });
  assert.equal(invalidLink.status,409);
  assert.equal(byTrade['OTHER-OFFLINE'].state,'trade_mismatch');
  assert.equal(byTrade['OFFLINE-REFUND'].state,'refund_review');
  assert.equal(byTrade['OFFLINE-REFUND'].fundingAdjustmentId,offline.id);
  assert.equal(byTrade['ONLINE-REFUND'].state,'refund_review');
  assert.equal((await staff('/api/staff/statements/'+batch.id+'/close','POST',{})).status,409);
  assert.equal(shop.pay.wallet(buyer).balanceCents,10200);
});

test('an open refund is rechecked before resolution and follows a verified manual credit after receipt review',async t=>{
  const {shop,staff,buyer,channel,fund,createRecharge,importRows}=await reconciliationFixture(t);
  const source=fund('MANUAL',3000);
  const payment=await importRows([['MANUAL','','',3000]]);
  const refund=await importRows([['RETURN','','MANUAL',-1000]]);
  const line=refund.rows.find(row=>row.type==='refund');
  assert.equal(line.state,'refund_review');
  const debit=await staff('/api/staff/finance/buyers/'+buyer.id+'/adjustments','POST',{
    operation:'subtract',amountCents:1000,note:'核验线下退款',requestId:randomUUID()
  });
  assert.equal(debit.status,200);
  const resolveRefund=()=>staff('/api/staff/statements/rows/'+line.id+'/resolve','POST',{
    note:'已核实原收款和退款扣款',adjustmentId:debit.data.id
  });
  shop.pay.receivePayment({number:createRecharge(3000),channel,providerRef:'MANUAL',amountCents:3000});
  assert.equal((await resolveRefund()).status,409);
  const original=(await staff('/api/staff/statements/'+payment.id)).data.rows[0];
  assert.equal(original.state,'receipt_review');
  const reviewed=await staff('/api/staff/statements/rows/'+original.id+'/resolve','POST',{note:'仅人工加额一次'});
  assert.equal(reviewed.status,200);
  const detail=(await staff('/api/staff/statements/'+refund.id)).data;
  const current=detail.rows.find(row=>row.id===line.id);
  assert.equal(current.state,'refund_review');
  assert.equal(current.fundingAdjustmentId,source.id);
  assert.equal((await resolveRefund()).status,200);
  assert.equal((await staff('/api/staff/statements/'+refund.id+'/close','POST',{})).status,200);
  assert.equal(shop.pay.wallet(buyer).balanceCents,2000);
});

test('a resolution note alone cannot turn a mismatched credit into a refund source',async t=>{
  const {staff,fund,importRows}=await reconciliationFixture(t);
  fund('WRONG-AMOUNT',1200);
  const batch=await importRows([['WRONG-AMOUNT','','',1500]]);
  const payment=batch.rows[0];
  assert.equal(payment.state,'amount_mismatch');
  const reviewed=await staff('/api/staff/statements/rows/'+payment.id+'/resolve','POST',{note:'账单金额填错'});
  assert.equal(reviewed.status,200);
  const refund=await importRows([['INVALID-RETURN','','WRONG-AMOUNT',-1000]]);
  const line=refund.rows.find(row=>row.type==='refund');
  assert.equal(line.state,'trade_mismatch');
  assert.equal(line.fundingAdjustmentId,null);
});

test('partial refunds share only the original funding limit and an excess row does not displace earlier refunds',async t=>{
  const {fund,importRows}=await reconciliationFixture(t);
  fund('PARTIAL',3000);
  const batch=await importRows([
    ['FIRST','','PARTIAL',-1200],
    ['PARTIAL','','',3000],
    ['SECOND','','PARTIAL',-1800],
    ['EXCESS','','PARTIAL',-1]
  ]);
  assert.deepEqual(batch.summary,{matched:1,refund_review:2,amount_mismatch:1});
  assert.equal(batch.rows.find(row=>row.providerRef==='EXCESS').state,'amount_mismatch');
});
