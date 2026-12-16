(() => {
  'use strict';
  const form=document.querySelector('#pickup-form');
  const input=document.querySelector('#pickup-code');
  const feedback=document.querySelector('#pickup-feedback');
  const message=document.querySelector('#pickup-status');
  const order=document.querySelector('#pickup-order');
  const output=document.querySelector('#pickup-result');
  let timer=null;
  let currentCode='';
  let reading=false;
  let redeemPending=false;
  let retryDelay=1000;
  let renderedNodeCount=0;
  const maxRenderedNodes=2000;

  const stateText={
    issued:'提货码有效，等待提交。',
    queued:'提货码已验证，正在排队处理。',
    processing:'正在向上游采购，请保持页面打开或稍后回来查询。',
    succeeded:'采购完成，上游返回数据如下。',
    failed:'提货未完成，请联系客服并提供订单号。',
    revoked:'提货码已作废。请联系商家并提供订单号，或登录查看处理进度。',
    refunded:'本单已取消，款项已退回店内余额。原提货码已作废。',
    review:'上游结果需要核对，请联系客服并提供订单号。'
  };

  function setStatus(text,state='info') {
    feedback.hidden=false;
    message.dataset.state=state;
    message.textContent=text;
  }

  async function call(path,method='GET',body) {
    const response=await fetch('/api'+path,{method,cache:'no-store',headers:method==='GET'?{}:
      {'Content-Type':'application/json','X-Fold-Request':'1'},body:body===undefined?undefined:JSON.stringify(body)});
    const data=await response.json().catch(()=>({}));
    if (!response.ok) {
      const error=new Error(data.error || '暂时无法连接提货服务。');
      error.status=response.status;
      throw error;
    }
    return data;
  }

  function transient(error) {
    return !error.status || [408,429].includes(error.status) || error.status>=500;
  }

  function jsonNode(label,value,depth=0) {
    const item=document.createElement('li');
    if (++renderedNodeCount>maxRenderedNodes) {
      item.textContent='结果过长，后续内容已收起。';
      return item;
    }
    const composite=value!==null && typeof value==='object';
    if (composite) {
      if (depth>=12) {
        const key=document.createElement('strong');
        key.textContent=label;
        const text=document.createElement('pre');
        text.textContent='嵌套内容已收起';
        item.append(key,text);
        return item;
      }
      const details=document.createElement('details');
      if (depth<1) details.open=true;
      const summary=document.createElement('summary');
      const keys=Array.isArray(value)?Array.from({length:Math.min(value.length,300)},(_,index)=>String(index)):
        Object.keys(value).slice(0,300);
      const count=Array.isArray(value)?value.length:Object.keys(value).length;
      summary.textContent=label+' · '+count+' 项';
      details.append(summary);
      const list=document.createElement('ul');
      let renderedEntries=0;
      for (const key of keys) {
        if (renderedNodeCount>=maxRenderedNodes) break;
        list.append(jsonNode(key,value[key],depth+1));
        renderedEntries++;
      }
      if (count>renderedEntries) {
        const rest=document.createElement('li');
        rest.textContent='其余内容已省略';
        list.append(rest);
      }
      details.append(list);
      item.append(details);
      return item;
    }
    const key=document.createElement('strong');
    key.textContent=label;
    const text=document.createElement('pre');
    text.textContent=value===null?'null':String(value);
    item.append(key,text);
    return item;
  }

  function showResult(result) {
    renderedNodeCount=0;
    output.replaceChildren();
    const heading=document.createElement('h2');
    heading.textContent='采购结果';
    const list=document.createElement('ul');
    list.className='pickup-json';
    list.append(jsonNode('上游返回',result));
    output.append(heading,list);
    output.hidden=false;
  }

  async function readStatus() {
    if (!currentCode || reading) return;
    reading=true;
    clearTimeout(timer);
    try {
      const result=await call('/pickup/status','POST',{code:currentCode});
      retryDelay=1000;
      if (result.state==='issued' && redeemPending) {
        try {
          await call('/pickup/redeem','POST',{code:currentCode});
          redeemPending=false;
          setStatus('提货码已验证，正在排队处理。','queued');
          timer=setTimeout(readStatus,500);
        } catch(error) {
          if (!transient(error)) throw error;
          setStatus('连接暂时中断，正在自动确认提货状态。','processing');
          timer=setTimeout(readStatus,retryDelay);
          retryDelay=Math.min(retryDelay*2,8000);
        }
        return;
      }
      if (result.state!=='issued') redeemPending=false;
      const statusText=result.state==='succeeded' && result.result?.mode==='mock'?
        '模拟提货完成，以下为系统生成的示例数据。':stateText[result.state] || '正在读取提货状态。';
      setStatus(statusText,result.state);
      order.textContent=result.number?'订单号 '+result.number:'';
      if (result.state==='revoked' && result.number) {
        const link=document.createElement('a');
        link.href='/#delivery/'+encodeURIComponent(result.number);
        link.textContent='查看订单';
        order.append(' · ',link);
      } else if (result.state==='succeeded') showResult(result.result);
      else if (['queued','processing'].includes(result.state)) timer=setTimeout(readStatus,1800);
      else if (['review','failed'].includes(result.state)) timer=setTimeout(readStatus,8000);
    } catch(error) {
      if (transient(error)) {
        setStatus('连接暂时中断，正在自动重试。','processing');
        timer=setTimeout(readStatus,retryDelay);
        retryDelay=Math.min(retryDelay*2,8000);
      } else setStatus(error.message,'failed');
    } finally { reading=false; }
  }

  form.onsubmit=async event=>{
    event.preventDefault();
    clearTimeout(timer);
    output.hidden=true;
    order.textContent='';
    currentCode=input.value.trim();
    if (!currentCode) return;
    redeemPending=true;
    form.inert=true;
    setStatus('正在验证提货码。','processing');
    try {
      await call('/pickup/redeem','POST',{code:currentCode});
      redeemPending=false;
      await readStatus();
    } catch(error) {
      if (transient(error)) {
        setStatus('正在确认兑换请求，系统会自动重试。','processing');
        await readStatus();
      } else {
        redeemPending=false;
        setStatus(error.message,'failed');
      }
    } finally { form.inert=false; }
  };

  try {
    const fromHash=decodeURIComponent(location.hash.slice(1));
    if (fromHash) input.value=fromHash;
  } catch {}
})();
