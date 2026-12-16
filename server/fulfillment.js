'use strict';
const {encode,decode,now,requireThat}=require('./database');
const {FoldDeliveryFormat}=require('../delivery-format');
const maxAttempts=5;
// Only queue retries which the local worker can actually run.
const localJob=`json_extract(reserved,'$.provider') IS NULL
  AND NOT EXISTS (SELECT 1 FROM pickup_codes c WHERE c.order_id=delivery_jobs.order_id)`;

function fulfillment(db,catalog) {
  const candidate=()=>db.get(`SELECT * FROM delivery_jobs WHERE state='queued' AND run_after<=?
    AND ${localJob} ORDER BY run_after,order_id LIMIT 1`,now());
  function runOne({render=FoldDeliveryFormat.formattedRows}={}) {
    if (!candidate()) return null;
    return db.transaction(()=>{
      const job=candidate();
      if (!job) return null;
      let payload;
      try {
        const spec=decode(job.reserved);
        const snapshot=decode(db.get('SELECT snapshot FROM orders WHERE id=?',job.order_id).snapshot);
        const rows=render(spec,snapshot.quantity);
        requireThat(rows.length===snapshot.quantity && rows.every(r=>r.length===spec.columns.length),500,'交付数量与订单不符。');
        payload={title:spec.title,note:spec.note,columns:spec.columns,rows};
      } catch {
        const attempt=job.attempts+1;
        const state=attempt>=maxAttempts?'failed':'queued';
        db.run('UPDATE delivery_jobs SET attempts=?,state=?,run_after=?,last_error=? WHERE order_id=?',
          attempt,state,now()+Math.min(60000,500*2**attempt),'交付内容暂未生成。',job.order_id);
        if (state==='failed') catalog.audit(null,'delivery.failed',job.order_id,{attempt,reason:'render_failed'});
        return {number:job.order_id,state};
      }
      db.run("UPDATE stock SET state='issued' WHERE order_id=? AND state='reserved'",job.order_id);
      db.run("UPDATE delivery_jobs SET state='delivered',completed_at=?,attempts=attempts+1,result=?,last_error=NULL WHERE order_id=?",
        now(),encode(payload),job.order_id);
      return {number:job.order_id,state:'delivered'};
    });
  }
  function retry(actor,number) {
    return db.transaction(()=>{
      const updated=db.run(`UPDATE delivery_jobs SET state='queued',run_after=?,attempts=0,last_error=NULL
        WHERE order_id=? AND state='failed' AND ${localJob}`,now(),number);
      requireThat(updated.changes===1,409,'仅可重试失败的本地交付任务。上游订单请到「商家工作台 → 上游提货」核对。');
      catalog.audit(actor,'delivery.retry',number,{previousState:'failed',attemptsReset:true});
      return {number};
    });
  }
  return {runOne,retry};
}
module.exports={fulfillment};
