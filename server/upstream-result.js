'use strict';
const {requireThat}=require('./database');
const {isObject}=require('./rules');
const {purchaseReference,supplierReference}=require('./upstream-identity');
const {containsPrivateFields}=require('./receipt-privacy');

const successValues=new Set([true,1,'1','true','success','succeeded']);
const successStatuses=new Set(['success','succeeded','complete','completed']);

function confirmed(value,{required=true}={}) {
  if (!isObject(value)) return false;
  const {success,ok,status,error}=value;
  return (!required || success!==undefined || ok!==undefined || status!==undefined) &&
    (success===undefined || successValues.has(success)) &&
    (ok===undefined || successValues.has(ok)) &&
    (status===undefined || typeof status==='string' && successStatuses.has(status.toLowerCase())) &&
    (error===undefined || error===null || error===false || error==='');
}

function validCode(code) {
  return typeof code==='string' && code.trim().length>0 && !code.includes('[已遮盖]');
}

function accountItems(raw) {
  const accounts=raw?.delivery?.accounts;
  if (accounts===undefined) return null;
  const rows=Array.isArray(accounts)?accounts:[accounts];
  return rows.map(account=>({code:typeof account==='string'?account:
    isObject(account) && Object.keys(account).length?JSON.stringify(account):''}));
}

// Rebuild from permitted fields even on reads. Old rows may contain staff notes
// and arbitrary supplier metadata, including inside individual items.
function customerResult(raw) {
  if (containsPrivateFields(raw)) return {message:'本单含敏感信息，请联系店主核对。',items:[]};
  const source=accountItems(raw) ?? raw?.items;
  const items=Array.isArray(source)?source.filter(item=>validCode(item?.code))
    .map((item,i)=>({index:i+1,code:item.code})):[];
  if (!items.length) return {message:'历史交付内容需要核对，请联系店主并提供订单号。',items};
  const purchaseId=purchaseReference(raw.purchase_id);
  return {success:true,...(raw.mode==='mock'?{mode:'mock'}:{}),
    ...(purchaseId!==null?{purchase_id:purchaseId}:{}),
    ...(typeof raw.product_id==='string'?{product_id:raw.product_id}:{}),quantity:items.length,items};
}

function verifiedResult(job,raw,reference=supplierReference(raw)) {
  requireThat(!containsPrivateFields(raw),400,'响应含账号认证信息，已停止自动交付。','upstream_private_delivery');
  requireThat(confirmed(raw),400,'上游未明确确认采购成功，或返回了冲突状态。','upstream_unconfirmed');
  const accounts=accountItems(raw);
  if (accounts!==null) {
    requireThat(confirmed(raw.order),400,'上游订单尚未完成。','upstream_unconfirmed');
    requireThat(raw.order.finalQuantity===undefined || raw.order.finalQuantity===job.quantity,400,
      '交付总数量与本单不符。','upstream_quantity_mismatch');
    raw={...raw,product_id:raw.order.productId,quantity:raw.order.quantity,items:accounts};
  }
  requireThat((raw.order?.orderCode==null && raw.purchase_id==null && raw.order_id==null) || reference!=null,
    400,'上游采购单号格式无效，请核实。','upstream_invalid_reference');
  requireThat(raw.product_id===job.upstream_product_id,400,'上游商品 ID 缺失或与本单不符。','upstream_product_mismatch');
  requireThat((raw.quantity===undefined || raw.quantity===job.quantity) &&
    Array.isArray(raw.items) && raw.items.length===job.quantity,400,
    '数量与本单不符，应交付 '+job.quantity+' 份。','upstream_quantity_mismatch');
  const codes=new Set();
  for (const item of raw.items) {
    requireThat(isObject(item) && validCode(item.code) && !codes.has(item.code.trim()),400,
      '每份商品都需要独立、非空的兑换码。','upstream_invalid_item');
    requireThat(confirmed(item,{required:false}),400,'交付明细包含未成功的商品。','upstream_unconfirmed');
    requireThat(item.product_id===undefined || item.product_id===job.upstream_product_id,400,
      '明细中的商品 ID 与本单不符。','upstream_product_mismatch');
    codes.add(item.code.trim());
  }
  return customerResult({...raw,delivery:undefined});
}

function deliveryTable(items) {
  return {title:'上游采购结果',note:items.length?'上游已返回本单采购数据。':'历史交付内容需要核对，请联系店主并提供订单号。',
    columns:['兑换码'],rows:items.map(item=>[item.code])};
}

function customerDelivery(payload) {
  if (payload?.columns?.[0]==='JSON') {
    // Previously the entire response was stored in one formatted JSON cell.
    let raw;
    try { raw=JSON.parse(payload.rows[0][0]); } catch { return deliveryTable([]); }
    return deliveryTable(customerResult(raw).items);
  }
  const rows=payload?.columns?.[0]==='兑换码' && Array.isArray(payload.rows)?payload.rows:[];
  return deliveryTable(rows.filter(row=>Array.isArray(row) && validCode(row[0])).map(row=>({code:row[0]})));
}

module.exports={verifiedResult,purchaseReference,customerResult,customerDelivery,deliveryTable};
