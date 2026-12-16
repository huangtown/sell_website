'use strict';
const {requireThat} = require('./database');
const {FoldFieldSettings} = require('../field-settings');
const {FoldDeliveryFormat} = require('../delivery-format');

const fileTypes=['image/png','image/jpeg','application/pdf'];
const choices=['select','radio','multi'];
const own=(value,key)=>Object.hasOwn(value,key);
const isObject=value=>value && typeof value==='object' && !Array.isArray(value);
function text(value,label,max,{optional=false,trim=true}={}) {
  const result=typeof value==='string' && trim ? value.trim() : value;
  requireThat(typeof result==='string' && result.length<=max && (optional || result.trim()),400,`请填写有效的${label}（最多 ${max} 字符）。`);
  return result;
}
function integer(n,min,max,label) {
  requireThat(Number.isSafeInteger(n) && min<=n && n<=max,400,`${label}须为 ${min} 至 ${max} 的整数。`);
  return n;
}
function list(value,label,max) {
  requireThat(Array.isArray(value) && value.length<=max,400,`${label}最多允许 ${max} 项。`);
  return value;
}
function formFields(raw) {
  const fields=list(raw,'表单字段',40).map(f=>{
    requireThat(isObject(f),400,'表单字段格式无效。');
    const field={id:text(f.id,'字段标识',70),type:text(f.type,'字段类型',16),label:text(f.label,'字段名',100),required:f.required===true};
    if (f.hint) field.hint=text(f.hint,'提示',500);
    if (f.placeholder) field.placeholder=text(f.placeholder,'占位文字',200);
    if (f.maxLength!=null) field.maxLength=integer(f.maxLength,1,6000,'字段长度');
    if (choices.includes(f.type)) field.options=list(f.options,'选项',40).map(o=>text(o,'选项',150));
    if (f.type==='number') for (const key of ['min','max']) {
      if (f[key]!=null) {
        requireThat(Number.isFinite(f[key]) && Math.abs(f[key])<=1e15,400,'数值范围无效。');
        field[key]=f[key];
      }
    }
    if (f.type==='file') {
      field.accept=f.accept ?? fileTypes;
      field.maxFileKB=integer(f.maxFileKB ?? 1024,1,1024,'附件大小上限 KiB');
    }
    if (f.visibleWhen) field.visibleWhen={fieldId:text(f.visibleWhen.fieldId,'条件字段',70),equals:text(f.visibleWhen.equals,'条件值',150)};
    return field;
  });
  try { FoldFieldSettings.validate(fields); }
  catch (error) { requireThat(false,400,error.message); }
  return fields;
}
function listing(raw,previous,allocateId) {
  requireThat(isObject(raw),400,'商品配置无效。');
  const name=text(raw.name,'商品名称',120);
  const existing=new Map(previous?.variants.map(v=>[v.id,v]));
  const variants=list(raw.variants,'授权规格',20+existing.size).map(v=>{
    requireThat(isObject(v) && (!v.id || existing.has(v.id)),400,'授权规格已经变更。');
    requireThat(v.enabled===undefined || typeof v.enabled==='boolean',400,'授权规格的销售状态无效。');
    const enabled=v.enabled ?? existing.get(v.id)?.enabled ?? true;
    const priceCents=v.priceCents===null && !enabled?null:integer(v.priceCents,1,99999999,'单价（分）');
    return {id:v.id || allocateId(),name:text(v.name,'规格名称',80),priceCents,enabled};
  });
  const included=new Set(variants.map(v=>v.id));
  requireThat(included.size===variants.length,400,'授权规格重复。');
  for (const [id,old] of existing) if (!included.has(id)) variants.push({...old,enabled:false});
  const sellable=variants.filter(v=>v.enabled);
  requireThat(variants.length && sellable.length<=20 && new Set(sellable.map(v=>v.name)).size===sellable.length,
    400,'请保留至少一个规格。在售规格最多 20 个，名称须唯一。');
  return {
    name,en:text(raw.en ?? name,'英文名称',120,{optional:true}),
    category:text(raw.category,'分类',60),format:text(raw.format ?? '', '交付格式',120,{optional:true}),
    subtitle:text(raw.subtitle ?? '', '商品摘要',300,{optional:true}),
    title:text(raw.title || name,'订购标题',160),
    purchaseNotice:text(own(raw,'purchaseNotice')?raw.purchaseNotice:previous?.purchaseNotice ?? '',
      '购买须知',3000,{optional:true}),
    content:list(raw.content ?? [],'说明段落',25).map(p=>text(p,'商品说明',3000)),
    tags:[...new Set(list(raw.tags ?? [],'标签',12).map(t=>text(t,'标签',36)))],
    variants,
    fees:list(raw.fees ?? [],'按单费用',15).map(f=>{
      requireThat(isObject(f),400,'费用配置无效。');
      return {name:text(f.name,'费用名称',50),cents:integer(f.cents,0,9999999,'费用（分）')};
    }),
    fields:formFields(raw.fields ?? previous?.fields ?? []),
    defaultFields:previous?.defaultFields ?? []
  };
}
function delivery(input) {
  requireThat(isObject(input),400,'交付配置无效。');
  const rule={mode:input.mode,title:text(input.title,'交付标题',160),
    note:text(input.note ?? '', '交付说明',4000,{optional:true}),
    columns:list(input.columns,'交付列',15).map(c=>text(c,'列名',60)),
    rows:list(input.rows,'库存',5000).map(row=>list(row,'货物列',15).map(v=>text(v,'货物内容',1800,{optional:true,trim:false})))};
  try {
    FoldDeliveryFormat.validate(rule);
    if (rule.mode==='stock') {
      rule.stockKeyColumn=input.stockKeyColumn ?? FoldDeliveryFormat.suggestedStockColumn(rule.columns);
      FoldDeliveryFormat.stockValues(rule.columns,rule.rows,rule.stockKeyColumn);
    }
  }
  catch (error) { requireThat(false,400,error.message); }
  return rule;
}
function fileAnswer(value,field) {
  requireThat(isObject(value),400,'请选择'+field.label+'。');
  const name=text(value.name,'附件文件名',180).replace(/[\r\n\\/]/g,'_');
  const allowed=field.accept ?? fileTypes;
  const limit=Math.min(field.maxFileKB ?? 1024,1024)*1024;
  const data=typeof value.data==='string' && value.data.length<=Math.ceil(limit/3)*4+40 &&
    /^data:(image\/(?:png|jpeg)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value.data);
  requireThat(data && allowed.includes(data[1]),400,'「'+field.label+'」的格式或大小不符合要求。');
  const content=Buffer.from(data[2],'base64');
  requireThat(content.length<=limit && content.toString('base64')===data[2],400,'附件编码或大小不符合要求。');
  const png=content.length>=33 && content.subarray(0,8).toString('hex')==='89504e470d0a1a0a' &&
    content.subarray(12,16).toString()==='IHDR';
  const jpeg=content.length>4 && content.subarray(0,3).toString('hex')==='ffd8ff' && content.subarray(-2).toString('hex')==='ffd9';
  const pdf=content.subarray(0,5).toString()==='%PDF-' && /%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/.test(content.subarray(-1024).toString('latin1'));
  requireThat(({ 'image/png':png,'image/jpeg':jpeg,'application/pdf':pdf })[data[1]],400,'附件内容与文件格式不符。');
  return {name,mime:data[1],content};
}
function valueFor(field,v) {
  if (field.type==='multi') {
    const values=list(v,'多选值',40);
    requireThat(values.every(x=>field.options.includes(x)) && new Set(values).size===values.length,400,`「${field.label}」包含无效的选项。`);
    return values;
  }
  const value=text(v,field.label,field.maxLength ?? 6000);
  let valid=true;
  switch (field.type) {
    case 'email': valid=/^[^\s@]+@[^\s@]+$/.test(value); break;
    case 'select':
    case 'radio': valid=field.options.includes(value); break;
    case 'number': {
      const number=Number(value);
      valid=/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:e[+-]?[0-9]+)?$/i.test(value) &&
        Number.isFinite(number) && (field.min==null||number>=field.min) && (field.max==null||number<=field.max);
      break;
    }
    case 'date': {
      const date=new Date(value+'T00:00:00Z');
      valid=/^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(date.getTime()) && date.toISOString().slice(0,10)===value;
      break;
    }
  }
  requireThat(valid,400,`「${field.label}」填写有误。`);
  return value;
}
function submitted(fields,raw,addFile) {
  requireThat(isObject(raw),400,'订购资料格式无效。');
  const matched=new Map();
  const results=[];
  for (const field of fields) {
    if (field.visibleWhen && matched.get(field.visibleWhen.fieldId)!==field.visibleWhen.equals) continue;
    const input=own(raw,field.id)?raw[field.id]:null;
    if (input==null || input==='' || (Array.isArray(input)&&input.length===0)) {
      requireThat(!field.required,400,`请填写「${field.label}」。`);
      continue;
    }
    const value=field.type==='file'?addFile(fileAnswer(input,field)):valueFor(field,input);
    matched.set(field.id,value);
    results.push({id:field.id,label:field.label,type:field.type,value});
  }
  return results;
}

module.exports={text,integer,list,isObject,formFields,listing,delivery,submitted};
