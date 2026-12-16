'use strict';
const {decode,encode,requireThat}=require('./database');
const {isObject,text}=require('./rules');
const {settingsSecret}=require('./settings-secret');

const option='supplier_purchase_settings';
const defaultIdempotencyPrefix='fold';
const defaults={revision:0,override:null,retryOverride:null,sealedKey:null,idempotencyPrefix:null};

function masked(value) {
  if (!value) return null;
  const characters=Array.from(value);
  if (characters.length<=2) return '••••';
  const visible=characters.length>=9?4:1;
  return characters.slice(0,visible).join('')+'••••'+characters.slice(-visible).join('');
}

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
    const {revision,override,retryOverride,sealedKey,idempotencyPrefix}=data?decode(data):defaults;
    let key=environmentKey,keySource=key?'environment':'none';
    if (sealedKey) {
      try {key=open(sealedKey);keySource='saved';}
      catch {key='';keySource='unavailable';}
    }
    lastData=data;
    configuration={revision,override,retryOverride,mode:override ?? purchaseMode,
      retrySafe:retryOverride ?? retrySafe,apiKey:key,keySource,
      idempotencyPrefix:idempotencyPrefix ?? defaultIdempotencyPrefix,
      idempotencyPrefixConfigured:idempotencyPrefix!=null};
    return configuration;
  }

  function safeSettings(config) {
    const {mode,override,retrySafe,retryOverride,keySource,idempotencyPrefixConfigured}=config;
    return {mode,override,retrySafe,retryOverride,keySource,idempotencyPrefixConfigured};
  }

  function display(upstream) {
    const config=current();
    return {available,revision:config.revision,...safeSettings(config),keyPreview:masked(config.apiKey),
      idempotencyKeyPreview:masked(config.idempotencyPrefix),pickupKeyReady:upstream.pickupKeyReady(),
      ready:upstream.ready(),health:upstream.health.report()};
  }

  function save(actor,input,audit,activate) {
    requireThat(available,409,'上游采购设置仅在普通营业模式可用。','purchase_settings_unavailable');
    requireThat(isObject(input) && [null,'off','live'].includes(input.mode) &&
      (input.retrySafe===null || typeof input.retrySafe==='boolean') &&
      (input.clearApiKey===undefined || input.clearApiKey===true) &&
      !(input.clearApiKey && input.apiKey!==undefined) &&
      (input.resetIdempotencyPrefix===undefined || input.resetIdempotencyPrefix===true) &&
      !(input.resetIdempotencyPrefix && input.idempotencyPrefix!==undefined),400,'请核对上游采购设置。');
    if (input.idempotencyPrefix!==undefined) requireThat(typeof input.idempotencyPrefix==='string' &&
      /^[A-Za-z0-9_-]{1,24}$/.test(input.idempotencyPrefix),400,
      '幂等键前缀须为 1 至 24 位英文字母、数字、下划线或连字符。','purchase_idempotency_prefix_invalid');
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
      const before=data?decode(data):defaults;
      const sealedKey=replacement?seal(replacement):input.clearApiKey?null:before.sealedKey;
      const idempotencyPrefix=input.resetIdempotencyPrefix?null:input.idempotencyPrefix ?? before.idempotencyPrefix ?? null;
      const next={revision:prior.revision+1,override:input.mode,retryOverride:input.retrySafe,sealedKey,idempotencyPrefix};
      db.run('INSERT INTO store_options(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data',option,encode(next));
      audit(actor,'store.purchase_settings',option,{
        before:safeSettings(prior),after:safeSettings(current()),credentialChanged:!!replacement || !!input.clearApiKey,
        idempotencyPrefixChanged:idempotencyPrefix!==(before.idempotencyPrefix ?? null)
      });
      activate();
    });
  }

  return {current,display,save};
}

module.exports={purchaseSettings};
