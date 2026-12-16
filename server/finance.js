'use strict';
const {encode,decode,id,hash,now,requireThat}=require('./database');
const rules=require('./rules');
const {FoldDeliveryFormat}=require('../delivery-format');

const maxStatementBytes=5*1024*1024;
const maxStatementRows=10000;
const pageSize=100;
const maxRechargeCents=9999999;

function finance(db,catalog,payments) {
  function buyers(query='') {
    const q=rules.text(query,'搜索词',100,{optional:true}).normalize('NFKC').toLowerCase();
    const rows=q?db.all(`SELECT id,username,balance_cents AS balanceCents FROM users
      WHERE role='buyer' AND (instr(lower(username),?)>0 OR instr(lower(id),?)>0)
      ORDER BY username_key LIMIT 20`,q,q):db.all(`SELECT id,username,balance_cents AS balanceCents FROM users
      WHERE role='buyer' ORDER BY created_at DESC,id LIMIT 20`);
    return rows;
  }

  function adjustmentHistory(userId) {
    const user=rules.text(userId,'买家账户编号',100);
    requireThat(db.get("SELECT id FROM users WHERE id=? AND role='buyer'",user),404,'找不到买家账户。');
    return db.all(`SELECT a.id,a.operation,a.requested_cents AS requestedCents,a.delta_cents AS deltaCents,r.order_id AS refundedOrder,
      a.balance_before AS balanceBefore,a.balance_after AS balanceAfter,a.note,a.source_channel AS sourceChannel,
      a.provider_ref AS providerRef,a.created_at AS date,u.username AS actor,a.request_id AS requestId
      FROM wallet_adjustments a JOIN users u ON u.id=a.actor_id LEFT JOIN order_refunds r ON r.adjustment_id=a.id
      WHERE a.user_id=? ORDER BY a.created_at DESC,a.id DESC LIMIT 100`,user);
  }

  function auditLog(query={}) {
    const page=rules.integer(query.page??1,1,1000000,'页码');
    const pageSize=50;
    const filters=[],values=[];
    const role=query.role||'owner';
    let roleFilter='';
    if (role==='operations') {
      roleFilter="(l.action GLOB 'catalog.*' OR l.action GLOB 'upstream.*' OR l.action GLOB 'delivery.*' OR l.action IN ('orders.read','orders.attachment'))";
    } else if (role==='support') {
      roleFilter="(l.action IN ('orders.read','orders.attachment','delivery.failed'))";
    } else requireThat(['owner','finance'].includes(role),403,'当前账户没有操作日志查看权限。');
    if (roleFilter) filters.push(roleFilter);
    const search=rules.text(query.q??'','搜索词',160,{optional:true}).normalize('NFKC').toLowerCase();
    if (search) {
      filters.push("instr(lower(l.action||' '||l.subject||' '||COALESCE(a.username,'系统')),?)>0");
      values.push(search);
    }
    const action=rules.text(query.action??'','操作类型',80,{optional:true});
    if (action) {filters.push('l.action=?');values.push(action);}
    const where=filters.length?' WHERE '+filters.join(' AND '):'';
    const total=db.get('SELECT count(*) AS count FROM audit_log l LEFT JOIN users a ON a.id=l.actor_id'+where,...values).count;
    const pages=Math.max(1,Math.ceil(total/pageSize));
    const currentPage=Math.min(pages,page);
    const rows=db.all(`SELECT l.id,l.actor_id AS actorId,COALESCE(a.username,'系统') AS actor,
      l.action,l.subject,l.created_at AS date,l.details
      FROM audit_log l LEFT JOIN users a ON a.id=l.actor_id${where}
      ORDER BY l.id DESC LIMIT ? OFFSET ?`,...values,pageSize,(currentPage-1)*pageSize).map(row=>({
        ...row,details:row.details?decode(row.details):null
      }));
    const actionScope=roleFilter?' WHERE '+roleFilter:'';
    const actions=db.all('SELECT l.action,count(*) AS count FROM audit_log l'+actionScope+' GROUP BY l.action ORDER BY l.action');
    return {rows,total,page:currentPage,pages,actions};
  }

  function adjustBalance(actor,userId,input) {
    const user=rules.text(userId,'买家账户编号',100);
    const requestId=rules.text(input.requestId,'调整请求编号',100);
    const operation=rules.text(input.operation,'调整方式',20);
    requireThat(['add','overwrite','subtract'].includes(operation),400,'余额调整方式无效。');
    const amount=rules.integer(input.amountCents,0,Number.MAX_SAFE_INTEGER,'调整金额（分）');
    const expected=operation==='overwrite'?
      rules.integer(input.expectedBalanceCents,0,Number.MAX_SAFE_INTEGER,'页面显示的原余额（分）'):null;
    requireThat(operation==='overwrite'||amount>0,400,'添加或扣除金额必须大于零。');
    const note=rules.text(input.note,'调整原因',500);
    const sourceChannel=operation==='add'?rules.text(input.sourceChannel ?? 'manual','入账来源',20):'manual';
    requireThat(['manual','alipay','wechat'].includes(sourceChannel),400,'入账来源无效。');
    const providerRef=sourceChannel==='manual'?null:rules.text(input.providerRef,'渠道交易号',120);
    const requestHash=hash(encode([user,operation,amount,note,sourceChannel,providerRef]));
    return db.transaction(()=>{
      const prior=db.get('SELECT * FROM wallet_adjustments WHERE request_id=?',requestId);
      if (prior) {
        requireThat(prior.request_hash===requestHash && (expected===null || prior.balance_before===expected),
          409,'此余额调整请求编号已用于其他内容。');
        return {id:prior.id,userId:prior.user_id,operation:prior.operation,deltaCents:prior.delta_cents,
          balanceCents:prior.balance_after,replayed:true};
      }
      if (providerRef) requireThat(!db.get('SELECT id FROM wallet_adjustments WHERE source_channel=? AND provider_ref=?',
        sourceChannel,providerRef),409,'该渠道交易号已经关联其他余额调整。','funding_reference_used');
      if (providerRef) requireThat(!db.get('SELECT 1 AS found FROM payment_receipts WHERE channel=? AND provider_ref=?',
        sourceChannel,providerRef)&&!db.get('SELECT id FROM recharges WHERE channel=? AND provider_ref=?',sourceChannel,providerRef),
        409,'该渠道交易号已经绑定充值单。','funding_reference_used');
      const account=db.get("SELECT balance_cents FROM users WHERE id=? AND role='buyer'",user);
      requireThat(account,404,'找不到买家账户。');
      const before=account.balance_cents;
      requireThat(expected===null || expected===before,409,
        '客户余额已变动，本次覆盖未执行。请刷新余额后重新核对。','balance_changed');
      let after;
      if (operation==='add') after=before+amount;
      else if (operation==='overwrite') after=amount;
      else {
        requireThat(amount<=before,409,'扣除金额超过当前余额。','balance_adjustment_exceeds_balance');
        after=before-amount;
      }
      requireThat(Number.isSafeInteger(after)&&after<=Number.MAX_SAFE_INTEGER,409,'余额超出可处理范围。');
      const delta=after-before;
      const ref=id('WA-');
      const changed=db.run("UPDATE users SET balance_cents=? WHERE id=? AND role='buyer' AND balance_cents=?",after,user,before);
      requireThat(changed.changes===1,409,'账户余额刚刚发生变化，请刷新后重试。');
      db.run(`INSERT INTO wallet_adjustments(id,request_id,request_hash,user_id,actor_id,operation,requested_cents,
        delta_cents,balance_before,balance_after,note,created_at,source_channel,provider_ref) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ref,requestId,requestHash,user,actor.id,operation,amount,delta,before,after,note,now(),sourceChannel,providerRef);
      catalog.audit(actor,'wallet.adjusted',user+'/'+ref,{adjustmentId:ref,operation,requestedCents:amount,
        deltaCents:delta,balanceBefore:before,balanceAfter:after,note,sourceChannel,providerRef});
      return {id:ref,userId:user,operation,deltaCents:delta,balanceCents:after,replayed:false};
    });
  }

  function parseTimestamp(value,label) {
    const text=rules.text(value,label,40);
    if (/^\d{13}$/.test(text)) {
      const millis=Number(text);
      requireThat(Number.isSafeInteger(millis)&&Number.isFinite(new Date(millis).getTime()),400,`${label}格式无效。`);
      return millis;
    }
    if (/^\d{10}$/.test(text)) {
      const millis=Number(text)*1000;
      requireThat(Number.isSafeInteger(millis)&&Number.isFinite(new Date(millis).getTime()),400,`${label}格式无效。`);
      return millis;
    }
    const dateParts=/^(\d{4})-(\d\d)-(\d\d)/.exec(text);
    const local=/^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)$/.exec(text);
    const iso=/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(text);
    requireThat(local||iso,400,`${label}格式无效。`);
    if (dateParts) {
      const year=Number(dateParts[1]),month=Number(dateParts[2]),day=Number(dateParts[3]);
      const calendarDate=new Date(Date.UTC(year,month-1,day));
      requireThat(calendarDate.getUTCFullYear()===year&&calendarDate.getUTCMonth()===month-1&&
        calendarDate.getUTCDate()===day,400,`${label}日期无效。`);
    }
    const millis=Date.parse(local?local[1]+'T'+local[2]+'+08:00':text);
    requireThat(Number.isSafeInteger(millis),400,`${label}格式无效。`);
    return millis;
  }

  function parsePeriod(value,label,endOfDay=false) {
    const date=rules.text(value,label,10);
    requireThat(/^\d{4}-\d\d-\d\d$/.test(date),400,`${label}格式应为 YYYY-MM-DD。`);
    const millis=Date.parse(date+'T00:00:00+08:00');
    requireThat(Number.isSafeInteger(millis)&&new Date(millis+8*60*60*1000).toISOString().slice(0,10)===date,
      400,`${label}日期无效。`);
    return millis+(endOfDay?86400000-1:0);
  }

  function statementRows(csv) {
    requireThat(typeof csv==='string'&&Buffer.byteLength(csv)<=maxStatementBytes,413,'账单 CSV 不能超过 5 MiB。');
    let table;
    try {table=FoldDeliveryFormat.parseTable(csv);}
    catch(error) {requireThat(false,400,error.message);}
    const header=table.columns.map(value=>value.trim().toLowerCase());
    const required=['provider_ref','amount_cents','settlement_cents','occurred_at','status'];
    requireThat(required.every(column=>header.includes(column)),400,
      '账单 CSV 需要 provider_ref、amount_cents、settlement_cents、occurred_at、status 列。recharge_number 为可选列。');
    requireThat(table.rows.length<=maxStatementRows,413,'单份账单最多导入 10000 行。');
    const index=Object.fromEntries([...required,'recharge_number','related_provider_ref'].map(column=>[column,header.indexOf(column)]));
    return table.rows.map((cells,rowIndex)=>{
      requireThat(cells.length===header.length,400,`CSV 第 ${rowIndex+2} 行的列数不正确。`);
      const status=rules.text(cells[index.status],'账单状态',20).toLowerCase();
      requireThat(['paid','refund'].includes(status),400,`CSV 第 ${rowIndex+2} 行状态只支持 paid 或 refund。`);
      const type=status==='refund'?'refund':'payment';
      const amountCents=rules.integer(Number(cells[index.amount_cents]),1,maxRechargeCents,'金额（分）');
      const settlementCents=Number(rules.text(cells[index.settlement_cents],'结算净额',30));
      requireThat(Number.isSafeInteger(settlementCents)&&
        (type==='payment'?settlementCents>=0&&settlementCents<=amountCents:
          settlementCents<=0&&Math.abs(settlementCents)<=amountCents),
        400,`CSV 第 ${rowIndex+2} 行结算金额的正负或范围不正确。`);
      return {lineNumber:rowIndex+2,type,
        providerRef:rules.text(cells[index.provider_ref],'渠道交易号',120),
        rechargeNumber:index.recharge_number<0?'':rules.text(cells[index.recharge_number],'充值单号',120,{optional:true}),
        relatedProviderRef:index.related_provider_ref<0?'':rules.text(cells[index.related_provider_ref],'关联原交易号',120,{optional:true}),
        amountCents,settlementCents,
        occurredAt:parseTimestamp(cells[index.occurred_at],'交易时间')};
    });
  }

  function classifyPayment(channel,row) {
    const receipt=db.get(`SELECT p.recharge_id,p.amount_cents,p.outcome,p.reason,p.recorded_at,
        r.user_id,r.amount_cents AS expected_cents,r.state AS recharge_state
      FROM payment_receipts p LEFT JOIN recharges r ON r.id=p.recharge_id AND r.channel=p.channel
      WHERE p.channel=? AND p.provider_ref=?`,channel,row.providerRef);
    const adjustment=db.get(`SELECT id,user_id,delta_cents,created_at FROM wallet_adjustments
      WHERE operation='add' AND source_channel=? AND provider_ref=?`,channel,row.providerRef);

    if (adjustment) {
      // Only the refund lookup supplies a previously reviewed payment as evidence.
      if (receipt) {
        const verified=row.reviewedFundingId===adjustment.id && row.resolvedAt>=receipt.recorded_at &&
          receipt.outcome==='review' && receipt.reason==='manual_credit_already_applied' &&
          receipt.recharge_state==='review' && receipt.user_id===adjustment.user_id &&
          receipt.amount_cents===row.amountCents && receipt.expected_cents===row.amountCents &&
          (!row.rechargeNumber || row.rechargeNumber===receipt.recharge_id);
        if (!verified) return {state:'receipt_review',rechargeId:null,fundingAdjustmentId:adjustment.id};
      } else if (row.rechargeNumber) return {state:'trade_mismatch',rechargeId:null};
      const timeMatches=row.occurredAt<=adjustment.created_at && adjustment.created_at-row.occurredAt<=7*86400000;
      const matched=adjustment.delta_cents===row.amountCents && timeMatches;
      return {state:matched?'matched':'amount_mismatch',rechargeId:null,fundingAdjustmentId:adjustment.id};
    }

    if (receipt?.outcome==='review') return {state:'receipt_review',rechargeId:receipt.recharge_id};
    const number=row.rechargeNumber || receipt?.recharge_id;
    const recharge=number?db.get('SELECT * FROM recharges WHERE id=? AND channel=?',number,channel):null;
    if (!recharge) return {state:'missing_recharge',rechargeId:null};
    const rechargeId=recharge.id;
    if ((receipt && receipt.recharge_id!==rechargeId) || (recharge.provider_ref && recharge.provider_ref!==row.providerRef)) {
      return {state:'trade_mismatch',rechargeId};
    }
    if (row.amountCents!==recharge.amount_cents || (receipt && receipt.amount_cents!==row.amountCents)) {
      return {state:'amount_mismatch',rechargeId};
    }
    if (receipt || recharge.state==='credited') {
      const credited=receipt?.outcome==='credited' && recharge.state==='credited' && recharge.provider_ref===row.providerRef;
      return {state:credited?'matched':'receipt_review',rechargeId};
    }
    if (row.occurredAt<Math.floor(recharge.created_at/1000)*1000 || row.occurredAt>=recharge.expires_at) {
      return {state:'late_payment',rechargeId};
    }
    return {state:recharge.state==='pending'?'awaiting_credit':'receipt_review',rechargeId};
  }

  function verifiedPayment(channel,providerRef) {
    const payment=db.get(`SELECT s.provider_ref AS providerRef,s.recharge_number AS rechargeNumber,
        s.amount_cents AS amountCents,s.occurred_at AS occurredAt,s.resolved_at AS resolvedAt,
        CASE WHEN s.state='resolved' THEN s.funding_adjustment_id END AS reviewedFundingId
      FROM channel_statement_rows s JOIN channel_statement_batches b ON b.id=s.batch_id
      WHERE b.channel=? AND s.transaction_type='payment' AND s.provider_ref=?
        AND (s.state='matched' OR (s.state='resolved' AND s.resolved_by IS NOT NULL
          AND s.funding_adjustment_id IS NOT NULL AND s.recharge_id IS NULL))
        AND s.is_duplicate=0 ORDER BY s.id LIMIT 1`,channel,providerRef);
    if (!payment) return null;
    // The payment may belong to a different batch that has not yet seen a late receipt.
    const origin=classifyPayment(channel,payment);
    return origin.state==='matched'?{...origin,amountCents:payment.amountCents}:null;
  }

  function classifyRefund(channel,row) {
    const mismatch={state:'trade_mismatch',rechargeId:null,fundingAdjustmentId:null};
    let rechargeId=row.rechargeNumber || null;
    let fundingAdjustmentId=null;
    let limit;
    if (row.relatedProviderRef) {
      const origin=verifiedPayment(channel,row.relatedProviderRef);
      if (!origin || (rechargeId && rechargeId!==origin.rechargeId)) return mismatch;
      rechargeId=origin.rechargeId;
      fundingAdjustmentId=origin.fundingAdjustmentId ?? null;
      limit=origin.amountCents;
    } else {
      const recharge=db.get('SELECT amount_cents,state FROM recharges WHERE id=? AND channel=?',rechargeId,channel);
      if (!recharge) return {state:'missing_recharge',rechargeId:null};
      if (recharge.state!=='credited') return {state:'receipt_review',rechargeId:null};
      limit=recharge.amount_cents;
    }

    // Posted debits always count. Pending refunds reserve the balance in import order.
    const prior=db.get(`SELECT COALESCE(sum(s.amount_cents),0) AS total
      FROM channel_statement_rows s JOIN channel_statement_batches b ON b.id=s.batch_id
      WHERE b.channel=? AND s.transaction_type='refund' AND s.is_duplicate=0 AND s.id<>?
        AND s.recharge_id IS ? AND s.funding_adjustment_id IS ?
        AND (s.recharge_number='' OR s.recharge_number=s.recharge_id)
        AND (s.linked_adjustment_id IS NOT NULL OR (s.state='refund_review' AND s.id<?))`,
      channel,row.id,rechargeId,fundingAdjustmentId,row.id).total;
    const state=prior+row.amountCents>limit?'amount_mismatch':'refund_review';
    return {state,rechargeId,fundingAdjustmentId};
  }

  function classifyStoredRow(channel,record) {
    const row={
      id:record.id,type:record.transaction_type,providerRef:record.provider_ref,rechargeNumber:record.recharge_number,
      relatedProviderRef:record.related_provider_ref,amountCents:record.amount_cents,occurredAt:record.occurred_at
    };
    // Insertion order is stable across batches, including imports in the same millisecond.
    const first=db.get(`SELECT s.id FROM channel_statement_rows s JOIN channel_statement_batches b ON b.id=s.batch_id
      WHERE b.channel=? AND s.transaction_type=? AND s.provider_ref=? ORDER BY s.id LIMIT 1`,
      channel,row.type,row.providerRef);
    if (first && first.id!==row.id) return {state:'duplicate_statement',rechargeId:null};
    if (row.type==='payment') return classifyPayment(channel,row);
    return classifyRefund(channel,row);
  }

  function importStatement(actor,input) {
    const channel=rules.text(input.channel,'支付渠道',20);
    requireThat(['alipay','wechat'].includes(channel),400,'支付渠道无效。');
    const fileName=rules.text(input.fileName,'账单文件名',180);
    const csv=input.csv;
    const hashValue=hash(channel+'\n'+csv);
    const start=parsePeriod(input.periodStart,'账单开始日期');
    const end=parsePeriod(input.periodEnd,'账单结束日期',true);
    requireThat(start<=end,400,'账单日期范围无效。');
    const rows=statementRows(csv);
    rows.forEach(row=>requireThat(row.occurredAt>=start&&row.occurredAt<=end,400,
      `CSV 第 ${row.lineNumber} 行交易时间不在所选日期范围内。`));
    const batchId=id('ST-');
    db.transaction(()=>{
      requireThat(!db.get('SELECT id FROM channel_statement_batches WHERE channel=? AND file_hash=?',channel,hashValue),
        409,'这份渠道账单已经导入过。','statement_duplicate');
      db.run(`INSERT INTO channel_statement_batches(id,channel,file_name,file_hash,period_start,period_end,
        imported_by,imported_at,row_count,state) VALUES(?,?,?,?,?,?,?,?,?,'open')`,
        batchId,channel,fileName,hashValue,start,end,actor.id,now(),rows.length);
      // Stage the entire file in this transaction so a refund can precede its payment.
      for (const row of rows) {
        db.run(`INSERT INTO channel_statement_rows(batch_id,line_number,transaction_type,provider_ref,recharge_number,
          amount_cents,settlement_cents,occurred_at,related_provider_ref,state)
          VALUES(?,?,?,?,?,?,?,?,?,'missing_recharge')`,
          batchId,row.lineNumber,row.type,row.providerRef,row.rechargeNumber,row.amountCents,row.settlementCents,
          row.occurredAt,row.relatedProviderRef);
      }
      refreshRows(batchId);
      const summary=db.all('SELECT state,count(*) AS count FROM channel_statement_rows WHERE batch_id=? GROUP BY state',batchId);
      catalog.audit(actor,'finance.statement_imported',batchId,{channel,fileName,rowCount:rows.length,
        periodStart:start,periodEnd:end,fileHash:hashValue,summary:Object.fromEntries(summary.map(row=>[row.state,row.count]))});
    });
    return batch(batchId,1);
  }

  function refreshRows(batchId) {
    const batchRow=db.get('SELECT * FROM channel_statement_batches WHERE id=?',batchId);
    requireThat(batchRow,404,'找不到该账单批次。');
    // Older versions could close an unverified refund with a note alone. Recheck
    // those rows as well as pending refunds, including earlier files on this channel.
    const pendingRefund=`s.transaction_type='refund' AND s.linked_adjustment_id IS NULL AND s.is_duplicate=0`;
    const rows=db.all(`SELECT s.* FROM channel_statement_rows s WHERE s.batch_id=?
      AND ((s.transaction_type IN ('payment','refund') AND s.state<>'resolved') OR (${pendingRefund}))
      UNION ALL
      SELECT s.* FROM channel_statement_rows s JOIN channel_statement_batches b ON b.id=s.batch_id
      WHERE b.channel=? AND s.batch_id<>? AND ${pendingRefund}
        AND s.related_provider_ref IN (SELECT provider_ref FROM channel_statement_rows
          WHERE batch_id=? AND transaction_type='payment' AND is_duplicate=0)
      ORDER BY transaction_type,id`,batchId,batchRow.channel,batchId,batchId);
    const changedBatches=new Set();
    // Refresh original payments first, then reserve partial refunds in import order.
    for (const row of rows) {
      const classification=classifyStoredRow(batchRow.channel,row);
      const isDuplicate=Number(classification.state==='duplicate_statement');
      const fundingId=classification.fundingAdjustmentId ?? null;
      if (classification.state!==row.state || classification.rechargeId!==row.recharge_id ||
        fundingId!==row.funding_adjustment_id || isDuplicate!==row.is_duplicate) {
        db.run('UPDATE channel_statement_rows SET state=?,recharge_id=?,funding_adjustment_id=?,is_duplicate=? WHERE id=?',
          classification.state,classification.rechargeId,fundingId,isDuplicate,row.id);
        if (row.batch_id!==batchId) changedBatches.add(row.batch_id);
      }
    }
    for (const id of changedBatches) reopenIfNeeded(db.get('SELECT * FROM channel_statement_batches WHERE id=?',id));
    const receipts=db.all(`SELECT p.provider_ref AS providerRef,p.amount_cents AS amountCents,
      COALESCE(p.paid_at,p.recorded_at) AS occurredAt,p.recharge_id AS rechargeNumber,NULL AS fundingAdjustmentId
      FROM payment_receipts p JOIN recharges r ON r.id=p.recharge_id
      WHERE p.channel=? AND COALESCE(p.paid_at,p.recorded_at) BETWEEN ? AND ?
      UNION ALL
      SELECT w.provider_ref AS providerRef,w.delta_cents AS amountCents,w.created_at AS occurredAt,
        '' AS rechargeNumber,w.id AS fundingAdjustmentId FROM wallet_adjustments w
      WHERE w.operation='add' AND w.source_channel=? AND w.provider_ref IS NOT NULL
        AND w.created_at BETWEEN ? AND ?`,
      batchRow.channel,batchRow.period_start,batchRow.period_end,batchRow.channel,batchRow.period_start,batchRow.period_end);
    let lineNumber=db.get(`SELECT COALESCE(min(line_number),0) AS minimum FROM channel_statement_rows
      WHERE batch_id=? AND transaction_type='system_missing'`,batchId).minimum;
    let newGapCount=0;
    for (const receipt of receipts) {
      const listed=db.get(`SELECT id FROM channel_statement_rows WHERE batch_id=? AND transaction_type='payment'
        AND provider_ref=? LIMIT 1`,batchId,receipt.providerRef);
      const alreadyFlagged=db.get(`SELECT id FROM channel_statement_rows WHERE batch_id=? AND transaction_type='system_missing'
        AND provider_ref=? LIMIT 1`,batchId,receipt.providerRef);
      if (listed || alreadyFlagged) continue;
      if (receipt.fundingAdjustmentId&&db.get(`SELECT id FROM channel_statement_rows
        WHERE funding_adjustment_id=? AND state IN ('matched','resolved') LIMIT 1`,receipt.fundingAdjustmentId)) continue;
      if (!receipt.fundingAdjustmentId&&db.get(`SELECT s.id FROM channel_statement_rows s
        JOIN channel_statement_batches b ON b.id=s.batch_id WHERE b.channel=? AND s.transaction_type='payment'
        AND s.provider_ref=? AND s.state IN ('matched','resolved') LIMIT 1`,batchRow.channel,receipt.providerRef)) continue;
      lineNumber--;
      newGapCount++;
      db.run(`INSERT INTO channel_statement_rows(batch_id,line_number,transaction_type,provider_ref,recharge_number,
        amount_cents,settlement_cents,occurred_at,funding_adjustment_id,state,recharge_id)
        VALUES(?,?,'system_missing',?,?,?,?,?,?, 'missing_from_statement',?)`,
        batchId,lineNumber,receipt.providerRef,receipt.rechargeNumber,receipt.amountCents,0,receipt.occurredAt,
        receipt.fundingAdjustmentId,receipt.rechargeNumber||null);
    }
    // A split statement may supply the original payment in a later file.
    // Only the same source and amount can clear this synthetic discrepancy.
    const gaps=db.all(`SELECT id,provider_ref,amount_cents,funding_adjustment_id,recharge_id,state
      FROM channel_statement_rows WHERE batch_id=? AND transaction_type='system_missing'
        AND state<>'resolved'`,batchId);
    for (const gap of gaps) {
      const payment=verifiedPayment(batchRow.channel,gap.provider_ref);
      const matches=payment && payment.amountCents===gap.amount_cents && payment.rechargeId===gap.recharge_id &&
        (payment.fundingAdjustmentId ?? null)===gap.funding_adjustment_id;
      const state=matches?'matched':'missing_from_statement';
      if (gap.state!==state) db.run('UPDATE channel_statement_rows SET state=? WHERE id=?',state,gap.id);
    }
    reopenIfNeeded(batchRow,newGapCount);
  }

  function reopenIfNeeded(batchRow,newGapCount=0) {
    const batchId=batchRow.id;
    if (batchRow.state==='closed' && db.get(`SELECT 1 FROM channel_statement_rows
        WHERE batch_id=? AND state NOT IN ('matched','resolved') LIMIT 1`,batchId)) {
      db.run("UPDATE channel_statement_batches SET state='open',closed_by=NULL,closed_at=NULL WHERE id=?",batchId);
      catalog.audit(null,'finance.statement_reopened',batchId,{
        reason:newGapCount?'new_channel_record':'match_changed',newRows:newGapCount,
        previousClosedBy:batchRow.closed_by,previousClosedAt:batchRow.closed_at
      });
    }
  }

  function batch(batchId,pageNumber=1) {
    return db.transaction(()=>{
      refreshRows(batchId);
      const meta=db.get(`SELECT b.*,u.username AS importer FROM channel_statement_batches b
        JOIN users u ON u.id=b.imported_by WHERE b.id=?`,batchId);
      const counts=db.all('SELECT state,count(*) AS count FROM channel_statement_rows WHERE batch_id=? GROUP BY state',batchId);
      const total=db.get('SELECT count(*) AS count FROM channel_statement_rows WHERE batch_id=?',batchId).count;
      const totals=db.get(`SELECT
        COALESCE(sum(CASE WHEN transaction_type='payment' AND is_duplicate=0 THEN amount_cents ELSE 0 END),0) AS paymentsCents,
        COALESCE(sum(CASE WHEN transaction_type='refund' AND is_duplicate=0 THEN amount_cents ELSE 0 END),0) AS refundsCents,
        COALESCE(sum(CASE WHEN transaction_type IN ('payment','refund') AND is_duplicate=0 THEN settlement_cents ELSE 0 END),0) AS settlementCents
        FROM channel_statement_rows WHERE batch_id=?`,batchId);
      const pages=Math.max(1,Math.ceil(total/pageSize));
      const page=Math.max(1,Math.min(pages,Number.isInteger(pageNumber)?pageNumber:1));
      const rows=db.all(`SELECT s.id,s.line_number AS lineNumber,s.transaction_type AS type,s.provider_ref AS providerRef,
        s.recharge_number AS rechargeNumber,s.amount_cents AS amountCents,s.settlement_cents AS settlementCents,
        s.occurred_at AS occurredAt,s.related_provider_ref AS relatedProviderRef,s.state,
        s.is_duplicate AS isDuplicate,s.resolution_note AS resolutionNote,
        s.resolved_at AS resolvedAt,CASE WHEN s.transaction_type='refund' THEN s.linked_adjustment_id
          ELSE COALESCE(s.linked_adjustment_id,s.funding_adjustment_id) END AS linkedAdjustmentId,
        resolved.username AS resolvedBy,
        s.funding_adjustment_id AS fundingAdjustmentId,
        COALESCE(u.username,adjusted_user.username,source_user.username) AS buyer,
        COALESCE(u.id,adjusted_user.id,source_user.id) AS buyerId,
        COALESCE(r.amount_cents,abs(adjustment.delta_cents),abs(source_adjustment.delta_cents)) AS expectedCents
        FROM channel_statement_rows s LEFT JOIN recharges r ON r.id=s.recharge_id
        LEFT JOIN users u ON u.id=r.user_id LEFT JOIN wallet_adjustments adjustment ON adjustment.id=s.linked_adjustment_id
        LEFT JOIN users adjusted_user ON adjusted_user.id=adjustment.user_id
        LEFT JOIN wallet_adjustments source_adjustment ON source_adjustment.id=s.funding_adjustment_id
        LEFT JOIN users source_user ON source_user.id=source_adjustment.user_id
        LEFT JOIN users resolved ON resolved.id=s.resolved_by WHERE s.batch_id=?
        ORDER BY s.line_number,s.id LIMIT ? OFFSET ?`,batchId,pageSize,(page-1)*pageSize);
      const summary=Object.fromEntries(counts.map(row=>[row.state,row.count]));
      const openCount=Object.entries(summary).filter(([state])=>!['matched','resolved'].includes(state)).reduce((sum,[,count])=>sum+count,0);
      return {...meta,summary,totals,totalRows:total,page,pages,rows,canClose:openCount===0};
    });
  }

  function statements() {
    return db.transaction(()=>{
      const recent='SELECT id FROM channel_statement_batches ORDER BY imported_at DESC,id DESC LIMIT 100';
      const batches=db.all(`SELECT id FROM channel_statement_batches
        WHERE state='open' OR id IN (${recent}) OR id IN (
          SELECT batch_id FROM channel_statement_rows WHERE transaction_type='refund'
            AND linked_adjustment_id IS NULL AND is_duplicate=0 AND state='resolved')`);
      batches.forEach(row=>refreshRows(row.id));
      return db.all(`SELECT b.id,b.channel,b.file_name AS fileName,b.period_start AS periodStart,b.period_end AS periodEnd,
        b.imported_at AS importedAt,b.row_count AS rowCount,b.state,b.imported_by AS importedBy,
        b.closed_at AS closedAt,closer.username AS closedBy,
        (SELECT count(*) FROM channel_statement_rows r WHERE r.batch_id=b.id AND r.state NOT IN ('matched','resolved')) AS openCount
        FROM channel_statement_batches b LEFT JOIN users closer ON closer.id=b.closed_by
        WHERE b.state='open' OR b.id IN (${recent}) ORDER BY b.imported_at DESC,b.id DESC`);
    });
  }

  function creditStatementRow(actor,rowId) {
    const record=db.get(`SELECT s.*,b.channel,b.state AS batch_state FROM channel_statement_rows s
      JOIN channel_statement_batches b ON b.id=s.batch_id WHERE s.id=?`,rules.integer(rowId,1,Number.MAX_SAFE_INTEGER,'账单行号'));
    requireThat(record,404,'找不到账单记录。');
    requireThat(record.batch_state==='open',409,'该账单批次已关闭。');
    requireThat(record.transaction_type==='payment' && record.state==='awaiting_credit' &&
      classifyStoredRow(record.channel,record).state==='awaiting_credit',409,
      '此账单行不满足自动补记入账条件。');
    const result=payments.receivePayment({channel:record.channel,number:record.recharge_number,
      providerRef:record.provider_ref,amountCents:record.amount_cents,paidAt:record.occurred_at,source:'statement_import'});
    db.transaction(()=>{
      const settled=result.outcome==='credited'?'matched':'receipt_review';
      db.run('UPDATE channel_statement_rows SET state=?,recharge_id=?,resolved_by=?,resolved_at=? WHERE id=? AND state=?',
        settled,record.recharge_id,actor.id,now(),record.id,'awaiting_credit');
      catalog.audit(actor,'finance.statement_credit',record.batch_id+'/'+record.line_number,{statementRowId:record.id,
        rechargeNumber:record.recharge_number,providerRef:record.provider_ref,amountCents:record.amount_cents,outcome:result.outcome});
    });
    return {state:result.outcome==='credited'?'matched':'receipt_review',number:record.recharge_number};
  }

  function reviewableRow(rowId) {
    const record=db.get(`SELECT s.*,b.channel,b.state AS batch_state FROM channel_statement_rows s
      JOIN channel_statement_batches b ON b.id=s.batch_id WHERE s.id=?`,rules.integer(rowId,1,Number.MAX_SAFE_INTEGER,'账单行号'));
    requireThat(record,404,'找不到该账单记录。');
    requireThat(record.batch_state==='open',409,'该账单批次已关闭。');
    requireThat(!['matched','awaiting_credit','resolved'].includes(record.state),409,'请先补记到账或刷新该账单行。');
    if (record.transaction_type!=='system_missing') {
      const current=classifyStoredRow(record.channel,record);
      requireThat(current.state===record.state && current.rechargeId===record.recharge_id &&
        (current.fundingAdjustmentId ?? null)===record.funding_adjustment_id,
        409,'账单行的核对状态已变更，请刷新后重新核实。');
    }
    requireThat(record.transaction_type!=='refund' || ['refund_review','duplicate_statement'].includes(record.state),
      409,'请先核对原收款、渠道交易号和可退金额。退款尚未核实，不能仅凭说明结账。','refund_unverified');
    return record;
  }

  // A debit may precede the channel refund. It must follow the original credit,
  // belong to that customer and have no other refund attached.
  function eligibleDebits(record) {
    requireThat(record.transaction_type==='refund' && record.state==='refund_review',409,'当前账单行无需关联扣款。');
    const source=record.recharge_id?
      db.get(`SELECT user_id,created_at FROM wallet_entries WHERE kind='credit' AND ref=?`,record.recharge_id):
      db.get(`SELECT user_id,created_at,rowid AS sequence FROM wallet_adjustments
        WHERE id=? AND operation='add' AND source_channel=?`,record.funding_adjustment_id,record.channel);
    requireThat(source,409,'缺少原收款的入账记录，请重新核实。');
    return {
      sql:` FROM wallet_adjustments a WHERE a.user_id=? AND a.operation='subtract'
        AND a.delta_cents=? AND a.created_at>=? AND a.rowid>?
        AND NOT EXISTS (SELECT 1 FROM channel_statement_rows s WHERE s.linked_adjustment_id=a.id)`,
      params:[source.user_id,-record.amount_cents,source.created_at,source.sequence ?? 0]
    };
  }

  function refundDebits(rowId,pageNumber=1) {
    return db.transaction(()=>{
      const {sql,params}=eligibleDebits(reviewableRow(rowId));
      const count=db.get('SELECT count(*) AS n'+sql,...params).n;
      const pages=Math.max(1,Math.ceil(count/pageSize));
      const page=Math.min(pages,rules.integer(pageNumber,1,Number.MAX_SAFE_INTEGER,'页码'));
      const rows=db.all('SELECT a.id,a.created_at AS date,a.note'+sql+
        ' ORDER BY a.created_at DESC,a.id DESC LIMIT ? OFFSET ?',...params,pageSize,(page-1)*pageSize);
      return {rows,page,pages};
    });
  }

  function resolveStatementRow(actor,rowId,input) {
    const note=rules.text(input.note,'核对记录',500);
    return db.transaction(()=>{
      const record=reviewableRow(rowId);
      const requiresDebit=record.transaction_type==='refund' && record.state==='refund_review';
      requireThat(requiresDebit || input.adjustmentId==null,409,'仅已核实原交易的退款可以关联扣款。');
      let adjustmentId=null;
      if (requiresDebit) {
        adjustmentId=rules.text(input.adjustmentId,'余额调整编号',100);
        const {sql,params}=eligibleDebits(record);
        requireThat(db.get('SELECT a.id'+sql+' AND a.id=?',...params,adjustmentId),409,
          '请关联本客户在原收款入账后的等额扣款。该扣款不能已用于其他退款。','refund_debit_invalid');
      }
      db.run(`UPDATE channel_statement_rows SET state='resolved',resolution_note=?,resolved_by=?,resolved_at=?,linked_adjustment_id=?
        WHERE id=?`,note,actor.id,now(),adjustmentId,record.id);
      catalog.audit(actor,'finance.statement_row_resolved',record.batch_id+'/'+record.line_number,{statementRowId:record.id,
        type:record.transaction_type,stateBefore:record.state,resolutionNote:note,linkedAdjustmentId:adjustmentId,
        providerRef:record.provider_ref,relatedProviderRef:record.related_provider_ref,amountCents:record.amount_cents});
      return {id:record.id,state:'resolved'};
    });
  }

  function closeBatch(actor,batchId) {
    const result=db.transaction(()=>{
      refreshRows(batchId);
      const record=db.get('SELECT state FROM channel_statement_batches WHERE id=?',batchId);
      requireThat(record,404,'找不到该账单批次。');
      requireThat(record.state==='open',409,'该账单批次已经关闭。');
      const open=db.get("SELECT count(*) AS count FROM channel_statement_rows WHERE batch_id=? AND state NOT IN ('matched','resolved')",batchId);
      if (open.count!==0) return {blocked:true};
      db.run("UPDATE channel_statement_batches SET state='closed',closed_by=?,closed_at=? WHERE id=?",
        actor.id,now(),batchId);
      const totals=db.get(`SELECT COALESCE(sum(CASE WHEN transaction_type='payment' AND is_duplicate=0 THEN amount_cents ELSE 0 END),0) AS paymentsCents,
        COALESCE(sum(CASE WHEN transaction_type='refund' AND is_duplicate=0 THEN amount_cents ELSE 0 END),0) AS refundsCents,
        COALESCE(sum(CASE WHEN transaction_type IN ('payment','refund') AND is_duplicate=0 THEN settlement_cents ELSE 0 END),0) AS settlementCents
        FROM channel_statement_rows WHERE batch_id=?`,batchId);
      catalog.audit(actor,'finance.statement_closed',batchId,{batchId,closedAt:now(),totals});
      return {id:batchId,state:'closed'};
    });
    requireThat(!result.blocked,409,'仍有未完成核对的账单行。');
    return result;
  }

  return {buyers,adjustmentHistory,adjustBalance,auditLog,importStatement,statements,batch,creditStatementRow,refundDebits,resolveStatementRow,closeBatch};
}

module.exports={finance};
