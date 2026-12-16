'use strict';
const {decode,encode,requireThat}=require('./database');
const {isObject,text}=require('./rules');
const {settingsSecret}=require('./settings-secret');

const option='supplier_purchase_settings';
const defaults={revision:0,override:null,retryOverride:null,sealedKey:null};

function purchaseSettings(db,{filename,available,purchaseMode,apiKey,retrySafe}) {
  const environmentKey=typeof apiKey==='string'?apiKey.trim():'';
  const {seal,open}=settingsSecret({filename,suffix:'.purchase-key',context:option,
    errorMessage:'无法读取采购密钥的加密文件，请检查持久化卷及其权限。',errorCode:'purchase_key_storage'});
  let lastData,configuration;

  function savedData() {
    return db.get('SELECT data FROM store_options WHERE key=?',option)?.data;
  }

  function current() {
    const data=available?savedData():undefined;
    if (configuration && lastData===data) return configuration;
    const {revision,override,retryOverride,sealedKey}=data?decode(data):defaults;
    let key=environmentKey,keySource=key?'environment':'none';
    if (sealedKey) {
      try {key=open(sealedKey);keySource='saved';}
      catch {key='';keySource='unavailable';}
    }
    lastData=data;
    configuration={revision,override,retryOverride,mode:override ?? purchaseMode,
      retrySafe:retryOverride ?? retrySafe,apiKey:key,keySource};
    return configuration;
  }

  function safeSettings(config) {
    const {mode,override,retrySafe,retryOverride,keySource}=config;
    return {mode,override,retrySafe,retryOverride,keySource};
  }

  function display(upstream) {
    const config=current();
    return {available,revision:config.revision,...safeSettings(config),pickupKeyReady:upstream.pickupKeyReady(),
      ready:upstream.ready(),health:upstream.health.report()};
  }

  function save(actor,input,audit,activate) {
    requireThat(available,409,'上游采购设置仅在普通营业模式可用。','purchase_settings_unavailable');
    requireThat(isObject(input) && [null,'off','live'].includes(input.mode) &&
      (input.retrySafe===null || typeof input.retrySafe==='boolean') &&
      (input.clearApiKey===undefined || input.clearApiKey===true) &&
      !(input.clearApiKey && input.apiKey!==undefined),400,'请核对上游采购设置。');
    const replacement=input.apiKey===undefined?null:text(input.apiKey,'采购密钥',512);
    return db.transaction(()=>{
      const prior=current();
      requireThat(input.revision===prior.revision,409,'设置已被更新，请刷新后重新保存。','purchase_settings_changed');
      const mode=input.mode ?? purchaseMode;
      const key=replacement ?? (input.clearApiKey?environmentKey:prior.apiKey);
      const retry=input.retrySafe ?? retrySafe;
      requireThat(mode!=='live' || key,400,'启用正式采购前，请配置有效的采购密钥。','purchase_key_missing');
      if (mode!==prior.mode || key!==prior.apiKey || retry!==prior.retrySafe) {
        requireThat(!db.get("SELECT 1 FROM upstream_purchase_jobs WHERE state='processing' LIMIT 1"),409,
          '有采购任务正在处理，请等任务结束后再更新采购设置。','purchase_settings_busy');
      }
      const data=savedData();
      const sealedKey=replacement?seal(replacement):input.clearApiKey?null:data?decode(data).sealedKey:null;
      const next={revision:prior.revision+1,override:input.mode,retryOverride:input.retrySafe,sealedKey};
      db.run('INSERT INTO store_options(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data',option,encode(next));
      audit(actor,'store.purchase_settings',option,{
        before:safeSettings(prior),after:safeSettings(current()),credentialChanged:!!replacement || !!input.clearApiKey
      });
      activate();
    });
  }

  return {current,display,save};
}

module.exports={purchaseSettings};
