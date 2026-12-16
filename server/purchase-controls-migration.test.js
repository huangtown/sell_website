'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {hash}=require('./database');
const {catalog}=require('./catalog');
const {upstreamFulfillment}=require('./upstream-fulfillment');
const {returnUpstreamStock}=require('./upstream-stock');
const {indexOrderCodes,purchaseArchive}=require('./purchase-archive');

function legacy(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON');
  const load=file=>db.exec(readFileSync(join(__dirname,file),'utf8'));
  for (const name of ['schema.sql','002-alipay.sql','003-account-lifecycle.sql','004-checkout-stock.sql',
    '006-upstream-pickup.sql','007-upstream-operations.sql','008-finance-operations.sql','009-manual-credit-reconciliation.sql',
    '010-audit-details.sql','011-order-refunds.sql','012-upstream-variants.sql','013-upstream-controls.sql',
    '014-upstream-stock.sql','015-purchase-archive.sql']) load(name);
  const run=(sql,...args)=>db.prepare(sql).run(...args);
  const get=(sql,...args)=>db.prepare(sql).get(...args);
  const all=(sql,...args)=>db.prepare(sql).all(...args);
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {const result=work();db.exec('COMMIT');return result;}
    catch(error) {db.exec('ROLLBACK');throw error;}
  }
  const adapter={run,get,all,transaction};
  db.exec(`INSERT INTO users(id,username,username_key,salt,password_hash,role,created_at)
    VALUES('U','User','user','salt','hash','buyer',1);
    INSERT INTO products(id,revision,listed,position,data) VALUES('P',1,1,1,'{"variants":[]}');`);
  function order(number,product='X',state=null) {
    run("INSERT INTO orders VALUES(?,'U','P',?,'H',200,1,'{}')",number,number);
    run(`INSERT INTO pickup_codes(code_hash,order_id,upstream_product_id,quantity,idempotency_key,created_at,
      redeemed_at,stock_reserved) VALUES(?,?,?,2,?,1,?,1)`,hash(number),number,product,'KEY-'+number,state?2:null);
    run(`INSERT INTO delivery_jobs(order_id,state,run_after,reserved) VALUES(?,?,1,'{"provider":"upstream"}')`,
      number,state==='succeeded'?'delivered':'queued');
    if (state) run(`INSERT INTO upstream_purchase_jobs(order_id,state,attempts,run_after,evidence)
      VALUES(?,?,1,2,'{"purchaseReference":"demo"}')`,number,state);
  }
  const migrate=(beforeOrderCodes=()=>{},beforeRevocationClosure=()=>{})=>transaction(()=>{
    load('016-purchase-account-stock-pause.sql');
    load('017-supplier-stock.sql');
    beforeOrderCodes();
    load('018-order-codes.sql');
    indexOrderCodes(adapter);
    load('019-purchase-notice.sql');
    load('020-pickup-revocations.sql');
    beforeRevocationClosure();
    load('021-close-revoked-orders.sql');
  });
  return {adapter,order,migrate};
}

test('version 21 closes outstanding revoked orders without changing past deliveries or publishing internal notes',t=>{
  const {adapter:db,order,migrate}=legacy(t);
  order('REVOKED','X','review');
  order('DELIVERED','X','succeeded');
  order('PENDING','X','review');
  migrate(undefined,()=>{
    for (const number of ['REVOKED','DELIVERED']) {
      db.run("INSERT INTO pickup_revocations(order_id,actor_id,reason,created_at) VALUES(?,'U','internal note',100)",number);
    }
    db.run("INSERT INTO checkout_attempts(id,user_id,product_id,created_at) VALUES('REVOKED','U','P',1)");
  });
  const service=upstreamFulfillment(db,catalog(db),{purchaseMode:'off',pickupSecrets:{}});
  const closed=service.jobs('REVOKED')[0];
  assert.equal(closed.state,'revoked');
  assert.equal(closed.completedAt,100);
  assert.equal(closed.closureNote,'提货码已作废，订单已结束。');
  assert.equal(db.get("SELECT seen_at FROM checkout_attempts WHERE id='REVOKED'").seen_at,100);
  assert.equal(db.get("SELECT state FROM delivery_jobs WHERE order_id='REVOKED'").state,'failed');
  assert.equal(db.get("SELECT reason FROM pickup_revocations WHERE order_id='REVOKED'").reason,'internal note');
  assert.equal(service.jobs('DELIVERED')[0].state,'succeeded');
  assert.equal(service.jobs('PENDING')[0].state,'review');
  assert.equal(service.health.report().review,1);
  assert.equal(db.get('PRAGMA foreign_key_check'),undefined);
});

test('upgrading version 17 makes previous nested order codes searchable without rewriting receipts',t=>{
  const {adapter:db,order,migrate}=legacy(t);
  order('WAITING','X','review');
  order('DONE','X','succeeded');
  const longCode='98765432109876543210';
  const raw='{"order":{"orderCode":'+longCode+'},"payment":{"amount":15.99}}';
  const insert=(id,state,reference,body)=>db.run(`INSERT INTO upstream_purchase_archive
    (order_id,attempt,source,state,purchase_reference,response_json,response_hash,recorded_at)
    VALUES(?,1,'upstream',?,?,?,?,100)`,id,state,reference,body,hash(body));
  let history;
  migrate(()=>{
    insert('WAITING','review',null,raw);
    insert('DONE','succeeded','OLD-1','{"order":{"orderCode":"ORDER-HISTORY-01"},"orderCode":"IGNORE-THIS"}');
    history=db.all('SELECT * FROM upstream_purchase_archive ORDER BY id');
  });
  const goods=catalog(db);
  const archive=purchaseArchive(db,goods);
  const page=archive.list({q:longCode});
  assert.equal(page.total,1);
  assert.equal(page.rows[0].purchaseReference,longCode);
  const detail=archive.detail({id:'U'},page.rows[0].id);
  assert.equal(detail.jsonText,raw);
  assert.equal(detail.responseHash,hash(raw));
  assert.equal(archive.list({q:'ORDER-HISTORY-01'}).rows[0].number,'DONE');
  assert.equal(archive.list({q:'old-1'}).rows[0].purchaseReference,'ORDER-HISTORY-01');
  assert.equal(archive.list({q:'IGNORE-THIS'}).total,0);
  const service=upstreamFulfillment(db,goods,{purchaseMode:'off',apiKey:'fake',pickupSecrets:{}});
  assert.equal(service.jobs(longCode)[0].evidence.purchaseReference,longCode);
  assert.equal(service.jobs('old-1')[0].purchaseReference,'ORDER-HISTORY-01');
  assert.equal(db.get("SELECT order_id FROM upstream_delivery_keys WHERE kind='purchase' AND fingerprint=?",
    hash('ORDER-HISTORY-01')).order_id,'DONE');
  assert.equal(db.get('SELECT count(*) AS n FROM upstream_delivery_keys').n,1);
  db.transaction(()=>indexOrderCodes(db));
  assert.deepEqual(db.all('SELECT * FROM upstream_purchase_archive ORDER BY id'),history);
  assert.equal(db.get('SELECT count(*) AS n FROM upstream_order_codes').n,2);
  assert.equal(db.get('PRAGMA foreign_key_check'),undefined);
});

test('upgrade never infers a legacy account from the worker that starts first',async t=>{
  const {adapter,order,migrate}=legacy(t);
  order('WAITING','X','queued');
  order('UNUSED');
  order('DONE','X','succeeded');
  migrate();
  const service=upstreamFulfillment(adapter,catalog(adapter),{purchaseMode:'live',apiKey:'replacement-demo',
    pickupSecret:'fixtures-only-disabled-network-test-key',fetchImpl:()=>assert.fail('no supplier calls')});
  service.health.publishConfig();
  service.health.heartbeat();
  assert.equal(service.status('WAITING').state,'review');
  assert.equal(service.status('UNUSED').state,'issued');
  assert.equal(service.redeem('UNUSED').state,'review');
  assert.equal(service.redeem('UNUSED').state,'review');
  assert.equal(service.status('DONE').state,'succeeded');
  assert.equal(await service.runOne(),null);
  const job=service.jobs('WAITING')[0];
  assert.equal(job.attempts,1);
  assert.equal(job.pickupRevokedAt,null);
  assert.equal(job.evidence.purchaseReference,'demo');
  assert.equal(job.errorCode,'upstream_account_unverified');
  assert.equal(adapter.get("SELECT count(*) AS n FROM audit_log WHERE action='upstream.purchase_review'").n,2);
  assert.equal(adapter.get('SELECT count(*) AS n FROM pickup_revocations').n,0);
  assert.equal(adapter.get('PRAGMA foreign_key_check'),undefined);
});

test('upgrade uses the last manual count to recover a previous pause even after an erroneous release',t=>{
  const {adapter,order,migrate}=legacy(t);
  const seed=(id,count,entries)=>{
    adapter.run('INSERT INTO upstream_stock VALUES(?,?,3,100)',id,count);
    for (const after of entries) adapter.run(`INSERT INTO audit_log(action,subject,created_at,details)
      VALUES('upstream.stock',?,100,?)`,id,JSON.stringify({after}));
    order('paid-'+id,id);
  };
  seed('paused',0,[10,0]);
  seed('accidental',2,[10,0]);
  seed('soldout',0,[10]);
  seed('restocked',3,[0,5]);
  seed('unverified',0,[]);
  migrate();
  const count=id=>adapter.get('SELECT available,paused FROM upstream_stock WHERE upstream_product_id=?',id);
  for (const id of ['paused','accidental','unverified']) {
    assert.equal(count(id).paused,1);
    assert.equal(count(id).available,0);
    returnUpstreamStock(adapter,'paid-'+id);
    assert.equal(count(id).available,0);
  }
  assert.equal(count('soldout').paused,0);
  returnUpstreamStock(adapter,'paid-soldout');
  assert.equal(count('soldout').available,2);
  assert.equal(count('restocked').paused,0);
  assert.equal(count('restocked').available,3);
});
