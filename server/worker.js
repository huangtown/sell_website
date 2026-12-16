'use strict';
const {openStore,verifyMode,environment}=require('./database');
const {catalog}=require('./catalog');
const {fulfillment}=require('./fulfillment');
const {commerce}=require('./commerce');
const {loadConfigured}=require('./alipay');
const {alipayRecharges}=require('./alipay-recharges');
const {managedUpstream,configuredPurchaseMode}=require('./upstream-fulfillment');
const {purchaseSettings}=require('./purchase-settings');
const {scheduleBackups}=require('./backups');

if (require.main===module) {
  const {alipay,sandbox,filename,mode}=environment();
  const provider=alipay?loadConfigured():null;
  const db=openStore(filename);
  verifyMode(db,mode);
  const goods=catalog(db,{sandbox:sandbox||alipay});
  const service=fulfillment(db,goods);
  const purchaseConfig=purchaseSettings(db,{
    filename,available:!sandbox && !alipay,purchaseMode:configuredPurchaseMode({sandbox,alipay}),
    apiKey:process.env.FOLD_UPSTREAM_API_KEY,retrySafe:process.env.FOLD_UPSTREAM_IDEMPOTENCY_CONFIRMED==='1'
  });
  const upstream=managedUpstream(db,goods,purchaseConfig);
  const payments=provider?alipayRecharges(db,commerce(db,goods,{alipay:provider}),provider):null;
  let timer,paymentTimer,stopping=false,checking=false,working=false,closed=false;
  let preferUpstream=false;
  let backup=null;
  function heartbeat(online=true) {
    try {upstream.health.heartbeat(backup,online);}
    catch (error) {console.error(new Date().toISOString(),'worker heartbeat',error.code || error.name);}
  }
  const stopBackups=scheduleBackups({filename,mode,directory:process.env.FOLD_BACKUP_DIR},status=>{
    backup=status;
    if (status.state==='failed') console.error(new Date().toISOString(),'backup verification failed');
    heartbeat();
  });
  heartbeat();
  const pulse=setInterval(heartbeat,10000);
  function closeIfIdle() {
    if (stopping && !checking && !working && !closed) {closed=true;db.close();}
  }
  async function tick() {
    if (stopping) return;
    let delay=400;
    working=true;
    try {
      const done=preferUpstream?await upstream.runOne() || service.runOne():service.runOne() || await upstream.runOne();
      preferUpstream=!preferUpstream;
      if (done) { console.log(new Date().toISOString(),done.number,done.state); delay=20; }
    } catch (error) { console.error(new Date().toISOString(),'delivery worker',error.code || error.name); delay=2000; }
    finally {
      working=false;
      closeIfIdle();
      if (!stopping) timer=setTimeout(()=>void tick(),delay);
    }
  }
  async function paymentTick() {
    if (stopping) return;
    checking=true;
    try {await payments.runOne();}
    catch(error) { console.error(new Date().toISOString(),'alipay reconciliation',error.status ?? error.name); }
    finally {
      checking=false;
      closeIfIdle();
      if (!stopping) paymentTimer=setTimeout(paymentTick,650);
    }
  }
  function stop() {
    if (stopping) return;
    stopping=true;
    stopBackups();
    clearInterval(pulse);
    heartbeat(false);
    clearTimeout(timer);clearTimeout(paymentTimer);
    closeIfIdle();
  }
  process.on('SIGTERM',stop);
  process.on('SIGINT',stop);
  console.log('Fold delivery worker started.');
  void tick();
  if (payments) paymentTick();
}
