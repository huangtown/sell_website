'use strict';
const {decode,encode,requireThat}=require('./database');
const {isObject,text}=require('./rules');
const {settingsSecret}=require('./settings-secret');

const option='supplier_stock_settings';
const defaults={revision:0,override:null,sealedKey:null};

function stockSettings(db,{filename,available,enabled,apiKey,purchase,defaultEnabled}) {
  const environmentKey=typeof apiKey==='string'?apiKey.trim():'';
  const {seal,open}=settingsSecret({filename,suffix:'.stock-key',context:option,
    errorMessage:'无法读取库存密钥的加密文件，请检查持久化卷及其权限。',errorCode:'stock_key_storage'});
  let lastData,lastEnabled,lastKey,lastKeySource,configuration;

  function savedData() {
    return db.get('SELECT data FROM store_options WHERE key=?',option)?.data;
  }

  function current() {
    const data=available?savedData():undefined;
    const purchasing=purchase?.();
    const followingPurchase=purchasing?.keySource==='saved';
    const defaultMode=defaultEnabled?defaultEnabled():enabled;
    let key=followingPurchase?purchasing.apiKey:environmentKey;
    let keySource=followingPurchase?'purchase':key?'environment':'none';
    if (configuration && lastData===data && lastEnabled===defaultMode &&
        lastKey===key && lastKeySource===keySource) return configuration;
    lastData=data;
    lastEnabled=defaultMode;
    lastKey=key;
    lastKeySource=keySource;
    const {revision,override,sealedKey}=data?decode(data):defaults;
    if (sealedKey) {
      try {key=open(sealedKey);keySource='saved';}
      catch {key='';keySource='unavailable';}
    }
    configuration={revision,override,enabled:override ?? defaultMode,apiKey:key,keySource};
    return configuration;
  }

  function display(status) {
    const {revision,override,keySource}=current();
    return {...status,revision,override,keySource,available};
  }

  function requireAvailable() {
    requireThat(available,409,'库存同步设置仅在普通营业模式可用。','stock_settings_unavailable');
  }

  function save(actor,input,audit) {
    requireAvailable();
    requireThat(isObject(input) && (input.enabled===null || typeof input.enabled==='boolean') &&
      (input.clearApiKey===undefined || input.clearApiKey===true) &&
      !(input.clearApiKey && input.apiKey!==undefined),400,'请核对库存同步设置。');
    const replacement=input.apiKey===undefined?null:text(input.apiKey,'查询密钥',512);
    return db.transaction(()=>{
      const prior=current();
      requireThat(input.revision===prior.revision,409,'设置已被更新，请刷新后重新保存。','stock_settings_changed');
      const data=savedData();
      const sealedKey=replacement?seal(replacement):input.clearApiKey?null:data?decode(data).sealedKey:null;
      const next={revision:prior.revision+1,override:input.enabled,sealedKey};
      db.run('INSERT INTO store_options(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data',option,encode(next));
      const after=current();
      audit(actor,'store.stock_sync',option,{
        before:{enabled:prior.enabled,override:prior.override,keySource:prior.keySource},
        after:{enabled:after.enabled,override:after.override,keySource:after.keySource},
        credentialChanged:!!replacement || !!input.clearApiKey
      });
    });
  }

  return {current,display,save,requireAvailable};
}

module.exports={stockSettings};
