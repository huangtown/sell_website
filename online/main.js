(() => {
  'use strict';

  const root=document.querySelector('#store');
  const dialog=document.querySelector('#shop-dialog');
  const panel=document.querySelector('#dialog-content');
  const accountButton=document.querySelector('#account-button');
  const filterState={query:'',category:null};
  const money=cents=>'¥'+(cents/100).toFixed(2);
  const fmt=amount=>money(Math.round(amount*100));
  const escape=value=>String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  const session={account:null,sandbox:false,channels:[]};
  let catalogView='ledger',draft=null,restoreOnCatalog=false,sequence=0,dispose;
  let orderState={};

  async function call(url,method='GET',payload,signal) {
    let response;
    try {
      response=await fetch('/api'+url,{method,cache:'no-store',headers:method==='GET' ? {} :
        {'Content-Type':'application/json','X-Fold-Request':'1'},body:payload===undefined?undefined:JSON.stringify(payload),signal});
    } catch { throw new Error('服务连接中断，请重试或到订单中心核对结果。'); }
    const data=await response.json().catch(error=>{
      if (response.ok) throw error;
      return {};
    });
    if (response.ok) return data;
    const error=new Error(data.error || '请求失败。');
    Object.assign(error,{status:response.status,code:data.code});
    throw error;
  }
  function closePurchaseNotice() {
    panel.querySelector('#purchase-notice-dialog[open]')?.close?.();
  }
  function closeShopDialog() {
    closePurchaseNotice();
    if (dialog.open) dialog.close();
  }
  function show(html,mode='') {
    closePurchaseNotice();
    dialog.className=mode;
    panel.innerHTML=html;
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop=0;
    const heading=panel.querySelector('h2');
    if (heading) { heading.tabIndex=-1;heading.focus({preventScroll:true}); }
  }
  function notice(title,message) {
    show('<h2 id="dialog-title">'+escape(title)+'</h2><p role="status">'+escape(message)+'</p>');
  }
  function setBalance(cents) {
    if (session.account?.role==='buyer') session.account.balanceCents=cents;
    accountButton.textContent=session.account?.role==='buyer'?'我的钱包 · '+money(session.account.balanceCents):
      session.account?'账户 · '+session.account.username:'登录 / 注册';
  }
  async function refreshSession() {
    const next=await call('/session');
    if (next.account?.id!==session.account?.id) {
      if (draft?.owner && draft.owner!==next.account?.id) draft=null;
      orderState={};
    }
    Object.assign(session,next);
    setBalance(session.account?.balanceCents ?? 0);
    document.documentElement.dataset.sandbox=String(session.sandbox || session.mode==='alipay-sandbox');
  }
  function go(hash) {
    closeShopDialog();
    if (location.hash===hash) render();
    else location.hash=hash;
  }
  async function logout() {
    await call('/session/logout','POST',{});
    draft=null;
    await refreshSession();
    go('#'+catalogView);
  }
  function auth(after=wallet,{staff=false}={}) {
    const signedIn=async mounted=>{
      await refreshSession();
      if (!dialog.open || !mounted?.isConnected || !session.account) return;
      if (staff && session.account.role==='buyer') {
        notice('需要商家账户','请使用本机店主或员工账户登录商家工作台。');
        return;
      }
      after();
    };
    const connect=async(type,username,password)=>{
      const mounted=panel.querySelector('.ac-auth');
      await call('/session/'+type,'POST',{username,password});
      await signedIn(mounted);
    };
    FoldAccountUI.open({dialog,show,account:null,online:true,loginOnly:staff,register:(u,p)=>connect('register',u,p),login:(u,p)=>connect('login',u,p),
      onRecover:()=>FoldOnlineAccount.recover({dialog,show,call,onSuccess:signedIn,back:()=>auth(after,{staff})})});
  }
  function accountSecurity() {
    FoldOnlineAccount.security({dialog,show,call,afterChange:()=>refreshSession().catch(()=>{}),back:wallet});
  }
  async function wallet() {
    if (!session.account) { auth();return; }
    if (session.account.role!=='buyer') {
      show(`<h2 id="dialog-title">商家账户</h2><p>${escape(session.account.username)}</p><div class="on-actions">
        <button type="button" id="staff-workbench" class="delivery-primary">商家工作台</button>
        <button type="button" id="staff-security" class="delivery-secondary">账户安全</button><button type="button" id="staff-logout" class="delivery-secondary">退出登录</button></div>`);
      panel.querySelector('#staff-workbench').onclick=()=>go('#merchant');
      panel.querySelector('#staff-security').onclick=accountSecurity;
      panel.querySelector('#staff-logout').onclick=()=>logout().catch(e=>notice('退出未完成',e.message));
      return;
    }
    show('<h2 id="dialog-title">我的钱包</h2><p role="status" id="reading-wallet">正在读取账户记录。</p>');
    const marker=panel.querySelector('#reading-wallet');
    try {
      const data=await call('/wallet');
      if (!marker.isConnected || !dialog.open) return;
      if (data.buyerId!==session.account?.id) {
        await refreshSession();
        if (marker.isConnected && dialog.open) wallet();
        return;
      }
      setBalance(data.balanceCents);
      if (draft?.owner && draft.owner!==data.buyerId) draft=null;
      if (draft && !draft.owner) draft.owner=data.buyerId;
      let rechargeKey=crypto.randomUUID(), rechargeFingerprint='';
      FoldAccountUI.open({dialog,show,online:true,paymentMode:session.mode,account:session.account,balance:data.balanceCents,entries:data.entries,
        topups:data.topups,channels:data.channels,allowTopup:session.sandbox,shortfall:Math.max(0,(draft?.due ?? 0)-data.balanceCents),
        onOrders:()=>go('#orders'),logout,onResume:number=>go('#recharge/'+number),onSecurity:accountSecurity,onRefresh:wallet,
        onContact:()=>contactDialog(),
        continueShopping:draft?returnToCheckout:null,
        onTopup:async (amountCents,channel)=>{
          const fingerprint=amountCents+'/'+channel;
          if (rechargeFingerprint && rechargeFingerprint!==fingerprint) rechargeKey=crypto.randomUUID();
          rechargeFingerprint=fingerprint;
          const row=await call('/recharges','POST',{amountCents,channel,requestId:rechargeKey});
          go('#recharge/'+row.number);
        }
      });
    } catch (error) {
      if (!marker.isConnected) return;
      if (error.status===401) await refreshSession().then(()=>auth());
      else marker.textContent=error.message;
    }
  }
  function returnToCheckout() {
    if (!draft || draft.owner!==session.account?.id) { wallet();return; }
    if (location.hash.startsWith('#recharge/')) { restoreOnCatalog=true;go('#'+draft.view);return; }
    const old=draft;
    draft=null;
    old.bindBuyer(old.owner);
    show('<h2 id="dialog-title">订单确认</h2>','is-checkout');
    panel.replaceChildren(old.contents);
    panel.querySelector('h2').tabIndex=-1;
    panel.querySelector('h2').focus();
    old.refresh();
  }
  async function buy(id,sku) {
    draft=null;
    show('<h2 id="dialog-title">订单确认</h2><p role="status" id="reading-product">正在核对商品与库存。</p>','is-checkout');
    const marker=panel.querySelector('#reading-product');
    try {
      await refreshSession();
      if (!marker.isConnected || !dialog.open) return;
      const buyerId=session.account?.role==='buyer'?session.account.id:null;
      const prepared=buyerId?await prepareCheckout(id,buyerId):{product:await call('/catalog/'+id)};
      if (!marker.isConnected || !dialog.open) return;
      if (prepared.number) {foundPurchase(prepared.number);return;}
      const variant=sku?prepared.product.variants.findIndex(v=>v.id===sku):FoldCatalogStock.initial(prepared.product.variants);
      if (variant===-1) {
        show('<h2 id="dialog-title">所选规格已停售</h2><p>请刷新商品目录后重新选择规格。</p><button type="button" class="delivery-primary" id="refresh-retired-sku">刷新商品目录</button>');
        panel.querySelector('#refresh-retired-sku').onclick=render;
        return;
      }
      checkout(prepared.product,variant,buyerId,prepared.requestId,prepared.noticeWaitMs);
    } catch(error) {if (marker.isConnected) marker.textContent=error.message;}
  }
  function prepareCheckout(productId,buyerId) {
    return call('/checkout','POST',{productId,buyerId});
  }
  function foundPurchase(number) {
    show(`<h2 id="dialog-title">已找到原订单</h2><p>这次结算已扣款。请查看原订单的提货进度。</p>
      <p class="delivery-ref">${escape(number)}</p><button type="button" class="delivery-primary" id="view-recovered-purchase">查看原订单</button>`);
    panel.querySelector('#view-recovered-purchase').onclick=()=>go('#delivery/'+number);
  }
  function renderPurchaseNotice(text) {
    if (!text) return '';
    return `<section class="purchase-notice" aria-label="购买须知">
      <h3>购买须知</h3>
      <div class="purchase-notice-copy">${FoldNoticeMarkdown(text)}</div>
    </section>`;
  }
  function renderMerchantCard(product,includeNotice=true) {
    return `<section class="checkout-merchant">
      <h3 class="merchant-title">${escape(product.title)}</h3>
      <div class="merchant-copy">${product.content.map(v=>'<p>'+escape(v)+'</p>').join('')}</div>
      <div class="merchant-tags">${product.tags.map(v=>'<span>'+escape(v)+'</span>').join('')}</div>
    </section>${includeNotice?renderPurchaseNotice(product.purchaseNotice):''}`;
  }
  function checkout(product,variant,buyerId,requestId,noticeWaitMs=5000) {
    const fees=product.fees.reduce((sum,f)=>sum+f.cents,0);
    show(`<h2 id="dialog-title">订单确认</h2>
      ${renderMerchantCard(product,false)}
      ${product.purchaseNotice?`<div class="purchase-notice-summary">
        <span id="purchase-notice-state"></span>
        <button type="button" class="delivery-link" id="open-purchase-notice" aria-haspopup="dialog" aria-controls="purchase-notice-dialog">查看购买须知</button>
      </div>`:''}
      <form id="payment-form">
        <section class="checkout-fields">
        <label class="shop-field order-license">商品规格<select name="license">${product.variants.map((v,i)=>`<option value="${i}" ${variant===i?'selected':''}>${escape(v.name)} · ${money(v.priceCents)}</option>`).join('')}</select></label>
        <div class="order-availability">
          <span id="order-stock" role="status" aria-live="polite"></span>
          <button type="button" id="refresh-stock" class="delivery-link">刷新库存</button>
          <small id="order-stock-source" class="dialog-fine" hidden></small>
        </div>
        ${product.fields.length?'<h3>订购资料</h3><div id="buyer-form-fields"></div>':''}
        ${product.fields.some(field=>field.type==='file')?'<small class="dialog-fine">本单所有附件合计最多 5 MiB。</small>':''}
      </section><section class="fee-section">
        <div class="fee-heading"><h3>费用明细</h3><div class="quantity-controls" aria-label="商品数量">
          <button type="button" id="minus" aria-label="减少数量">−</button><input type="number" name="quantity" id="quantity" min="1" max="99" step="1" value="1" required aria-label="商品数量"><button type="button" id="plus" aria-label="增加数量">+</button></div></div>
        <dl class="fee-lines"><div><dt>商品小计</dt><dd id="subtotal"></dd></div>
        ${product.fees.map(f=>'<div><dt>'+escape(f.name)+'（每单）</dt><dd>'+money(f.cents)+'</dd></div>').join('') || '<div><dt>其他费用</dt><dd>¥0.00</dd></div>'}</dl>
        <p class="fee-formula" id="formula"></p></section>
        <div class="checkout-total"><span>应付总价</span><strong id="total" aria-live="polite"></strong></div>
        <section class="checkout-balance"><b>账户余额支付</b><span id="checkout-available"></span><small id="checkout-remaining" role="status"></small></section>
        <p class="checkout-errors" role="alert" hidden></p>
        <div class="checkout-actions"><button type="button" class="action-alt" id="cancel-order">取消</button><button type="submit" class="action-main" id="pay"></button></div>
      </form>
      ${product.purchaseNotice?`<dialog id="purchase-notice-dialog" aria-labelledby="purchase-notice-heading">
        <div class="purchase-notice-modal">
          <header>
            <h2 id="purchase-notice-heading" tabindex="-1">购买须知</h2>
            <p class="purchase-notice-product">${escape(product.name || product.title)}</p>
          </header>
          <div class="purchase-notice-copy" tabindex="0">${FoldNoticeMarkdown(product.purchaseNotice)}</div>
          <footer>
            <p id="purchase-notice-status" role="status"></p>
            <div class="purchase-notice-actions">
              <button type="button" id="purchase-notice-back" class="delivery-secondary">返回结算</button>
              <button type="button" id="purchase-notice-continue" class="delivery-primary">同意并继续</button>
            </div>
          </footer>
        </div>
      </dialog>`:''}`,'is-checkout');
    const form=panel.querySelector('form');
    const find=s=>form.querySelector(s);
    const {license,quantity}=form.elements;
    const fields=product.fields.length?FoldBuyerFields.mount(find('#buyer-form-fields'),product.fields):null;
    const pay=find('#pay'),error=find('.checkout-errors');
    const noticeDialog=product.purchaseNotice?panel.querySelector('#purchase-notice-dialog'):null;
    const noticeButton=noticeDialog?panel.querySelector('#open-purchase-notice'):null;
    const noticeState=noticeDialog?panel.querySelector('#purchase-notice-state'):null;
    const noticeBack=noticeDialog?.querySelector('#purchase-notice-back');
    const noticeContinue=noticeDialog?.querySelector('#purchase-notice-continue');
    const noticeStatus=noticeDialog?.querySelector('#purchase-notice-status');
    let due=0,busy=false,refreshing=false,stale=false;
    let noticeDeadline,noticeTimer,noticeAccepted=false;
    const offer=()=>product.variants[Number(license.value)] || product.variants[0];
    const stock=find('#order-stock'),refreshButton=find('#refresh-stock');
    const limit=()=>Math.min(99,offer().available ?? 99);
    quantity.setAttribute('aria-describedby','order-stock');
    const waitingForNotice=()=>Boolean(noticeDialog && !noticeAccepted);
    const buyerCanConfirm=()=>Boolean(requestId && buyerId && buyerId===session.account?.id);
    function tickNotice() {
      clearTimeout(noticeTimer);
      if (!noticeDialog.open || !dialog.open) return;
      const remaining=noticeDeadline===undefined?0:Math.max(0,Math.ceil((noticeDeadline-performance.now())/1000));
      noticeContinue.disabled=stale || remaining>0;
      noticeBack.hidden=noticeAccepted;
      noticeContinue.textContent=noticeAccepted?'返回结算':buyerCanConfirm()?'同意并继续':'登录后继续';
      const message=stale?'商品已更新，请重新打开结算。':noticeAccepted?'已确认购买须知。':
        !buyerCanConfirm()?'请先登录买家账户。':remaining>0?`请阅读购买须知，${remaining} 秒后可确认。`:'如同意购买须知，可继续结算。';
      if (noticeStatus.textContent!==message) noticeStatus.textContent=message;
      if (!stale && remaining>0) noticeTimer=setTimeout(tickNotice,200);
    }
    function openNotice() {
      if (!form.isConnected || !dialog.open || noticeDialog.open || stale) return;
      noticeDeadline=buyerCanConfirm() && !noticeAccepted?performance.now()+noticeWaitMs:undefined;
      noticeDialog.querySelector('.purchase-notice-copy').scrollTop=0;
      // Focus the heading first, including when the confirm button is still locked.
      noticeContinue.disabled=true;
      noticeDialog.showModal();
      noticeDialog.querySelector('#purchase-notice-heading').focus({preventScroll:true});
      tickNotice();
    }
    function update() {
      const sku=offer(), n=quantity.valueAsNumber;
      quantity.max=String(Math.max(1,limit()));
      const valid=quantity.validity.valid;
      due=valid?sku.priceCents*n+fees:0;
      const account=session.account,balance=account?.balanceCents ?? 0;
      const wrongAccount=buyerId && buyerId!==account?.id;
      const linked=sku.stockType==='upstream' && sku.stockStatus && sku.stockStatus!=='manual';
      const unavailable=linked && sku.stockStatus!=='ready' && !sku.paused;
      const insufficientStock=!!unavailable || sku.available===0 || Number.isInteger(sku.available) && n>sku.available;
      stock.textContent=stale?'商品已更新，请重新打开结算':FoldCatalogStock.label(sku);
      const origin=find('#order-stock-source');
      origin.hidden=sku.stockType!=='upstream';
      origin.textContent=sku.paused?'店铺已暂停销售此规格。':unavailable?'暂时无法确认供货数量，请稍后刷新库存。':
        linked?'库存已于 '+new Date(sku.checkedAt).toLocaleTimeString('zh-CN',{hour12:false})+' 更新，付款前会再次核对。实际供货以提货时为准。':
          '上游采购商品，可售量由店铺维护。实际供货以提货时为准。';
      stock.dataset.state=stale || insufficientStock?'empty':sku.stockType==='upstream' && sku.available===null?'unknown':'ready';
      refreshButton.disabled=busy || refreshing || stale;
      refreshButton.textContent=refreshing?'刷新中…':'刷新库存';
      find('#subtotal').textContent=valid?money(sku.priceCents*n):'—';
      find('#total').textContent=valid?money(due):'—';
      find('#formula').textContent=insufficientStock?(sku.available?'本规格最多可购买 '+limit()+' 份。':'当前规格暂不可购买。'):
        valid?`总价 = ${money(sku.priceCents)} × ${n} + ${money(fees)} = ${money(due)}`:'请输入 1 至 '+limit()+' 的整数数量。';
      find('#checkout-available').textContent=wrongAccount?'登录账户已变更，请重新打开商品结算。':
        account?.role==='buyer'?'可用余额 '+money(balance):'登录买家账户后可查看余额';
      find('#checkout-remaining').textContent=!wrongAccount && valid && account?.role==='buyer'?
        (balance<due?'余额还差 '+money(due-balance):'支付后余额 '+money(balance-due)):'';
      pay.textContent=wrongAccount || stale?'结算已失效':sku.paused?'暂停销售':unavailable?'库存待确认':insufficientStock?'库存不足':account?.role!=='buyer'?'登录买家账户':balance<due?(session.sandbox?'去充值':'联系管理员加额'):'确认用余额支付';
      if (noticeDialog) {
        noticeButton.disabled=stale || busy;
        noticeState.textContent=noticeAccepted?'购买须知已确认':'付款前需确认购买须知';
        if (stale && noticeDialog.open) tickNotice();
      }
      const awaitingNotice=waitingForNotice() && account?.role==='buyer' && balance>=due;
      pay.disabled=busy || refreshing || stale || !valid || insufficientStock || Boolean(wrongAccount) || awaitingNotice;
      find('#minus').disabled=n<=1;
      find('#plus').disabled=limit()===0 || n>=limit();
    }
    async function refreshStock(force=true) {
      if (refreshing || stale) return;
      refreshing=true;
      update();
      try {
        const query=force && product.variants.some(v=>v.stockStatus && v.stockStatus!=='manual')?'?refresh=1':'';
        const current=await call('/catalog/'+product.id+query,'GET',undefined,AbortSignal.timeout(8000));
        if (current.revision!==product.revision) {stale=true;return;}
        for (const v of product.variants) {
          const latest=current.variants.find(s=>s.id===v.id);
          if (!latest) {stale=true;return;}
          v.available=latest.available;
          v.paused=latest.paused;
          v.stockType=latest.stockType;
          v.stockStatus=latest.stockStatus;
          v.checkedAt=latest.checkedAt;
        }
      } catch(problem) {
        if (problem.status===404) stale=true;
        error.hidden=false;
        error.textContent='库存刷新失败，请稍后重试。';
      } finally {refreshing=false;update();}
    }
    refreshButton.onclick=()=>{error.hidden=true;return refreshStock();};
    function changeCount(step) { quantity.value=String(Math.max(1,Math.min(limit(),(quantity.valueAsNumber || 1)+step)));update(); }
    async function resumeCheckout() {
      if (noticeDialog && !requestId && buyerId) {
        busy=form.inert=true;
        error.hidden=true;
        update();
        try {
          const prepared=await prepareCheckout(product.id,buyerId);
          if (!form.isConnected || !dialog.open) return;
          if (prepared.number) {foundPurchase(prepared.number);return;}
          if (prepared.product.revision!==product.revision) {
            stale=true;
            throw new Error('商品配置已更新。请关闭此卡片并重新打开商品。');
          }
          requestId=prepared.requestId;
          noticeWaitMs=prepared.noticeWaitMs ?? noticeWaitMs;
          openNotice();
        } catch(problem) {
          if (form.isConnected && dialog.open) {
            error.hidden=false;
            error.textContent=problem.message;
          }
          return;
        } finally {
          busy=form.inert=false;
          if (form.isConnected && dialog.open) update();
        }
      }
      await refreshStock();
    }
    function fund() {
      if (noticeDialog?.open) noticeDialog.close();
      const contents=document.createDocumentFragment();
      contents.append(...panel.childNodes);
      draft={contents,due,refresh:resumeCheckout,owner:buyerId,bindBuyer:id=>{buyerId??=id;},view:catalogView};
      if (session.account?.role==='buyer') wallet();
      else auth(wallet);
    }
    find('#minus').onclick=()=>changeCount(-1);
    find('#plus').onclick=()=>changeCount(1);
    find('#cancel-order').onclick=closeShopDialog;
    if (noticeDialog) {
      noticeButton.onclick=()=>{
        if (buyerId && !requestId) void resumeCheckout();
        else openNotice();
      };
      noticeBack.onclick=()=>noticeDialog.close();
      noticeDialog.addEventListener('keydown',event=>{
        if (event.key!=='Escape') return;
        event.preventDefault();
        noticeDialog.close();
      });
      noticeDialog.addEventListener('cancel',event=>{
        event.preventDefault();
        noticeDialog.close();
      });
      noticeDialog.addEventListener('close',()=>{
        if (noticeDialog.open) return;
        clearTimeout(noticeTimer);
        if (!form.isConnected || !dialog.open) return;
        if (noticeAccepted && !pay.disabled) pay.focus({preventScroll:true});
        else noticeButton.focus({preventScroll:true});
      });
      noticeContinue.onclick=()=>{
        if (noticeContinue.disabled || stale) return;
        if (!buyerCanConfirm()) {fund();return;}
        if (!noticeAccepted && (noticeDeadline===undefined || performance.now()<noticeDeadline)) return;
        noticeAccepted=true;
        noticeDialog.close();
        update();
      };
    }
    form.oninput=()=>{error.hidden=true;update();};
    pay.onclick=event=>{
      if (session.account?.role!=='buyer' || session.account.balanceCents<due) {
        event.preventDefault();
        if (quantity.reportValidity()) fund();
      }
    };
    form.onsubmit=async event=>{
      event.preventDefault();
      if (busy || pay.disabled || !form.reportValidity()) return;
      if (session.account?.role!=='buyer' || session.account.balanceCents<due) { fund();return; }
      if (!buyerId || buyerId!==session.account.id) {
        notice('结算已失效','请使用购买账户重新打开商品结算。');
        return;
      }
      busy=form.inert=true;update();
      const stillHere=()=>form.isConnected && dialog.open;
      try {
        const collected=fields?await fields.collect():[];
        const answers=Object.fromEntries(collected.map(v=>[v.id,v.value]));
        if (!requestId) {
          const prepared=await prepareCheckout(product.id,buyerId);
          requestId=prepared.requestId;
          if (prepared.number) {if (stillHere()) foundPurchase(prepared.number);return;}
        }
        const result=await call('/purchases','POST',{requestId,productId:product.id,sku:offer().id,quantity:quantity.valueAsNumber,
          revision:product.revision,amountCents:due,answers,view:catalogView,...(noticeDialog?{noticeAccepted}:{})});
        if (session.account?.id===buyerId && Number.isSafeInteger(result.balanceCents)) setBalance(result.balanceCents);
        if (stillHere()) go('#delivery/'+result.number);
      } catch (problem) {
        if ((problem.code==='checkout_submitted' || !problem.status || problem.status>=500) && requestId && stillHere()) {
          const status=await call('/checkout/'+requestId).catch(()=>null);
          if (status?.number && stillHere()) {foundPurchase(status.number);return;}
        }
        if (problem.code==='checkout_account_changed' || problem.status===401) {
          await refreshSession().catch(()=>{});
          if (stillHere()) notice('结算已失效','请使用购买账户重新打开商品结算。');
          return;
        }
        error.hidden=false;
        error.textContent=problem.message;
        if (noticeDialog && ['purchase_notice_wait','purchase_notice_required'].includes(problem.code) && stillHere()) {
          noticeAccepted=false;
          openNotice();
        }
        if (problem.code==='purchase_notice_reload') stale=true;
        if (['insufficient_balance','catalog_changed','stock'].includes(problem.code)) {
          await refreshSession().catch(()=>{});
          if (problem.code==='stock') await refreshStock(false);
          if (problem.code==='catalog_changed') {stale=true;error.append(' 关闭此卡片并重新打开商品，以查看新配置。');}
        }
      } finally {busy=form.inert=false;if (stillHere()) update();}
    };
    update();
    if (noticeDialog) openNotice();
  }

  function answerSection(order) {
    if (!order.buyerAnswers?.length) return null;
    const section=document.createElement('section');
    section.className='om-detail-section';
    section.innerHTML='<h3>下单时填写的资料</h3><dl class="om-data"></dl>';
    const list=section.querySelector('dl');
    for (const {label,type,value} of order.buyerAnswers) {
      const dt=document.createElement('dt'),dd=document.createElement('dd');
      dt.textContent=label;
      if (type==='file' && /^\/api\/attachments\/[\w-]+$/.test(value.url)) {
        const link=document.createElement('a');
        link.href=value.url;link.target='_blank';link.rel='noopener';link.textContent=value.name;
        dd.append(link);
      } else dd.textContent=Array.isArray(value)?value.join('、'):value;
      list.append(dt,dd);
    }
    return section;
  }
  function metadata(order) {
    const details=document.createElement('details');
    details.className='delivery-meta';
    const fees=order.fees.reduce((n,f)=>n+f.cents,0);
    details.innerHTML=`<summary>订单详情 · 实付 ${fmt(order.amount)}</summary><dl class="order-data">
      <dt>订单号</dt><dd>${escape(order.number)}</dd><dt>计价</dt><dd>${money(order.unitCents)} × ${order.quantity} + ${money(fees)} = ${fmt(order.amount)}</dd></dl>`;
    const section=answerSection(order);
    if (section) details.append(section);
    return details;
  }
  function contactDialog(number) {
    return FoldHumanContact.open({dialog,show,call,number});
  }
  function orderPage(merchant) {
    const role=session.account?.role;
    if (!role || (merchant?role==='buyer':role!=='buyer')) {
      denied(merchant?'商家订单':'我的订单',()=>auth(render,{staff:merchant}));
      return;
    }
    const scope=merchant?'merchant':'buyer', key=scope+'/'+session.account.id;
    const settings=orderState[key]??={kind:'purchase',status:'',period:'0',query:'',page:1};
    const prefix=merchant?'/staff/orders':'/orders';
    const view=FoldOrderCenter.mount(root,{scope,settings,dialog,show,username:session.account.username,
      ownsScope:()=>true,back:()=>go('#'+catalogView),workbench:()=>go('#merchant'),
      list:s=>call(prefix+'/'+s.kind+'?'+new URLSearchParams({q:s.query,status:s.status,days:s.period,page:s.page})),
      detail:(kind,number)=>call(prefix+'/'+kind+'/'+number),
      answers:answerSection,openDelivery:number=>go('#delivery/'+number),openCashier:number=>go('#recharge/'+number),
      openSupport:contactDialog,lock:logout,reroute:()=>refreshSession().then(render),
      refundOrder:merchant && ['owner','finance'].includes(role)?
        (number,input)=>call('/staff/orders/purchase/'+encodeURIComponent(number)+'/refund','POST',input):null,
      retryDelivery:['owner','operations'].includes(role)?number=>call('/staff/orders/purchase/'+number+'/retry','POST',{}):null});
    dispose=view.dispose;
  }
  function denied(title,login) {
    root.innerHTML='<section class="om-gate"><h1>'+escape(title)+'</h1><p>请登录对应账户后继续。</p><button class="delivery-primary" type="button">登录账户</button></section>';
    root.querySelector('button').onclick=login;
  }
  function loading(title) {
    root.innerHTML='<section class="om-gate"><h1>'+escape(title)+'</h1><p role="status">正在读取。</p></section>';
  }
  function onError(title,error) {
    root.innerHTML='<section class="om-gate"><h1>'+escape(title)+'</h1><p role="status">'+escape(error.message)+'</p><button class="delivery-secondary">重新读取</button></section>';
    root.querySelector('button').onclick=render;
  }
  async function delivery(number,mark) {
    if (!session.account || session.account.role!=='buyer') {denied('商品交付',()=>auth(render));return;}
    const ref=encodeURIComponent(number);
    const controller=new AbortController();
    const active=()=>mark===sequence && !controller.signal.aborted;
    const deadline=()=>AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]);
    const transient=error=>!error.status || [408,429].includes(error.status) || error.status>=500;
    let timer,previous,seen=false,running=false,done=false,retryDelay=1000;
    let readOrder=true,canRefreshPickup=false,pollDelay=0;
    dispose=()=>{clearTimeout(timer);controller.abort();};
    function retryLater() {
      timer=setTimeout(refresh,retryDelay);
      retryDelay=Math.min(retryDelay*2,8000);
    }
    function showReconnecting() {
      if (root.querySelector('.delivery-connection')) return;
      const message=document.createElement('p');
      message.className='delivery-connection';
      message.setAttribute('role','status');
      message.textContent='连接暂时中断，正在自动重试。';
      root.prepend(message);
    }
    function display(order) {
      const fulfillment=order.fulfillment?.status;
      const revoked=order.pickupRevokedAt!=null && !['delivered','refunded'].includes(fulfillment);
      const pickupState=order.pickup?.state;
      canRefreshPickup=revoked || Boolean(order.pickup && pickupState!=='succeeded');
      const waitingForReview=revoked || (order.fulfillment?.provider==='upstream' &&
        ['queued','processing','review','failed'].includes(pickupState));
      pollDelay=waitingForReview?5000:!order.pickup && fulfillment==='processing'?800:0;
      const status=order.pickup?'pickup-code:'+pickupState:revoked?'pickup-revoked':fulfillment;
      if (status===previous) return;
      const failed=status==='failed';
      FoldDeliveryView.render(root,{order:failed?{...order,fulfillment:{status:'processing'}}:order,metadata,
        contact:failed?undefined:()=>contactDialog(number),error:failed?'这笔订单正在等待商家处理。':undefined,
        retry:()=>contactDialog(number),retryLabel:'联系客服',
        goBack:()=>go('#'+(Object.hasOwn(window.views,order.catalogView)?order.catalogView:catalogView))});
      previous=status;
    }
    async function refresh() {
      if (!active() || running || done) return;
      clearTimeout(timer);
      running=true;
      try {
        if (readOrder) {
          const data=await call('/orders/purchase/'+ref,'GET',undefined,deadline());
          if (!active()) return;
          root.querySelector('.delivery-connection')?.remove();
          try {display(data.snapshot);}
          catch {
            done=true;
            onError('商品交付',{message:'无法显示订单，请重新读取或到订单中心查看。'});
            return;
          }
          readOrder=pollDelay>0;
        }
        if (!seen) {
          try {await call('/purchases/'+ref+'/seen','POST',{},deadline());seen=true;}
          catch(error) {if (!transient(error)) seen=true;}
        }
        if (!active()) return;
        if (pollDelay) {retryDelay=1000;timer=setTimeout(refresh,pollDelay);}
        else if (!seen) retryLater();
        else done=true;
      } catch(error) {
        if (!active()) return;
        if (transient(error)) {showReconnecting();retryLater();}
        else {
          done=true;
          if (error.status===401) denied('商品交付',()=>auth(render));
          else onError('商品交付',error);
        }
      } finally {running=false;}
    }
    window.addEventListener('online',refresh,{signal:controller.signal});
    window.addEventListener('focus',()=>{
      if (!canRefreshPickup || !active() || running) return;
      readOrder=true;
      done=false;
      void refresh();
    },{signal:controller.signal});
    await refresh();
  }
  async function recharge(number,mark) {
    if (!session.account || session.account.role!=='buyer') {denied('充值收银台',()=>auth(render));return;}
    const url='/recharges/'+encodeURIComponent(number);
    const order=await call(url);
    if (mark!==sequence) return;
    const resume=draft?.owner===session.account.id;
    const official=order.payment.mode==='alipay-page';
    let timer;
    async function update(current) {
      if (mark!==sequence || current.status===order.status) return false;
      await refreshSession();
      if (mark===sequence) await render();
      return true;
    }
    async function watch() {
      try {if (await update(await call(url))) return;}
      catch {}
      if (mark===sequence) timer=setTimeout(watch,3500);
    }
    const endCashier=FoldCashier.render(root,{order,resume,balance:session.account.balanceCents,onOrders:wallet,
      onReturn:resume?returnToCheckout:()=>go('#'+catalogView),onReceipt:resume?returnToCheckout:wallet,
      onPay:official?async()=>(await call(url+'/alipay/start','POST',{})).url:null,
      onCheck:official?async()=>{
        const fresh=await call(url+'/alipay/query','POST',{});
        if (!await update(fresh)) return '目前尚未核对到已入账的款项，可稍后再查。';
      }:null,
      onSimulate:async()=>{await call(url+'/simulate','POST',{});await refreshSession();if (mark===sequence) await render();}});
    if (official && ['pending','verifying'].includes(order.status)) timer=setTimeout(watch,3500);
    dispose=()=>{clearTimeout(timer);endCashier();};
  }
  async function render() {
    const mark=++sequence;
    dispose?.();dispose=null;
    closeShopDialog();
    const fragment=location.hash.slice(1);
    const route=!fragment || fragment==='gallery' || fragment==='studio' ? 'ledger' : fragment;
    const payment=route.startsWith('recharge/'),shipping=route.startsWith('delivery/');
    document.documentElement.dataset.layout=payment?'cashier':shipping?'delivery':route;
    document.querySelectorAll('[data-view]').forEach(a=>{
      if (a.dataset.view===route) a.setAttribute('aria-current','page');else a.removeAttribute('aria-current');
    });
    window.scrollTo(0,0);
    try {
      if (route==='orders' || route==='merchant-orders') {
        await refreshSession();
        if (mark===sequence) orderPage(route==='merchant-orders');
        return;
      }
      if (route==='merchant') {
        await refreshSession();
        if (mark!==sequence) return;
        if (!session.account || session.account.role==='buyer') denied('商家工作台',()=>auth(render,{staff:true}));
        else FoldOnlineMerchant.mount(root,{account:session.account,call,show,dialog,back:()=>go('#'+catalogView),go,logout,escape,renderMerchantCard,
          alive:()=>mark===sequence});
        return;
      }
      if (payment || shipping) {
        loading(payment?'充值收银台':'商品交付');
        await (payment?recharge:delivery)(route.slice(route.indexOf('/')+1),mark);
        return;
      }
      catalogView=Object.hasOwn(window.views,route)?route:'ledger';
      loading('商品目录');
      const products=await call('/catalog');
      if (mark!==sequence) return;
      const categories=new Set(products.map(p=>p.category));
      if (!categories.has(filterState.category)) filterState.category=null;
      const selectOffer=(id,index)=>buy(id,products.find(p=>p.id===id)?.variants[index]?.id);
      window.views[catalogView](root,{products,buy:selectOffer,online:true,mountFilters:FoldCatalogFilters(products,filterState)});
      if (restoreOnCatalog) {restoreOnCatalog=false;returnToCheckout();}
    } catch(error) {if (mark===sequence) onError('页面暂未加载',error);}
  }

  const themeButton=document.querySelector('#theme-button');
  const applyTheme=theme=>{
    document.documentElement.dataset.theme=theme;
    themeButton.setAttribute('aria-label',theme==='dark'?'切换浅色主题':'切换深色主题');
  };
  try { applyTheme(localStorage.getItem('fold-shop-demo.theme')==='dark'?'dark':'light'); } catch {}
  themeButton.onclick=()=>{
    const theme=document.documentElement.dataset.theme==='dark'?'light':'dark';
    applyTheme(theme);try {localStorage.setItem('fold-shop-demo.theme',theme);}catch {}
  };
  accountButton.onclick=wallet;
  document.querySelector('#orders-button').onclick=()=>go('#orders');
  document.querySelector('#contact-button').onclick=()=>contactDialog();
  document.querySelector('#merchant-button').onclick=()=>go('#merchant');
  dialog.querySelector('.close-button').onclick=closeShopDialog;
  addEventListener('hashchange',render);
  refreshSession().then(render).catch(error=>onError('服务未连接',error));
})();
