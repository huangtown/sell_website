'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

async function stockPage({enabled=true}={}) {
  const nodes=new Map(),calls=[];
  function slot(selector) {
    if (!nodes.has(selector)) nodes.set(selector,{
      dataset:{},querySelector:slot,querySelectorAll:()=>[],setAttribute(){}
    });
    return nodes.get(selector);
  }
  const root=slot('root'),tab=slot('tab'),limits=slot('#stock-limits'),form=slot('form');
  const mapping=slot('mapping'),ids=slot('.upstream-ids'),view=slot('#merchant-body');
  const variant={sku:'SKU-TEST',name:'标准版',enabled:true,upstreamProductId:'TEST'};
  const product={productId:'PRODUCT-TEST',name:'测试服务',revision:3,fulfillmentMode:'upstream',variants:[variant]};
  const link={dataset:{sku:variant.sku},value:variant.upstreamProductId};
  view.querySelectorAll=key=>key==='.upstream-product-form'?[mapping]:[];
  ids.querySelectorAll=()=>[link];
  mapping.elements={fulfillmentMode:{value:'upstream'}};
  mapping.dataset={product:product.productId,revision:String(product.revision)};
  tab.dataset.tab='upstream';
  root.querySelectorAll=key=>key==='[data-tab]'?[tab]:[];
  limits.isConnected=true;
  limits.querySelectorAll=key=>key==='[data-limit]'?[form]:[];
  form.dataset.limit='0';
  const input={value:'',get valueAsNumber(){return this.value===''?NaN:Number(this.value);}};
  form.elements={stockCount:input};
  form.reportValidity=()=>true;
  const stamp=Date.now();
  const row={upstreamProductId:'TEST',available:4,paused:false,pending:3,revision:1,manualAvailable:4,
    updatedAt:stamp,stockStatus:'ready',supplierAvailable:11,checkedAt:stamp};
  const sync={enabled,state:enabled?'ready':'off',checkedAt:stamp};
  const context={window:{}};
  runInNewContext(readFileSync(join(__dirname,'../online/merchant.js'),'utf8'),context);
  context.window.FoldOnlineMerchant.mount(root,{
    account:{role:'owner',username:'test'},alive:()=>true,escape:String,
    async call(path,method,data) {
      if (path==='/staff/catalog') return [];
      if (path==='/staff/upstream/products') return {products:[product],jobs:[],stock:[{...row}],stockSync:{...sync}};
      calls.push({path,method,data:{...data}});
      if (path==='/staff/upstream/products/'+product.productId) {
        assert.equal(method,'PUT');
        return {...product,revision:4,variants:[{...variant,upstreamProductId:data.upstreamProductId}]};
      }
      if (method==='POST' || method===undefined) return {rows:[{...row}],stockSync:{...sync}};
      assert.equal(method,'PUT');
      assert.equal(data.revision,row.revision);
      assert.equal(data.expectedPending,row.pending);
      row.revision++;
      row.manualAvailable=data.followSupplier?null:data.available;
      row.paused=data.available===0;
      row.available=Math.min(row.manualAvailable ?? Infinity,Math.max(0,row.supplierAvailable-row.pending));
      return {...row};
    }
  });
  await new Promise(resolve=>setImmediate(resolve));
  await tab.onclick();
  return {slot,calls,row,sync,refresh:()=>slot('#reload-stock').onclick(),map:async id=>{
    link.value=id;
    await mapping.onsubmit({preventDefault(){}});
  },edit:async value=>{
    input.value=String(value);
    input.oninput();
    await form.onsubmit({preventDefault(){}});
  }};
}

test('linked inventory shows the supplier count, pending units, store cap and final quantity separately',async()=>{
  const {slot,calls,row,refresh,edit}=await stockPage();
  assert.match(slot('#stock-info').textContent,/已同步/);
  assert.match(slot('[data-updated]').textContent,/上游查询/);
  assert.equal(slot('[data-supplier]').textContent,'11 份');
  assert.equal(slot('[data-pending]').textContent,'3 份');
  assert.equal(slot('[data-limit-value]').textContent,'4 份');
  assert.equal(slot('[data-current]').textContent,'可售 4 份');
  const follow=slot('[data-follow]');
  assert.equal(follow.hidden,false);
  await follow.onclick();
  assert.deepEqual(calls[0],{path:'/staff/upstream/stock',method:'PUT',
    data:{upstreamProductId:'TEST',followSupplier:true,expectedPending:3,revision:1}});
  assert.equal(slot('[data-limit-value]').textContent,'跟随上游');
  assert.equal(slot('[data-current]').textContent,'可售 8 份');
  assert.equal(follow.hidden,true);
  await edit(0);
  assert.equal(follow.hidden,true);
  await follow.onclick();
  assert.equal(calls.length,2);
  row.supplierAvailable=20;
  await refresh();
  assert.deepEqual(calls[2],{path:'/staff/upstream/stock/refresh',method:'POST',data:{}});
  assert.equal(slot('[data-supplier]').textContent,'20 份');
  assert.match(slot('[data-current]').textContent,/已暂停销售/);
  await edit(30);
  assert.equal(slot('[data-current]').textContent,'可售 17 份');
  assert.equal(follow.hidden,false);
});

test('saving a supplier binding forces a fresh read when synchronization is enabled',async()=>{
  const linked=await stockPage();
  await linked.map('NEW-TEST');
  assert.deepEqual(linked.calls.map(({path,method})=>[method,path]),[
    ['PUT','/staff/upstream/products/PRODUCT-TEST'],
    ['POST','/staff/upstream/stock/refresh']
  ]);
  const manual=await stockPage({enabled:false});
  assert.match(manual.slot('#stock-info').textContent,/上游库存同步未启用/);
  await manual.map('NEW-TEST');
  assert.deepEqual(manual.calls.map(({path,method})=>[method,path]),[
    ['PUT','/staff/upstream/products/PRODUCT-TEST'],
    [undefined,'/staff/upstream/stock']
  ]);
});

test('missing products or failed queries are distinct from a legitimate zero and recover on refresh',async()=>{
  const {slot,row,sync,refresh}=await stockPage();
  row.available=0;
  for (const [state,pattern] of [['failed',/查询失败/],['missing',/库存缺失/],['stale',/过期/],['missing_key',/密钥/]]) {
    sync.state=state==='missing'?'ready':state;
    row.stockStatus=state;
    await refresh();
    assert.match(slot('#stock-info').textContent,pattern);
    assert.equal(slot('#stock-info').dataset.warning,'true');
    assert.equal(slot('[data-supplier]').textContent,'—');
    assert.match(slot('[data-current]').textContent,/暂不可售/);
  }
  row.stockStatus=sync.state='ready';
  row.supplierAvailable=0;
  await refresh();
  assert.equal(slot('#stock-info').dataset.warning,'false');
  assert.equal(slot('[data-supplier]').textContent,'0 份');
  assert.match(slot('[data-current]').textContent,/已售罄/);
});
