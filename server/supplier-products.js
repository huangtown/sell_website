'use strict';
const {ShopError}=require('./database');

const productsEndpoint='https://canboso.com/api/v2/telegram-buyer/products';
const maxBytes=4*1024*1024;
const timeoutMs=5000;

function unavailable() {
  return new ShopError(502,'上游库存暂时无法查询。','upstream_stock_unavailable');
}

async function readProducts(response) {
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel();
    throw unavailable();
  }
  const chunks=[];
  let bytes=0;
  // Count actual bytes even when the response is compressed or has no Content-Length.
  for await (const chunk of response.body) {
    bytes+=chunk.byteLength;
    if (bytes>maxBytes) throw unavailable();
    chunks.push(chunk);
  }
  const text=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,bytes));
  const data=JSON.parse(text);
  if (!Array.isArray(data?.products) ||
      [data.success,data.ok].some(flag=>flag!==undefined && ![true,1,'1','true','success','succeeded'].includes(flag)) ||
      (data.status!==undefined && !['ok','success','succeeded','200'].includes(String(data.status).toLowerCase())) ||
      (data.error!=null && data.error!==false && data.error!=='')) throw unavailable();

  const seen=new Set(),stock=new Map();
  for (const product of data.products) {
    const id=product?.productId;
    if (typeof id!=='string' || !id.trim() || id.trim()!==id) continue;
    // Even a malformed second entry makes the count for this particular ID ambiguous.
    if (seen.has(id)) {stock.delete(id);continue;}
    seen.add(id);
    const quantity=product.availability?.available;
    if (Number.isSafeInteger(quantity) && quantity>=0) stock.set(id,quantity);
  }
  return stock;
}

async function fetchProducts({apiKey,fetchImpl=globalThis.fetch}={}) {
  if (typeof apiKey!=='string' || !apiKey.trim()) throw unavailable();
  const url=new URL(productsEndpoint);
  url.searchParams.set('key',apiKey.trim());
  try {
    const response=await fetchImpl(url.href,{
      method:'GET',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(timeoutMs),
      headers:{accept:'application/json','content-type':'application/json'}
    });
    return await readProducts(response);
  } catch {
    // Transport errors can include the credential-bearing URL or the response body.
    throw unavailable();
  }
}

module.exports={fetchProducts};
