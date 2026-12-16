'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {migrateStockIdentity,unitKey}=require('./stock-identity');
const {catalog}=require('./catalog');
const {recoverRetiredSkus}=require('./catalog-history');

test('version three stock is preserved, with legacy duplicates held out of sellable inventory',t=>{
  const connection=new DatabaseSync(':memory:');
  t.after(()=>connection.close());
  connection.exec('PRAGMA foreign_keys=ON');
  for (const file of ['schema.sql','002-alipay.sql','003-account-lifecycle.sql']) {
    connection.exec(readFileSync(join(__dirname,file),'utf8'));
  }
  const encode=JSON.stringify, date=Date.now();
  const db={get:(sql,...args)=>connection.prepare(sql).get(...args),run:(sql,...args)=>connection.prepare(sql).run(...args),
    all:(sql,...args)=>connection.prepare(sql).all(...args)};
  db.run(`INSERT INTO users(id,username,username_key,salt,password_hash,role,created_at)
    VALUES('buyer','LegacyBuyer','legacybuyer','salt','hash','buyer',?)`,date);
  const variants=['ready','other','unverified'].map(id=>({id,name:id,priceCents:100}));
  const legacy={name:'旧商品',title:'旧商品',category:'测试',variants,fees:[],fields:[]};
  db.run("INSERT INTO products(id,revision,listed,position,data) VALUES('LEGACY',2,1,1,?)",encode(legacy));
  for (const sku of ['ready','other','unverified']) {
    const columns=sku==='unverified'?['供货票据','备注']:['卡密','备注'];
    db.run(`INSERT INTO delivery_rules(product_id,sku_id,revision,mode,title,note,columns)
      VALUES('LEGACY',?,1,'stock','旧批次','',?)`,sku,encode(columns));
  }
  const original={number:'FD-LEGACY',title:'旧下单标题',buyerAnswers:[],quantity:1};
  const goods={mode:'stock',title:'旧批次',note:'',columns:['兑换码','说明'],rows:[['OLD-CODE','交货存档']]};
  db.run(`INSERT INTO orders(id,user_id,product_id,request_id,request_hash,amount_cents,created_at,snapshot)
    VALUES('FD-LEGACY','buyer','LEGACY','old-request','old-hash',100,?,?)`,date,encode(original));
  db.run(`INSERT INTO delivery_jobs(order_id,state,run_after,completed_at,reserved,result)
    VALUES('FD-LEGACY','delivered',?,?,?,?)`,date,date,encode(goods),encode(goods));
  const entries=[
    ['ready','issued',['OLD-CODE','交货存档'],'FD-LEGACY'],
    ['ready','available',['OLD-CODE','改了备注'],null],
    ['ready','available',['NEW-CODE','可售'],null],
    ['other','available',['NEW-CODE','另一个规格'],null],
    ['unverified','available',['UNKNOWN-ID','待选列'],null]
  ];
  entries.forEach(([sku,state,row,order],i)=>{
    db.run(`INSERT INTO stock(product_id,sku_id,position,fingerprint,payload,state,order_id)
      VALUES('LEGACY',?,?,?,?,?,?)`,sku,i,String(i),encode(row),state,order);
  });
  connection.exec(readFileSync(join(__dirname,'004-checkout-stock.sql'),'utf8'));
  migrateStockIdentity(db);
  assert.equal(db.get('SELECT count(*) AS n FROM stock').n,entries.length);
  assert.equal(db.get("SELECT unit_key FROM stock WHERE state='issued'").unit_key,unitKey('OLD-CODE'));
  const service=catalog(db), product=service.read('LEGACY');
  const bySku=Object.fromEntries(service.present(product).variants.map(v=>[v.id,v.available]));
  assert.equal(bySku.unverified,0);
  assert.equal(bySku.ready+bySku.other,1);
  assert.equal(service.getRule(product,'unverified').unverifiedCount,1);
  assert.equal(service.getRule(product,'ready').rows.length,2);
  assert.deepEqual(JSON.parse(db.get("SELECT snapshot FROM orders WHERE id='FD-LEGACY'").snapshot),original);
  assert.deepEqual(JSON.parse(db.get("SELECT result FROM delivery_jobs WHERE order_id='FD-LEGACY'").result),goods);
});

test('version four stock left by older SKU removal regains a disabled merchant entry',t=>{
  const connection=new DatabaseSync(':memory:');
  t.after(()=>connection.close());
  connection.exec('PRAGMA foreign_keys=ON');
  for (const file of ['schema.sql','002-alipay.sql','003-account-lifecycle.sql','004-checkout-stock.sql']) {
    connection.exec(readFileSync(join(__dirname,file),'utf8'));
  }
  const db={get:(sql,...params)=>connection.prepare(sql).get(...params),
    run:(sql,...params)=>connection.prepare(sql).run(...params),all:(sql,...params)=>connection.prepare(sql).all(...params),
    transaction:fn=>fn()};
  const product={name:'历史商品',title:'历史商品',category:'样品',variants:[{id:'still-live',name:'在售规格',priceCents:200}]};
  db.run("INSERT INTO products(id,revision,listed,position,data) VALUES('legacy',3,1,1,?)",JSON.stringify(product));
  db.run(`INSERT INTO delivery_rules(product_id,sku_id,revision,mode,title,note,columns,stock_key_column)
    VALUES('legacy','old-sku',3,'stock','原交付','',?,'卡密')`,JSON.stringify(['卡密']));
  const content=JSON.stringify(['RETAIN-OLD-UNIT']);
  db.run(`INSERT INTO stock(product_id,sku_id,position,fingerprint,payload,state,unit_key)
    VALUES('legacy','old-sku',0,'legacy-fingerprint',?,'available',?)`,content,unitKey('RETAIN-OLD-UNIT'));

  recoverRetiredSkus(db);
  recoverRetiredSkus(db);
  const service=catalog(db);
  const staff=service.read('legacy',{staff:true});
  assert.equal(staff.revision,4);
  const recovered=staff.variants.find(v=>v.id==='old-sku');
  assert.equal(recovered.enabled,false);
  assert.equal(recovered.priceCents,null);
  assert.deepEqual(service.read('legacy').variants.map(v=>v.id),['still-live']);
  assert.deepEqual(service.getRule(staff,'old-sku').rows,[['RETAIN-OLD-UNIT']]);
  assert.equal(db.get("SELECT payload FROM stock WHERE sku_id='old-sku'").payload,content);
});
