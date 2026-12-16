'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

test('merchant can distinguish a sellout from a deliberate pause and explicitly reopen sales',async()=>{
  const nodes=new Map();
  function slot(selector) {
    if (!nodes.has(selector)) nodes.set(selector,{
      dataset:{},querySelector:slot,querySelectorAll:()=>[],setAttribute(){}
    });
    return nodes.get(selector);
  }
  const root=slot('root'),tab=slot('tab'),limits=slot('#stock-limits'),form=slot('form');
  tab.dataset.tab='upstream';
  root.querySelectorAll=key=>key==='[data-tab]'?[tab]:[];
  limits.isConnected=true;
  limits.querySelectorAll=key=>key==='[data-limit]'?[form]:[];
  form.dataset.limit='0';
  const input={value:'',get valueAsNumber(){return this.value===''?NaN:Number(this.value);}};
  form.elements={stockCount:input};
  form.reportValidity=()=>true;
  const row={upstreamProductId:'TEST',available:0,paused:false,pending:1,revision:1};
  const changes=[];
  const context={window:{}};
  runInNewContext(readFileSync(join(__dirname,'../online/merchant.js'),'utf8'),context);
  context.window.FoldOnlineMerchant.mount(root,{
    account:{role:'owner',username:'test'},alive:()=>true,escape:String,
    async call(path,method,data) {
      if (path==='/staff/catalog') return [];
      if (path==='/staff/upstream/products') return {products:[],jobs:[],stock:[{...row}]};
      assert.equal(path,'/staff/upstream/stock');
      if (method!=='PUT') return {rows:[{...row}]};
      changes.push(data.available);
      assert.equal(data.revision,row.revision);
      assert.equal(data.expectedPending,row.pending);
      Object.assign(row,{available:data.available,paused:data.available===0,revision:row.revision+1});
      return {...row};
    }
  });
  await new Promise(resolve=>setImmediate(resolve));
  await tab.onclick();
  const edit=value=>{input.value=value;input.oninput();};
  const submit=()=>form.onsubmit({preventDefault(){}});
  const label=slot('[data-current]'),action=slot('[type=submit]'),status=slot('[role=status]');
  assert.match(label.textContent,/已售罄/);
  edit('0');
  assert.equal(action.textContent,'暂停销售');
  await submit();
  assert.match(status.textContent,/退额不会恢复销售/);
  row.pending=0;
  row.revision++;
  await slot('#reload-stock').onclick();
  assert.match(label.textContent,/已暂停销售/);
  assert.equal(label.dataset.paused,'true');
  edit('6');
  assert.equal(action.textContent,'恢复销售');
  await submit();
  assert.equal(label.textContent,'可售 6 份');
  assert.equal(label.dataset.paused,'false');
  assert.match(status.textContent,/已恢复销售/);
  assert.deepEqual(changes,[0,6]);
});
