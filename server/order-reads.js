'use strict';
const {decode,now,requireThat}=require('./database');
const rules=require('./rules');
const {rechargeStatus,rechargeDeadline,rechargeSource}=require('./recharge-status');
const {customerDelivery}=require('./upstream-result');
const {refundCandidate}=require('./order-refunds');
const pageSize=10;
const fulfilled=(detail=false)=>`SELECT o.id,u.id AS owner,u.username AS buyer,o.amount_cents,o.created_at,
 json_extract(o.snapshot,'$.title') AS title,json_extract(o.snapshot,'$.variantName') AS variant,
 json_extract(o.snapshot,'$.quantity') AS quantity,'账户余额' AS method,
 CASE WHEN f.order_id IS NOT NULL THEN 'refunded'
      WHEN v.order_id IS NOT NULL AND j.state<>'delivered' THEN 'revoked'
      WHEN p.state IN ('review','failed') THEN p.state
      WHEN p.state IN ('queued','processing') THEN 'processing'
      WHEN j.state='queued' THEN 'processing' ELSE j.state END AS status
 ${detail?`,o.snapshot,j.completed_at,j.result,j.last_error,f.created_at AS refunded_at,
 f.adjustment_id,f.reason AS refund_reason,f.confirmed_not_purchased,
 v.created_at AS pickup_revoked_at,v.closure_note,v.reason AS revocation_reason,
 (SELECT username FROM users WHERE id=f.actor_id) AS refunded_by,
 CASE WHEN EXISTS (SELECT 1 FROM pickup_codes c WHERE c.order_id=o.id) THEN 'upstream'
      ELSE COALESCE(json_extract(j.reserved,'$.provider'),'local') END AS provider`:''}
 FROM orders o JOIN users u ON u.id=o.user_id JOIN delivery_jobs j ON j.order_id=o.id
 LEFT JOIN upstream_purchase_jobs p ON p.order_id=o.id
 LEFT JOIN pickup_revocations v ON v.order_id=o.id
 LEFT JOIN order_refunds f ON f.order_id=o.id`;
const recharging=`SELECT r.id,u.id AS owner,u.username AS buyer,r.amount_cents,r.created_at,'账户充值' AS title,
 '' AS variant,1 AS quantity,CASE r.channel WHEN 'wechat' THEN '微信支付' ELSE '支付宝' END AS method,
 ${rechargeStatus} AS status,${rechargeDeadline} AS deadline,r.paid_at,r.provider_ref,
 a.recharge_id IS NOT NULL AS sandbox_provider
 ${rechargeSource}`;

function orderReads(db,catalog,upstream) {
  function list(actor,kind,query,merchant=false) {
    const topup=kind==='topup';
    const filters=[],variables=topup?[now()]:[];
    if (!merchant) { filters.push('owner=?');variables.push(actor.id); }
    if (query.status) { filters.push('status=?');variables.push(query.status); }
    if ([7,30].includes(query.days)) { filters.push('created_at>=?');variables.push(now()-query.days*86400000); }
    const match=rules.text(query.q ?? '','搜索词',180,{optional:true}).normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
    for (const word of match) {
      filters.push("instr(lower(id||' '||title||' '||variant||' '||method"+(merchant?"||' '||buyer":"")+"),?)>0");
      variables.push(word);
    }
    const filtered=' FROM ('+(topup?recharging:fulfilled())+') '+(filters.length?'WHERE '+filters.join(' AND '):'');
    // Closing fulfillment does not reverse a wallet payment.
    const paid=topup?"CASE WHEN status='credited' THEN amount_cents ELSE 0 END":
      "CASE WHEN status='refunded' THEN 0 ELSE amount_cents END";
    const count=db.get(`SELECT count(*) AS count, COALESCE(sum(${paid}),0) AS totalCents`+filtered,...variables);
    const pages=Math.max(1,Math.ceil(count.count/pageSize));
    const page=Math.min(pages,Number.isInteger(query.page)&&query.page>0?query.page:1);
    const rows=db.all('SELECT *'+filtered+' ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?',...variables,pageSize,pageSize*(page-1));
    const overall=db.get('SELECT count(*) AS n FROM '+(topup?'recharges':'orders')+(merchant?'':' WHERE user_id=?'),...(merchant?[]:[actor.id])).n;
    return {...count,rows:rows.map(r=>summary(r,kind)),overall,page,pages};
  }
  function summary(row,kind) {
    return {number:row.id,owner:row.owner,buyer:row.buyer,kind,amount:row.amount_cents/100,date:row.created_at,
      title:row.title,variant:row.variant,quantity:row.quantity,method:row.method,status:row.status};
  }
  function record(actor,kind,number,merchant=false) {
    const topup=kind==='topup';
    const predicate=' WHERE id=?'+(merchant?'':' AND owner=?');
    const row=db.get('SELECT * FROM ('+(topup?recharging:fulfilled(true))+')'+predicate,...(topup?[now()]:[]),number,...(merchant?[]:[actor.id]));
    requireThat(row,404,'找不到当前范围的订单。');
    const presented=summary(row,kind);
    const manageRefund=merchant && !topup && ['owner','finance'].includes(actor.role);
    const candidate=manageRefund && row.provider==='upstream' && row.status!=='refunded' && refundCandidate(db,number);
    let snapshot, allowDetails=!merchant || actor.role!=='finance';
    if (topup) {
      presented.expiresAt=row.deadline;
      snapshot={paidAt:row.paid_at,providerRef:row.provider_ref};
    } else {
      snapshot=decode(row.snapshot);
      if (row.pickup_revoked_at!=null) {
        snapshot.pickupRevokedAt=row.pickup_revoked_at;
        if (row.status!=='delivered') snapshot.closureNote=row.closure_note;
        if (merchant && ['owner','operations'].includes(actor.role)) snapshot.pickupRevocationReason=row.revocation_reason;
      }
      if (!merchant && row.status!=='refunded' && row.pickup_revoked_at==null) {
        const pickup=upstream?.pickupForOrder(number);
        if (pickup) snapshot.pickup=pickup;
      }
      if (!allowDetails) snapshot.buyerAnswers=[];
      const {status,provider}=row;
      snapshot.fulfillment={status,provider};
      if (status==='refunded') {
        snapshot.refund={amountCents:row.amount_cents,createdAt:row.refunded_at,adjustmentId:row.adjustment_id};
        if (manageRefund) Object.assign(snapshot.refund,{reason:row.refund_reason,actor:row.refunded_by,
          confirmedNotPurchased:!!row.confirmed_not_purchased});
      } else if (status==='delivered') {
        snapshot.fulfillment.completedAt=row.completed_at;
        if (allowDetails) {
          const payload=decode(row.result);
          Object.assign(snapshot.fulfillment,provider==='upstream'?customerDelivery(payload):payload);
        }
      } else if (status!=='revoked') snapshot.fulfillment.error=status==='review'?'上游结果待核对。':row.last_error;
    }
    if (merchant && !topup && allowDetails) catalog.audit(actor,'orders.read',number,{kind,number,amount:presented.amount,
      status:presented.status});
    const sandboxProvider=topup && Boolean(row.sandbox_provider);
    return {summary:presented,snapshot,allowDetails,sandboxProvider,demo:topup ? !sandboxProvider : undefined,
      ...(manageRefund?{canRefund:!!candidate,requiresRefundConfirmation:candidate?.requiresConfirmation===true}:{})};
  }
  function attachment(actor,file) {
    const buyer=actor.role==='buyer';
    requireThat(buyer || ['owner','operations','support'].includes(actor.role),403,'当前角色无附件访问权限。');
    const row=db.get('SELECT a.* FROM attachments a JOIN orders o ON o.id=a.order_id WHERE a.id=?'+
      (buyer?' AND o.user_id=?':''),file,...(buyer?[actor.id]:[]));
    requireThat(row,404,'找不到此附件。');
    if (!buyer) catalog.audit(actor,'orders.attachment',row.order_id,{attachmentId:file,mime:row.mime});
    return row;
  }
  function reconciliation() {
    const money=db.get(`SELECT
      (SELECT COALESCE(sum(amount_cents),0) FROM recharges WHERE state='credited') AS credited,
      (SELECT COALESCE(sum(amount_cents),0) FROM wallet_entries WHERE kind='credit') AS ledgerCredit,
      (SELECT COALESCE(sum(amount_cents),0) FROM wallet_entries WHERE kind='purchase') AS ledgerPurchase,
      (SELECT COALESCE(sum(amount_cents),0) FROM order_refunds) AS orderRefundCents,
      (SELECT COALESCE(sum(delta_cents),0) FROM wallet_adjustments) AS adjustmentNet,
      (SELECT COALESCE(sum(balance_cents),0) FROM users WHERE role='buyer') AS balance`);
    const review=db.all(`SELECT p.channel,p.provider_ref AS trade,p.recharge_id AS number,p.amount_cents AS amountCents,
      p.recorded_at AS date,p.reason,p.source FROM payment_receipts p WHERE p.outcome='review' ORDER BY p.recorded_at DESC LIMIT 100`);
    const queryIssues=db.all(`SELECT r.id AS number,r.amount_cents AS amountCents,a.attempts,a.last_result AS result FROM recharges r
      JOIN alipay_checks a ON a.recharge_id=r.id WHERE a.last_result='gateway_error' AND r.state='pending' ORDER BY a.next_check_at LIMIT 100`);
    const refunds=db.all(`SELECT r.id AS number,r.amount_cents AS amountCents,a.refund_noticed_at AS date FROM recharges r
      JOIN alipay_checks a ON a.recharge_id=r.id WHERE a.refund_noticed_at IS NOT NULL ORDER BY a.refund_noticed_at DESC LIMIT 100`);
    return {...money,review,queryIssues,refunds,netPurchaseCents:money.ledgerPurchase-money.orderRefundCents,
      creditDifference:money.credited-money.ledgerCredit,
      walletDifference:money.ledgerCredit+money.adjustmentNet-money.ledgerPurchase-money.balance};
  }
  return {list,record,attachment,reconciliation};
}
module.exports={orderReads};
