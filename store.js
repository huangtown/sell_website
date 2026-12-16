"use strict";

window.views = Object.create(null);
window.FoldStore = (() => {
  const products = FoldCatalog;
  const mountFilters = FoldCatalogFilters(products);
  const root = document.querySelector("#store");
  const dialog = document.querySelector("#shop-dialog");
  const panel = document.querySelector("#dialog-content");
  let checkoutDraft = null;
  let checkoutRefresh = null;
  let orderPage = null;
  let orderSettings = null;
  let returnAfterNavigation = false;
  let catalogView = "ledger";

  function updateAccountBadge() {
    const button = document.querySelector("#account-button");
    try {
      const account = FoldWallet.current();
      button.textContent = account ? "我的账户 · " + fromCents(FoldWallet.balance()) : "登录 / 注册";
      button.title = account ? account.username + " 的预付账户" : "登录或注册预付账户";
    } catch (error) {
      button.textContent = "账户暂不可用";
      button.title = error.message;
    }
  }
  function showAccount(afterAuth) {
    let current;
    try { current = FoldWallet.current(); }
    catch (error) {
      show('<h2 id="dialog-title">无法读取钱包</h2><p>'+escapeHtml(error.message)+'</p>');
      return;
    }
    if (checkoutDraft && current && checkoutDraft.owner && checkoutDraft.owner !== current.id) checkoutDraft = null;
    if (checkoutDraft && current) checkoutDraft.owner = current.id;
    const total = checkoutDraft?.total || 0;
    const balance = current ? FoldWallet.balance() : 0;
    const authDone = () => {
      const fromAuthDialog = dialog.open && !!panel.querySelector(".ac-auth");
      FoldMerchant.lock();
      orderSettings=null;
      updateAccountBadge();
      scheduleDeliveries();
      if (location.hash==="#merchant-orders" || location.hash==="#orders" ||
          location.hash.startsWith("#recharge/") || location.hash.startsWith("#delivery/")) render();
      if (!fromAuthDialog) return;
      if (afterAuth) afterAuth();
      else showAccount();
    };
    FoldAccountUI.open({
      dialog,show:html => { show(html); dialog.classList.add("is-account"); },account:current,
      balance,entries:current ? FoldWallet.entries() : [],
      topups:current ? FoldWallet.topups().map(t=>({...t,status:t.status==="pending" && t.expiresAt<=Date.now()?"expired":t.status})) : [],
      shortfall:Math.max(0,total-balance),channels:FoldPayments.getChannels(),
      register:async (username,password) => { await FoldWallet.register(username,password); authDone(); },
      login:async (username,password) => { await FoldWallet.login(username,password); authDone(); },
      logout:() => {
        FoldWallet.logout();
        FoldMerchant.lock();
        orderSettings=null;
        checkoutDraft = null;
        updateAccountBadge();
        scheduleDeliveries();
        if (location.hash.startsWith("#recharge/") || location.hash.startsWith("#delivery/") || ["#orders","#merchant-orders"].includes(location.hash)) render();
        showAccount();
      },
      onTopup:async (cents,id) => {
        const channel = FoldPayments.getChannels().find(c => c.id === id);
        if (!channel) throw new Error("充值渠道已关闭，请重新打开账户。");
        const topup = await FoldWallet.newTopup(cents,channel);
        openCashier(topup.number);
      },
      onResume:openCashier,onOrders:history,
      continueShopping:checkoutDraft && current ? returnToCheckout : null
    });
  }
  function restoreCheckout() {
    const draft = checkoutDraft;
    if (!draft || !FoldWallet.current() || draft.owner !== FoldWallet.current().id) { showAccount(); return; }
    checkoutDraft = null;
    show('<h2 id="dialog-title">订单确认</h2>',true);
    panel.replaceChildren(draft.content);
    draft.refresh();
    checkoutRefresh = draft.refresh;
    panel.querySelector("#dialog-title").focus({preventScroll:true});
  }
  function returnToCheckout() {
    if (!checkoutDraft) { showAccount(); return; }
    if (location.hash.startsWith("#recharge/")) {
      returnAfterNavigation = true;
      location.hash = checkoutDraft.view;
    } else restoreCheckout();
  }
  function show(html, isCheckout = false) {
    checkoutRefresh = null;
    dialog.classList.remove("is-order-detail");
    dialog.classList.remove("is-account");
    dialog.classList.remove("is-field-editor");
    dialog.classList.remove("is-payment-settings");
    dialog.classList.remove("is-delivery-editor");
    dialog.classList.toggle("is-checkout",isCheckout);
    panel.innerHTML = html;
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop = 0;
    const title = panel.querySelector("h2");
    title.tabIndex = -1;
    title.focus({preventScroll:true});
  }
  const itemById = id => products.find(p => p.id === id);
  const money = value => "¥" + value.toFixed(2);
  const fromCents = cents => money(cents / 100);
  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  }
  function randomHex() {
    return Array.from(crypto.getRandomValues(new Uint8Array(6)),b => b.toString(16).padStart(2,"0")).join("").toUpperCase();
  }
  function priceFormula(unit, quantity, extras, total) {
    return "总价 = " + fromCents(unit) + " × " + quantity + " + " + fromCents(extras) + " = " + fromCents(total);
  }
  let lastProduct = products[0]?.id;
  function buy(id, variant = 0) {
    const item = itemById(id);
    if (!item) return;
    checkoutDraft = null;
    lastProduct = id;
    if (!item.variants[variant]) variant = 0;
    const listing = window.FoldListings[id] ?? {
      title:item.name, content:[item.subtitle], tags:[item.category], fees:[]
    };
    const fields = FoldFieldSettings.getFields(id);
    const extras = listing.fees.reduce((sum,fee) => sum + fee.cents,0);
    const feeRows = listing.fees.map(fee =>
      '<div><dt>' + escapeHtml(fee.name) + '（每单）</dt><dd>' + fromCents(fee.cents) + '</dd></div>'
    ).join("") || '<div><dt>其他费用</dt><dd>¥0.00</dd></div>';
    show(`<h2 id="dialog-title">订单确认</h2>
      <section class="checkout-merchant">
        <h3 class="merchant-title">${escapeHtml(listing.title)}</h3>
        <div class="merchant-copy">${listing.content.map(p => '<p>'+escapeHtml(p)+'</p>').join('')}</div>
        <div class="merchant-tags">${listing.tags.map(tag => '<span>'+escapeHtml(tag)+'</span>').join('')}</div>
      </section>
      <form id="payment-form">
        <section class="checkout-fields">
          <label class="shop-field order-license">授权规格<select name="license">${item.variants.map((v,i) => '<option value="'+i+'" '+(i === Number(variant) ? 'selected':'')+'>'+escapeHtml(v.name)+' · '+money(v.price)+'</option>').join('')}</select></label>
          ${fields.length ? '<h3>订购资料</h3><div id="buyer-form-fields"></div><small class="buyer-local-note">演示资料仅保存在当前浏览器。</small>' : ''}
        </section>
        <section class="fee-section">
          <div class="fee-heading"><h3>费用明细</h3><div class="quantity-controls" role="group" aria-label="商品数量">
            <button type="button" id="minus" aria-label="减少数量">−</button>
            <input type="number" name="quantity" id="quantity" value="1" min="1" max="99" step="1" required aria-label="商品数量">
            <button type="button" id="plus" aria-label="增加数量">+</button>
          </div></div>
          <small id="order-stock" class="dialog-fine" hidden></small>
          <dl class="fee-lines"><div><dt>商品小计</dt><dd id="subtotal"></dd></div>${feeRows}</dl>
          <p class="fee-formula" id="formula"></p>
        </section>
        <div class="checkout-total"><span>应付总价</span><strong id="total" aria-live="polite"></strong></div>
        <section class="checkout-balance" aria-label="账户余额支付">
          <b>账户余额支付</b><span id="checkout-available"></span><small id="checkout-remaining" role="status"></small>
        </section>
        <p class="checkout-errors" role="alert" hidden></p>
        <div class="checkout-actions"><button type="button" class="action-alt" id="cancel-order">取消</button><button type="submit" class="action-main" id="pay">确认用余额支付</button></div>
      </form>`,true);
    const form = panel.querySelector("form");
    const {license, quantity} = form.elements;
    const buyerForm = fields.length ? FoldBuyerFields.mount(form.querySelector("#buyer-form-fields"),fields) : null;
    const pay = panel.querySelector("#pay");
    const error = panel.querySelector(".checkout-errors");
    const orderNumber = "FD-"+Date.now().toString(36).toUpperCase()+"-"+randomHex();
    let due = 0;
    function fundAccount() {
      const content = document.createDocumentFragment();
      content.append(...Array.from(panel.childNodes));
      checkoutDraft = {content, total:due, owner:FoldWallet.current()?.id || null, view:catalogView, refresh:updateTotal};
      showAccount();
    }
    const unitCents = () => Math.round(item.variants[Number(license.value)].price * 100);
    function updateTotal() {
      const n = quantity.valueAsNumber;
      const valid = Number.isInteger(n) && n >= 1 && n <= 99;
      const unit = unitCents();
      const subtotal = unit * n;
      panel.querySelector("#minus").disabled = valid && n <= 1;
      panel.querySelector("#plus").disabled = valid && n >= 99;
      panel.querySelector("#subtotal").textContent = valid ? fromCents(unit)+" × "+n+" = "+fromCents(subtotal) : "—";
      panel.querySelector("#formula").textContent = valid ? priceFormula(unit,n,extras,subtotal+extras) : "请输入 1 至 99 的整数数量。";
      panel.querySelector("#total").textContent = valid ? fromCents(subtotal+extras) : "—";
      due = valid ? subtotal + extras : 0;
      let account, balance, available;
      try {
        account = FoldWallet.current(); balance = account ? FoldWallet.balance() : 0;
        available = FoldWallet.available(item.id,Number(license.value));
      }
      catch (problem) {
        pay.disabled = true;
        panel.querySelector("#checkout-available").textContent = problem.message;
        panel.querySelector("#checkout-remaining").textContent = "";
        return;
      }
      panel.querySelector("#checkout-available").textContent = account ? "可用余额 " + fromCents(balance) : "登录账户后可查看余额";
      panel.querySelector("#checkout-remaining").textContent = !account || !valid ? "" :
        (balance < due ? "还需充值 " + fromCents(due-balance) : "支付后余额 " + fromCents(balance-due));
      const stock = panel.querySelector("#order-stock");
      stock.hidden = available === null;
      stock.textContent = available === null ? "" : "本规格可发货 "+available+" 份";
      const unavailable = available !== null && n > available;
      if (unavailable) panel.querySelector("#checkout-remaining").textContent = "请减少购买数量或选择其他授权规格。";
      pay.textContent = unavailable ? "库存不足" : !account ? "登录 / 注册后购买" : balance < due ? "去充值" : "确认用余额支付";
      pay.disabled = !valid || unavailable;
    }
    function step(delta) {
      const current = quantity.valueAsNumber;
      quantity.value = String(Number.isInteger(current) ? Math.min(99,Math.max(1,current + delta)) : 1);
      updateTotal();
    }
    panel.querySelector("#minus").onclick = () => step(-1);
    panel.querySelector("#plus").onclick = () => step(1);
    panel.querySelector("#cancel-order").onclick = () => dialog.close();
    license.onchange = quantity.oninput = updateTotal;
    pay.onclick = event => {
      if (!FoldWallet.current() || due > FoldWallet.balance()) {
        event.preventDefault();
        if (quantity.reportValidity()) fundAccount();
      }
    };
    checkoutRefresh = updateTotal;
    updateTotal();
    form.addEventListener("input", () => { error.hidden = true; });
    form.onsubmit = async event => {
      event.preventDefault();
      if (pay.disabled || !form.reportValidity()) return;
      pay.disabled = true;
      form.inert = true;
      error.hidden = true;
      const chosen = Number(license.value);
      const n = quantity.valueAsNumber;
      const unit = unitCents();
      const account = FoldWallet.current();
      if (!account) { pay.disabled = false; form.inert = false; fundAccount(); return; }
      const order = {number:orderNumber,date:Date.now(),id:item.id,accountId:account.id,
        variant:chosen,title:listing.title,variantName:item.variants[chosen].name,quantity:n,unitCents:unit,
        fees:listing.fees,amount:(unit*n+extras)/100,catalogView};
      try {
        order.buyerAnswers = buyerForm ? await buyerForm.collect() : [];
        if (!dialog.open || !form.isConnected) return;
        const paid = await FoldWallet.purchase(order);
        updateAccountBadge();
        scheduleDeliveries();
        if (dialog.open && form.isConnected) openDelivery(paid.number);
      } catch (problem) {
        error.hidden = false;
        error.textContent = problem.message;
        if (form.isConnected) updateTotal();
      } finally { form.inert = false; if (form.isConnected) updateTotal(); }
    };
  }
  function orderAnswers(order) {
    if (Array.isArray(order.buyerAnswers)) return order.buyerAnswers;
    const old = order.buyer;
    if (!old) return [];
    const answers = [];
    if (old.email) answers.push({type:"email",label:"接收邮箱",value:old.email});
    if (old.note) answers.push({type:"textarea",label:"订购备注",value:old.note});
    if (old.attachment) answers.push({type:"file",label:"参考图",value:old.attachment});
    return answers;
  }
  function showAnswers(holder, answers) {
    for (const {type,label,value} of answers) {
      const title = document.createElement("dt");
      const answer = document.createElement("dd");
      title.textContent = label;
      if (type === "file" && value && typeof value === "object") {
        if (/^data:image\/(?:png|jpeg);base64,/.test(value.data)) {
          const details = document.createElement("details");
          details.className = "receipt-attachment";
          const summary = document.createElement("summary");
          summary.textContent = "查看图片 · " + value.name;
          const image = document.createElement("img");
          image.alt = label;
          image.src = value.data;
          details.append(summary,image);
          answer.append(details);
        } else if (/^data:application\/pdf;base64,/.test(value.data)) {
          const link = document.createElement("a");
          link.download = value.name;
          link.href = value.data;
          link.textContent = "保存 PDF · " + value.name;
          answer.append(link);
        } else answer.textContent = value.name;
      } else answer.textContent = Array.isArray(value) ? value.join("、") : value;
      holder.append(title,answer);
    }
  }
  function orderDetails(order) {
    const details = document.createElement("details");
    details.className = "delivery-meta";
    const summary = document.createElement("summary");
    summary.textContent = "订单详情 · 实付 " + money(order.amount);
    const list = document.createElement("dl");
    list.className = "order-data";
    const fees = order.fees || [];
    const total = Math.round(order.amount * 100);
    const values = [
      ["商品",order.title],["授权规格",order.variantName],["订单号",order.number],
      ["计价",priceFormula(order.unitCents ?? total,order.quantity || 1,fees.reduce((sum,f)=>sum+f.cents,0),total)],
      ...fees.map(f=>[f.name,fromCents(f.cents)]),["支付方式","账户余额"]
    ];
    for (const [label,value] of values) {
      const dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = label; dd.textContent = value;
      list.append(dt,dd);
    }
    details.append(summary,list);
    const section=submittedSection(order);
    if (section) details.append(section);
    return details;
  }
  function submittedSection(order) {
    const answers=orderAnswers(order);
    if (!answers.length) return null;
    const section=document.createElement("section");
    section.className="om-detail-section";
    const head=document.createElement("h3");
    head.textContent="下单时填写的资料";
    const list=document.createElement("dl");
    list.className="order-data om-data";list.id="buyer-answers";
    showAnswers(list,answers);
    section.append(head,list);
    return section;
  }

  const jobErrors = new Map();
  let jobTimer, runningJob = false;
  const deliveryHash = number => "#delivery/"+encodeURIComponent(number);
  function openDelivery(number) {
    if (dialog.open) dialog.close();
    if (location.hash === deliveryHash(number)) render();
    else location.hash = deliveryHash(number);
  }
  function deliveryPage() {
    const id = location.hash.slice("#delivery/".length);
    const account = FoldWallet.current();
    const order = account && FoldWallet.purchases().find(o=>encodeURIComponent(o.number)===id);
    if (!order) {
      root.innerHTML = '<section class="cashier-missing"><h1>商品交付</h1><p></p><button class="delivery-primary" type="button"></button></section>';
      root.querySelector("p").textContent = account ? "当前账户没有这笔商品订单。" : "请登录购买这件商品的账户。";
      const action = root.querySelector("button");
      action.textContent = account ? "我的订单" : "登录账户";
      action.onclick = () => account ? history() : showAccount(render);
      return;
    }
    FoldDeliveryView.render(root,{order,metadata:orderDetails,error:jobErrors.get(order.number),
      goBack:()=>{ location.hash = Object.hasOwn(window.views,order.catalogView) ? order.catalogView : "ledger"; },
      retry:()=>{ jobErrors.delete(order.number); deliveryPage(); scheduleDeliveries(); }});
  }
  function scheduleDeliveries() {
    clearTimeout(jobTimer);
    if (runningJob) return;
    let orders;
    try { orders = FoldWallet.purchases(); } catch { return; }
    const pending = orders.filter(o=>o.fulfillment?.status==="processing" && !jobErrors.has(o.number));
    pending.sort((a,b)=>a.fulfillment.readyAt-b.fulfillment.readyAt);
    const next = pending[0];
    if (!next) return;
    jobTimer = setTimeout(async () => {
      runningJob = true;
      try { await FoldWallet.finishDelivery(next.number,next.accountId); }
      catch (error) {
        if (FoldWallet.current()?.id === next.accountId) jobErrors.set(next.number,error.message);
      } finally {
        runningJob = false;
        if (location.hash === deliveryHash(next.number)) deliveryPage();
        orderPage?.refresh();
        scheduleDeliveries();
      }
    },Math.max(0,next.fulfillment.readyAt-Date.now()));
  }
  function goTo(hash) {
    if (dialog.open) dialog.close();
    if (location.hash===hash) render();
    else location.hash=hash;
  }
  function history() {
    if (!FoldWallet.current()) { showAccount(()=>goTo("#orders")); return; }
    goTo("#orders");
  }
  function accessForm(holder,ready) {
    holder.innerHTML='<div class="om-access"><p>打开店主的本机商家入口，或在此选择「商家订单入口.html」验证身份。</p>'+
      '<label>选择本机商家凭据<input type="file" accept=".html,text/html" id="merchant-key-file"></label><p role="alert"></p></div>';
    const field=holder.querySelector("input");
    field.onchange=async()=>{
      if (!field.files[0]) return;
      field.disabled=true;
      try {
        await FoldMerchant.useFile(field.files[0]);
        if (holder.isConnected) ready();
      } catch (error) { holder.querySelector('[role="alert"]').textContent=error.message; }
      finally { field.disabled=false; field.value=""; }
    };
  }
  function managerPage(merchant) {
    const account=merchant ? null : FoldWallet.current();
    if (merchant && !FoldMerchant.active()) {
      root.innerHTML='<section class="om-gate"><h1>全店订单</h1><div data-owner-gate></div><a href="#ledger">返回商品目录</a></section>';
      accessForm(root.querySelector("[data-owner-gate]"),render);
      return;
    }
    if (!merchant && !account) {
      root.innerHTML='<section class="om-gate"><h1>我的订单</h1><p>登录购买商品时使用的账户，查看订单与充值记录。</p><button type="button" class="delivery-primary">登录账户</button></section>';
      root.querySelector("button").onclick=()=>showAccount(render);
      return;
    }
    const scope=merchant?'merchant':'buyer', key=merchant?'merchant':account.id;
    if (orderSettings?.key!==key) orderSettings={key,kind:"purchase",status:"",period:"0",query:"",page:1};
    orderPage=FoldOrderCenter.mount(root,{scope,buyerId:account?.id,username:account?.username,dialog,show,settings:orderSettings,
      answers:submittedSection,openDelivery,openCashier,reroute:render,back:()=>goTo('#'+catalogView),
      lock:()=>{FoldMerchant.lock();orderSettings=null;goTo('#'+catalogView);}});
  }
  let endCashier = null;
  function openCashier(number) {
    if (dialog.open) dialog.close();
    const hash = "#recharge/" + encodeURIComponent(number);
    if (location.hash === hash) render();
    else location.hash = hash;
  }
  async function finalizeRecharge(number) {
    await FoldWallet.confirmTopup(number);
    updateAccountBadge();
    if (location.hash === "#recharge/" + encodeURIComponent(number)) render();
  }
  function render() {
    const requested = location.hash.slice(1);
    if (requested.startsWith("merchant-entry=")) { FoldMerchant.initialize().then(render); return; }
    if (orderPage) {orderPage.dispose();orderPage=null;}
    if (endCashier) { endCashier(); endCashier = null; }
    const cashierRoute = requested.startsWith("recharge/") || requested.startsWith("cashier/");
    const deliveryRoute = requested.startsWith("delivery/");
    const ordersRoute = requested==="orders" || requested==="merchant-orders";
    const view = ordersRoute ? requested : deliveryRoute ? "delivery" : cashierRoute ? "cashier" : Object.hasOwn(window.views,requested) ? requested : "ledger";
    document.documentElement.dataset.layout = view;
    root.replaceChildren();
    root.className = "";
    for (const link of document.querySelectorAll("[data-view]")) {
      if (link.dataset.view === view) link.setAttribute("aria-current","page");
      else link.removeAttribute("aria-current");
    }
    if (dialog.open) dialog.close();
    if (ordersRoute) {
      managerPage(requested==="merchant-orders");
    } else if (deliveryRoute) {
      deliveryPage();
      scheduleDeliveries();
    } else if (cashierRoute) {
      const id = requested.slice(requested.indexOf("/")+1);
      const account = FoldWallet.current();
      const order = requested.startsWith("recharge/") && account ? FoldWallet.findTopup(id) : null;
      if (!order) {
        root.innerHTML = '<section class="cashier-missing"><h1>充值收银台</h1><p>'+(account ? '当前账户没有这笔充值记录。' : '请登录创建这笔充值单的账户。')+'</p><button type="button" class="orders-button" id="cashier-account">我的账户</button><p><a href="#ledger">返回商品目录</a></p></section>';
        root.querySelector("#cashier-account").onclick = () => account ? showAccount() : showAccount(render);
      } else {
        const status = order.status === "pending" && order.expiresAt <= Date.now() ? "expired" : order.status;
        if (order.status === "pending" && status === "expired") FoldWallet.expireTopup(order.number).catch(()=>{});
        const resume = !!checkoutDraft && checkoutDraft.owner === account.id;
        endCashier = FoldCashier.render(root,{order:{...order,status},resume, balance:FoldWallet.balance(),
          onSimulate:()=>finalizeRecharge(order.number),onExpired:()=>FoldWallet.expireTopup(order.number),
          onOrders:()=>showAccount(),onReceipt:resume ? returnToCheckout : ()=>showAccount(),
          onReturn:resume ? returnToCheckout : ()=>{location.hash=catalogView;}});
      }
    } else {
      catalogView = view;
      window.views[view](root,{products,buy,orders:history,mountFilters});
      if (returnAfterNavigation) { returnAfterNavigation = false; restoreCheckout(); }
    }
    document.title = ordersRoute ? (requested==="orders"?"我的订单":"全店订单")+" · 折页 Fold" : deliveryRoute ? "商品交付 · 折页 Fold" : cashierRoute ? "充值收银台 · 折页 Fold" : "折页 Fold · 数字素材商店";
    window.scrollTo(0,0);
  }
  function merchantSettings() {
    if (!FoldMerchant.active()) {
      show('<h2 id="dialog-title">商家身份验证</h2><div data-owner-gate></div>');
      accessForm(panel.querySelector("[data-owner-gate]"),merchantSettings);
      return;
    }
    show('<h2 id="dialog-title">商家配置</h2><div class="merchant-settings-menu">'+
      '<button type="button" id="manage-shop-orders"><b>全店订单</b><small>查看所有买家的商品订单、订购资料与充值记录。</small></button>'+
      '<button type="button" id="edit-order-fields"><b>订购资料</b><small>按商品设置买家填写的字段与附件。</small></button>'+
      '<button type="button" id="edit-delivery"><b>出货内容</b><small>按商品规格编排交付说明、货物字段与批量库存。</small></button>'+
      '<button type="button" id="edit-payment-settings"><b>充值收款方式</b><small>配置客户充值可用的支付宝和微信收款码。</small></button></div>');
    panel.querySelector("#manage-shop-orders").onclick=()=>goTo("#merchant-orders");
    panel.querySelector("#edit-order-fields").onclick = () => FoldFieldEditor.open({products,initialId:lastProduct,...FoldFieldSettings,dialog,
      show: html => { show(html); dialog.classList.add("is-field-editor"); }});
    panel.querySelector("#edit-payment-settings").onclick = () => FoldPayments.openEditor({dialog,show,back:merchantSettings});
    panel.querySelector("#edit-delivery").onclick = () => FoldDeliveryEditor.open({products,initialId:lastProduct,dialog,show});
  }
  async function start() {
    await FoldMerchant.initialize();
    updateAccountBadge();
    document.querySelector("#account-button").onclick = () => showAccount();
    document.querySelector("#merchant-fields-button").onclick = merchantSettings;
    const themeButton = document.querySelector("#theme-button");
    function setTheme(theme) {
      document.documentElement.dataset.theme = theme;
      const label = theme === "dark" ? "切换浅色主题" : "切换深色主题";
      themeButton.setAttribute("aria-label",label);
      themeButton.title = label;
    }
    setTheme(document.documentElement.dataset.theme);
    themeButton.onclick = () => {
      const nextTheme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
      setTheme(nextTheme);
      try { localStorage.setItem("fold-shop-demo.theme",nextTheme); } catch {}
    };
    document.querySelector("#orders-button").onclick = history;
    dialog.querySelector(".close-button").onclick = () => dialog.close();
    dialog.addEventListener("click", event => {
      if (event.target !== dialog) return;
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    });
    addEventListener("hashchange",render);
    addEventListener("storage",event => {
      if (event.key !== FoldWallet.storageKey && event.key !== null) return;
      updateAccountBadge();
      if (dialog.open && checkoutRefresh && !panel.querySelector("form")?.inert) checkoutRefresh();
      if (location.hash.startsWith("#recharge/") && !dialog.open) render();
      if (location.hash.startsWith("#delivery/")) deliveryPage();
      orderPage?.refresh();
      scheduleDeliveries();
    });
    render();
    addEventListener("pageshow",scheduleDeliveries);
    scheduleDeliveries();
  }
  return {start,getProduct:id => structuredClone(itemById(id))};
})();
