'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

// Run the same three catalog scripts used by the storefront, with no server or browser.
const context={window:{}};
for (const file of ['catalog-filters.js','ledger.js','gallery.js','studio.js']) {
  runInNewContext(readFileSync(join(__dirname,'..',file),'utf8'),context,{filename:file});
}
function catalog(layout,variants) {
  const nodes=new Map(),orders=[];
  function find(key) {
    if (!nodes.has(key)) nodes.set(key,{
      querySelector:find,querySelectorAll:()=>[],dataset:{},style:{setProperty(){}},
      parentElement:{classList:{toggle(){}}},focus(){},addEventListener(type,fn){this[type]=fn;}
    });
    return nodes.get(key);
  }
  context.window.views[layout](find('root'),{
    products:[{name:'样品',price:1,id:'sku-test',variants}],
    mountFilters:(_,render)=>render([0]),buy:(id,index)=>orders.push([id,index])
  });
  const [selector,property]={
    gallery:['.ga-grid','index'],studio:['.st-workspace','stProduct'],ledger:['.ld-rows','item']
  }[layout];
  const button={dataset:{[property]:'0'},hasAttribute:key=>key==='data-st-product'};
  find(selector).click({target:{closest:()=>button}});
  return {orders,find,html:find(layout==='studio'?'.st-catalog':selector).innerHTML};
}

for (const layout of ['ledger','gallery','studio']) {
  test(layout+' shows inventory by variant, escapes labels and starts on an available option',()=>{
    const {html,orders}=catalog(layout,[
      {name:'基础',price:1,available:0,stockType:'local'},
      {name:'待查',price:2,available:null,stockType:'upstream'},
      {name:'<样品>',price:3,available:7,stockType:'upstream'},
      {name:'共享库存',price:4,available:7,stockType:'upstream'},
      {name:'数字版',price:5,available:null,stockType:'shared'},
      {name:'待配置',price:6,available:0,stockType:'unmapped'}
    ]);
    assert.match(html,/已售罄/);
    assert.match(html,/库存未知/);
    assert.match(html,/暂停销售/);
    assert.match(html,/库存不限/);
    assert.match(html,/&lt;样品&gt;/);
    assert.doesNotMatch(html,/<样品>|可售 14 份|可售 null/);
    assert.equal((html.match(/data-stock="ready">可售 7 份/g)||[]).length,2);
    assert.deepEqual(orders,[['sku-test',2]]);
  });
  test(layout+' handles unknown, sold out and legacy variants without inventing a stock count',()=>{
    const unknown=catalog(layout,[{name:'待查',price:1,available:null,stockType:'upstream'}]);
    assert.match(unknown.html,/库存未知/);
    assert.deepEqual(unknown.orders,[['sku-test',0]]);
    const empty=catalog(layout,[{name:'标准',price:1,available:0,stockType:'local'}]);
    assert.match(empty.html,/已售罄/);
    if (layout==='ledger') assert.match(empty.find('.ld-detail').innerHTML,/class="ld-buy" type="button" disabled/);
    if (layout==='studio') assert.equal(empty.find('.st-buy').disabled,true);
    const legacy=catalog(layout,[{name:'旧规格',price:1}]);
    assert.doesNotMatch(legacy.html,/catalog-quantit|库存未知|已售罄/);
    assert.deepEqual(legacy.orders,[['sku-test',0]]);
  });
}
