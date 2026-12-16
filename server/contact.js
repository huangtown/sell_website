'use strict';
const {encode,decode,requireThat}=require('./database');
const {isObject,text}=require('./rules');
const key='human_contact';
const channels=['wechat','phone','email','link'];

function contactSettings(db,catalog) {
  function read() {
    const stored=db.get('SELECT data FROM store_options WHERE key=?',key);
    return stored?decode(stored.data):{enabled:false,label:'人工客服',channel:'wechat',value:'',note:'',revision:0};
  }
  function publicContact() {
    const {enabled,revision,...display}=read();
    return {contact:enabled?display:null};
  }
  function set(actor,input) {
    requireThat(isObject(input) && typeof input.enabled==='boolean' && channels.includes(input.channel),400,'请选择有效的人工客服渠道。');
    const label=text(input.label,'客服名称',60);
    const note=text(input.note ?? '','联系说明',700,{optional:true});
    const value=text(input.value,'联系方式',400,{optional:!input.enabled});
    if (value) {
      let valid=false;
      switch (input.channel) {
        case 'wechat': valid=/^[\w-]{1,60}$/.test(value);break;
        case 'email': valid=/^[A-Za-z0-9._+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(value);break;
        case 'phone': valid=/^\+?[0-9][0-9 ()-]{4,23}$/.test(value);break;
        case 'link': {
          try {
            const url=new URL(value);
            valid=url.protocol==='https:' && !url.username && !url.password && !!url.hostname;
          } catch {}
          break;
        }
      }
      requireThat(valid,400,'联系方式格式不符合所选渠道，请核对后保存。');
    }
    return db.transaction(()=>{
      const prior=read();
      requireThat(input.revision===prior.revision,409,'设置已被更新，请刷新后再保存。');
      const next={enabled:input.enabled,label,channel:input.channel,value,note,revision:prior.revision+1};
      db.run('INSERT INTO store_options(key,data) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET data=excluded.data',key,encode(next));
      catalog.audit(actor,'store.contact',key,{before:{enabled:prior.enabled,label:prior.label,channel:prior.channel,
        value:prior.value,note:prior.note},after:{enabled:next.enabled,label:next.label,channel:next.channel,
        value:next.value,note:next.note}});
      return next;
    });
  }
  return {read,publicContact,set};
}

module.exports={contactSettings};
