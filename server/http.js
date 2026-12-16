'use strict';
const http=require('node:http');
const net=require('node:net');
const {timingSafeEqual,createHmac}=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const {openStore,verifyMode,environment,defaultPath,sandboxPath,alipaySandboxPath,id,now,requireThat,ShopError}=require('./database');
const {accounts,sessionMs}=require('./accounts');
const {catalog}=require('./catalog');
const {commerce}=require('./commerce');
const {finance:financeService}=require('./finance');
const {orderReads}=require('./order-reads');
const {orderRefunds}=require('./order-refunds');
const {purchaseArchive}=require('./purchase-archive');
const {supplierInventory}=require('./supplier-inventory');
const {stockSettings}=require('./stock-settings');
const {fulfillment}=require('./fulfillment');
const {managedUpstream,configuredPurchaseMode}=require('./upstream-fulfillment');
const {purchaseSettings}=require('./purchase-settings');
const {loadConfigured,orderPattern,notifyPath,returnPath}=require('./alipay');
const {alipayRecharges}=require('./alipay-recharges');
const {contactSettings}=require('./contact');
const rules=require('./rules');

const assetRoot=path.resolve(__dirname,'..');
const shared=['store.css','ledger.css','gallery.css','studio.css','order-card.css','account-ui.css','buyer-fields.css',
  'cashier.css','delivery.css','order-center.css','field-editor.css','ledger.js','gallery.js','studio.js','account-ui.js',
  'buyer-fields.js','cashier.js','delivery.js','delivery-format.js','order-center.js','field-editor.js','delivery-editor.js',
  'catalog-filters.js','pickup.css','pickup.js'];
const online=['main.js','merchant.js','account.js','team.js','contact.js','online.css','pickup.html','purchases.js','purchases.css',
  'notice-markdown.js','vendor/markdown-it.min.js','vendor/THIRD-PARTY-NOTICES.txt'];
const staticFiles=new Map([['/',path.join(assetRoot,'online','index.html')],['/index.html',path.join(assetRoot,'online','index.html')],
  ['/pickup',path.join(assetRoot,'online','pickup.html')],
  ['/pickup/',path.join(assetRoot,'online','pickup.html')],
  ['/store.css',path.join(assetRoot,'store.css')],['/delivery.css',path.join(assetRoot,'delivery.css')],
  ['/pickup.css',path.join(assetRoot,'pickup.css')],['/pickup.js',path.join(assetRoot,'pickup.js')],
  ...shared.map(f=>['/assets/'+f,path.join(assetRoot,f)]),...online.map(f=>['/online/'+f,path.join(assetRoot,'online',f)])]);
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8',
  '.txt':'text/plain; charset=utf-8'};
const cookieName='fold_session';
const operators=['owner','operations'];
const finance=['owner','finance'];
const staff=['owner','operations','finance','support'];
const buyers=['buyer'];
const maxBody=8*1024*1024;
const headerPolicy="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function sessionToken(req) {
  return (req.headers.cookie||'').split(';').map(v=>v.trim()).find(v=>v.startsWith(cookieName+'='))?.slice(cookieName.length+1);
}
function cookie(token,external) {
  return cookieName+'='+token+'; HttpOnly; SameSite='+(external?'Lax; Secure':'Strict')+'; Path=/; Max-Age='+(token?sessionMs/1000:0);
}
function shopOrigin(publicOrigin,alipayOrigin) {
  function parse(value) {
    if (!value) return null;
    const url=typeof value==='string' && /^https:\/\/[^/?#\\@\s]+\/?$/i.test(value) && URL.parse(value);
    requireThat(url && /^[a-z0-9.[\]:-]+$/.test(url.hostname) && url.port!=='0',400,
      'FOLD_PUBLIC_ORIGIN 应为单个 HTTPS 站点地址，可包含端口，不能包含凭据、路径、查询或片段。');
    return url;
  }
  const site=parse(publicOrigin),payment=parse(alipayOrigin);
  requireThat(!site || !payment || site.origin===payment.origin,400,'FOLD_PUBLIC_ORIGIN 与支付宝回调站点地址不一致。');
  return site || payment;
}
function requestUrl(req,external) {
  const host=req.headers.host?.toLowerCase();
  const publicHost=external && (host===external.host || (!external.port && host===external.host+':443'));
  const local=/^(localhost|127\.0\.0\.1)(:\d{1,5})?$/.test(host) && URL.parse('http://'+host);
  requireThat(publicHost || local,400,'请通过配置的店铺地址访问。');
  // A proxy may replace Host with the loopback address but preserve the browser's exact Origin.
  const base=publicHost || (external && req.headers.origin===external.origin) ? external : local;
  const url=URL.parse(req.url,base);
  requireThat(url && url.origin===base.origin && /^\/(?![\/\\])/.test(req.url),400,'请求地址无效。');
  return url;
}
function response(res,data,status=200) {
  res.writeHead(status,{'content-type':'application/json; charset=utf-8'});
  res.end(JSON.stringify(data));
}
async function readBody(req,limit) {
  requireThat(!req.headers['content-length'] || Number(req.headers['content-length'])<=limit,413,'提交的内容超出限制。');
  let size=0;
  const chunks=[];
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    size+=chunk.length;
    requireThat(size<=limit,413,'提交的内容超出限制。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
async function json(req) {
  requireThat(/^application\/json(?:;|$)/i.test(req.headers['content-type']||''),415,'需要 JSON 请求。');
  const raw=await readBody(req,maxBody);
  try {
    const value=JSON.parse(raw);
    if (rules.isObject(value)) return {value,raw};
  } catch {}
  throw new ShopError(400,'请求格式有误。');
}
function guardSignature(req,raw,secret) {
  const sent=req.headers['x-fold-test-signature'];
  const date=req.headers['x-fold-test-time'];
  requireThat(typeof sent==='string' && /^[a-f0-9]{64}$/.test(sent) &&
    typeof date==='string' && /^\d{13}$/.test(date) && Math.abs(now()-Number(date))<=300000,401,'测试通知签名无效。');
  const valid=createHmac('sha256',secret).update(date+'.'+raw).digest();
  requireThat(timingSafeEqual(valid,Buffer.from(sent,'hex')),401,'测试通知签名无效。');
}

function createShop({filename,sandbox=false,alipay,alipaySandboxCheckout=false,testSecret,seed=false,logger=console.error,upstreamOptions,
  publicOrigin=process.env.FOLD_PUBLIC_ORIGIN}={}) {
  requireThat(!sandbox || !alipay,400,'测试模拟和支付宝沙箱必须独立运行。');
  const external=sandbox?null:shopOrigin(publicOrigin,alipay?.publicOrigin);
  const mode=sandbox?'sandbox':alipay?'alipay-sandbox':'payments_off';
  const databasePath=filename || process.env.FOLD_DB || (sandbox?sandboxPath:alipay?alipaySandboxPath:defaultPath);
  const db=openStore(databasePath);
  try { verifyMode(db,mode); }
  catch (error) { db.close();throw error; }
  const users=accounts(db);
  const configuredMode=configuredPurchaseMode({sandbox,alipay});
  const stockSwitch=process.env.FOLD_UPSTREAM_STOCK_SYNC;
  // Purchasing and read-only inventory are independent. Never use a real
  // network transport in a demo environment, even if production variables exist.
  const simulated=!!sandbox || !!alipay || upstreamOptions?.purchaseMode==='mock';
  const apiKey=upstreamOptions?.apiKey ?? process.env.FOLD_UPSTREAM_API_KEY;
  const purchaseConfig=purchaseSettings(db,{
    filename:databasePath,available:!simulated,purchaseMode:upstreamOptions?.purchaseMode || configuredMode,
    apiKey,retrySafe:upstreamOptions?.retrySafe ?? process.env.FOLD_UPSTREAM_IDEMPOTENCY_CONFIRMED==='1'
  });
  const defaultStockEnabled=()=>upstreamOptions?.stockSync ?? (!simulated &&
    (stockSwitch==='1' || stockSwitch!=='0' && (purchaseConfig.current().override ?? configuredMode)==='live'));
  const stockConfig=stockSettings(db,{
    filename:databasePath,available:!simulated,apiKey,
    defaultEnabled:defaultStockEnabled,purchase:purchaseConfig.current
  });
  const inventory=supplierInventory(db,{settings:stockConfig.current,
    fetchImpl:upstreamOptions?.stockFetchImpl ?? (simulated?null:globalThis.fetch)});
  const goods=catalog(db,{sandbox:sandbox||!!alipay,inventory});
  const contact=contactSettings(db,goods);
  const upstream=managedUpstream(db,goods,purchaseConfig,{
    requireWorker:!sandbox && !alipay && upstreamOptions?.purchaseMode!=='mock',
    ...upstreamOptions,inventory
  });
  db.transaction(()=>upstream.health.publishConfig());
  const pay=commerce(db,goods,{sandbox,alipay,alipaySandboxCheckout,upstream});
  const financial=financeService(db,goods,pay);
  const alipayPayment=alipay?alipayRecharges(db,pay,alipay):null;
  const orders=orderReads(db,goods,upstream);
  const refunds=orderRefunds(db,goods);
  const archive=purchaseArchive(db,goods);
  const delivery=fulfillment(db,goods);
  if (seed && (sandbox||alipay)) goods.seed();
  const authAttempts=new Map();

  async function api(req,res,url) {
    const {pathname:p,searchParams}=url;
    const secureOrigin=url.protocol==='https:';
    const isGet=req.method==='GET',isPost=req.method==='POST',isPut=req.method==='PUT';
    const token=sessionToken(req);
    const need=roles=>{
      const actor=users.current(token);
      requireThat(actor,401,'请重新登录后继续。');
      requireThat(roles.includes(actor.role),403,'当前账户没有操作权限。');
      return actor;
    };
    const body=async()=> (await json(req)).value;
    const authorizedBody=async (roles,apply)=>{
      need(roles);
      const input=await body();
      return apply(need(roles),input);
    };
    const accountSession=(result)=>{
      res.setHeader('set-cookie',cookie(result.token,secureOrigin));
      return response(res,{account:result.account});
    };
    function rateLimit() {
      let key=req.socket.remoteAddress;
      if (process.env.FOLD_TRUST_PROXY==='1') {
        const forwarded=req.headers['x-forwarded-for'];
        const first=typeof forwarded==='string'?forwarded.split(',')[0].trim():'';
        if (net.isIP(first)) key=first;
      }
      const limit=authAttempts.get(key);
      const count=limit && limit.expires>now()?limit:{expires:now()+60000,attempts:0};
      authAttempts.set(key,count);
      requireThat(++count.attempts<=45,429,'尝试次数过多，请一分钟后再试。');
    }
    const detailQuery=()=>({q:searchParams.get('q')||'',status:searchParams.get('status')||'',
      days:Number(searchParams.get('days')),page:Number(searchParams.get('page'))});
    if (isPost && p==='/api/payments/test/notify') {
      requireThat(sandbox && testSecret,404,'测试通知入口未启用。');
      const {raw,value}=await json(req);
      guardSignature(req,raw,testSecret);
      const {channel,number,providerRef,amountCents}=value;
      return response(res,pay.receivePayment({channel,number,providerRef,amountCents}));
    }
    if (isPost && p===notifyPath) {
      requireThat(alipayPayment,404,'支付宝官方沙箱未启用。');
      try {
        requireThat(/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type']||''),415,'通知格式无效。');
        alipayPayment.notify(await readBody(req,65536));
        res.writeHead(200,{'content-type':'text/plain; charset=utf-8'});
        return res.end('success');
      } catch(error) {
        logger(res.getHeader('x-request-id'),'alipay notify rejected',error instanceof ShopError?error.status:500);
        res.writeHead(error instanceof ShopError?error.status:500,{'content-type':'text/plain; charset=utf-8'});
        return res.end('failure');
      }
    }
    if (!isGet) {
      requireThat(req.headers['x-fold-request']==='1' &&
        (req.headers.origin===undefined || req.headers.origin===url.origin),403,'请求来源无效。');
    }
    if (isGet && p==='/api/health') {
      const {status,state}=upstream.health.report();
      return response(res,{status,mode,delivery:state},status==='ok'?200:503);
    }
    if (isGet && p==='/api/session') return response(res,{account:users.current(token),sandbox,mode,channels:pay.channels()});
    if (isPost && ['/api/session/login','/api/session/register'].includes(p)) {
      rateLimit();
      const {username,password}=await body();
      const result=p.endsWith('/register')?users.afterRegister(await users.create(username,password),token):await users.login(username,password,token);
      return accountSession(result);
    }
    if (isPost && p==='/api/session/recover') {
      rateLimit();
      const {username,code,password}=await body();
      return accountSession(await users.recover(username,code,password,token));
    }
    if (isPost && p==='/api/account/password') {
      rateLimit();
      const result=await authorizedBody([...buyers,...staff],(actor,input)=>users.change(actor,token,input.currentPassword,input.password));
      return accountSession(result);
    }
    if (isPost && p==='/api/account/recovery-code') {
      rateLimit();
      return response(res,await authorizedBody([...buyers,...staff],(actor,input)=>users.recoveryCode(actor,token,input.currentPassword)));
    }
    if (isPost && p==='/api/session/logout') {
      users.revoke(token);res.setHeader('set-cookie',cookie('',secureOrigin));
      return response(res,{account:null});
    }
    if (isGet && p==='/api/catalog') {
      await inventory.refresh();
      return response(res,goods.list());
    }
    if (isGet && p==='/api/contact') return response(res,contact.publicContact());
    if (p==='/api/staff/contact') {
      if (isGet) {need(['owner']);return response(res,contact.read());}
      if (isPut) return response(res,await authorizedBody(['owner'],contact.set));
    }
    const productMatch=/^\/api\/catalog\/([\w-]+)$/.exec(p);
    if (isGet && productMatch) {
      const productId=productMatch[1];
      goods.read(productId);
      await inventory.refresh({productId,force:searchParams.get('refresh')==='1'});
      return response(res,goods.present(goods.read(productId)));
    }
    if (isGet && p==='/api/wallet') return response(res,pay.wallet(need(buyers)));
    if (isPost && p==='/api/checkout') return response(res,await authorizedBody(buyers,async(actor,input)=>{
      if (inventory.enabled) await inventory.refresh({productId:rules.text(input.productId,'商品编号',80)});
      return pay.prepareCheckout(need(buyers),input);
    }));
    const checkoutMatch=/^\/api\/checkout\/(CO-[A-F0-9]{32})$/.exec(p);
    if (isGet && checkoutMatch) return response(res,pay.checkoutStatus(need(buyers),checkoutMatch[1]));
    if (isPost && p==='/api/purchases') return response(res,await authorizedBody(buyers,async(actor,input)=>{
      if (inventory.enabled) {
        const checkout=pay.checkoutStatus(actor,rules.text(input.requestId,'购买请求编号',100));
        if (!checkout.number) await inventory.refresh({productId:rules.text(input.productId,'商品编号',80),force:true});
      }
      // Recheck the account after waiting. The transaction checks stock against
      // other buyers' reservations before committing the wallet debit.
      return pay.purchase(need(buyers),input);
    }),201);
    const purchaseSeen=/^\/api\/purchases\/(FD-[A-F0-9]{32})\/seen$/.exec(p);
    if (isPost && purchaseSeen) return response(res,pay.acknowledgePurchase(need(buyers),purchaseSeen[1]));
    if (isPost && p==='/api/recharges') return response(res,await authorizedBody(buyers,pay.newRecharge),201);
    const charge=/^\/api\/recharges\/([\w-]+)(\/simulate)?$/.exec(p);
    if (charge && isGet && !charge[2]) return response(res,pay.findRecharge(need(buyers),charge[1]));
    if (charge && isPost && charge[2]) return response(res,pay.simulate(need(buyers),charge[1]));
    const alipayCharge=/^\/api\/recharges\/([\w-]+)\/alipay\/(start|query)$/.exec(p);
    if (isPost && alipayCharge) {
      requireThat(alipayPayment&&pay.channels().some(channel=>channel.id==='alipay'),404,'支付宝官方沙箱充值测试当前关闭。');
      const actor=need(buyers),number=alipayCharge[1];
      return response(res,alipayCharge[2]==='start'?alipayPayment.start(actor,number):await alipayPayment.refresh(actor,number));
    }

    const order=/^\/api\/(staff\/)?orders\/(purchase|topup)(?:\/([\w-]+))?$/.exec(p);
    if (isGet && order) {
      const [,merchant,kind,number]=order;
      const actor=need(merchant?staff:buyers);
      return response(res,number?orders.record(actor,kind,number,!!merchant):orders.list(actor,kind,detailQuery(),!!merchant));
    }
    const file=/^\/api\/attachments\/([\w-]+)$/.exec(p);
    if (isGet && file) {
      const f=orders.attachment(need([...staff,...buyers]),file[1]);
      const mode=f.mime==='application/pdf'?'attachment':'inline';
      res.writeHead(200,{'content-type':f.mime,'content-disposition':mode+"; filename*=UTF-8''"+encodeURIComponent(f.name),
        'content-security-policy':"default-src 'none'; sandbox"});
      return res.end(f.content);
    }
    const retry=/^\/api\/staff\/orders\/purchase\/([\w-]+)\/retry$/.exec(p);
    if (isPost && retry) return response(res,delivery.retry(need(operators),retry[1]));
    const refund=/^\/api\/staff\/orders\/purchase\/(FD-[A-F0-9]{32})\/refund$/.exec(p);
    if (isPost && refund) return response(res,await authorizedBody(finance,
      (actor,input)=>refunds.refund(actor,refund[1],input)));
    if (isGet && p==='/api/staff/delivery-health') {
      need(operators);
      return response(res,upstream.health.report());
    }
    if (isGet && p==='/api/staff/upstream/purchases') {
      need(operators);
      return response(res,archive.list({q:searchParams.get('q') || '',state:searchParams.get('state') || '',
        page:Number(searchParams.get('page') || 1)}));
    }
    const record=/^\/api\/staff\/upstream\/purchases\/(\d+)$/.exec(p);
    if (isGet && record) return response(res,archive.detail(need(operators),Number(record[1])));
    if (p==='/api/staff/upstream/purchase-settings') {
      if (isGet) {need(['owner']);return response(res,purchaseConfig.display(upstream));}
      if (isPut) {
        await authorizedBody(['owner'],(actor,input)=>purchaseConfig.save(actor,input,goods.audit,()=>{
          if (upstream.mode()==='live') requireThat(upstream.pickupKeyReady(),409,
            '提货码签名密钥未就绪，请先在网站和提货进程配置有效的签名密钥。','purchase_signing_unavailable');
          upstream.health.publishConfig();
        }));
        return response(res,purchaseConfig.display(upstream));
      }
    }
    if (p==='/api/staff/upstream/stock/settings') {
      if (isGet) {need(['owner']);return response(res,stockConfig.display(inventory.status()));}
      if (isPut) {
        await authorizedBody(['owner'],(actor,input)=>stockConfig.save(actor,input,goods.audit));
        return response(res,stockConfig.display(inventory.status()));
      }
    }
    if (isPost && p==='/api/staff/upstream/stock/settings/check') {
      need(['owner']);
      stockConfig.requireAvailable();
      await inventory.refresh({force:true,allowUnmapped:true});
      need(['owner']);
      return response(res,stockConfig.display(inventory.status()));
    }
    if ((isGet && p==='/api/staff/upstream/stock') || (isPost && p==='/api/staff/upstream/stock/refresh')) {
      need(operators);
      await inventory.refresh({force:isPost});
      need(operators);
      return response(res,{rows:upstream.stock(),stockSync:inventory.status()});
    }
    if (isPut && p==='/api/staff/upstream/stock') {
      return response(res,await authorizedBody(operators,upstream.setStock));
    }
    if (p==='/api/staff/upstream/products') {
      if (isGet) {
        need(operators);
        await inventory.refresh();
        need(operators);
        return response(res,{configured:upstream.ready(),mode:upstream.mode(),health:upstream.health.report(),products:upstream.products(),
          stockSync:inventory.status(),stock:upstream.stock(),jobs:upstream.jobs(searchParams.get('number') || '')});
      }
    }
    const upstreamProduct=/^\/api\/staff\/upstream\/products\/([\w-]+)$/.exec(p);
    if (isPut && upstreamProduct) return response(res,await authorizedBody(operators,
      (actor,input)=>upstream.setProduct(actor,upstreamProduct[1],input)));
    const hold=/^\/api\/staff\/upstream\/orders\/(FD-[A-F0-9]{32})\/hold$/.exec(p);
    if (isPost && hold) return response(res,upstream.holdForReview(need(operators),hold[1]));
    const upstreamReview=/^\/api\/staff\/upstream\/orders\/(FD-[A-F0-9]{32})\/resolve$/.exec(p);
    if (isPost && upstreamReview) return response(res,await authorizedBody(operators,
      (actor,input)=>upstream.resolveReview(actor,upstreamReview[1],input)));
    const revokePickup=/^\/api\/staff\/upstream\/orders\/(FD-[A-F0-9]{32})\/revoke-code$/.exec(p);
    if (isPost && revokePickup) return response(res,await authorizedBody(operators,
      (actor,input)=>upstream.revokeCode(actor,revokePickup[1],input)));
    if (isPost && p==='/api/pickup/redeem') {
      rateLimit();
      return response(res,upstream.redeem((await body()).code),202);
    }
    if (isPost && p==='/api/pickup/status') return response(res,upstream.status((await body()).code));
    if (isGet && p==='/api/staff/reconciliation') {need(finance);return response(res,orders.reconciliation());}
    if (isGet && p==='/api/staff/audit') {
      const actor=need([...staff]);
      return response(res,financial.auditLog({q:searchParams.get('q')||'',action:searchParams.get('action')||'',
        page:Number(searchParams.get('page')||1),role:actor.role}));
    }
    if (isGet && p==='/api/staff/finance/buyers') {
      need(finance);
      return response(res,{rows:financial.buyers(searchParams.get('q')||'')});
    }
    if (isGet && p==='/api/staff/finance/adjustments') {
      need(finance);
      return response(res,{rows:financial.adjustmentHistory(searchParams.get('userId')||'')});
    }
    const walletAdjustment=/^\/api\/staff\/finance\/buyers\/([\w-]+)\/adjustments$/.exec(p);
    if (isPost && walletAdjustment) return response(res,await authorizedBody(finance,
      (actor,input)=>financial.adjustBalance(actor,walletAdjustment[1],input)));
    if (isGet && p==='/api/staff/statements') {need(finance);return response(res,{rows:financial.statements()});}
    if (isPost && p==='/api/staff/statements') return response(res,await authorizedBody(finance,financial.importStatement),201);
    const statement=/^\/api\/staff\/statements\/([\w-]+)$/.exec(p);
    if (statement && isGet) {need(finance);return response(res,financial.batch(statement[1],Number(searchParams.get('page')||1)));}
    const debits=/^\/api\/staff\/statements\/rows\/(\d+)\/debits$/.exec(p);
    if (isGet && debits) {
      need(finance);
      return response(res,financial.refundDebits(Number(debits[1]),Number(searchParams.get('page')||1)));
    }
    const statementClose=/^\/api\/staff\/statements\/([\w-]+)\/close$/.exec(p);
    if (statementClose && isPost) return response(res,await authorizedBody(finance,(actor)=>financial.closeBatch(actor,statementClose[1])));
    const statementCredit=/^\/api\/staff\/statements\/rows\/(\d+)\/credit$/.exec(p);
    if (statementCredit && isPost) return response(res,financial.creditStatementRow(need(finance),Number(statementCredit[1])));
    const statementResolve=/^\/api\/staff\/statements\/rows\/(\d+)\/resolve$/.exec(p);
    if (statementResolve && isPost) return response(res,await authorizedBody(finance,
      (actor,input)=>financial.resolveStatementRow(actor,Number(statementResolve[1]),input)));
    if (isPut && p==='/api/staff/payments') return response(res,await authorizedBody(finance,(actor,input)=>pay.setChannels(actor,input.channels)));
    if (isGet && p==='/api/staff/team') return response(res,users.team(need(['owner']),token));
    if (isPost && p==='/api/staff/team') {
      return response(res,await authorizedBody(['owner'],(actor,input)=>users.invite(actor,token,input.username,input.role)),201);
    }
    const team=/^\/api\/staff\/team\/([\w-]+)(\/setup)?$/.exec(p);
    if (team && isPut && !team[2]) return response(res,await authorizedBody(['owner'],(actor,input)=>users.editStaff(actor,token,team[1],input)));
    if (team && isPost && team[2]) return response(res,await authorizedBody(['owner'],(actor,input)=>users.reissue(actor,token,team[1],input.version)));
    if (p==='/api/staff/catalog') {
      if (isGet) {need(operators);await inventory.refresh();need(operators);return response(res,goods.list(true));}
      if (isPost) return response(res,await authorizedBody(operators,goods.save),201);
    }
    const product=/^\/api\/staff\/catalog\/([\w-]+)(?:\/(fields|delivery)\/?)?(?:\/([\w-]+))?$/.exec(p);
    if (product) {
      const [,productId,mode,sku]=product;
      if (isPut && !mode && !sku) return response(res,await authorizedBody(operators,(actor,input)=>goods.save(actor,input,productId)));
      if (isPut && mode==='fields' && !sku) return response(res,await authorizedBody(operators,(actor,input)=>goods.updateFields(actor,productId,input)));
      if (isGet && mode==='delivery' && sku) {need(operators);return response(res,goods.getRule(goods.read(productId,{staff:true}),sku));}
      if (isPut && mode==='delivery' && sku) return response(res,await authorizedBody(operators,(actor,input)=>goods.saveRule(actor,productId,sku,input)));
    }
    throw new ShopError(404,'找不到此接口。');
  }
  const server=http.createServer(async (req,res)=>{
    const request=id('REQ-');
    res.setHeader('x-request-id',request);
    res.setHeader('cache-control','no-store');
    res.setHeader('x-content-type-options','nosniff');
    res.setHeader('referrer-policy','no-referrer');
    res.setHeader('content-security-policy',headerPolicy);
    try {
      const url=requestUrl(req,external);
      if (url.pathname.startsWith('/api/')) return await api(req,res,url);
      if (req.method==='GET' && url.pathname===returnPath && alipayPayment&&pay.channels().some(channel=>channel.id==='alipay')) {
        const number=url.searchParams.get('out_trade_no');
        requireThat(orderPattern.test(number),400,'找不到返回的充值单号。');
        res.writeHead(303,{location:'/#recharge/'+number});
        return res.end();
      }
      const file=staticFiles.get(url.pathname);
      requireThat(req.method==='GET' && file,404,'找不到此页面。');
      const data=await fs.promises.readFile(file);
      res.writeHead(200,{'content-type':types[path.extname(file)]});
      res.end(data);
    } catch (error) {
      if (!(error instanceof ShopError)) logger(request,error.code ?? error.name,error.stack?.split('\n').slice(1,4).join('\n'));
      if (!res.headersSent) response(res,{error:error instanceof ShopError?error.message:'服务暂时不可用，请稍后重试。',
        code:error.code && error instanceof ShopError?error.code:undefined,request},error instanceof ShopError?error.status:500);
    }
  });
  server.requestTimeout=30000;
  server.headersTimeout=8000;
  return {server,db,users,goods,pay,orders,refunds,delivery,upstream,financial,alipayPayment,inventory};
}

if (require.main===module) {
  const {sandbox,alipay,filename,mode}=environment();
  const port=Number(process.env.FOLD_PORT || 4173);
  const host=process.env.FOLD_HOST || '127.0.0.1';
  requireThat(host==='127.0.0.1' || host==='0.0.0.0',400,'FOLD_HOST 仅支持 127.0.0.1 或 0.0.0.0。');
  const shop=createShop({filename,sandbox,alipay:alipay?loadConfigured():null,
    alipaySandboxCheckout:process.env.FOLD_ALIPAY_SANDBOX_CHECKOUT==='1',
    testSecret:process.env.FOLD_TEST_PAYMENT_SECRET,seed:process.argv.includes('--seed')});
  shop.server.listen(port,host,()=>console.log('Fold API: http://'+host+':'+port+' ('+mode+')'));
  const stop=()=>shop.server.close(()=>shop.db.close());
  process.on('SIGTERM',stop);
  process.on('SIGINT',stop);
}
module.exports={createShop};
