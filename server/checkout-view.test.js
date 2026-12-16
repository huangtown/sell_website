'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {readFileSync}=require('node:fs');
const {join}=require('node:path');
const {runInNewContext}=require('node:vm');
const {createShop}=require('./http');

// Run the storefront and its real delivery cards without a browser or network.
function element() {
  return {
    dataset:{},children:[],setAttribute(){},
    append(...items) {this.children.push(...items);},
    prepend(...items) {this.children.unshift(...items);},
    replaceChildren(...items) {this.children=items;},
    querySelector(selector) {
      if (selector==='button' || selector==='.close-button') return element();
      for (const child of this.children) {
        if (selector==='.'+child.className) return child;
        const nested=child.querySelector?.(selector);
        if (nested) return nested;
      }
      return null;
    }
  };
}
async function openDelivery(account,number,request) {
  const root=element(),events=new EventTarget(),timers=new Set();
  const document={documentElement:element(),createElement:element,querySelectorAll:()=>[],
    querySelector:selector=>selector==='#store'?root:element()};
  const context={document,location:{hash:'#delivery/'+number},scrollTo(){},AbortController,AbortSignal,
    addEventListener:events.addEventListener.bind(events),
    setTimeout(fn) {timers.add(fn);return fn;},clearTimeout:fn=>timers.delete(fn),
    async fetch(url,{method,signal}) {
      const data=url==='/api/session'?{account}:await request(method+' '+url,root,signal);
      return Response.json(data);
    }};
  context.window=context;
  for (const file of ['delivery.js','online/main.js']) {
    runInNewContext(readFileSync(join(__dirname,'..',file),'utf8'),context,{filename:file});
  }
  await new Promise(resolve=>setImmediate(resolve));
  return {root,timers,events,location:context.location,async retry() {
    assert.equal(timers.size,1);
    await [...timers][0]();
  }};
}

test('pickup card renders before acknowledgement, survives a lost connection and unlocks a fresh checkout',async t=>{
  const shop=createShop({filename:':memory:',upstreamOptions:{purchaseMode:'mock',apiKey:'fake',
    pickupSecrets:{test:'local-test-only-'.repeat(3)},activePickupSecretVersion:'test',
    fetchImpl:()=>assert.fail('unexpected upstream request')}});
  t.after(()=>shop.db.close());
  const owner=await shop.users.create('ViewOwner','fixtures-demo','owner');
  const buyer=await shop.users.create('ViewBuyer','fixtures-demo');
  shop.financial.adjustBalance(owner,buyer.id,{operation:'add',amountCents:3000,note:'测试额度',requestId:'view-credit'});
  const product=shop.goods.save(owner,{name:'提货测试',category:'测试',listed:true,variants:[{name:'标准',priceCents:1000}]});
  shop.upstream.setProduct(owner,product.id,{revision:product.revision,upstreamProductId:'test-only'});
  const checkout=()=>shop.pay.prepareCheckout(buyer,{buyerId:buyer.id,productId:product.id});
  const pay=requestId=>shop.pay.purchase(buyer,{requestId,productId:product.id,sku:product.variants[0].id,
    quantity:1,revision:shop.goods.read(product.id).revision,amountCents:1000});
  const first=checkout(),paid=pay(first.requestId);
  const requests=[],displayed=[];
  const read='GET /api/orders/purchase/'+paid.number,seen='POST /api/purchases/'+paid.number+'/seen';
  const page=await openDelivery(buyer,paid.number,(route,root)=>{
    requests.push(route);
    if (route===read) return shop.orders.record(buyer,'purchase',paid.number);
    if (route===seen) {
      displayed.push(root.querySelector('.pickup-code-value'));
      if (displayed.length===1) throw new Error('offline');
      return shop.pay.acknowledgePurchase(buyer,paid.number);
    }
  });
  assert.equal(page.root.querySelector('.pickup-code-value')?.value,paid.pickupCode);
  assert.equal(page.root.querySelector('.delivery-primary').href,'/pickup#'+encodeURIComponent(paid.pickupCode));
  assert.ok(page.root.querySelector('.delivery-meta').innerHTML.includes(paid.number));
  assert.equal(checkout().number,paid.number);
  await page.retry();
  assert.equal(displayed[0].value,paid.pickupCode);
  assert.equal(displayed[1],displayed[0]);
  assert.deepEqual(requests,[read,seen,seen]);
  assert.equal(page.timers.size,0);
  assert.equal(shop.pay.wallet(buyer).balanceCents,2000);
  const second=checkout();
  assert.notEqual(second.requestId,first.requestId);
  const next=pay(second.requestId);
  assert.notEqual(next.number,paid.number);
  assert.notEqual(next.pickupCode,paid.pickupCode);
  assert.equal(shop.pay.wallet(buyer).balanceCents,1000);
  assert.deepEqual(shop.upstream.jobs(),[]);
});

test('local delivery keeps polling until failure and only acknowledges once',async()=>{
  const routes=[];
  let status='processing';
  const page=await openDelivery({role:'buyer'},'local',route=>{
    routes.push(route);
    return {snapshot:{number:'local',fulfillment:{status}}};
  });
  assert.ok(page.root.querySelector('.delivery-spinner'));
  status='failed';
  await page.retry();
  assert.equal(page.root.querySelector('.delivery-primary').textContent,'联系客服');
  assert.equal(page.timers.size,0);
  assert.deepEqual(routes,['GET /api/orders/purchase/local','POST /api/purchases/local/seen','GET /api/orders/purchase/local']);
});

test('pickup card for an uncertain order directs the buyer to review without placing another order',async()=>{
  const routes=[];
  const page=await openDelivery({role:'buyer'},'pending',route=>{
    routes.push(route);
    return {snapshot:{number:'pending',quantity:1,fees:[],pickup:{state:'review',code:'SAMPLE',url:'/pickup#SAMPLE'},
      fulfillment:{status:'review'}}};
  });
  assert.match(page.root.querySelector('.pickup-code-instruction').textContent,/待商家核对/);
  assert.equal(page.root.querySelector('.pickup-code-value').value,'SAMPLE');
  assert.equal(page.timers.size,0);
  assert.deepEqual(routes,['GET /api/orders/purchase/pending','POST /api/purchases/pending/seen']);
});

test('a card that cannot render is recoverable and never acknowledged as viewed',async()=>{
  const routes=[];
  const page=await openDelivery({role:'buyer'},'broken',route=>{
    routes.push(route);
    return {snapshot:{pickup:{code:'invalid'},fees:null}};
  });
  assert.match(page.root.innerHTML,/重新读取/);
  assert.equal(page.timers.size,0);
  assert.deepEqual(routes,['GET /api/orders/purchase/broken']);
});

test('leaving an order cancels its request and ignores a late response',async()=>{
  const routes=[],late=Promise.withResolvers();
  const order=code=>({snapshot:{fees:[],pickup:{code}}});
  let oldSignal;
  const page=await openDelivery({role:'buyer'},'old',(route,root,signal)=>{
    routes.push(route);
    if (route==='GET /api/orders/purchase/old') {
      oldSignal=signal;
      return late.promise;
    }
    return order('new');
  });
  page.location.hash='#delivery/new';
  page.events.dispatchEvent(new Event('hashchange'));
  assert.equal(oldSignal.aborted,true);
  await new Promise(resolve=>setImmediate(resolve));
  late.resolve(order('old'));
  await new Promise(resolve=>setImmediate(resolve));
  page.events.dispatchEvent(new Event('online'));
  assert.equal(page.root.querySelector('.pickup-code-value').value,'new');
  assert.equal(page.timers.size,0);
  assert.deepEqual(routes,['GET /api/orders/purchase/old','GET /api/orders/purchase/new','POST /api/purchases/new/seen']);
});

const orderNumber='FD-'+'A'.repeat(32);
const submitEvent={preventDefault(){}};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const nodes=root=>[root,...root.children.flatMap(nodes)];
const labels=root=>nodes(root).map(item=>item.textContent).join(' ');

// Supply the static table and dialog slots normally created from HTML. The
// actual storefront, order-center actions and request bodies run unmodified.
async function openOrder(role,status='review') {
  const merchant=role!=='buyer',path=(merchant?'/api/staff':'/api')+'/orders/purchase';
  const posts=[],slots=new Map();
  const slot=key=>{
    if (!slots.has(key)) slots.set(key,element());
    return slots.get(key);
  };
  const root=slot('#store'),dialog=slot('#shop-dialog'),holder=slot('.om-detail');
  Object.assign(dialog,{querySelector:slot,showModal(){this.open=true;},classList:{add(){}}});
  Object.assign(root,{querySelector:slot,querySelectorAll:()=>[]});
  Object.assign(slot('.om-pages'),{querySelector:slot,querySelectorAll:()=>[element(),element()]});
  slot('tbody').insertRow=function() {
    const row=element();
    row.insertCell=()=>{const cell=element();row.append(cell);return cell;};
    this.append(row);
    return row;
  };
  const document={documentElement:element(),querySelector:slot,querySelectorAll:()=>[],
    createElement:tag=>({...element(),tag,isConnected:true,value:''})};
  const context={document,location:{hash:merchant?'#merchant-orders':'#orders'},URLSearchParams,
    Option:function(text,value){return {text,value};},scrollTo(){},addEventListener(){},setTimeout(){},clearTimeout(){},
    async fetch(url,options) {
      if (url==='/api/session') return Response.json({account:{role,id:role,username:role}});
      const summary={kind:'purchase',number:orderNumber,status,amount:23,buyer:'Example',quantity:1};
      if (url.startsWith(path+'?')) return Response.json({rows:[summary],count:1,overall:1,totalCents:status==='refunded'?0:2300,pages:1,page:1});
      if (url===path+'/'+orderNumber) return Response.json({summary,canRefund:status==='review',requiresRefundConfirmation:true,
        snapshot:{fulfillment:{status},refund:status==='refunded'?{amountCents:2300,adjustmentId:'WA-DEMO',createdAt:1}:undefined}});
      posts.push({url,method:options.method,body:JSON.parse(options.body)});
      status='refunded';
      return Response.json({state:status});
    }};
  context.window=context;
  for (const file of ['order-center.js','online/main.js']) {
    runInNewContext(readFileSync(join(__dirname,'..',file),'utf8'),context,{filename:file});
  }
  await tick();
  await nodes(slot('tbody')).find(item=>item.textContent==='详情').onclick();
  return {holder,posts,form:()=>nodes(holder).find(item=>item.tag==='form')};
}

test('only owner and finance can submit a verified cancellation from a review order',async()=>{
  for (const role of ['owner','finance','operations','support','buyer']) {
    const view=await openOrder(role);
    const form=view.form();
    if (!['owner','finance'].includes(role)) {assert.equal(form,undefined);continue;}
    assert.match(labels(form),/已核实上游未成交/);
    const reason=nodes(form).find(node=>node.tag==='textarea'),check=nodes(form).find(node=>node.type==='checkbox');
    reason.value='核对未成交';
    await form.onsubmit(submitEvent);
    check.checked=true;
    reason.value=' ';
    await form.onsubmit(submitEvent);
    assert.equal(view.posts.length,0);
    reason.value='核对未成交';
    await Promise.all([form.onsubmit(submitEvent),form.onsubmit(submitEvent)]);
    await tick();
    assert.deepEqual(view.posts,[{url:'/api/staff/orders/purchase/'+orderNumber+'/refund',method:'POST',
      body:{amountCents:2300,reason:'核对未成交',confirmedNotPurchased:true}}]);
    assert.equal(view.form(),undefined);
    assert.match(labels(view.holder),/已退回余额/);
  }
});

test('a refunded order shows a receipt in history and no code on the old delivery page',async()=>{
  const {holder}=await openOrder('buyer','refunded');
  assert.match(labels(holder),/退回余额.*¥23\.00.*退额时间.*WA-DEMO/);
  assert.doesNotMatch(labels(holder),/打开交付页|取消订单并退回|内部记录/);
  const page=await openDelivery({role:'buyer'},orderNumber,()=>({snapshot:{number:orderNumber,fees:[],
    amount:23,unitCents:2300,quantity:1,fulfillment:{status:'refunded'}}}));
  assert.equal(page.root.querySelector('.delivery-page').dataset.status,'refunded');
  assert.match(labels(page.root),/退回店内余额.*已作废/);
  assert.equal(page.root.querySelector('.pickup-code-value'),null);
  assert.equal(page.timers.size,0);
});

test('submitting a revoked code reports a final refund without rendering goods or polling',async()=>{
  const controls={},requests=[],timers=[];
  const document={querySelector:key=>controls[key]??=element(),createElement:element};
  runInNewContext(readFileSync(join(__dirname,'..','pickup.js'),'utf8'),{document,location:{hash:'#MOCK-REVOKED'},
    clearTimeout(){},setTimeout(fn){timers.push(fn);},async fetch(url,options) {
      requests.push([url,JSON.parse(options.body).code]);
      return Response.json({number:orderNumber,state:'refunded'});
    }});
  await controls['#pickup-form'].onsubmit(submitEvent);
  assert.deepEqual(requests,[['/api/pickup/redeem','MOCK-REVOKED'],['/api/pickup/status','MOCK-REVOKED']]);
  assert.match(controls['#pickup-status'].textContent,/已退回店内余额.*已作废/);
  assert.equal(controls['#pickup-status'].dataset.state,'refunded');
  assert.ok(controls['#pickup-order'].textContent.includes(orderNumber));
  assert.equal(controls['#pickup-result'].hidden,true);
  assert.equal(timers.length,0);
});
