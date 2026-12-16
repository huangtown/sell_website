'use strict';
const {encode,hash,id,now,requireThat}=require('./database');
const {text}=require('./rules');
const {returnUpstreamStock}=require('./upstream-stock');

// Re-read the same conditions used by the merchant view under BEGIN IMMEDIATE.
// A retry waiting in the queue may already have charged the upstream account.
function refundCandidate(db,number) {
  const order=db.get(`SELECT o.user_id,o.request_id,o.amount_cents,
      CASE WHEN v.order_id IS NOT NULL THEN 'revoked' ELSE COALESCE(p.state,'issued') END AS stage
    FROM orders o JOIN wallet_entries w ON w.ref=o.id AND w.kind='purchase'
      AND w.user_id=o.user_id AND w.amount_cents=o.amount_cents
    JOIN delivery_jobs j ON j.order_id=o.id
    JOIN pickup_codes c ON c.order_id=o.id
    LEFT JOIN upstream_purchase_jobs p ON p.order_id=o.id
    LEFT JOIN pickup_revocations v ON v.order_id=o.id
    WHERE o.id=? AND j.state<>'delivered' AND j.result IS NULL
      AND json_extract(j.reserved,'$.provider')='upstream'
      AND NOT EXISTS (SELECT 1 FROM order_refunds r WHERE r.order_id=o.id)
      AND ((c.redeemed_at IS NULL AND p.order_id IS NULL)
        OR (c.redeemed_at IS NOT NULL AND p.state='queued' AND p.attempts=0 AND p.started_at IS NULL)
        OR (c.redeemed_at IS NOT NULL AND (p.state='review' OR (p.state='failed' AND v.order_id IS NOT NULL))))`,number);
  if (order) order.requiresConfirmation=['review','revoked'].includes(order.stage);
  return order;
}

function orderRefunds(db,catalog) {
  function refund(actor,orderNumber,input) {
    requireThat(['owner','finance'].includes(actor?.role),403,'仅店主或财务可办理订单退额。');
    const number=text(orderNumber,'订单号',120);
    const reason=text(input?.reason,'退额原因及核对依据',500);
    return db.transaction(()=>{
      requireThat(db.get('SELECT 1 FROM users WHERE id=? AND role=? AND enabled=1 AND setup_pending=0',actor.id,actor.role),
        403,'当前账户的退额权限已变更，请重新登录。');
      const prior=db.get(`SELECT adjustment_id AS adjustmentId,amount_cents AS amountCents,created_at AS createdAt
        FROM order_refunds WHERE order_id=?`,number);
      if (prior) return {number,state:'refunded',...prior,replayed:true};

      const order=refundCandidate(db,number);
      requireThat(order,409,'该订单当前无法退额，请刷新订单详情。','order_not_refundable');
      const {requiresConfirmation}=order;
      requireThat(!requiresConfirmation || input.confirmedNotPurchased===true,409,
        '请先在上游核实本单未成交，并记录核对依据。','refund_confirmation_required');
      const amountCents=order.amount_cents;
      requireThat(input.amountCents===undefined || input.amountCents===amountCents,409,'仅可按原订单实付金额全额退回。');
      returnUpstreamStock(db,number);
      const createdAt=now(),adjustmentId=id('WA-');
      const balance=db.get(`UPDATE users SET balance_cents=balance_cents+?
        WHERE id=? AND role='buyer' AND balance_cents<=? RETURNING balance_cents`,
        amountCents,order.user_id,Number.MAX_SAFE_INTEGER-amountCents);
      requireThat(balance,409,'退回后余额超出可处理范围。','balance_limit');
      const balanceAfter=balance.balance_cents,balanceBefore=balanceAfter-amountCents;
      // The primary key on order_refunds, not a browser-generated key, makes
      // refunds idempotent even across different operators and request retries.
      db.run(`INSERT INTO wallet_adjustments(id,request_id,request_hash,user_id,actor_id,operation,
        requested_cents,delta_cents,balance_before,balance_after,note,created_at,source_channel)
        VALUES(?,?,?,?,?,'add',?,?,?,?,?,?,'manual')`,
        adjustmentId,id('ORDER-REFUND-'),hash(encode(['order_refund',number,amountCents])),order.user_id,actor.id,
        amountCents,amountCents,balanceBefore,balanceAfter,'订单退回余额 · '+number,createdAt);
      db.run(`INSERT INTO order_refunds(order_id,adjustment_id,amount_cents,actor_id,reason,confirmed_not_purchased,created_at)
        VALUES(?,?,?,?,?,?,?)`,number,adjustmentId,amountCents,actor.id,reason,Number(requiresConfirmation),createdAt);
      db.run('UPDATE checkout_attempts SET seen_at=? WHERE id=? AND user_id=? AND seen_at IS NULL',
        createdAt,order.request_id,order.user_id);
      catalog.audit(actor,'orders.refund',number,{adjustmentId,buyerId:order.user_id,amountCents,
        previousState:order.stage,balanceBefore,balanceAfter,confirmedNotPurchased:requiresConfirmation,reason});
      return {number,state:'refunded',adjustmentId,amountCents,createdAt,replayed:false};
    });
  }
  return {refund};
}

module.exports={orderRefunds,refundCandidate};
