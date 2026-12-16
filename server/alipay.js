'use strict';
const {readFileSync,realpathSync}=require('node:fs');
const path=require('node:path');
const {createPrivateKey,createPublicKey,sign,verify}=require('node:crypto');
const {ShopError,requireThat}=require('./database');

const gateway='https://openapi-sandbox.dl.alipaydev.com/gateway.do';
const notifyPath='/api/payments/alipay/notify';
const returnPath='/payments/alipay/return';
const orderPattern=/^RC_[A-F0-9]{32}$/;
const paidStates=new Set(['TRADE_SUCCESS','TRADE_FINISHED']);
const knownStates=new Set(['WAIT_BUYER_PAY','TRADE_CLOSED',...paidStates]);
const zoneOffset=8*60*60*1000;

function chinaTime(time) {
  return new Date(time+zoneOffset).toISOString().slice(0,19).replace('T',' ');
}
function parseTime(value) {
  if (typeof value!=='string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) return null;
  const time=Date.parse(value.replace(' ','T')+'+08:00');
  return Number.isFinite(time) && chinaTime(time)===value ? time : null;
}
function cents(value) {
  const raw=String(value);
  const parts=/^(\d{1,10})(?:\.(\d{1,2}))?$/.exec(raw);
  requireThat(parts,400,'支付宝交易金额格式有误。');
  const result=Number(parts[1])*100+Number((parts[2] ?? '').padEnd(2,'0'));
  requireThat(result>0,400,'支付宝交易金额无效。');
  return result;
}
function canonical(params,ignored=new Set()) {
  return Object.keys(params).filter(key=>!ignored.has(key) && params[key]!=='' && params[key]!=null).sort()
    .map(key=>key+'='+params[key]).join('&');
}
function decodeForm(raw) {
  const params=Object.create(null);
  for (const [key,value] of new URLSearchParams(raw)) {
    requireThat(/^[a-zA-Z0-9_]+$/.test(key) && !Object.hasOwn(params,key),400,'支付宝通知字段格式有误。');
    params[key]=value;
  }
  return params;
}
function rsa(value,signature,key) {
  return typeof signature==='string' && /^[A-Za-z0-9+/]+={0,2}$/.test(signature) &&
    verify('RSA-SHA256',Buffer.from(value,'utf8'),key,Buffer.from(signature,'base64'));
}

// Alipay signs the exact JSON value of its *_response field, including its original spacing.
function signedObject(raw,expected,publicKey) {
  let envelope;
  try {envelope=JSON.parse(raw);}
  catch {throw new ShopError(502,'支付宝返回格式异常。');}
  const key=Object.hasOwn(envelope ?? {},expected)?expected:'error_response';
  const before=new Set();
  let depth=0,expectKey=false,current='',start=-1,rawValue;
  const tokens=/"(?:[^"\\]|\\[\s\S])*"|[{}\[\],]/g;
  for (const match of raw.matchAll(tokens)) {
    const token=match[0];
    if (token==='{') {
      if (depth===0) expectKey=true;
      else if (depth===1 && current===key) start=match.index;
      depth++;
    } else if (token==='[') depth++;
    else if (token==='}' || token===']') {
      depth--;
      if (depth===1 && start>=0) {rawValue=raw.slice(start,match.index+1);start=-1;}
    } else if (token===',' && depth===1) expectKey=true;
    else if (token.startsWith('"') && depth===1 && expectKey) {
      current=JSON.parse(token);
      requireThat(!before.has(current),502,'支付宝响应包含重复字段。');
      before.add(current);expectKey=false;
    }
  }
  requireThat(rawValue && rsa(rawValue,envelope.sign,publicKey),502,'无法验证支付宝查询响应。');
  return JSON.parse(rawValue);
}
function createAlipay(config,{fetcher=fetch,clock=Date.now}={}) {
  const {appId,sellerId}=config;
  requireThat(typeof appId==='string' && /^\d{16}$/.test(appId) && typeof sellerId==='string' && /^\d{16}$/.test(sellerId),400,'请配置同一沙箱应用的 App ID 和收款 PID。');
  let origin;
  if (config.publicOrigin) {
    try {
      const value=new URL(config.publicOrigin);
      requireThat(value.protocol==='https:' && value.pathname==='/' && !value.search && !value.hash && !value.username && !value.password,
        400,'支付宝回调的站点地址应为 HTTPS 源地址。');
      origin=value.origin;
    } catch {throw new ShopError(400,'支付宝回调的站点地址应为 HTTPS 源地址。');}
  }
  let privateKey,publicKey;
  function keyObject(input,isPrivate) {
    const expected=isPrivate?'private':'public';
    if (input?.type===expected) return input;
    const read=isPrivate?createPrivateKey:createPublicKey;
    const raw=String(input ?? '').trim();
    if (/^[A-Za-z0-9+/=\s]+$/.test(raw)) {
      const der=Buffer.from(raw,'base64');
      try {return read({key:der,format:'der',type:isPrivate?'pkcs8':'spki'});}
      catch {return read({key:der,format:'der',type:'pkcs1'});}
    }
    if (raw.includes('BEGIN CERTIFICATE')) throw new Error('Certificate mode needs additional request credentials.');
    return read(raw);
  }
  try {
    privateKey=keyObject(config.privateKey,true);
    publicKey=keyObject(config.publicKey,false);
    if ([privateKey,publicKey].some(key=>key.asymmetricKeyType!=='rsa'||key.asymmetricKeyDetails.modulusLength<2048)) throw Error();
  } catch {throw new ShopError(400,'无法加载 RSA2 应用私钥或支付宝公钥。');}
  const spki={type:'spki',format:'der'};
  requireThat(!createPublicKey(privateKey).export(spki).equals(publicKey.export(spki)),400,
    '验签文件请使用支付宝公钥，当前文件与应用私钥属于同一对密钥。');

  function parameters(method,business,urls={}) {
    const params={app_id:appId,method,format:'JSON',charset:'utf-8',sign_type:'RSA2',timestamp:chinaTime(clock()),version:'1.0',
      ...urls,biz_content:JSON.stringify(business)};
    return {...params,sign:sign('RSA-SHA256',Buffer.from(canonical(params),'utf8'),privateKey).toString('base64')};
  }
  function page(order) {
    const params=parameters('alipay.trade.page.pay',{
      out_trade_no:order.id,total_amount:(order.amount_cents/100).toFixed(2),
      subject:'CodingGreat 账户充值',product_code:'FAST_INSTANT_TRADE_PAY',time_expire:chinaTime(order.expires_at)
    },origin?{notify_url:origin+notifyPath,return_url:origin+returnPath}:{});
    return gateway+'?'+new URLSearchParams(params);
  }
  async function request(method,number) {
    let reply;
    try {
      const {biz_content,...publicParameters}=parameters(method,{out_trade_no:number});
      reply=await fetcher(gateway+'?'+new URLSearchParams(publicParameters),{
        method:'POST',redirect:'error',headers:{'Content-Type':'application/x-www-form-urlencoded; charset=utf-8'},
        body:new URLSearchParams({biz_content}),signal:AbortSignal.timeout(5000)});
      requireThat(reply.ok,502,'支付宝网关暂时不可用。');
      const raw=await reply.text();
      requireThat(raw.length<=262144,502,'支付宝返回内容超出限制。');
      return signedObject(raw,method.replaceAll('.','_')+'_response',publicKey);
    } catch(error) {
      if(error instanceof ShopError) throw error;
      throw new ShopError(502,'支付宝暂时不可达，请刷新订单状态后重试。');
    }
  }
  function trade(data,number,{callback=false}={}) {
    if (callback) requireThat(data.app_id===appId && data.seller_id===sellerId &&
      (!data.auth_app_id || data.auth_app_id===appId) && (!data.seller_user_id || data.seller_user_id===sellerId),
      403,'支付宝通知的收款方或应用不符。');
    else requireThat((!data.app_id || data.app_id===appId) && (!data.seller_id || data.seller_id===sellerId) &&
      (!data.seller_user_id || data.seller_user_id===sellerId),502,'支付宝查询结果的应用或收款方不符。');
    requireThat(orderPattern.test(data.out_trade_no) && data.out_trade_no===number && knownStates.has(data.trade_status),
      callback?400:502,'支付宝交易单号或状态无效。');
    if (data.trans_currency) requireThat(data.trans_currency==='CNY',400,'本店充值仅接受人民币订单。');
    if (parseTime(data.gmt_refund)!==null || Number(data.refund_fee)>0 || Number(data.refund_amount)>0) {
      return {status:'refund_notice',number};
    }
    const status=data.trade_status;
    if (!paidStates.has(status)) return {status,number};
    requireThat(typeof data.trade_no==='string' && /^[0-9]{16,64}$/.test(data.trade_no),400,'缺少有效的支付宝交易号。');
    return {status,number,channel:'alipay',providerRef:data.trade_no,amountCents:cents(data.total_amount),
      paidAt:parseTime(callback?data.gmt_payment:data.send_pay_date),source:callback?'alipay_notify':'alipay_query'};
  }
  function notice(raw) {
    const params=decodeForm(raw);
    requireThat(params.sign_type==='RSA2' && (
      rsa(canonical(params,new Set(['sign','sign_type'])),params.sign,publicKey) ||
      rsa(canonical(params,new Set(['sign'])),params.sign,publicKey)),401,'支付宝通知验签失败。');
    return trade(params,params.out_trade_no,{callback:true});
  }
  async function query(number) {
    const data=await request('alipay.trade.query',number);
    if (data.code==='40004' && data.sub_code==='ACQ.TRADE_NOT_EXIST') return {status:'not_created',number};
    requireThat(data.code==='10000',502,'支付宝暂未返回可确认的交易状态。');
    return trade(data,number);
  }
  async function close(number) {
    const data=await request('alipay.trade.close',number);
    // A payment can land after the preceding query. Query again rather than marking it closed.
    if (data.code==='40004' && ['ACQ.TRADE_HAS_SUCCESS','ACQ.REASON_TRADE_STATUS_INVALID','ACQ.TRADE_STATUS_ERROR',
      'ACQ.TRADE_HAS_CLOSE','ACQ.TRADE_NOT_EXIST'].includes(data.sub_code)) return false;
    requireThat(data.code==='10000' && (!data.out_trade_no || data.out_trade_no===number),502,'支付宝尚未确认关单。');
    return true;
  }
  return Object.freeze({environment:'alipay-sandbox',appId,sellerId,publicOrigin:origin,page,notice,query,close});
}

function loadConfigured(configFile=process.env.FOLD_ALIPAY_CONFIG) {
  requireThat(configFile && path.isAbsolute(configFile),400,'请先设置 FOLD_ALIPAY_CONFIG 为本机支付宝沙箱配置的绝对路径。');
  const site=realpathSync(path.resolve(__dirname,'..'));
  function privatePath(value,base) {
    requireThat(typeof value==='string' && value.length>0,400,'请填写本机密钥文件的路径。');
    const target=realpathSync(path.resolve(base,value));
    const relative=path.relative(site,target);
    requireThat(relative.startsWith('..'+path.sep)||path.isAbsolute(relative),400,'支付宝配置及密钥文件应位于网站目录之外。');
    return target;
  }
  try {
    const filename=privatePath(configFile,path.dirname(configFile));
    const config=JSON.parse(readFileSync(filename,'utf8').replace(/^\uFEFF/,''));
    requireThat(config.mode==='sandbox',400,'本阶段只启用支付宝官方沙箱配置。');
    const base=path.dirname(filename);
    return createAlipay({...config,privateKey:readFileSync(privatePath(config.privateKeyFile,base)),
      publicKey:readFileSync(privatePath(config.publicKeyFile,base))});
  } catch(error) {
    if (error instanceof ShopError) throw error;
    throw new ShopError(400,'无法读取本机支付宝沙箱配置或密钥文件。');
  }
}

module.exports={createAlipay,loadConfigured,orderPattern,notifyPath,returnPath,chinaTime,paidStates};
