window.FoldPurchaseArchive=(()=>{
  'use strict';
  const endpoint='/staff/upstream/purchases';
  const outcomes={succeeded:'成功',review:'待核对',retry:'等待重试',interrupted:'处理中断',late:'迟到响应',unknown:'结果未知'};
  const orders={succeeded:'已交付',refunded:'已退回余额',revoked:'已结束 · 提货码已作废',review:'待核对',queued:'排队中',processing:'处理中',failed:'未完成'};
  const sources={upstream:'上游采购',mock:'模拟采购',manual:'人工补录',legacy:'历史记录'};
  const dateTime=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',
    day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  const time=value=>Number.isFinite(value)?dateTime.format(value):'—';
  const name=(labels,key)=>Object.hasOwn(labels,key)?labels[key]:'未知';
  const origin=row=>name(sources,row.source)+(['upstream','mock'].includes(row.source) && row.attempt>0?' · 第 '+row.attempt+' 次':'');
  const badge=row=>{
    const tone=({succeeded:'om-delivered',retry:'om-processing',review:'pa-alert',interrupted:'pa-alert'})[row.state];
    return '<span class="om-badge '+(typeof tone==='string'?tone:'')+'">'+name(outcomes,row.state)+'</span>';
  };

  const httpMeanings={
    200:'上游已响应',400:'参数错误或钱包余额不足',401:'上游身份密钥无效',403:'上游拒绝访问',
    404:'上游商品不存在',408:'请求超时',409:'库存不足、采购进行中或幂等冲突',
    429:'请求频率超限',500:'上游服务器内部错误',502:'上游网关错误',
    503:'上游采购保护服务暂不可用',504:'上游网关超时'
  };
  function httpStatus(row) {
    const code=row.httpStatus;
    if (Number.isInteger(code) && code>=100 && code<=599) {
      return {code,label:httpMeanings[code] || '上游响应'};
    }
    const source=row.httpSource ?? row.source;
    if (source==='manual' || source==='mock') return {label:'不适用'};
    if (row.state==='processing') return {label:'等待响应'};
    if (row.attempts===0) return {label:'尚未请求'};
    if (row.errorCode==='upstream_network_error') return {label:'未收到响应'};
    return {label:'未记录'};
  }
  function httpStatusCell(row) {
    const {code,label}=httpStatus(row);
    if (!code) return `<td class="pa-http"><small>${label}</small></td>`;
    return `<td class="pa-http"><span${code>=400?' class="pa-http-error"':''}>HTTP ${code}</span><small>${label}</small></td>`;
  }
  function httpStatusText(row) {
    const {code,label}=httpStatus(row);
    return code?`${code} · ${label}`:label;
  }

  // Only add whitespace between JSON tokens. Parsing and re-encoding could
  // change long numeric order IDs, decimal precision or escaped strings.
  function formatted(text) {
    const tokens=/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s"{}\[\],:]+/g;
    let depth=0,previous='',result='',token;
    while ((token=tokens.exec(text))) {
      const value=token[0],closes=value==='}' || value===']';
      const opened=previous==='{' || previous==='[';
      if (closes) depth--;
      if (depth<0 || depth>48 || result.length>4*1024*1024) return null;
      if (previous===',' || closes!==opened) result+='\n'+'  '.repeat(depth);
      result+=value===':'?': ':value;
      if (value==='{' || value==='[') depth++;
      previous=value;
    }
    return result;
  }

  function renderJson(holder,row) {
    const legacy=row.source==='legacy';
    if (typeof row.jsonText!=='string') {
      holder.textContent=legacy?'历史记录仅保留上述摘要，没有可查看的原始 JSON。':'本次没有可留存的有效 JSON，请根据请求标识和异常信息核对。';
      return;
    }
    const titles={upstream:'上游响应',mock:'模拟响应',manual:'人工补录内容',legacy:'历史交付数据'};
    const heading=name(titles,row.source)+' JSON';
    holder.innerHTML=`<div class="pa-json-head">
        <h3>${heading}</h3><div class="on-actions">
          <button type="button" class="delivery-link" data-format>查看存档文本</button>
          <button type="button" class="delivery-secondary" data-copy>复制 JSON</button>
        </div></div>
      ${legacy?'<p class="pa-note">升级前只保留了部分交付字段，无法还原完整的上游响应。</p>':''}
      <p class="pa-warning">${row.redacted?'敏感字段已遮盖。':''}内容可能包含兑换码等交付信息，仅限内部核对，请勿将整段 JSON 发给客户。</p>
      <p class="pa-note" role="status"></p>
      <pre tabindex="0" aria-label="${heading}"></pre>`;
    const output=holder.querySelector('pre'),toggle=holder.querySelector('[data-format]');
    const copy=holder.querySelector('[data-copy]'),status=holder.querySelector('[role=status]');
    const raw=row.jsonText,pretty=formatted(raw);
    let showRaw=pretty===null;
    output.textContent=pretty ?? raw;
    toggle.hidden=showRaw || pretty===raw;
    toggle.onclick=()=>{
      showRaw=!showRaw;
      output.textContent=showRaw?raw:pretty;
      output.scrollTop=0;
      toggle.textContent=showRaw?'格式化查看':'查看存档文本';
    };
    copy.onclick=async()=>{
      copy.disabled=true;
      try {
        await navigator.clipboard.writeText(raw);
        status.textContent='已复制本次存档的 JSON。';
      } catch {
        status.textContent='浏览器未允许复制，请选择下方文本手动复制。';
        output.focus();
      } finally {copy.disabled=false;}
    };
  }

  function mount(view,{call,show,dialog,escape,alive,initialQuery=''}) {
    view.innerHTML=`<div class="on-list-head">
        <h2>采购记录</h2><button type="button" id="pa-refresh" class="delivery-secondary">刷新</button>
      </div>
      <form class="om-tools pa-filter">
        <label class="om-search"><span>搜索</span><input type="search" name="q" maxlength="160" autocomplete="off"
          placeholder="本店订单号、上游采购单号、上游商品 ID、商品名或买家"></label>
        <label><span>本次结果</span><select name="state"><option value="">全部结果</option>
          ${Object.entries(outcomes).map(([value,label])=>`<option value="${value}">${label}</option>`).join('')}
        </select></label>
        <button type="submit" class="delivery-primary">查询</button>
        <button type="reset" class="delivery-link">重置</button>
      </form>
      <p class="om-count" role="status" id="pa-count"></p>
      <div id="pa-results"></div>`;
    const form=view.querySelector('.pa-filter'),count=view.querySelector('#pa-count'),results=view.querySelector('#pa-results');
    const {q,state}=form.elements;
    q.value=initialQuery;
    let request=0,page=1;

    async function detail(id) {
      show('<h2 id="dialog-title">采购记录详情</h2><section class="pa-detail"><p class="om-muted" role="status">正在读取采购记录…</p></section>','pa-dialog');
      const panel=dialog.querySelector('.pa-detail');
      const controller=new AbortController();
      dialog.addEventListener('close',()=>{
        controller.abort();
        panel.replaceChildren();
      },{once:true});
      const visible=()=>alive() && dialog.open && panel.isConnected && !controller.signal.aborted;
      try {
        const row=await call(endpoint+'/'+encodeURIComponent(id),'GET',undefined,controller.signal);
        if (!visible()) return;
        const facts=[
          ['本店订单号',row.number],['当前订单状态',name(orders,row.orderState)],
          ['上游采购单号',row.purchaseReference],['上游商品 ID',row.upstreamProductId],
          ['买家',row.buyer],['记录时间',time(row.date)],
          ...(row.actor?[['补录人',row.actor]]:[]),
          ['HTTP 状态',httpStatusText(row)],
          ...(row.errorCode?[['异常类型',row.errorCode]]:[])
        ];
        const fields=entries=>entries.map(([label,value])=>`<div><dt>${label}</dt><dd>${escape(value ?? '—')}</dd></div>`).join('');
        panel.innerHTML=`<header class="pa-summary">
          <div>${badge(row)}<span>${escape(origin(row))}</span></div>
          <h3>${escape(row.title)} · ${escape(row.variant)} × ${escape(row.quantity)}</h3>
          </header><dl class="pa-facts">${fields(facts)}</dl>
          ${row.requestKey || row.responseHash?`<details class="pa-trace"><summary>核对请求与响应摘要</summary>
            <dl class="pa-facts">${fields([['请求标识',row.requestKey],['响应摘要',row.responseHash]])}</dl></details>`:''}
          <section class="pa-json"></section>`;
        renderJson(panel.querySelector('.pa-json'),row);
      } catch(error) {
        if (visible()) panel.textContent=error.message;
      }
    }

    async function load(next=1) {
      const ticket=++request;
      const params=new URLSearchParams({q:q.value.trim(),state:state.value,page:String(next)});
      results.replaceChildren();
      count.textContent='正在查询采购记录…';
      try {
        const data=await call(endpoint+'?'+params);
        if (!alive() || ticket!==request) return;
        page=data.page;
        count.textContent='共 '+data.total+' 条记录 · 重试和人工补录分开显示，时间为北京时间';
        if (!data.rows.length) {
          results.innerHTML='<p class="om-empty">'+(params.get('q') || params.get('state')?'没有匹配的采购记录，请调整筛选条件。':'暂无采购记录。')+'</p>';
          return;
        }
        results.innerHTML=`<div class="om-table-wrap"><table class="om-table pa-table" aria-label="采购记录">
          <thead><tr><th>商品与买家</th><th>本店订单号 / 上游采购单号</th><th>时间与来源</th><th>本次结果</th><th>HTTP 状态</th><th>核对</th></tr></thead>
          <tbody>${data.rows.map((row,index)=>`<tr>
            <td><strong>${escape(row.title)} · ${escape(row.variant)} × ${escape(row.quantity)}</strong><small>${escape(row.buyer)}</small></td>
            <td class="pa-ids"><span>${escape(row.number)}</span><small>上游单号 ${escape(row.purchaseReference ?? '—')}</small></td>
            <td>${time(row.date)}<small>${escape(origin(row))}</small></td>
            <td>${badge(row)}<small>${row.hasJson?'含 JSON':'仅摘要'}</small>${row.orderState==='revoked'?'<small>'+orders.revoked+'</small>':''}</td>
            ${httpStatusCell(row)}
            <td><button type="button" class="delivery-link" data-record="${index}">详情</button>
              <button type="button" class="delivery-link" data-related="${index}">查看同单</button></td></tr>`).join('')}
          </tbody></table></div>
          <div class="om-pages"><button type="button" data-prev ${page<=1?'disabled':''}>上一页</button>
            <span>第 ${page} / ${data.pages} 页</span>
            <button type="button" data-next ${page>=data.pages?'disabled':''}>下一页</button></div>`;
        results.querySelectorAll('[data-record]').forEach(button=>{
          button.onclick=()=>detail(data.rows[Number(button.dataset.record)].id);
        });
        results.querySelectorAll('[data-related]').forEach(button=>{
          button.onclick=()=>{
            q.value=data.rows[Number(button.dataset.related)].number;
            state.value='';
            return load();
          };
        });
        results.querySelector('[data-prev]').onclick=()=>load(page-1);
        results.querySelector('[data-next]').onclick=()=>load(page+1);
      } catch(error) {
        if (alive() && ticket===request) count.textContent=error.message;
      }
    }
    form.onsubmit=event=>{event.preventDefault();return load();};
    form.onreset=event=>{event.preventDefault();q.value='';state.value='';return load();};
    state.onchange=()=>load();
    view.querySelector('#pa-refresh').onclick=()=>load(page);
    return load();
  }
  return {mount,httpStatusCell,httpStatusText};
})();
