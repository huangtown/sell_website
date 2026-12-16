'use strict';
const {now,requireThat}=require('./database');
const {paidStates}=require('./alipay');

function alipayRecharges(db,pay,provider) {
  const select=`SELECT r.*,a.app_id,a.seller_id,a.environment,a.started_at,a.next_check_at,a.lease,a.attempts
    FROM recharges r JOIN alipay_checks a ON a.recharge_id=r.id`;
  function bound(number,owner) {
    const row=db.get(select+' WHERE r.id=?',number);
    requireThat(row && (!owner || row.user_id===owner) && row.channel==='alipay' && row.app_id===provider.appId && row.seller_id===provider.sellerId &&
      row.environment===provider.environment,404,'找不到当前应用的支付宝充值单。');
    return row;
  }
  function start(actor,number) {
    return db.transaction(()=>{
      const row=bound(number,actor.id),date=now();
      requireThat(row.state==='pending' && Math.floor(row.expires_at/1000)*1000>date,409,'充值单已到账或已过期。');
      if (!row.started_at) db.run('UPDATE alipay_checks SET started_at=?,next_check_at=? WHERE recharge_id=?',date,date+2500,number);
      return {url:provider.page(row)};
    });
  }
  function note(row,result) {
    if (paidStates.has(result.status)) return pay.receivePayment(result);
    if (result.status==='refund_notice') {
      db.transaction(()=>{
        const changed=db.run('UPDATE alipay_checks SET refund_noticed_at=? WHERE recharge_id=? AND refund_noticed_at IS NULL',now(),row.id);
        if (changed.changes) {
          db.run("UPDATE recharges SET state='review' WHERE id=? AND state IN ('pending','expired')",row.id);
          db.run(`INSERT INTO audit_log(actor_id,action,subject,created_at,details)
            VALUES(NULL,'payments.refund_notice',?,?,?)`,row.id,now(),JSON.stringify({providerRef:result.providerRef,
              refundAmountCents:result.refundAmountCents ?? null,status:result.status,source:result.source ?? null}));
        }
      });
    }
    // The background query owns expiry and closure. An unsolicited closed event may also follow a refund.
    return {number:row.id,outcome:'recorded'};
  }
  function notify(raw) {
    const data=provider.notice(raw);
    const row=bound(data.number);
    requireThat(row.started_at,409,'此充值还没有发起支付宝收银台请求。');
    return note(row,data);
  }
  function candidate() {
    return db.get(select+` WHERE a.environment=? AND a.app_id=? AND a.seller_id=? AND a.started_at IS NOT NULL
      AND r.state='pending' AND a.next_check_at<=? ORDER BY a.next_check_at,a.recharge_id LIMIT 1`,
    provider.environment,provider.appId,provider.sellerId,now());
  }
  function claim(number) {
    return db.transaction(()=>{
      const row=bound(number);
      if (!row.started_at || row.next_check_at>now() || row.state!=='pending') return null;
      db.run('UPDATE alipay_checks SET next_check_at=?,lease=lease+1,attempts=attempts+1 WHERE recharge_id=?',now()+20000,number);
      return {...row,lease:row.lease+1,attempts:row.attempts+1};
    });
  }
  function reschedule(row,result) {
    const delay=Math.min(120000,3000*2**Math.min(6,row.attempts-1));
    const due=result==='gateway_error'?now()+delay:Math.max(now()+3000,Math.min(now()+delay,row.expires_at));
    db.run('UPDATE alipay_checks SET next_check_at=?,last_result=? WHERE recharge_id=? AND lease=?',due,result,row.id,row.lease);
  }
  function expire(row,result) {
    db.transaction(()=>{
      const changed=db.run('UPDATE alipay_checks SET last_result=? WHERE recharge_id=? AND lease=?',result,row.id,row.lease);
      if (changed.changes) db.run("UPDATE recharges SET state='expired' WHERE id=? AND state='pending'",row.id);
    });
  }
  async function check(number) {
    const row=claim(number);
    if (!row) return {number,state:'queued'};
    try {
      let trade=await provider.query(number);
      if (paidStates.has(trade.status) || trade.status==='refund_notice') return note(row,trade);
      if (trade.status==='TRADE_CLOSED') expire(row,'closed');
      else if (now()<row.expires_at) reschedule(row,trade.status);
      else if (trade.status==='not_created') expire(row,'not_created');
      else if (await provider.close(number)) expire(row,'closed');
      else {
        trade=await provider.query(number);
        if (paidStates.has(trade.status) || trade.status==='refund_notice') return note(row,trade);
        if (trade.status==='TRADE_CLOSED') expire(row,'closed');
        else reschedule(row,trade.status);
      }
      return {number,state:trade.status};
    } catch(error) {
      reschedule(row,'gateway_error');
      throw error;
    }
  }
  async function refresh(actor,number) {
    bound(number,actor.id);
    await check(number);
    return pay.findRecharge(actor,number);
  }
  function runOne() {
    const row=candidate();
    return row?check(row.id):null;
  }
  return {start,notify,refresh,runOne};
}

module.exports={alipayRecharges};
