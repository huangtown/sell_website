window.FoldDeliveryView = (() => {
  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }
  function button(label, className, action) {
    const node = el("button",className,label);
    node.type = "button";
    node.onclick = action;
    return node;
  }
  function httpLink(url, label) {
    try {
      const parsed = new URL(url);
      if (!["https:","http:"].includes(parsed.protocol)) return null;
      const a = el("a","",label);
      a.href = parsed.href;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      return a;
    } catch { return null; }
  }
  function addInline(parent,text) {
    const tokens = /\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi;
    let from = 0;
    for (const hit of text.matchAll(tokens)) {
      parent.append(text.slice(from,hit.index));
      parent.append(hit[1] ? el("strong","",hit[1]) : httpLink(hit[3],hit[2]) || hit[0]);
      from = hit.index + hit[0].length;
    }
    parent.append(text.slice(from));
  }
  function note(text) {
    const node = el("div","goods-note");
    let list;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) { list = null; continue; }
      const bullet = /^[-*]\s+(.+)/.exec(line);
      if (bullet) {
        if (!list) { list = el("ul"); node.append(list); }
        const li = el("li");
        addInline(li,bullet[1]);
        list.append(li);
      } else {
        list = null;
        const p = el("p");
        addInline(p,line);
        node.append(p);
      }
    }
    return node;
  }
  async function copyText(text,feedback) {
    const trigger = document.activeElement;
    feedback.replaceChildren();
    const input = el("textarea","goods-copy-fallback");
    input.readOnly = true;
    input.setAttribute("aria-label","待复制的交付内容");
    input.value = text;
    feedback.append(input);
    input.focus({preventScroll:true});
    input.select();
    let copied = false;
    try { copied = document.execCommand("copy"); } catch {}
    if (!copied && navigator.clipboard) {
      try { await navigator.clipboard.writeText(text); copied = true; } catch {}
    }
    if (copied) {
      feedback.textContent = "交付内容已复制。";
      if (trigger?.isConnected) trigger.focus({preventScroll:true});
    }
    else feedback.prepend("已选中内容，可按 Ctrl+C 或 ⌘C 复制。");
  }
  function rowText(columns,row) {
    return columns.map((name,i) => name+"："+row[i]).join("\n");
  }
  function goodsTable(columns,rows,feedback) {
    const wrap = el("div","goods-table-wrap");
    const table = el("table","goods-table");
    const header = table.createTHead().insertRow();
    for (const label of ["序号",...columns,...(feedback ? ["操作"] : [])]) {
      const th = el("th","",label);
      th.scope = "col";
      header.append(th);
    }
    const body = table.createTBody();
    rows.forEach((row,index) => {
      const tr = body.insertRow();
      tr.insertCell().textContent = String(index+1).padStart(2,"0");
      row.forEach(value => {
        const cell = tr.insertCell();
        const link = /^https?:\/\/\S+$/i.test(value) && httpLink(value,value);
        cell.append(link || value);
      });
      if (feedback) {
        const copy = button("复制","delivery-secondary",()=>copyText(rowText(columns,row),feedback));
        copy.setAttribute("aria-label","复制第 "+(index+1)+" 份");
        tr.insertCell().append(copy);
      }
    });
    wrap.append(table);
    return wrap;
  }
  function render(root,{order,error,retry,retryLabel="重试提货",goBack,metadata,contact}) {
    const page = el("section","delivery-page");
    const toolbar = el("div","delivery-toolbar");
    toolbar.append(button("← 返回商品目录","delivery-link",goBack));
    if (contact) toolbar.append(button("联系客服","delivery-link",contact));
    page.append(toolbar);
    if (order.fulfillment?.status==="refunded") {
      page.dataset.status="refunded";
      const card=el("article","delivery-card");
      const header=el("header","delivery-head");
      header.append(el("span","delivery-state","订单已取消"),el("h1","","已退回店内余额"),
        el("p","delivery-muted","原提货码已作废，可在钱包查看退额流水。"));
      card.append(header,el("p","delivery-ref",order.number),metadata(order));
      page.append(card);
      root.replaceChildren(page);
      return;
    }
    if (order.fulfillment?.status==="revoked") {
      page.dataset.status="pickup-revoked";
      const card=el("article","delivery-card");
      const head=el("header","delivery-head");
      head.append(el("span","delivery-state","订单已结束"),el("h1","","提货码已作废"),
        el("p","delivery-muted",order.title+" · "+order.variantName+" · "+order.quantity+" 份"));
      if (order.pickupRevokedAt!=null) {
        const ended=new Date(order.pickupRevokedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false});
        head.append(el("p","delivery-muted","结束时间 "+ended));
      }
      card.append(head,el("p","pickup-code-instruction",order.closureNote || "商家已作废提货码，订单已结束。"),
        el("p","delivery-ref",order.number),metadata(order));
      page.append(card);
      root.replaceChildren(page);
      return;
    }
    if (order.pickup) {
      page.dataset.status="pickup-code";
      const card=el("article","delivery-card pickup-code-card");
      const head=el("header","delivery-head");
      head.append(el("span","delivery-state","付款已确认"),el("h1","","你的专属提货码"),
        el("p","delivery-muted",order.title+" · "+order.variantName+" · "+order.quantity+" 份"));
      const state=order.pickup.state;
      const instruction=el("p","pickup-code-instruction",
        state==="review" ? "本单已付款，提货结果待商家核对。请勿重复下单，如需帮助请联系客服。" :
        state==="succeeded" ? "本单已交付，可凭此码再次查看原交付结果。" :
        state==="processing" || state==="queued" ? "本单正在处理，可凭此码查询提货进度。" :
        "打开专属提货系统并提交此码，系统会按本单商品和数量向上游采购。");
      const code=el("input","pickup-code-value");
      code.readOnly=true;
      code.value=order.pickup.code;
      code.setAttribute("aria-label","专属提货码");
      const actions=el("div","pickup-code-actions");
      const feedback=el("p","goods-feedback");
      feedback.setAttribute("role","status");
      actions.append(button("复制提货码","delivery-secondary",()=>copyText(order.pickup.code,feedback)));
      const link=el("a","delivery-primary","打开提货系统");
      link.href=order.pickup.url;
      link.target="_blank";
      link.rel="noopener";
      actions.append(link);
      card.append(head,instruction,code,actions,feedback,metadata(order));
      page.append(card);
      root.replaceChildren(page);
      return;
    }
    const processing = order.fulfillment?.status === "processing";
    page.dataset.status = processing ? "processing" : "delivered";
    if (processing) {
      const wait = el("div","delivery-wait");
      wait.setAttribute("role","status");
      if (!error) {
        const spin = el("div","delivery-spinner");
        spin.setAttribute("aria-hidden","true");
        wait.append(spin);
      }
      wait.append(el("h1","",error ? "提货暂未完成" : "正在为你提货"),
        el("p","",order.title+" · "+order.variantName+" · "+order.quantity+" 份"),
        el("p","delivery-muted",error || "订单已扣款。处理完成后，本页会自动显示交付内容。"),
        el("small","delivery-ref",order.number));
      if (error) wait.append(el("p","delivery-muted","本单已扣款并预留货物。"),button(retryLabel,"delivery-primary",retry));
      page.append(wait);
    } else {
      const payload = order.fulfillment || {title:"商品提货码",note:"",columns:["提货码"],rows:(order.keys || [order.key]).map(key=>[key])};
      const card = el("article","delivery-card");
      const head = el("header","delivery-head");
      head.append(el("span","delivery-state","已交付 · "+payload.rows.length+" 份"),
        el("h1","",payload.title),el("p","delivery-muted",order.title+" · "+order.variantName));
      card.append(head);
      if (payload.note) card.append(note(payload.note));
      const feedback = el("div","goods-feedback");
      feedback.setAttribute("role","status");
      const listHeader = el("div","goods-list-head");
      listHeader.append(el("h2","","本单货物"),button("复制全部（"+payload.rows.length+" 份）","delivery-primary",()=>{
        const text = payload.rows.map((row,i)=>"第 "+(i+1)+" 份\n"+rowText(payload.columns,row)).join("\n\n");
        copyText(text,feedback);
      }));
      card.append(listHeader,goodsTable(payload.columns,payload.rows,feedback),feedback);
      page.append(card,metadata(order));
    }
    const becameReady = !processing && !!root.querySelector('.delivery-page[data-status="processing"]');
    root.replaceChildren(page);
    if (becameReady && !document.querySelector("dialog[open]")) {
      const title = page.querySelector("h1");
      title.tabIndex = -1;
      title.focus({preventScroll:true});
    }
  }
  return {render,note,goodsTable};
})();
