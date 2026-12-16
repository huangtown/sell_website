'use strict';
const {encode,decode,id,hash,now,requireThat}=require('./database');
const rules=require('./rules');
const {FoldDemoCodes}=require('../demo-codes');
const {rechargeStatus,rechargeDeadline,rechargeSource}=require('./recharge-status');
const names={alipay:'支付宝',wechat:'微信支付'};
const rechargeLife=15*60*1000;
const balanceLimit=Number.MAX_SAFE_INTEGER;
const maxPurchaseAttachmentBytes=5*1024*1024;
const noticeWaitMs=5000;

function commerce(db,catalog,{sandbox=false,alipay,alipaySandboxCheckout=false,upstream}={}) {
  function channels() {
    if (alipay&&alipaySandboxCheckout) return [{id:'alipay',name:'支付宝',demo:false}];
    if (!sandbox) return [];
    const saved=db.get("SELECT data FROM store_options WHERE key='test_channels'");
    return (saved?decode(saved.data):Object.keys(names)).map(channel=>({id:channel,name:names[channel],demo:true}));
  }
  function setChannels(actor,ids) {
    requireThat(sandbox,409,'测试充值渠道未启用。');
    const selected=[...new Set(rules.list(ids,'充值渠道',2))];
    requireThat(selected.every(c=>Object.hasOwn(names,c)),400,'充值渠道无效。');
    return db.transaction(()=>{
      db.run("INSERT INTO store_options(key,data) VALUES('test_channels',?) ON CONFLICT(key) DO UPDATE SET data=excluded.data",encode(selected));
      catalog.audit(actor,'payments.channels','test_channels',{channels:selected});
      return channels();
    });
  }
  function ledger(user,credit,cents,ref,title,date) {
    const delta=credit?cents:-cents;
    const row=db.get(`UPDATE users SET balance_cents=balance_cents+?
      WHERE id=? AND role='buyer' AND balance_cents+? BETWEEN 0 AND ? RETURNING balance_cents`,
      delta,user,delta,balanceLimit);
    requireThat(row,409,credit?'账户余额超出处理范围。':'余额不足，请先充值。',credit?'balance_limit':'insufficient_balance');
    db.run('INSERT INTO wallet_entries(user_id,kind,ref,amount_cents,balance_after,title,created_at) VALUES(?,?,?,?,?,?,?)',
      user,credit?'credit':'purchase',ref,cents,row.balance_cents,title,date);
    return row.balance_cents;
  }
  const checkoutLookup=`SELECT a.*,o.id AS order_number,o.request_hash
    FROM checkout_attempts a LEFT JOIN orders o ON o.user_id=a.user_id AND o.request_id=a.id`;
  function ownCheckout(actor,request) {
    const row=db.get(checkoutLookup+' WHERE a.id=?',request);
    requireThat(row && row.user_id===actor.id,409,'结算账户已变更，请重新打开商品结算。','checkout_account_changed');
    return row;
  }
  function prepareCheckout(actor,input) {
    requireThat(input.buyerId===actor.id,409,'结算账户已变更，请重新打开商品结算。','checkout_account_changed');
    const productId=rules.text(input.productId,'商品编号',80);
    return db.transaction(()=>{
      const existing=db.get(checkoutLookup+' WHERE a.user_id=? AND a.product_id=? AND a.seen_at IS NULL',actor.id,productId);
      if (existing?.order_number) return {requestId:existing.id,number:existing.order_number};
      const product=catalog.present(catalog.read(productId));
      const requestId=existing?.id ?? id('CO-');
      const started=now();
      if (!existing) db.run('INSERT INTO checkout_attempts(id,user_id,product_id,created_at) VALUES(?,?,?,?)',
        requestId,actor.id,productId,started);
      if (product.purchaseNotice) {
        db.run('UPDATE checkout_attempts SET notice_revision=?,notice_started_at=? WHERE id=?',
          product.revision,started,requestId);
        return {requestId,product,noticeWaitMs};
      }
      return {requestId,product};
    });
  }
  function checkoutStatus(actor,request) {
    const row=ownCheckout(actor,request);
    return {requestId:row.id,number:row.order_number};
  }
  function acknowledgePurchase(actor,number) {
    const row=db.get('SELECT request_id FROM orders WHERE id=? AND user_id=?',number,actor.id);
    requireThat(row,404,'找不到当前账户的商品订单。');
    db.run('UPDATE checkout_attempts SET seen_at=? WHERE id=? AND user_id=? AND seen_at IS NULL',now(),row.request_id,actor.id);
    return {number};
  }
  function purchase(actor,input) {
    const request=rules.text(input.requestId,'购买请求编号',100);
    const sku=rules.text(input.sku,'授权规格',80);
    const quantity=rules.integer(input.quantity,1,99,'数量');
    const productId=rules.text(input.productId,'商品编号',80);
    const amount=rules.integer(input.amountCents,1,balanceLimit,'应付金额（分）');
    const fingerprint=hash(encode([productId,sku,quantity,input.revision,amount,input.answers ?? {}]));
    return db.transaction(()=>{
      const checkout=ownCheckout(actor,request);
      requireThat(checkout.product_id===productId,409,'结算商品已变更，请重新核对。','catalog_changed');
      if (checkout.order_number) {
        requireThat(checkout.request_hash===fingerprint,409,'这次结算已生成一笔订单，请查看原订单。','checkout_submitted');
        const pickup=upstream?.pickupForOrder(checkout.order_number);
        return {number:checkout.order_number,...(pickup?{pickupCode:pickup.code}:{} )};
      }
      const product=catalog.read(productId,{staff:true});
      const variant=product.variants.find(v=>v.id===sku);
      requireThat(product.listed && variant && variant.enabled!==false && product.revision===input.revision,
        409,'商品配置已更新或规格已停售，请重新确认订单。','catalog_changed');
      const total=variant.priceCents*quantity+product.fees.reduce((acc,f)=>acc+f.cents,0);
      requireThat(amount===total,409,'价格已变动，请重新确认订单。','catalog_changed');
      const ref=id('FD-'),date=now(),files=[];
      if (product.purchaseNotice) {
        requireThat(checkout.notice_revision===product.revision && Number.isSafeInteger(checkout.notice_started_at),
          409,'请重新打开商品结算并阅读当前购买须知。','purchase_notice_reload');
        requireThat(input.noticeAccepted===true,409,'请确认已阅读购买须知。','purchase_notice_required');
        requireThat(date-checkout.notice_started_at>=noticeWaitMs,409,'请阅读购买须知，满 5 秒后再确认购买。','purchase_notice_wait');
      }
      const buyerAnswers=rules.submitted(product.fields,input.answers ?? {},f=>{
        const attachment=id('A-');
        files.push({...f,id:attachment});
        return {name:f.name,size:f.content.length,type:f.mime,url:'/api/attachments/'+attachment};
      });
      requireThat(files.reduce((total,file)=>total+file.content.length,0)<=maxPurchaseAttachmentBytes,
        413,'本单附件合计不能超过 5 MiB，请移除部分文件后重试。','attachments_too_large');
      const snapshot={number:ref,accountId:actor.id,id:product.id,sku,title:product.title,variantName:variant.name,
        date,quantity,unitCents:variant.priceCents,fees:product.fees,amount:total/100,buyerAnswers,catalogView:input.view,
        ...(product.purchaseNotice?{purchaseNotice:product.purchaseNotice,purchaseNoticeAcceptedAt:date}:{})};
      const balanceCents=ledger(actor.id,false,total,ref,product.title,date);
      db.run('INSERT INTO orders(id,user_id,product_id,request_id,request_hash,amount_cents,created_at,snapshot) VALUES(?,?,?,?,?,?,?,?)',
        ref,actor.id,product.id,request,fingerprint,total,date,encode(snapshot));
      const pickup=upstream?.issueForOrder(ref,product.id,sku,quantity);
      const reserved=pickup?{provider:'upstream'}:catalog.reserve(product,sku,quantity,ref);
      for (const file of files) db.run('INSERT INTO attachments(id,order_id,name,mime,content) VALUES(?,?,?,?,?)',file.id,ref,file.name,file.mime,file.content);
      db.run("INSERT INTO delivery_jobs(order_id,state,run_after,reserved) VALUES(?,'queued',?,?)",ref,date+1000,encode(reserved));
      return {number:ref,balanceCents,...(pickup?{pickupCode:pickup.code}:{})};
    });
  }
  function rechargeView(row) {
    const status=row.display_state==='credited'?'paid':row.display_state;
    return {kind:'topup',number:row.id,title:'账户充值',variantName:row.username,accountId:row.user_id,amount:row.amount_cents/100,
      date:row.created_at,expiresAt:row.display_deadline,paidAt:row.paid_at,status,providerRef:row.provider_ref,
      payment:{id:row.channel,name:names[row.channel],image:sandbox && status==='pending'?FoldDemoCodes[row.channel]:'',demo:sandbox,
        mode:alipay?'alipay-page':sandbox?'simulation':null}};
  }
  function findRecharge(actor,ref) {
    const row=db.get(`SELECT r.*,u.username,${rechargeStatus} AS display_state,${rechargeDeadline} AS display_deadline
      ${rechargeSource} WHERE r.id=? AND r.user_id=?`,now(),ref,actor.id);
    requireThat(row,404,'找不到当前账户的充值单。');
    return rechargeView(row);
  }
  function newRecharge(actor,input) {
    requireThat(sandbox || Boolean(alipay&&alipaySandboxCheckout),409,'当前不开放线上充值，请联系管理员添加额度。','manual_credit_only');
    const key=rules.text(input.requestId,'充值请求编号',90);
    const amount=rules.integer(input.amountCents,1,9999999,'充值金额（分）');
    const channel=rules.text(input.channel,'渠道',20);
    return db.transaction(()=>{
      const old=db.get('SELECT * FROM recharges WHERE user_id=? AND request_id=?',actor.id,key);
      if (old) {
        requireThat(old.amount_cents===amount && old.channel===channel,409,'这笔充值请求已使用。');
        return findRecharge(actor,old.id);
      }
      requireThat(channels().some(c=>c.id===channel),409,'当前渠道不可充值。');
      const ref=id(alipay?'RC_':'RC-'),date=now();
      db.run(`INSERT INTO recharges(id,user_id,request_id,channel,amount_cents,created_at,expires_at,state)
        VALUES(?,?,?,?,?,?,?,'pending')`,ref,actor.id,key,channel,amount,date,date+rechargeLife);
      if (alipay) db.run('INSERT INTO alipay_checks(recharge_id,app_id,seller_id,environment,next_check_at) VALUES(?,?,?,?,?)',
        ref,alipay.appId,alipay.sellerId,alipay.environment,date);
      return findRecharge(actor,ref);
    });
  }
  // The caller has authenticated a payment provider notification before invoking this service.
  function receivePayment({channel,number,providerRef,amountCents,paidAt,source='test'}) {
    rules.text(number,'充值单号',120);
    requireThat(Object.hasOwn(names,channel),400,'充值渠道无效。');
    rules.text(providerRef,'渠道交易号',120);
    rules.integer(amountCents,1,balanceLimit,'渠道金额（分）');
    return db.transaction(()=>{
      const recharge=db.get('SELECT * FROM recharges WHERE id=?',number);
      requireThat(recharge && recharge.channel===channel,404,'充值单与收款渠道不匹配。');
      const old=db.get('SELECT * FROM payment_receipts WHERE channel=? AND provider_ref=?',channel,providerRef);
      if (old) {
        requireThat(old.recharge_id===number && old.amount_cents===amountCents,409,'渠道交易号已关联其他账单。');
        catalog.audit(null,'payments.duplicate_receipt',number,{channel,providerRef,amountCents,outcome:old.outcome});
        return {number,outcome:old.outcome};
      }
      const manualAdjustment=db.get(`SELECT id,user_id,delta_cents FROM wallet_adjustments
        WHERE source_channel=? AND provider_ref=?`,channel,providerRef);
      const timestamp=now();
      const settledAt=source==='test'?timestamp:paidAt ?? null;
      let reason=null;
      if (manualAdjustment) reason='manual_credit_already_applied';
      else if (recharge.amount_cents!==amountCents) reason='amount_mismatch';
      else if (recharge.state!=='pending') reason='order_state_changed';
      else if (!Number.isSafeInteger(settledAt) || settledAt<Math.floor(recharge.created_at/1000)*1000 || settledAt>timestamp+120000) reason='payment_time_unknown';
      else if (settledAt>=(source==='test'?recharge.expires_at:Math.floor(recharge.expires_at/1000)*1000)) reason='late_payment';
      const credit=!reason;
      const outcome=credit?'credited':'review';
      db.run('INSERT INTO payment_receipts(channel,provider_ref,recharge_id,amount_cents,recorded_at,outcome,paid_at,source,reason) VALUES(?,?,?,?,?,?,?,?,?)',
        channel,providerRef,number,amountCents,timestamp,outcome,settledAt,source,reason);
      if (credit) {
        ledger(recharge.user_id,true,amountCents,number,'账户充值',timestamp);
        db.run("UPDATE recharges SET state='credited',paid_at=?,provider_ref=? WHERE id=?",settledAt,providerRef,number);
        catalog.audit(null,'payments.credited',number,{channel,providerRef,amountCents,source,paidAt:settledAt});
      } else {
        if (recharge.state!=='credited') db.run("UPDATE recharges SET state='review' WHERE id=?",number);
        catalog.audit(null,'payments.review',number,{channel,providerRef,amountCents,reason,source});
      }
      return {number,outcome};
    });
  }
  function simulate(actor,ref) {
    requireThat(sandbox,404,'测试渠道未启用。');
    const order=findRecharge(actor,ref);
    if (order.status==='paid') return order;
    requireThat(order.status==='pending',409,'这笔充值单已无法模拟到账。');
    receivePayment({channel:order.payment.id,number:ref,providerRef:'TEST-'+ref,amountCents:Math.round(order.amount*100)});
    return findRecharge(actor,ref);
  }
  function wallet(actor) {
    const row=db.get('SELECT balance_cents FROM users WHERE id=?',actor.id);
    const entries=db.all(`SELECT * FROM (
      SELECT kind,ref,amount_cents AS amountCents,balance_after AS balanceCents,title,created_at AS date,NULL AS deltaCents
        FROM wallet_entries WHERE user_id=?
      UNION ALL
      SELECT 'adjustment' AS kind,a.id AS ref,abs(a.delta_cents) AS amountCents,a.balance_after AS balanceCents,
        CASE WHEN r.order_id IS NOT NULL THEN '订单退额 · '||r.order_id
             WHEN a.operation='add' THEN '商家添加余额' WHEN a.operation='overwrite' THEN '商家覆盖余额'
             ELSE '商家扣除余额' END AS title,
        a.created_at AS date,a.delta_cents AS deltaCents FROM wallet_adjustments a
        LEFT JOIN order_refunds r ON r.adjustment_id=a.id WHERE a.user_id=?
      ) ORDER BY date DESC,ref DESC LIMIT 30`,actor.id,actor.id);
    const topups=db.all(`SELECT r.*,u.username,${rechargeStatus} AS display_state,${rechargeDeadline} AS display_deadline
      ${rechargeSource} WHERE r.user_id=? ORDER BY r.created_at DESC,r.id LIMIT 15`,now(),actor.id).map(r=>{
      const {payment,...item}=rechargeView(r);
      return item;
    });
    return {buyerId:actor.id,balanceCents:row.balance_cents,entries,topups,channels:channels()};
  }
  return {channels,setChannels,prepareCheckout,checkoutStatus,acknowledgePurchase,purchase,newRecharge,findRecharge,receivePayment,simulate,wallet,names};
}

module.exports={commerce};
