'use strict';
const {createCipheriv,createDecipheriv,randomBytes}=require('node:crypto');
const {readFileSync,writeFileSync}=require('node:fs');
const {resolve}=require('node:path');
const {decode,encode,requireThat}=require('./database');
const {isObject,text}=require('./rules');

const option='supplier_stock_settings';
const context=Buffer.from(option);
const defaults={revision:0,override:null,sealedKey:null};

function stockSettings(db,{filename,available,enabled,apiKey}) {
  const environmentKey=typeof apiKey==='string'?apiKey.trim():'';
  const keyFile=filename===':memory:'?null:resolve(filename)+'.stock-key';
  const memoryKey=keyFile?null:randomBytes(32);
  let lastData,configuration;

  function masterKey(create) {
    if (memoryKey) return memoryKey;
    try {
      let key;
      try {key=readFileSync(keyFile);}
      catch (error) {
        if (error.code!=='ENOENT' || !create) throw error;
        key=randomBytes(32);
        // The settings transaction serializes writers to this database.
        writeFileSync(keyFile,key,{flag:'wx',mode:0o600,flush:true});
      }
      if (key.length===32) return key;
    } catch {}
    requireThat(false,503,'无法读取库存密钥的加密文件，请检查持久化卷及其权限。','stock_key_storage');
  }

  function seal(value) {
    const iv=randomBytes(12);
    const cipher=createCipheriv('aes-256-gcm',masterKey(true),iv,{authTagLength:16});
    cipher.setAAD(context);
    const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  }

  function open(value) {
    const data=Buffer.from(value,'base64');
    const decipher=createDecipheriv('aes-256-gcm',masterKey(false),data.subarray(0,12),{authTagLength:16});
    decipher.setAAD(context);
    decipher.setAuthTag(data.subarray(12,28));
    return Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8');
  }

  function savedData() {
    return db.get('SELECT data FROM store_options WHERE key=?',option)?.data;
  }

  function current() {
    const data=available?savedData():undefined;
    if (configuration && lastData===data) return configuration;
    const {revision,override,sealedKey}=data?decode(data):defaults;
    let key=environmentKey,keySource=key?'environment':'none';
    if (sealedKey) {
      try {key=open(sealedKey);keySource='saved';}
      catch {key='';keySource='unavailable';}
    }
    lastData=data;
    configuration={revision,override,enabled:override ?? enabled,apiKey:key,keySource};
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
      audit(actor,'store.stock_sync',option,{
        before:{enabled:prior.enabled,override:prior.override,keySource:prior.keySource},
        after:{enabled:next.override ?? enabled,override:next.override,keySource:sealedKey?(replacement?'saved':prior.keySource):
          environmentKey?'environment':'none'},
        credentialChanged:!!replacement || !!input.clearApiKey
      });
    });
  }

  return {current,display,save,requireAvailable};
}

module.exports={stockSettings};
