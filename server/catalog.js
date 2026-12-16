'use strict';
const {id,now,hash,encode,decode,requireThat} = require('./database');
const rules=require('./rules');
const {FoldDeliveryFormat} = require('../delivery-format');
const {FoldCatalog} = require('../catalog-fixtures');
const {FoldListings} = require('../merchant');
const {unitKey,usedUnitKeys}=require('./stock-identity');

function catalog(db,{sandbox=false,inventory:source}={}) {
  const demoIds=new Set(sandbox?FoldCatalog.map(product=>product.id):[]);
  const hasFulfillmentRoutes=Boolean(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_fulfillment'"));
  function audit(actor,action,subject,details=null) {
    db.run('INSERT INTO audit_log(actor_id,action,subject,created_at,details) VALUES(?,?,?,?,?)',
      actor?.id ?? null,action,subject,now(),details==null?null:encode(details));
  }
  function fromRow(row,staff) {
    const data=decode(row.data);
    const variants=staff?data.variants:data.variants.filter(v=>v.enabled!==false);
    return {...data,variants,id:row.id,listed:!!row.listed,revision:row.revision,position:row.position};
  }
  function read(productId,{staff=false}={}) {
    const row=db.get('SELECT * FROM products WHERE id=?',productId);
    requireThat(row && (staff||row.listed),404,'商品不存在或已下架。');
    const product=fromRow(row,staff);
    requireThat(staff || product.variants.length,404,'此商品的规格均已停售。');
    return product;
  }
  function present(product) {
    const {defaultFields,...data}=product;
    const route=hasFulfillmentRoutes && db.get('SELECT mode FROM product_fulfillment WHERE product_id=?',product.id);
    const upstreamSkus=route?.mode==='upstream'?new Map():null;
    if (upstreamSkus) {
      const rows=db.all(`SELECT v.sku_id,v.upstream_product_id,s.available,s.paused,s.follow_supplier FROM upstream_variants v
        LEFT JOIN upstream_stock s ON s.upstream_product_id=v.upstream_product_id WHERE v.product_id=?`,product.id);
      for (const row of rows) {
        const info={available:row.available,paused:!!row.paused};
        if (source?.enabled) {
          const {available,stockStatus,checkedAt}=source.quote(row.upstream_product_id,
            row.follow_supplier?null:row.available,row.paused);
          Object.assign(info,{available,stockStatus,checkedAt});
        }
        upstreamSkus.set(row.sku_id,info);
      }
    }
    const inventory=db.all(`SELECT r.sku_id,r.mode,count(s.id) AS quantity FROM delivery_rules r LEFT JOIN stock s
      ON s.product_id=r.product_id AND s.sku_id=r.sku_id AND s.state='available' AND s.unit_key IS NOT NULL
      WHERE r.product_id=? GROUP BY r.sku_id,r.mode`,product.id);
    const bySku=new Map(inventory.map(row=>[row.sku_id,row.mode==='stock'?row.quantity:null]));
    const variants=data.variants.map(v=>{
      const variant={...v,enabled:v.enabled!==false,price:v.priceCents===null?null:v.priceCents/100};
      if (upstreamSkus) return upstreamSkus.has(v.id)?
        {...variant,stockType:'upstream',...upstreamSkus.get(v.id)}:
        {...variant,stockType:'unmapped',available:0};
      if (!bySku.has(v.id) && !demoIds.has(product.id)) return {...variant,stockType:'unmapped',available:0};
      const available=bySku.get(v.id) ?? null;
      return {...variant,stockType:available===null?'shared':'local',available};
    });
    const enabled=variants.filter(v=>v.enabled);
    const sellable=enabled.filter(v=>v.available!==0);
    const prices=(sellable.length?sellable:enabled).map(v=>v.price);
    return {...data,variants,price:prices.length?Math.min(...prices):null,code:product.id};
  }
  function list(staff=false) {
    const rows=db.all('SELECT * FROM products WHERE (? OR listed=1) ORDER BY position,id',Number(staff));
    return rows.map(row=>fromRow(row,staff)).filter(p=>staff || p.variants.length).map(present);
  }
  function save(actor,input,productId) {
    return db.transaction(()=>{
      const prior=productId?read(productId,{staff:true}):null;
      requireThat(!prior || prior.revision===input.revision,409,'商品已被更新，请重新打开后再保存。');
      const data=rules.listing(input,prior,()=>id('SKU-'));
      const product=productId || id('P-');
      if (prior) db.run('UPDATE products SET data=?,listed=?,revision=revision+1 WHERE id=?',encode(data),Number(input.listed===true),product);
      else {
        const {position}=db.get('SELECT COALESCE(MAX(position),0)+1 AS position FROM products');
        db.run('INSERT INTO products(id,revision,listed,position,data) VALUES(?,1,?,?,?)',product,Number(input.listed===true),position,encode(data));
      }
      audit(actor,prior?'catalog.update':'catalog.create',product,{before:prior?{
        name:prior.name,en:prior.en,category:prior.category,format:prior.format,subtitle:prior.subtitle,title:prior.title,
        content:prior.content,tags:prior.tags,listed:prior.listed,variants:prior.variants,fees:prior.fees,fields:prior.fields
      }:null,after:{name:data.name,en:data.en,category:data.category,format:data.format,subtitle:data.subtitle,title:data.title,
        content:data.content,tags:data.tags,listed:input.listed===true,variants:data.variants,fees:data.fees,fields:data.fields}});
      return present(read(product,{staff:true}));
    });
  }
  function updateFields(actor,productId,input) {
    const {id:_,listed,revision,position,...data}=read(productId,{staff:true});
    requireThat(revision===input.revision,409,'商品表单配置已更新，请重新打开后再保存。');
    const fields=input.reset===true?data.defaultFields:rules.formFields(input.fields);
    return save(actor,{...data,listed,revision,fields},productId);
  }
  function getRule(product,sku) {
    const variant=product.variants.findIndex(v=>v.id===sku);
    requireThat(variant!==-1,404,'授权规格不存在。');
    const row=db.get('SELECT * FROM delivery_rules WHERE product_id=? AND sku_id=?',product.id,sku);
    if (!row) return {...FoldDeliveryFormat.defaults(product,variant),revision:0};
    const stock=row.mode==='stock'?db.all("SELECT payload,unit_key FROM stock WHERE product_id=? AND sku_id=? AND state='available' ORDER BY position,id",product.id,sku):[];
    const rows=row.mode==='shared'?[decode(row.template)]:stock.map(x=>decode(x.payload));
    return {title:row.title,note:row.note,columns:decode(row.columns),rows,mode:row.mode,revision:row.revision,
      stockKeyColumn:row.stock_key_column,unverifiedCount:stock.filter(x=>!x.unit_key).length};
  }
  function saveRule(actor,productId,sku,input) {
    const spec=rules.delivery(input);
    const keys=spec.mode==='stock'?FoldDeliveryFormat.stockValues(spec.columns,spec.rows,spec.stockKeyColumn).map(unitKey):[];
    return db.transaction(()=>{
      const product=read(productId,{staff:true});
      const prior=getRule(product,sku);
      requireThat(input.revision===prior.revision,409,'库存或设置已更新，请重新载入后再保存。');
      const revision=prior.revision+1;
      if (keys.length) {
        const used=usedUnitKeys(db,productId);
        const other=new Set(db.all("SELECT unit_key FROM stock WHERE product_id=? AND sku_id<>? AND state='available' AND unit_key IS NOT NULL",productId,sku)
          .map(row=>row.unit_key));
        keys.forEach((key,i)=>{
          requireThat(!used.has(key),409,'第 '+(i+1)+' 份的唯一标识已被预留或交付。');
          requireThat(!other.has(key),409,'第 '+(i+1)+' 份的唯一标识已在此商品的其他规格入库。');
        });
      }
      db.run(`INSERT INTO delivery_rules(product_id,sku_id,revision,mode,title,note,columns,template,stock_key_column) VALUES(?,?,?,?,?,?,?,?,?)
        ON CONFLICT(product_id,sku_id) DO UPDATE SET revision=excluded.revision,mode=excluded.mode,title=excluded.title,
        note=excluded.note,columns=excluded.columns,template=excluded.template,stock_key_column=excluded.stock_key_column`,
        productId,sku,revision,spec.mode,spec.title,spec.note,encode(spec.columns),spec.mode==='shared'?encode(spec.rows[0]):null,spec.stockKeyColumn ?? null);
      db.run("UPDATE stock SET state='withdrawn' WHERE product_id=? AND sku_id=? AND state='available'",productId,sku);
      if (spec.mode==='stock') spec.rows.forEach((row,index)=>{
        const payload=encode(row),key=hash(payload);
        const old=db.get('SELECT id,state FROM stock WHERE product_id=? AND sku_id=? AND fingerprint=?',productId,sku,key);
        requireThat(!old || old.state==='withdrawn',409,'第 '+(index+1)+' 份已被预留或交付。');
        if (old) db.run("UPDATE stock SET state='available',position=?,unit_key=? WHERE id=?",index,keys[index],old.id);
        else db.run("INSERT INTO stock(product_id,sku_id,position,fingerprint,payload,state,unit_key) VALUES(?,?,?,?,?,'available',?)",productId,sku,index,key,payload,keys[index]);
      });
      const safeSpec={mode:spec.mode,title:spec.title,note:spec.note,columns:spec.columns,
        stockCount:spec.rows.length,stockKeyColumn:spec.stockKeyColumn ?? null};
      audit(actor,'catalog.delivery',productId+'/'+sku,{before:{mode:prior.mode,title:prior.title,note:prior.note,
        columns:prior.columns,stockCount:prior.rows.length,stockKeyColumn:prior.stockKeyColumn ?? null},after:safeSpec});
      return {...spec,revision};
    });
  }
  function reserve(product,sku,quantity,order) {
    const row=db.get('SELECT * FROM delivery_rules WHERE product_id=? AND sku_id=?',product.id,sku);
    if (!row) {
      requireThat(demoIds.has(product.id),409,'该规格正在准备交付内容，请稍后再试。','stock');
      const {title,note,mode,columns,rows}=FoldDeliveryFormat.defaults(product,product.variants.findIndex(v=>v.id===sku));
      return {title,note,mode,columns,rows};
    }
    const {title,note,mode}=row;
    const columns=decode(row.columns);
    if (mode==='shared') return {title,note,mode,columns,rows:[decode(row.template)]};
    const stock=db.all("SELECT id,payload FROM stock WHERE product_id=? AND sku_id=? AND state='available' AND unit_key IS NOT NULL ORDER BY position,id LIMIT ?",product.id,sku,quantity);
    requireThat(stock.length===quantity,409,'可发货库存不足，请调整数量。','stock');
    for (const unit of stock) db.run("UPDATE stock SET state='reserved',order_id=? WHERE id=?",order,unit.id);
    db.run('UPDATE delivery_rules SET revision=revision+1 WHERE product_id=? AND sku_id=?',product.id,sku);
    return {title,note,mode,columns,rows:stock.map(s=>decode(s.payload))};
  }
  function seed() {
    return db.transaction(()=>{
      if (db.get("SELECT 1 FROM store_options WHERE key='demo_seed'")) return false;
      FoldCatalog.forEach((product,position)=>{
        const options=FoldListings[product.id];
        const variantData=product.variants.map((v,i)=>({id:'demo-'+i,name:v.name,priceCents:Math.round(v.price*100)}));
        const data={...options,name:product.name,en:product.en,category:product.category,subtitle:product.subtitle,format:product.format,
          variants:variantData,defaultFields:options.fields};
        db.run('INSERT OR IGNORE INTO products(id,revision,listed,position,data) VALUES(?,1,1,?,?)',product.id,position,encode(data));
      });
      db.run("INSERT INTO store_options(key,data) VALUES('demo_seed','true')");
      return true;
    });
  }
  return {read,present,list,save,updateFields,getRule,saveRule,reserve,seed,audit};
}
module.exports={catalog};
