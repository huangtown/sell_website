'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {createShop}=require('./http');

async function setup(t) {
  const shop=createShop({filename:':memory:',upstreamOptions:{purchaseMode:'mock',apiKey:'fake',
    pickupSecrets:{v1:'variant-demo-only-'.repeat(3)},activePickupSecretVersion:'v1',
    fetchImpl:()=>assert.fail('unexpected upstream request')}});
  t.after(()=>shop.db.close());
  const owner=await shop.users.create('VariantOwner','fixtures-demo','owner');
  const buyer=await shop.users.create('VariantBuyer','fixtures-demo');
  shop.financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:5000,note:'测试预付',requestId:'variant-credit'});
  const product=shop.goods.save(owner,{name:'规格测试',category:'测试',listed:true,
    variants:[{name:'基础',priceCents:200},{name:'高级',priceCents:600}]});
  const map=input=>shop.upstream.setProduct(owner,product.id,input);
  const checkout=()=>shop.pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
  function buy(quote,index) {
    const variant=quote.product.variants[index];
    return shop.pay.purchase(buyer,{productId:product.id,requestId:quote.requestId,sku:variant.id,quantity:1,
      revision:quote.product.revision,amountCents:variant.priceCents});
  }
  return {shop,owner,buyer,product,map,checkout,buy};
}

test('variant bindings invalidate stale checkout and staff edits, and paid orders retain their own binding',async t=>{
  const {shop,buyer,product,map,checkout,buy}=await setup(t);
  const [basic,pro]=product.variants.map(v=>v.id);
  const original=map({revision:product.revision,upstreamProductId:'ORIGINAL'});
  const quote=checkout();
  const variants=[{sku:pro,upstreamProductId:'PRO'},{sku:basic,upstreamProductId:'BASIC'}];
  const changed=map({revision:original.revision,variants});
  assert.equal(changed.revision,original.revision+1);
  assert.equal(changed.upstreamProductId,null);
  assert.deepEqual(changed.variants.map(v=>v.upstreamProductId),['BASIC','PRO']);
  assert.throws(()=>map({revision:original.revision,upstreamProductId:'STALE'}),{code:'catalog_changed'});
  assert.throws(()=>map({upstreamProductId:'MISSING-REVISION'}),{code:'catalog_changed'});
  assert.throws(()=>buy(quote,0),{code:'catalog_changed'});
  assert.equal(shop.pay.wallet(buyer).balanceCents,5000);
  assert.equal(shop.db.get('SELECT count(*) AS n FROM orders').n,0);
  const fresh=checkout();
  assert.doesNotMatch(JSON.stringify(fresh.product),/BASIC|PRO/);
  assert.equal(map({revision:changed.revision,variants}).revision,changed.revision);
  const first=buy(fresh,0);
  shop.pay.acknowledgePurchase(buyer,first.number);
  const second=buy(checkout(),1);
  const local=map({revision:changed.revision,fulfillmentMode:'local'});
  assert.equal(local.revision,changed.revision+1);
  assert.ok(local.variants.every(v=>v.upstreamProductId===null));
  assert.equal(buy(fresh,0).pickupCode,first.pickupCode);
  for (const [order,expected] of [[first,'BASIC'],[second,'PRO']]) {
    shop.upstream.redeem(order.pickupCode);
    assert.equal((await shop.upstream.runOne()).state,'succeeded');
    assert.equal(shop.upstream.status(order.pickupCode).result.product_id,expected);
  }
  assert.equal(shop.pay.wallet(buyer).balanceCents,4200);
  const history=shop.db.all("SELECT details FROM audit_log WHERE action='upstream.product' ORDER BY id");
  assert.equal(history.length,3);
  assert.deepEqual(JSON.parse(history[1].details).after.variants,changed.variants);
});

test('unbound and newly added variants cannot inherit another supplier ID or fall back to local stock',async t=>{
  const {shop,owner,buyer,product,map,checkout,buy}=await setup(t);
  const [basic,pro]=product.variants.map(v=>v.id);
  shop.goods.saveRule(owner,product.id,pro,{mode:'shared',title:'本地',note:'',columns:['内容'],rows:[['地方库存']],revision:0});
  const partial=map({revision:product.revision,fulfillmentMode:'upstream',
    variants:[{sku:basic,upstreamProductId:'READY'},{sku:pro,upstreamProductId:'  '}]});
  const quote=checkout();
  assert.deepEqual(quote.product.variants.map(v=>v.available),[null,0]);
  assert.throws(()=>buy(quote,1),{code:'upstream_mapping_missing'});
  assert.equal(shop.pay.wallet(buyer).balanceCents,5000);
  assert.equal(shop.db.get('SELECT count(*) AS n FROM orders').n,0);
  const link={sku:basic,upstreamProductId:'REPLACE'};
  for (const variants of [[link],[link,link],[link,{sku:'UNKNOWN',upstreamProductId:'X'}]]) {
    assert.throws(()=>map({revision:partial.revision,variants}),{status:400});
  }
  assert.deepEqual(shop.upstream.products()[0].variants,partial.variants);
  const shared=map({revision:partial.revision,upstreamProductId:'LEGACY'});
  shop.goods.save(owner,{...product,revision:shared.revision,variants:[
    product.variants[1],product.variants[0],{name:'新增',priceCents:400}]},product.id);
  const newQuote=checkout();
  assert.deepEqual(newQuote.product.variants.map(v=>v.available),[null,null,0]);
  assert.throws(()=>buy(newQuote,2),{code:'upstream_mapping_missing'});
  assert.equal(shop.pay.wallet(buyer).balanceCents,5000);
});

test('legacy product mappings are copied to all existing variants without changing prior pickup codes',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('PRAGMA foreign_keys=ON');
  const sql=name=>db.exec(readFileSync(join(__dirname,name),'utf8'));
  sql('schema.sql');
  sql('006-upstream-pickup.sql');
  db.prepare("INSERT INTO products(id,revision,listed,position,data) VALUES('LEGACY',3,1,1,?)")
    .run(JSON.stringify({variants:[{id:'one'},{id:'two',enabled:false}]}));
  db.exec("INSERT INTO upstream_products VALUES('LEGACY','OLD')");
  sql('007-upstream-operations.sql');
  db.exec(`INSERT INTO users(id,username,username_key,salt,password_hash,role,created_at)
    VALUES('U','Buyer','buyer','salt','hash','buyer',1);
    INSERT INTO orders VALUES('ORDER','U','LEGACY','R','H',200,1,'{}');
    INSERT INTO pickup_codes(code_hash,order_id,upstream_product_id,quantity,idempotency_key,created_at)
    VALUES('HASH','ORDER','EARLIER',1,'KEY',1)`);
  sql('012-upstream-variants.sql');
  const links=db.prepare('SELECT * FROM upstream_variants ORDER BY sku_id').all();
  assert.deepEqual(links.map(row=>[row.sku_id,row.upstream_product_id]),[['one','OLD'],['two','OLD']]);
  assert.equal(db.prepare('SELECT upstream_product_id FROM pickup_codes').get().upstream_product_id,'EARLIER');
});
