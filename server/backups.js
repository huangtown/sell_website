'use strict';
const path=require('node:path');
const fs=require('node:fs');
const {DatabaseSync}=require('node:sqlite');
const {Worker,workerData,parentPort}=require('node:worker_threads');
const {hash,id,requireThat}=require('./database');

function privateDirectory(directory) {
  requireThat(typeof directory==='string' && path.isAbsolute(directory),400,'备份目录必须是绝对路径。');
  const relative=path.relative(path.resolve(__dirname,'..'),directory);
  requireThat(relative.startsWith('..'+path.sep) || relative==='..' || path.isAbsolute(relative),
    400,'请将备份保存在网站目录以外。');
}

function verifySnapshot(db,mode) {
  const get=sql=>db.prepare(sql).get();
  requireThat(get('PRAGMA integrity_check')?.integrity_check==='ok' && !get('PRAGMA foreign_key_check'),
    409,'备份数据库完整性检查失败。');
  requireThat(JSON.parse(get("SELECT data FROM store_options WHERE key='database_mode'")?.data ?? 'null')===mode,
    409,'备份的运行模式与目标环境不一致。');
  const mismatch=get(`SELECT 1 FROM users u WHERE role='buyer' AND balance_cents <>
    COALESCE((SELECT sum(CASE WHEN kind='credit' THEN amount_cents ELSE -amount_cents END)
      FROM wallet_entries WHERE user_id=u.id),0) +
    COALESCE((SELECT sum(delta_cents) FROM wallet_adjustments WHERE user_id=u.id),0) LIMIT 1`);
  requireThat(!mismatch,409,'备份中有账户余额与流水不一致。');
  return get(`SELECT (SELECT count(*) FROM orders) AS orders,
    (SELECT count(*) FROM users WHERE role='buyer') AS buyers,
    (SELECT count(*) FROM audit_log) AS logs`);
}

function verifyBackup(filename,mode) {
  requireThat(filename && path.isAbsolute(filename) && fs.existsSync(filename),400,'请指定现有备份文件的绝对路径。');
  const db=new DatabaseSync(filename,{readOnly:true});
  try {return verifySnapshot(db,mode);}
  finally {db.close();}
}

function saveBackup(db,target,mode) {
  const folder=path.dirname(target);
  privateDirectory(folder);
  privateDirectory(fs.realpathSync(folder));
  // Reserve a new private file. Never overwrite an existing backup.
  fs.closeSync(fs.openSync(target,'wx',0o600));
  db.backup(target);
  return verifyBackup(target,mode);
}

// The backup command must work before migrations and never create or upgrade its source.
function snapshotFile(filename,target,mode) {
  requireThat(typeof filename==='string' && fs.existsSync(filename),400,'找不到待备份的数据库。');
  const source=new DatabaseSync(filename,{readOnly:true});
  try {
    source.exec('PRAGMA busy_timeout=5000');
    const row=source.prepare("SELECT data FROM store_options WHERE key='database_mode'").get();
    requireThat(row && JSON.parse(row.data)===mode,409,'备份源与当前运行模式不一致。');
    return saveBackup({backup:file=>source.prepare('VACUUM INTO ?').run(file)},target,mode);
  } finally {source.close();}
}

function day(date) {
  return new Date(date+8*3600000).toISOString().slice(0,10);
}

function dailyBackup({filename,mode,directory}) {
  privateDirectory(directory);
  fs.mkdirSync(directory,{recursive:true,mode:0o700});
  privateDirectory(fs.realpathSync(directory));
  const prefix='fold-'+mode+'-'+hash(path.resolve(filename)).slice(0,12)+'-'+day(Date.now())+'-';
  for (const file of fs.readdirSync(directory)) {
    if (!file.startsWith(prefix) || !file.endsWith('.sqlite')) continue;
    const target=path.join(directory,file);
    if (!fs.lstatSync(target).isFile()) continue;
    try {
      verifyBackup(target,mode);
      return {state:'verified',at:fs.statSync(target).mtimeMs};
    } catch { /* Keep partial files for diagnosis and try a fresh snapshot. */ }
  }
  snapshotFile(filename,path.join(directory,prefix+id()+'.sqlite'),mode);
  return {state:'verified',at:Date.now()};
}

// SQLite verification can take time. Keep it off the delivery loop.
function scheduleBackups(config,notify) {
  if (!config.directory) return ()=>{};
  let timer,stopped=false;
  function start() {
    let result=null;
    const child=new Worker(__filename,{workerData:config});
    child.once('message',message=>{result=message;});
    child.once('error',()=>{result=null;});
    child.once('exit',code=>{
      if (stopped) return;
      const success=code===0 && result?.state==='verified';
      notify(success?result:{state:'failed',at:Date.now()});
      if (stopped) return;
      const nextMidnight=Date.parse(day(Date.now())+'T00:00:00+08:00')+86400000;
      timer=setTimeout(start,success?Math.max(1000,nextMidnight-Date.now()):3600000);
    });
  }
  notify({state:'checking'});
  start();
  return ()=>{stopped=true;clearTimeout(timer);};
}

if (require.main===module && parentPort) parentPort.postMessage(dailyBackup(workerData));
module.exports={verifyBackup,verifySnapshot,saveBackup,snapshotFile,scheduleBackups,dailyBackup,privateDirectory};
