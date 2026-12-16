'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

// Keep the storefront's real checkout and stock labels. Only supply DOM slots
// and local responses for browsing, opening a quote and re-reading its stock.
async function checkout(stock) {
  const product={id:'sample',revision:2,title:'样品',category:'测试',name:'样品',
    fields:[{type:'text',id:'recipient'}],content:[],tags:[],fees:[],
    variants:stock.map(([stockType,available],i)=>({id:'sku-'+i,name:'规格'+i,priceCents:100,stockType,available}))};
  const slots=new Map(),requests=[];
  function slot(key) {
    if (!slots.has(key)) slots.set(key,{isConnected:true,dataset:{},focus(){},setAttribute(){},querySelector:slot});
    return slots.get(key);
  }
  slot('#shop-dialog').showModal=function(){this.open=true;};
  const form=slot('form'),quantity={value:'1',max:'99',setAttribute(){},
    get valueAsNumber(){return Number(this.value);},
    get validity(){const n=this.valueAsNumber;return {valid:Number.isInteger(n) && n>=1 && n<=Number(this.max)};}};
  const license={value:'0',options:stock.map(()=>({}))};
  form.elements={license,quantity};
  let catalog;
  const context={AbortSignal,document:{documentElement:slot('html'),querySelector:slot,querySelectorAll:()=>[]},
    location:{hash:'#ledger'},scrollTo(){},addEventListener(){},views:{ledger(_,api){catalog=api;}},
    FoldBuyerFields:{mount(node){node.value='';return {};}},
    async fetch(url,{method}) {
      requests.push(method+' '+url);
      if (url==='/api/session') return Response.json({account:{role:'buyer',id:'buyer',balanceCents:50000}});
      if (url==='/api/catalog') return Response.json([product]);
      if (url==='/api/checkout') return Response.json({requestId:'quote',product});
      if (url==='/api/catalog/sample' || url==='/api/catalog/sample?refresh=1') return Response.json(product);
      throw new Error('Unexpected request '+url);
    }};
  context.window=context;
  for (const file of ['catalog-filters.js','online/main.js']) {
    runInNewContext(readFileSync(join(__dirname,'..',file),'utf8'),context,{filename:file});
  }
  await new Promise(resolve=>setImmediate(resolve));
  await catalog.buy('sample',0);
  assert.equal(slot('#reading-product').textContent,undefined);
  assert.match(slot('#dialog-content').innerHTML,/id="order-stock"/);
  return {slot,form,license,quantity,product,requests};
}

test('the selected variant sets the stock label and checkout quantity limit',async()=>{
  const {slot,form,license,quantity}=await checkout([['local',2],['local',0],['shared',null]]);
  const stock=slot('#order-stock'),pay=slot('#pay'),plus=slot('#plus');
  assert.match(stock.textContent,/可售\s*2\s*份/);
  assert.equal(plus.disabled,false);
  plus.onclick();
  assert.equal(quantity.valueAsNumber,2);
  assert.equal(plus.disabled,true);
  assert.equal(pay.disabled,false);
  quantity.value='3';
  form.oninput();
  assert.equal(pay.disabled,true);
  quantity.value='1';
  license.value='1';
  form.oninput();
  assert.match(stock.textContent,/售罄/);
  assert.equal(pay.disabled,true);
  assert.equal(plus.disabled,true);
  license.value='2';
  form.oninput();
  assert.match(stock.textContent,/不限/);
  assert.equal(pay.disabled,false);
  assert.equal(plus.disabled,false);
});

test('supplier stock displays the check time, refreshes on demand and distinguishes an outage from zero',async()=>{
  const {slot,product,requests}=await checkout([['upstream',2]]);
  const item=product.variants[0];
  Object.assign(item,{stockStatus:'ready',checkedAt:Date.now()});
  await slot('#refresh-stock').onclick();
  assert.match(slot('#order-stock-source').textContent,/付款前会再次核对/);
  Object.assign(item,{stockStatus:'failed',available:0});
  await slot('#refresh-stock').onclick();
  assert.equal(requests.at(-1),'GET /api/catalog/sample?refresh=1');
  assert.equal(slot('#order-stock').textContent,'库存待确认');
  assert.equal(slot('#pay').disabled,true);
  item.stockStatus='ready';
  await slot('#refresh-stock').onclick();
  assert.equal(slot('#order-stock').textContent,'已售罄');
  item.available=1;
  await slot('#refresh-stock').onclick();
  assert.equal(slot('#order-stock').textContent,'可售 1 份');
  assert.equal(slot('#pay').disabled,false);
});

test('refreshing stock preserves entered details, blocks a shortfall and allows restocked orders',async()=>{
  const {slot,quantity,product,requests}=await checkout([['upstream',3],['upstream',null]]);
  const stock=slot('#order-stock'),pay=slot('#pay'),details=slot('#buyer-form-fields');
  assert.match(slot('#dialog-content').innerHTML,/id="refresh-stock"/);
  details.value='保留收件资料';
  slot('#plus').onclick();
  product.variants[0].available=1;
  await slot('#refresh-stock').onclick();
  assert.match(stock.textContent,/可售\s*1\s*份/);
  assert.equal(quantity.valueAsNumber,2);
  assert.equal(pay.disabled,true);
  product.variants[0].available=5;
  await slot('#refresh-stock').onclick();
  assert.match(stock.textContent,/可售\s*5\s*份/);
  assert.equal(pay.disabled,false);
  assert.equal(quantity.valueAsNumber,2);
  assert.equal(details.value,'保留收件资料');
  assert.deepEqual(requests.slice(-2),['GET /api/catalog/sample','GET /api/catalog/sample']);
  assert.ok(!requests.some(route=>route.includes('/purchases')));
});

test('unknown upstream stock is distinct from unlimited inventory and an unmapped variant',async()=>{
  const {slot,form,license}=await checkout([['upstream',null],['unmapped',0]]);
  assert.match(slot('#order-stock').textContent,/未知/);
  assert.doesNotMatch(slot('#order-stock').textContent,/不限|null/);
  license.value='1';
  form.oninput();
  assert.match(slot('#order-stock').textContent,/暂停|未配置/);
  assert.equal(slot('#pay').disabled,true);
});

test('a changed mapping invalidates the open quote instead of selling the replacement SKU',async()=>{
  const {slot,product}=await checkout([['upstream',2]]);
  product.revision++;
  product.variants[0].available=9;
  await slot('#refresh-stock').onclick();
  assert.equal(slot('#pay').disabled,true);
  assert.match(slot('#order-stock').textContent,/重新打开/);
});

test('refreshing checkout distinguishes an explicit stop, a natural sellout and a restock',async()=>{
  const {slot,product}=await checkout([['upstream',3]]);
  const item=product.variants[0];
  Object.assign(item,{paused:true,available:0});
  await slot('#refresh-stock').onclick();
  assert.equal(slot('#pay').disabled,true);
  assert.match(slot('#order-stock').textContent,/暂停销售/);
  item.paused=false;
  await slot('#refresh-stock').onclick();
  assert.equal(slot('#pay').disabled,true);
  assert.match(slot('#order-stock').textContent,/已售罄/);
  item.available=2;
  await slot('#refresh-stock').onclick();
  assert.equal(slot('#pay').disabled,false);
  assert.match(slot('#order-stock').textContent,/可售 2 份/);
});
