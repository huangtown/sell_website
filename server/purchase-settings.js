'use strict';
const {decode,encode,requireThat}=require('./database');
const {isObject,text}=require('./rules');
const {settingsSecret}=require('./settings-secret');

const option='supplier_purchase_settings';
const defaultIdempotencyPrefix='fold';
const defaults={revision:0,override:null,retryOverride:null,sealedKey:null,idempotencyPrefix:null,sealedNextIdempotencyKey:null};
const validIdempotencyKey=value=>typeof value==='string' && value.length>0 && value.length<=128 && !/[^!-~]/.test(value);

function masked(value) {
  if (!value) return null;
  const characters=Array.from(value);
  if (characters.length<=2) return '••••';
  const visible=characters.length>=9?4:1;
  return characters.slice(0,visible).join('')+'••••'+characters.slice(-visible).join('');
}

function purchaseSettings(db,{filename,available,purchaseMode,apiKey,retrySafe}) {
  const environmentKey=typeof apiKey==='string'?apiKey.trim():'';
  const secretStorage={filename,suffix:'.purchase-key',
    errorMessage:'无法读取采购密钥的加密文件，请检查持久化卷及其权限。',errorCode:'purchase_key_storage'};
  const {seal,open}=settingsSecret({...secretStorage,context:option});
  const nextKeySecret=settingsSecret({...secretStorage,context:option+':next-idempotency-key'});
  let lastData,configuration;

  function savedData() {
    return db.get('SELECT data FROM store_options WHERE key=?',option)?.data;
  }

  function current() {
    const data=available?savedData():undefined;
    if (configuration && lastData===data) return configuration;
    const {revision,override,retryOverride,sealedKey,idempotencyPrefix,sealedNextIdempotencyKey}=data?decode(data):defaults;
    let key=environmentKey,keySource=key?'environment':'none';
    if (sealedKey) {
      try {key=open(sealedKey);keySource='saved';}
      catch {key='';keySource='unavailable';}
    }
    let nextIdempotencyKey=null,nextIdempotencyKeyState='auto';
    if (sealedNextIdempotencyKey!=null) {
      nextIdempotencyKeyState='unavailable';
      try {
        const value=nextKeySecret.open(sealedNextIdempotencyKey);
        if (validIdempotencyKey(value)) {
          nextIdempotencyKey=value;
          nextIdempotencyKeyState='saved';
        }
      } catch {}
    }
    lastData=data;
    configuration={revision,override,retryOverride,mode:override ?? purchaseMode,
      retrySafe:retryOverride ?? retrySafe,apiKey:key,keySource,
      idempotencyPrefix:idempotencyPrefix ?? defaultIdempotencyPrefix,
      idempotencyPrefixConfigured:idempotencyPrefix!=null,nextIdempotencyKey,nextIdempotencyKeyState};
    return configuration;
  }

  function safeSettings(config) {
    const {mode,override,retrySafe,retryOverride,keySource,idempotencyPrefixConfigured,nextIdempotencyKeyState}=config;
    return {mode,override,retrySafe,retryOverride,keySource,idempotencyPrefixConfigured,nextIdempotencyKeyState};
  }

  function display(upstream) {
    const config=current();
    return {available,revision:config.revision,...safeSettings(config),keyPreview:masked(config.apiKey),
      idempotencyKeyPreview:masked(config.idempotencyPrefix),nextIdempotencyKeyPreview:masked(config.nextIdempotencyKey),
      pickupKeyReady:upstream.pickupKeyReady(),
      ready:upstream.ready(),health:upstream.health.report()};
  }

  function requireUnusedIdempotencyKey(value) {
    requireThat(!db.get('SELECT 1 FROM pickup_codes WHERE idempotency_key=?',value),409,
      '这个 Idempotency-Key 已绑定到订单，请填写新的值。','purchase_idempotency_key_reused');
  }

  // Called by the transaction that records the order and pickup code. A
  // failed purchase rolls back the consumption as well as the order.
  function reserveIdempotencyKey() {
    const config=current();
    if (config.nextIdempotencyKeyState==='auto') return null;
    requireThat(config.nextIdempotencyKeyState==='saved',503,
      '暂时无法读取上游采购请求配置，请联系店主。','purchase_idempotency_key_unavailable');
    requireUnusedIdempotencyKey(config.nextIdempotencyKey);
    const next=decode(savedData());
    next.sealedNextIdempotencyKey=null;
    next.revision+=1;
    db.run('UPDATE store_options SET data=? WHERE key=?',encode(next),option);
    return config.nextIdempotencyKey;
  }

  function save(actor,input,audit,activate) {
    requireThat(available,409,'上游采购设置仅在普通营业模式可用。','purchase_settings_unavailable');
    requireThat(isObject(input) && [null,'off','live'].includes(input.mode) &&
      (input.retrySafe===null || typeof input.retrySafe==='boolean') &&
      (input.clearApiKey===undefined || input.clearApiKey===true) &&
      !(input.clearApiKey && input.apiKey!==undefined) &&
      (input.resetIdempotencyPrefix===undefined || input.resetIdempotencyPrefix===true) &&
      !(input.resetIdempotencyPrefix && input.idempotencyPrefix!==undefined) &&
      (input.clearNextIdempotencyKey===undefined || input.clearNextIdempotencyKey===true) &&
      !(input.clearNextIdempotencyKey && input.nextIdempotencyKey!==undefined),400,'请核对上游采购设置。');
    if (input.idempotencyPrefix!==undefined) requireThat(typeof input.idempotencyPrefix==='string' &&
      /^[A-Za-z0-9_-]{1,24}$/.test(input.idempotencyPrefix),400,
      '幂等键前缀须为 1 至 24 位英文字母、数字、下划线或连字符。','purchase_idempotency_prefix_invalid');
    if (input.nextIdempotencyKey!==undefined) requireThat(validIdempotencyKey(input.nextIdempotencyKey),400,
      'Idempotency-Key 须为 1 至 128 个可见 ASCII 字符，且不能包含空白。','purchase_idempotency_key_invalid');
    const replacement=input.apiKey===undefined?null:text(input.apiKey,'采购密钥',512);
    return db.transaction(()=>{
      const prior=current();
      requireThat(input.revision===prior.revision,409,'设置已被更新，请刷新后重新保存。','purchase_settings_changed');
      if (input.nextIdempotencyKey!==undefined) requireUnusedIdempotencyKey(input.nextIdempotencyKey);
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
      const sealedNextIdempotencyKey=input.nextIdempotencyKey!==undefined?nextKeySecret.seal(input.nextIdempotencyKey):
        input.clearNextIdempotencyKey?null:before.sealedNextIdempotencyKey ?? null;
      const next={revision:prior.revision+1,override:input.mode,retryOverride:input.retrySafe,sealedKey,
        idempotencyPrefix,sealedNextIdempotencyKey};
      db.run('INSERT INTO store_options(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data',option,encode(next));
      audit(actor,'store.purchase_settings',option,{
        before:safeSettings(prior),after:safeSettings(current()),credentialChanged:!!replacement || !!input.clearApiKey,
        idempotencyPrefixChanged:idempotencyPrefix!==(before.idempotencyPrefix ?? null),
        nextIdempotencyKeyChanged:sealedNextIdempotencyKey!==(before.sealedNextIdempotencyKey ?? null)
      });
      activate();
    });
  }

  return {current,display,save,reserveIdempotencyKey};
}

module.exports={purchaseSettings};
