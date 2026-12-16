window.FoldOrderCenter = (() => {
  const money = value => '¥'+value.toFixed(2);
  const time = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const fmt = value => Number.isFinite(value) ? time.format(value) : '—';
  const normalize = text => text.normalize('NFKC').toLowerCase().trim();
  const states = {pending:'待到账',expired:'已过期',credited:'已入账',processing:'提货中',delivered:'已交付',failed:'提货待处理',review:'待核对',verifying:'渠道确认中',revoked:'已结束 · 提货码已作废',refunded:'已退回余额'};
  const label = row => {
    if (row.kind==='purchase' && row.status==='pending') return '待付款';
    if (row.kind==='purchase' && row.status==='review') return '提货待核对';
    return states[row.status];
  };
  function el(tag,cls,text) {
    const node=document.createElement(tag);
    if (cls) node.className=cls;
    if (text!=null) node.textContent=text;
    return node;
  }
  function action(text,cls,handler) {
    const node=el('button',cls,text);
    node.type='button'; node.onclick=handler;
    return node;
  }
  function badge(row) { return el('span','om-badge om-'+row.status,label(row)); }
  function pair(list,name,value) { list.append(el('dt','',name),el('dd','',value)); }
  function deliveryMessage(status,order,merchant,canOperate) {
    if (status==='refunded') return '订单已取消，原提货码已作废。款项已退回店内余额。';
    if (status==='revoked') return order.closureNote || '商家已作废提货码，订单已结束。';
    if (status==='review') {
      if (!merchant) return '已付款，提货结果待商家核对。请勿重复下单，如需帮助请联系客服。';
      return canOperate ? '请到「商家工作台 → 上游提货」按订单号核对，确认采购成功后再录入核对结果。请勿重复采购。' :
        '请将订单号交给店主或运营核对上游采购结果。';
    }
    if (status==='failed') return order.fulfillment?.provider==='local' ? '货物已预留，等待商家处理。' : '提货未完成，等待商家处理。';
    if (status==='processing') return order.pickup?.state==='issued' ? '已付款，请打开交付页领取提货码。' : '已扣款，提货任务正在处理。';
    return '此订单尚无交付结果。';
  }
  function refundPanel(record,refundOrder,afterRefund) {
    const order=record.summary,verify=record.requiresRefundConfirmation;
    const closed=order.status==='revoked';
    const panel=el('details','om-refund');
    panel.append(el('summary','',closed?'退回店内余额':'取消订单并退回余额'));
    const form=el('form');
    const reason=el('textarea');
    reason.rows=3;
    reason.required=true;
    reason.maxLength=500;
    const label=el('label','on-field',verify?'退额原因与上游核对依据（内部记录）':'退额原因（内部记录）');
    label.append(reason);
    const confirm=el('label','om-refund-check'),check=el('input');
    check.type='checkbox';
    check.required=true;
    const verified=verify?'我已核实上游未成交':'我已核对原单';
    confirm.append(check,el('span','',verified+(closed?'，确认全额退回。':'，确认作废提货码并全额退回。')));
    const feedback=el('p','on-error');
    feedback.setAttribute('role','alert');
    const submit=el('button','delivery-primary','确认退回 '+money(order.amount));
    submit.type='submit';
    form.append(el('p','om-muted',money(order.amount)+' 将退回 '+order.buyer+' 的店内余额。请先核对历史调额，避免重复退回。'),
      label,confirm,feedback,submit);
    form.onsubmit=async event=>{
      event.preventDefault();
      if (submit.disabled || !check.checked) return;
      if (!reason.value.trim()) {feedback.textContent='请填写退额原因。';return;}
      submit.disabled=true;
      feedback.textContent='正在办理退额…';
      try {
        await refundOrder(order.number,{reason:reason.value.trim(),confirmedNotPurchased:verify && check.checked,
          amountCents:Math.round(order.amount*100)});
        if (panel.isConnected) {
          form.replaceChildren(el('p','om-muted','原提货码已作废，金额已退回店内余额。'));
          afterRefund();
        }
      } catch(error) {
        feedback.textContent=error.status?error.message:'连接中断，请刷新订单核对退额结果。再次提交同一订单只退一次。';
        submit.disabled=false;
      }
    };
    panel.append(form);
    return panel;
  }
  function detail(container,record,{merchant,answers,openDelivery,openCashier,openSupport,retryDelivery,refundOrder,afterRefund}) {
    const {summary:r,snapshot:s}=record;
    const goods=r.kind==='purchase',paid=goods && ['delivered','processing','failed','review','revoked'].includes(r.status);
    container.replaceChildren();
    const head=el('header','om-detail-head');
    head.append(badge(r),el('h3','',r.title),el('strong','om-amount',money(r.amount)));
    container.append(head);
    const list=el('dl','om-data');
    pair(list,goods?'订单号':'充值单号',r.number);
    pair(list,'买家',r.buyer);
    pair(list,'创建时间',fmt(r.date));
    if (goods) {
      pair(list,'规格 / 数量',(r.variant || '—')+' · '+r.quantity+' 份');
      pair(list,'支付方式',r.method);
      pair(list,'付款状态',paid?'已支付':label(r));
      const fees=s.fees || [], sum=fees.reduce((n,f)=>n+f.cents,0);
      const unit=s.unitCents ?? Math.round((r.amount*100-sum)/r.quantity);
      pair(list,'商品小计',money(unit/100)+' × '+r.quantity+' = '+money(unit*r.quantity/100));
      fees.forEach(f=>pair(list,f.name,money(f.cents/100)));
      pair(list,r.status==='refunded'?'原实付公式':paid?'实付公式':'应付公式',money(unit/100)+' × '+r.quantity+' + '+money(sum/100)+' = '+money(r.amount));
      if (s.refund) {
        pair(list,'退回余额',money(s.refund.amountCents/100));
        pair(list,'退额时间',fmt(s.refund.createdAt));
        pair(list,'调整编号',s.refund.adjustmentId);
        if (s.refund.actor) pair(list,'经办人',s.refund.actor);
        if (s.refund.reason) pair(list,'内部记录',s.refund.reason);
      }
      if (r.status==='delivered' && s.fulfillment?.completedAt) pair(list,'交付时间',fmt(s.fulfillment.completedAt));
      if (s.pickupRevokedAt!=null) pair(list,r.status==='revoked'?'结束时间':'提货码作废时间',fmt(s.pickupRevokedAt));
      if (merchant && s.pickupRevocationReason) pair(list,'内部作废原因',s.pickupRevocationReason);
      if (r.status!=='revoked' && s.closureNote) pair(list,'作废说明',s.closureNote);
    } else {
      pair(list,'充值渠道',r.method);
      if (typeof record.demo==='boolean') pair(list,'收款入口',record.demo?'内置演示码':record.sandboxProvider?'支付宝官方沙箱':'商家上传');
      pair(list,'入账金额',money(r.status==='credited'?r.amount:0));
      if (r.status==='credited') pair(list,'到账时间',fmt(s.paidAt));
      else pair(list,'有效期至',fmt(r.expiresAt));
    }
    container.append(list);
    if (goods) {
      const submitted=answers(s);
      if (submitted) container.append(submitted);
      const section=el('section','om-detail-section');
      section.append(el('h3','',r.status==='revoked'?'订单结束说明':'交付记录'));
      if (r.status==='delivered') {
        const payload=s.fulfillment?.rows ? s.fulfillment :
          {columns:['提货码'],rows:(s.keys || (s.key?[s.key]:[])).map(key=>[key])};
        if (payload.title) section.append(el('p','om-delivery-title',payload.title));
        if (payload.note) section.append(FoldDeliveryView.note(payload.note));
        if (record.allowDetails===false) section.append(el('p','om-muted','交付内容可由有权处理该订单的人员查看。'));
        else if (payload.rows.length) section.append(FoldDeliveryView.goodsTable(payload.columns,payload.rows));
        else section.append(el('p','om-muted','此历史订单未保存货物内容。'));
      } else section.append(el('p','om-muted',deliveryMessage(r.status,s,merchant,!!retryDelivery)));
      container.append(section);
    }
    if (merchant && record.canRefund && refundOrder) container.append(refundPanel(record,refundOrder,afterRefund));
    if (!merchant && !['refunded','revoked'].includes(r.status)) container.append(action(goods ? (r.status==='processing' && s.pickup?.state!=='issued'?'查看提货进度':'打开交付页') :
      (r.status==='pending'?'继续充值':r.status==='verifying'?'查看进度':'查看充值凭证'),'delivery-primary',()=>goods?openDelivery(r.number):openCashier(r.number)));
    if (!merchant && openSupport) container.append(action('联系客服','delivery-secondary',()=>openSupport(r.number)));
    if (merchant && goods && r.status==='failed' && s.fulfillment?.provider==='local' && retryDelivery) {
      const status=el('p','om-muted');
      status.setAttribute('role','status');
      const retry=action('重试提货','delivery-primary',async()=>{
        retry.disabled=true;
        try { await retryDelivery(r.number);status.textContent='已重新排队。'; }
        catch(error) {status.textContent=error.message; retry.disabled=false;}
      });
      container.append(retry,status);
    }
  }
  function mount(root,api) {
    const {scope,dialog,show,settings}=api;
    const merchant=scope==='merchant';
    root.innerHTML=`<section class="om-page"><header class="om-header"><div><h1>${merchant?'全店订单':'我的订单'}</h1><p></p></div><div class="om-head-actions"></div></header>
      <div class="om-tabs" role="group" aria-label="订单类型"><button type="button" data-kind="purchase">商品订单</button><button type="button" data-kind="topup">充值单</button></div>
      <div class="om-tools"><label class="om-search"><span>搜索</span><input type="search" aria-label="搜索订单"></label>
        <label>状态<select class="om-state"></select></label><label>时间<select class="om-period"><option value="0">全部时间</option><option value="7">近 7 天</option><option value="30">近 30 天</option></select></label></div>
      <p class="om-count" role="status"></p><div class="om-table-wrap"><table class="om-table"><thead></thead><tbody></tbody></table></div>
      <div class="om-empty" hidden></div><div class="om-pages"><button type="button" aria-label="上一页">上一页</button><span></span><button type="button" aria-label="下一页">下一页</button></div></section>`;
    const find=selector=>root.querySelector(selector);
    const q=find('.om-search input'), state=find('.om-state'), period=find('.om-period');
    const tabs=root.querySelectorAll('[data-kind]'), pages=find('.om-pages'), pageSize=10;
    const [prev,next]=pages.querySelectorAll('button');
    let timer,active=null,stamp='',disposed=false,request=0,detailRequest=0,bodyStamp='';
    const ownsScope=api.ownsScope ?? (()=>merchant ? FoldMerchant.active() : FoldWallet.current()?.id===api.buyerId);
    find('.om-header p').textContent=merchant ? '按买家、单号和商品核对全店交易。' : '查看 '+api.username+' 的购买记录、订购资料和充值进度。';
    find('.om-head-actions').append(action('返回商品目录','delivery-link',api.back));
    if (merchant) {
      if (api.workbench) find('.om-head-actions').append(action('商家工作台','delivery-link',api.workbench));
      find('.om-head-actions').append(action('退出商家','delivery-secondary',api.lock));
    }
    q.placeholder=merchant ? '买家、单号或商品名称' : '单号、商品名称或充值渠道';
    async function openDetail(row,quiet=false) {
      const kind=settings.kind;
      const query=++detailRequest;
      if (!quiet) {
        show('<h2 id="dialog-title">'+(kind==='purchase'?'商品订单详情':'充值单详情')+'</h2><div class="om-detail"><p role="status">正在读取订单。</p></div>');
        dialog.classList.add('is-order-detail');
        active=null;
      }
      let rec;
      try { rec=api.detail?await api.detail(kind,row.number,quiet):FoldWallet.orderRecord(scope,kind,row.owner,row.number); }
      catch(error) {
        if (disposed || query!==detailRequest) return;
        if (error.status===401 || error.status===403) {api.reroute();return;}
        if (!quiet) {
          const holder=dialog.querySelector('.om-detail');
          if (holder) holder.textContent=error.message;
        }
        return;
      }
      if (disposed || query!==detailRequest || settings.kind!==kind || !dialog.open) return;
      if (!rec) { if (dialog.open) dialog.close(); active=null; return; }
      const signature=JSON.stringify([rec.summary.status,rec.snapshot.pickup?.state,rec.snapshot.fulfillment?.completedAt,rec.snapshot.paidAt,
        rec.canRefund,rec.requiresRefundConfirmation]);
      if (quiet && signature===stamp) return;
      const holder=dialog.querySelector('.om-detail');
      if (!holder) return;
      dialog.classList.add('is-order-detail');
      active={owner:row.owner,number:row.number,status:rec.summary.status}; stamp=signature;
      detail(holder,rec,{...api,merchant,afterRefund:()=>{
        if (disposed || active?.number!==row.number) return;
        if (active.status==='revoked') openDetail(row,true);
        refresh();
      }});
    }
    function chooseKind(kind) {
      settings.kind=kind;
      tabs.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.kind===kind)));
      const opts=kind==='purchase'?['processing','delivered',...(api.list?['failed','review','revoked','refunded']:merchant?['pending','expired']:[])]:['pending','credited','expired',...(api.list?['verifying','review']:[])];
      state.replaceChildren(new Option('全部状态',''),...opts.map(s=>new Option(label({kind,status:s}),s)));
      state.value=settings.status;
      if (state.selectedIndex===-1) state.value=settings.status='';
    }
    function locally() {
      const all=FoldWallet.orderList(scope,settings.kind);
      const keywords=normalize(settings.query).split(/\s+/).filter(Boolean);
      const since=Date.now()-Number(settings.period)*86400000;
      const results=all.filter(r=>{
        const text=normalize([r.number,r.title,r.variant,r.method,merchant?r.buyer:''].join(' '));
        return (!settings.status || settings.status===r.status) && (!Number(settings.period) || r.date>=since) && keywords.every(k=>text.includes(k));
      });
      const totalCents=results.reduce((n,r)=>n+(['processing','delivered','credited'].includes(r.status)?Math.round(r.amount*100):0),0);
      const totalPages=Math.max(1,Math.ceil(results.length/pageSize));
      const page=Math.min(totalPages,Math.max(1,settings.page));
      const deadlines=all.filter(r=>r.status==='pending' && Number.isFinite(r.expiresAt)).map(r=>r.expiresAt);
      return {rows:results.slice((page-1)*pageSize,page*pageSize),count:results.length,overall:all.length,totalCents,
        pages:totalPages,page,wait:deadlines.length?Math.min(2147483647,Math.max(1,Math.min(...deadlines)-Date.now()+5)):null};
    }
    async function refresh() {
      clearTimeout(timer);
      if (disposed) return;
      if (!ownsScope()) { if (dialog.open) dialog.close(); api.reroute(); return; }
      const seq=++request;
      let results;
      try { results=api.list?await api.list({...settings}):locally(); }
      catch(error) {
        if (disposed || seq!==request) return;
        if (error.status===401 || error.status===403) {api.reroute(); return;}
        bodyStamp='';find('.om-count').textContent=error.message;find('tbody').replaceChildren();
        if(api.list) timer=setTimeout(refresh,4000);
        return;
      }
      if (disposed || seq!==request) return;
      const goods=settings.kind==='purchase';
      const {rows,count,overall,totalCents,pages:totalPages,page,wait}=results;
      find('.om-count').textContent=count+' 笔 · '+(goods?'商品实付合计 ':'充值到账合计 ')+money(totalCents/100);
      settings.page=page;
      const tableStamp=JSON.stringify([settings.kind,rows,count,overall,page,totalPages]);
      if (bodyStamp!==tableStamp) {
      bodyStamp=tableStamp;
      const columns=[goods?'商品 / 订单号':'充值单号',...(merchant?['买家']:[]),'创建时间',goods?'数量':'渠道',goods?'订单金额':'充值金额','状态',''];
      const headings=el('tr');
      columns.forEach(c=>{const th=el('th','',c);th.scope='col';headings.append(th);});
      find('thead').replaceChildren(headings);
      const body=find('tbody');body.replaceChildren();
      for (const row of rows) {
        const tr=body.insertRow(), identity=tr.insertCell();
        identity.append(el('strong','',goods?row.title:row.number),el('small','',goods?row.number:row.title));
        if (merchant) tr.insertCell().textContent=row.buyer;
        tr.insertCell().textContent=fmt(row.date);
        tr.insertCell().textContent=goods?row.quantity+' 份':row.method;
        tr.insertCell().append(el('b','om-money',money(row.amount)));
        tr.insertCell().append(badge(row));
        const btn=action('详情','delivery-link',()=>openDetail(row));
        btn.setAttribute('aria-label','查看 '+row.number+' 详情');tr.insertCell().append(btn);
      }
      const empty=find('.om-empty');
      empty.hidden=count>0;
      empty.replaceChildren();
      if (!count) {
        empty.append(el('h2','',overall?'没有匹配的订单':(goods?'暂无商品订单':'暂无充值单')));
        if (overall) empty.append(action('重置筛选','delivery-secondary',()=>{
          q.value=settings.query='';state.value=settings.status='';period.value=settings.period='0';settings.page=1;refresh();q.focus();
        }));
        else empty.append(el('p','om-muted',goods?'完成余额购买后，订单会显示在这里。':'从钱包发起充值后，可在这里核对记录。'));
      }
      pages.hidden=totalPages<2;
      prev.disabled=settings.page===1;next.disabled=settings.page===totalPages;
      pages.querySelector('span').textContent=settings.page+' / '+totalPages;
      }
      if (dialog.open && dialog.querySelector('.om-detail') && active &&
          ['pending','processing','failed','review','verifying'].includes(active.status)) openDetail(active,true);
      if (wait || api.list) timer=setTimeout(refresh,wait || 3500);
    }
    tabs.forEach(b=>{b.onclick=()=>{
      if (b.dataset.kind===settings.kind) return;
      settings.status=''; settings.page=1; chooseKind(b.dataset.kind); refresh();
    };});
    q.value=settings.query;period.value=settings.period;
    q.oninput=()=>{settings.query=q.value;settings.page=1;refresh();};
    state.onchange=()=>{settings.status=state.value;settings.page=1;refresh();};
    period.onchange=()=>{settings.period=period.value;settings.page=1;refresh();};
    prev.onclick=()=>{settings.page--;refresh();};next.onclick=()=>{settings.page++;refresh();};
    chooseKind(settings.kind);refresh();
    return {refresh,dispose(){disposed=true;clearTimeout(timer);}};
  }
  return {mount};
})();
