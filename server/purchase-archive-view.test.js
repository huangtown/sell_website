'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');

const script=readFileSync(join(__dirname,'..','online','purchases.js'),'utf8');
const base='/staff/upstream/purchases';
const record={id:17,number:'FD-EXAMPLE',purchaseReference:'UP-17',upstreamProductId:'PRODUCT-01',
  title:'<样品>',variant:'标准版',quantity:2,buyer:'TestBuyer',date:1795000000000,attempt:2,
  source:'upstream',state:'succeeded',orderState:'succeeded',httpStatus:200,hasJson:true};
const page={rows:[record],page:1,pages:2,total:22};
const event={preventDefault(){}};

// Supply just the DOM slots used by the real merchant script, without a browser or network.
async function mount({list=()=>page,detail=()=>record,copy=()=>{},initialQuery=''}={}) {
  const paths=[],nodes=new Map();
  function node(selector) {
    if (!nodes.has(selector)) nodes.set(selector,{
      value:'',isConnected:true,querySelector:node,querySelectorAll:key=>[node(key)],
      replaceChildren(){this.innerHTML='';this.textContent='';},focus(){this.focused=true;}
    });
    return nodes.get(selector);
  }
  const dialog=node('dialog'),form=node('.pa-filter');
  form.elements={q:node('q'),state:node('state')};
  node('[data-record]').dataset={record:'0'};
  node('[data-related]').dataset={related:'0'};
  dialog.addEventListener=(type,fn)=>{dialog[type]=fn;};
  const ctx={window:{},URLSearchParams,AbortController,navigator:{clipboard:{writeText:copy}}};
  runInNewContext(script,ctx,{filename:'online/purchases.js'});
  await ctx.window.FoldPurchaseArchive.mount(node('view'),{
    show(){dialog.open=true;},dialog,alive:()=>true,initialQuery,
    escape:value=>String(value).replaceAll('<','&lt;').replaceAll('>','&gt;'),
    async call(path,method='GET',input,signal) {
      paths.push(path);
      assert.equal(method,'GET');
      if (path.startsWith(base+'?')) return list(new URLSearchParams(path.split('?')[1]));
      assert.equal(path,base+'/'+record.id);
      return detail(signal);
    }
  });
  return {node,form,dialog,paths};
}

test('archive supports query, outcome, page, all attempts for an order and reset without loading payloads',async()=>{
  const {node,form,paths}=await mount({initialQuery:record.number});
  const query=()=>new URLSearchParams(paths.at(-1).split('?')[1]);
  assert.equal(query().get('q'),record.number);
  assert.equal(node('q').value,record.number);
  const html=node('#pa-results').innerHTML;
  assert.match(html,/&lt;样品&gt;/);
  assert.match(html,/UP-17/);
  assert.match(html,/第 2 次/);
  assert.match(html,/HTTP 200/);
  assert.doesNotMatch(html,/<样品>|<pre>/);
  node('q').value='ABC + & 查单';
  node('state').value='review';
  await form.onsubmit(event);
  assert.equal(query().get('q'),'ABC + & 查单');
  assert.equal(query().get('state'),'review');
  await node('[data-next]').onclick();
  assert.equal(query().get('page'),'2');
  assert.equal(query().get('state'),'review');
  await node('[data-related]').onclick();
  assert.equal(query().get('q'),record.number);
  assert.equal(query().get('state'),'');
  assert.equal(query().get('page'),'1');
  await form.onreset(event);
  assert.equal(query().get('q'),'');
  assert.ok(paths.every(path=>path.startsWith(base+'?')));
});

test('archive list and detail show the HTTP code separately from the purchase outcome',async()=>{
  const error={...record,httpStatus:500,state:'review',orderState:'review',errorCode:'upstream_http_transient'};
  const {node}=await mount({list:()=>({...page,rows:[error,{...error,httpStatus:200}]}),detail:()=>error});
  const html=node('#pa-results').innerHTML;
  assert.match(html,/HTTP 状态/);
  assert.match(html,/HTTP 500.*上游服务器内部错误/);
  assert.match(html,/HTTP 200.*上游已响应/);
  assert.equal((html.match(/待核对/g)||[]).length,2);
  assert.doesNotMatch(html,/已交付|成功/);
  await node('[data-record]').onclick();
  assert.match(node('.pa-detail').innerHTML,/500 · 上游服务器内部错误/);
});

test('no HTTP status is invented for missing responses, manual entries or mock receipts',async()=>{
  const rows=[
    {...record,httpStatus:null,errorCode:'upstream_network_error'},
    {...record,httpStatus:null,source:'manual'},
    {...record,httpStatus:null,source:'mock'},
    {...record,httpStatus:null,source:'legacy'},
    {...record,httpStatus:599}
  ];
  const {node}=await mount({list:()=>({...page,rows})});
  const html=node('#pa-results').innerHTML;
  assert.match(html,/未收到响应/);
  assert.match(html,/未记录/);
  assert.equal((html.match(/不适用/g)||[]).length,2);
  assert.match(html,/HTTP 599/);
  assert.doesNotMatch(html,/HTTP (?:0|200|null|undefined)/);
});

test('formatted preview and explicit copying preserve the exact archived JSON, including long integers',async()=>{
  const raw='{"purchase_id":12345678901234567890,"cost":1.230,"info":["</pre><img>",{},[]],"key":"[已遮盖]"}';
  const copies=[];
  const {node,dialog}=await mount({detail:()=>({...record,jsonText:raw,redacted:true}),copy:value=>copies.push(value)});
  await node('[data-record]').onclick();
  const holder=node('.pa-json'),pre=node('pre');
  assert.match(holder.innerHTML,/上游响应 JSON/);
  assert.match(holder.innerHTML,/敏感字段已遮盖/);
  assert.doesNotMatch(holder.innerHTML,/<img>|1234567890/);
  assert.match(pre.textContent,/\n  "purchase_id": 12345678901234567890,/);
  assert.match(pre.textContent,/"cost": 1\.230,/);
  assert.deepEqual(JSON.parse(pre.textContent),JSON.parse(raw));
  assert.deepEqual(copies,[]);
  await node('[data-copy]').onclick();
  assert.deepEqual(copies,[raw]);
  node('[data-format]').onclick();
  assert.equal(pre.textContent,raw);
  dialog.close();
  assert.equal(node('.pa-detail').innerHTML,'');
});

test('manual, mock and legacy details distinguish their sources and absent bodies',async()=>{
  for (const [source,label] of [['manual',/人工补录内容/],['mock',/模拟响应/],['legacy',/历史交付数据/]]) {
    const {node}=await mount({detail:()=>({...record,source,jsonText:'{}'})});
    await node('[data-record]').onclick();
    assert.match(node('.pa-json').innerHTML,label);
  }
  const {node}=await mount({detail:()=>({...record,source:'legacy',hasJson:false,jsonText:null})});
  await node('[data-record]').onclick();
  assert.match(node('.pa-json').textContent,/保留上述摘要/);
  assert.equal(node('[data-copy]').onclick,undefined);
});

test('stale searches and responses arriving after dialog close cannot display old results',async()=>{
  const old=Promise.withResolvers(),receipt=Promise.withResolvers();
  let signal;
  const {node,form,dialog}=await mount({list:params=>params.get('q')==='old'?old.promise:page,
    detail:value=>{signal=value;return receipt.promise;}});
  node('q').value='old';
  const pending=form.onsubmit(event);
  await form.onreset(event);
  old.resolve({rows:[],total:0,page:1,pages:1});
  await pending;
  assert.match(node('#pa-results').innerHTML,/UP-17/);
  const loading=node('[data-record]').onclick();
  dialog.open=false;
  dialog.close();
  assert.equal(signal.aborted,true);
  receipt.resolve({...record,jsonText:'{"private":"sample"}'});
  await loading;
  assert.equal(node('pre').textContent,undefined);
});
test('merchant can look up a supplier code from the task list and keep the local order for follow-up',async()=>{
  const slots=new Map();
  function node(key) {
    if (!slots.has(key)) slots.set(key,{querySelector:node,querySelectorAll:()=>[],dataset:{},setAttribute(){}});
    return slots.get(key);
  }
  const tab=node('tab'),root=node('root'),body=node('#merchant-body'),search=node('#upstream-search');
  root.querySelectorAll=key=>key==='[data-tab]'?[tab]:[];
  tab.dataset.tab='upstream';
  search.elements={number:{value:' ORDER+6789XYZ '}};
  const queries=[],context={window:{}};
  runInNewContext(script,context,{filename:'online/purchases.js'});
  runInNewContext(readFileSync(join(__dirname,'../online/merchant.js'),'utf8'),context);
  context.window.FoldOnlineMerchant.mount(root,{account:{role:'owner',username:'test'},alive:()=>true,escape:String,
    async call(path) {
      if (path==='/staff/catalog') return [];
      queries.push(path);
      return {products:[],stock:[],jobs:queries.length===1?[]:[
        {number:'FD-SAMPLE',purchaseReference:'ORDER+6789XYZ',state:'review',attempts:1,quantity:1,httpStatus:500}
      ]};
    }});
  await tab.onclick();
  assert.match(body.innerHTML,/本店订单号或上游采购单号/);
  assert.doesNotMatch(body.innerHTML,/name="number"[^>]*pattern=/);
  search.onsubmit({preventDefault(){}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(queries.at(-1),'/staff/upstream/products?number=ORDER%2B6789XYZ');
  assert.match(body.innerHTML,/上游单号 ORDER\+6789XYZ/);
  assert.match(body.innerHTML,/HTTP 500.*上游服务器内部错误/);
  assert.match(body.innerHTML,/data-archive="FD-SAMPLE"/);
});
