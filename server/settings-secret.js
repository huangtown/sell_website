'use strict';
const {createCipheriv,createDecipheriv,randomBytes}=require('node:crypto');
const {readFileSync,writeFileSync}=require('node:fs');
const {resolve}=require('node:path');
const {ShopError}=require('./database');

function settingsSecret({filename,suffix,context:label,errorMessage,errorCode}) {
  const context=Buffer.from(label);
  const keyFile=filename===':memory:'?null:resolve(filename)+suffix;
  const memoryKey=keyFile?null:randomBytes(32);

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
    throw new ShopError(503,errorMessage,errorCode);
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

  return {seal,open};
}

module.exports={settingsSecret};
