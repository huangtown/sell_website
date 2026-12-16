'use strict';
const {DatabaseSync} = require('node:sqlite');
const {readFileSync,mkdirSync} = require('node:fs');
const path = require('node:path');
const {randomBytes,createHash} = require('node:crypto');
const {migrateStockIdentity}=require('./stock-identity');
const {recoverRetiredSkus}=require('./catalog-history');
const {indexPastDeliveries}=require('./upstream-identity');

const defaultPath = path.resolve(__dirname,'../../product_site-private/online/store.sqlite');
const sandboxPath = path.join(path.dirname(defaultPath),'sandbox','store.sqlite');
const alipaySandboxPath = path.join(path.dirname(defaultPath),'alipay-sandbox','store.sqlite');
const encode = JSON.stringify;
const decode = JSON.parse;
const now = Date.now;
const id = (prefix='') => prefix+randomBytes(16).toString('hex').toUpperCase();
const hash = input => createHash('sha256').update(input).digest('hex');

class ShopError extends Error {
  constructor(status,message,code) {
    super(message);
    this.status=status;
    this.code=code;
  }
}
function requireThat(ok,status,message,code) {
  if (!ok) throw new ShopError(status,message,code);
}

function openStore(filename=process.env.FOLD_DB || defaultPath) {
  if (filename!==':memory:') mkdirSync(path.dirname(path.resolve(filename)),{recursive:true});
  const db=new DatabaseSync(filename);
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
  // Persistent rollback journal keeps the database on the local disk shared by the API and worker.
  db.exec('PRAGMA journal_mode=PERSIST; PRAGMA synchronous=FULL;');
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result=work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const connection={
    run:(sql,...params)=>db.prepare(sql).run(...params),
    get:(sql,...params)=>db.prepare(sql).get(...params),
    all:(sql,...params)=>db.prepare(sql).all(...params),
    transaction,
    close:()=>db.close(),
    backup:target=>db.prepare('VACUUM INTO ?').run(target)
  };
  transaction(()=>{
    let version=db.prepare('PRAGMA user_version').get().user_version;
    if (version===0) {
      db.exec(readFileSync(path.join(__dirname,'schema.sql'),'utf8'));
      version=1;
    }
    if (version===1) {
      db.exec(readFileSync(path.join(__dirname,'002-alipay.sql'),'utf8'));
      version=2;
    }
    if (version===2) {
      db.exec(readFileSync(path.join(__dirname,'003-account-lifecycle.sql'),'utf8'));
      version=3;
    }
    if (version===3) {
      db.exec(readFileSync(path.join(__dirname,'004-checkout-stock.sql'),'utf8'));
      migrateStockIdentity(connection);
      version=4;
    }
    if (version===4) {
      recoverRetiredSkus(connection);
      db.exec('PRAGMA user_version=5');
      version=5;
    }
    if (version===5) {
      db.exec(readFileSync(path.join(__dirname,'006-upstream-pickup.sql'),'utf8'));
      db.exec('PRAGMA user_version=6');
      version=6;
    }
    if (version===6) {
      db.exec(readFileSync(path.join(__dirname,'007-upstream-operations.sql'),'utf8'));
      db.exec('PRAGMA user_version=7');
      version=7;
    }
    if (version===7) {
      db.exec(readFileSync(path.join(__dirname,'008-finance-operations.sql'),'utf8'));
      db.exec('PRAGMA user_version=8');
      version=8;
    }
    if (version===8) {
      db.exec(readFileSync(path.join(__dirname,'009-manual-credit-reconciliation.sql'),'utf8'));
      db.exec('PRAGMA user_version=9');
      version=9;
    }
    if (version===9) {
      db.exec(readFileSync(path.join(__dirname,'010-audit-details.sql'),'utf8'));
      db.exec('PRAGMA user_version=10');
      version=10;
    }
    if (version===10) {
      db.exec(readFileSync(path.join(__dirname,'011-order-refunds.sql'),'utf8'));
      version=11;
    }
    if (version===11) {
      db.exec(readFileSync(path.join(__dirname,'012-upstream-variants.sql'),'utf8'));
      version=12;
    }
    if (version===12) {
      db.exec(readFileSync(path.join(__dirname,'013-upstream-controls.sql'),'utf8'));
      indexPastDeliveries(connection);
      version=13;
    }
    if (version===13) {
      db.exec(readFileSync(path.join(__dirname,'014-upstream-stock.sql'),'utf8'));
      version=14;
    }
    if (version===14) {
      db.exec(readFileSync(path.join(__dirname,'015-purchase-archive.sql'),'utf8'));
      require('./purchase-archive').migrateReceipts(connection);
      version=15;
    }
    if (version===15) {
      db.exec(readFileSync(path.join(__dirname,'016-purchase-account-stock-pause.sql'),'utf8'));
      version=16;
    }
    if (version===16) {
      db.exec(readFileSync(path.join(__dirname,'017-supplier-stock.sql'),'utf8'));
      version=17;
    }
    if (version===17) {
      db.exec(readFileSync(path.join(__dirname,'018-order-codes.sql'),'utf8'));
      require('./purchase-archive').indexOrderCodes(connection);
      version=18;
    }
    if (version===18) {
      db.exec(readFileSync(path.join(__dirname,'019-purchase-notice.sql'),'utf8'));
      version=19;
    }
    if (version===19) {
      db.exec(readFileSync(path.join(__dirname,'020-pickup-revocations.sql'),'utf8'));
      version=20;
    }
    if (version===20) {
      db.exec(readFileSync(path.join(__dirname,'021-close-revoked-orders.sql'),'utf8'));
      db.exec('PRAGMA user_version=21');
      version=21;
    }
    if (version!==21) throw new Error('Unsupported database schema version '+version);
  });
  return connection;
}

function verifyMode(db,mode) {
  db.transaction(()=>{
    const row=db.get("SELECT data FROM store_options WHERE key='database_mode'");
    if (row) requireThat(decode(row.data)===mode,409,'数据库环境与启动模式不一致。');
    else db.run("INSERT INTO store_options(key,data) VALUES('database_mode',?)",encode(mode));
  });
}

function environment(args=process.argv.slice(2)) {
  const sandbox=args.includes('--sandbox'), alipay=args.includes('--alipay-sandbox');
  requireThat(!sandbox || !alipay,400,'请选择一种验收支付环境。');
  return {sandbox,alipay,mode:sandbox?'sandbox':alipay?'alipay-sandbox':'payments_off',
    filename:process.env.FOLD_DB || (sandbox?sandboxPath:alipay?alipaySandboxPath:defaultPath)};
}

module.exports={openStore,verifyMode,environment,defaultPath,sandboxPath,alipaySandboxPath,encode,decode,now,id,hash,ShopError,requireThat};
