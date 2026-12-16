(() => {
  'use strict';

  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
  const money = cents => '¥' + (cents / 100).toFixed(2);
  const readableTime = ms => {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' +
      String(seconds % 60).padStart(2, '0');
  };
  const isCodeImage = value => typeof value === 'string' &&
    /^data:image\/(?:png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/.test(value);

  function render(root, {order, now, resume, balance, onSimulate, onReceipt, onOrders, onReturn, onExpired, onPay, onCheck}) {
    const start = Date.now();
    const clock = typeof now === 'function' ? now :
      typeof now === 'number' ? () => now + Date.now() - start : () => Date.now();
    const payment = order.payment || {};
    const hosted=payment.mode==='alipay-page' && onPay;
    const total = Math.round(Number(order.amount) * 100);
    let status = order.status;
    let timer;
    let disposed = false;
    let simulating = false,opening=false,checking=false;
    const abort = new AbortController();
    const options = {signal: abort.signal};

    root.innerHTML = `<section class="fold-cashier" aria-labelledby="fc-title">
      <header class="fc-header">
        <h1 id="fc-title">账户充值</h1>
        <button type="button" class="fc-text-button" data-fc="return"><span aria-hidden="true">←</span> ${resume ? '返回商品结算' : '返回商品目录'}</button>
      </header>
      <div class="fc-layout">
        <section class="fc-pay" aria-label="账户充值">
          <div class="fc-pay-head"><h2>充值金额</h2><span class="fc-status" role="status"></span></div>
          <div class="fc-amount" data-fc-amount><span>¥</span>${(total / 100).toFixed(2)}</div>
          <div class="fc-payment"></div>
          <p class="fc-error" role="alert" hidden></p>
        </section>
        <section class="fc-summary" aria-labelledby="fc-summary-title">
          <div class="fc-summary-head"><h2 id="fc-summary-title">充值明细</h2>
            <button type="button" class="fc-text-button" data-fc="orders">我的账户 <span aria-hidden="true">→</span></button>
          </div>
          <h3>${escape(order.variantName)}</h3>
          <p class="fc-license">充值款将计入此账户的可用余额。</p>
          <dl class="fc-lines">
            <div><dt>收款方式</dt><dd>${escape(payment.name)}</dd></div>
            <div><dt>当前账户余额</dt><dd>${money(balance)}</dd></div>
          </dl>
          <div class="fc-total"><span>本笔充值</span><strong>${money(total)}</strong></div>
          <div class="fc-number">
            <label for="fc-order-number">充值单号</label>
            <div class="fc-copy-row"><input id="fc-order-number" value="${escape(order.number)}" readonly>
              <button type="button" class="fc-text-button" data-fc="copy">复制</button></div>
            <span class="fc-copy-feedback" role="status"></span>
          </div>
        </section>
      </div>
    </section>`;
    const view = root.querySelector('.fold-cashier');
    const stage = view.querySelector('.fc-payment');
    const badge = view.querySelector('.fc-status');
    const errorMessage = view.querySelector('.fc-error');
    function showError(error, fallback) {
      if (disposed) return;
      errorMessage.textContent = error?.message || fallback;
      errorMessage.hidden = false;
    }

    function updatePayment() {
      view.dataset.status = status;
      badge.textContent = ({paid:'已入账',expired:'已过期',review:'待核对',verifying:'渠道确认中'})[status] || '待到账';
      if (status !== 'pending') {
        const paid = status === 'paid';
        const review=status==='review';
        const verifying=status==='verifying';
        stage.innerHTML = `<div class="fc-outcome">
          <span class="fc-outcome-icon" aria-hidden="true">${paid ? '✓' : '◷'}</span>
          <h3>${paid ? '充值已入账' : review ? '充值等待核对' : verifying ? '正在确认支付宝付款结果' : '充值单已过期'}</h3>
          <p>${paid ? '购买商品时可使用账户余额。' : review ? '请保留充值单号，等待商家核对金额或支付状态。' : verifying ?
            '付款窗口已结束，系统会继续向支付宝核对原单。确认到账后，余额会自动更新。' : '如需充值，请到我的账户创建新充值单。'}</p>
          <button type="button" class="fc-primary" data-fc="${paid ? 'receipt' : 'orders'}">${paid && resume ? '返回商品结算' : '查看我的账户'}</button>
          ${!paid && hosted && onCheck ? '<button type="button" class="fc-text-button" data-fc="check">核对支付宝状态</button>' : ''}
        </div>`;
        return;
      }
      if (hosted) {
        stage.innerHTML=`<h3>支付宝</h3><div class="fc-time">剩余支付时间 <span data-fc-timer role="timer"></span></div>
          <p class="fc-guidance">使用支付宝官方沙箱的测试买家账户，完成后可回到此页查看入账结果。</p>
          <button type="button" class="fc-primary" data-fc="alipay">打开支付宝收银台</button>
          <button type="button" class="fc-text-button" data-fc="check">核对支付宝状态</button>
          <p data-fc-progress class="fc-guidance" role="status"></p>`;
        return;
      }
      const validImage = isCodeImage(payment.image);
      stage.innerHTML = `
        <div class="fc-code-wrap">${validImage
          ? `<img class="fc-code" data-fc-code alt="${escape(payment.name)}${payment.demo ? '演示二维码' : '收款码'}">`
          : '<p class="fc-code-error">此充值单的收款码无法显示，请联系商家核对。</p>'}
        </div>
        <h3>${escape(payment.name)}</h3>
        <div class="fc-time">剩余支付时间 <span data-fc-timer role="timer"></span></div>
        <p class="fc-guidance">${payment.demo === true ? '演示码仅含示例文字，模拟到账后会增加演示余额。' : '本地演示无法核实真实转账，上传码不会自动增加账户余额。'}</p>
        ${payment.demo === true ? '<button type="button" class="fc-primary" data-fc="simulate">模拟到账</button>' : ''}`;
      if (validImage) stage.querySelector('.fc-code').src = payment.image;
    }

    function tick() {
      clearTimeout(timer);
      if (disposed || status !== 'pending') return;
      const ms = Number(order.expiresAt) - clock();
      if (!(ms > 0)) {
        status = hosted ? 'verifying' : 'expired';
        updatePayment();
        queueMicrotask(async () => {
          if (disposed) return;
          try { await onExpired?.(order.number); }
          catch (error) { showError(error, '过期状态尚未保存，可在充值记录中重新查看。'); }
        });
        return;
      }
      stage.querySelector('[data-fc-timer]').textContent = readableTime(ms);
      timer = setTimeout(tick, Math.max(1, ms % 1000 || 1000));
    }

    async function copyNumber() {
      const input = view.querySelector('#fc-order-number');
      const feedback = view.querySelector('.fc-copy-feedback');
      input.focus();
      input.select();
      feedback.textContent = '充值单号已选中，可手动复制。';
      let copied = false;
      try { copied = document.execCommand('copy'); } catch {}
      if (!copied && navigator.clipboard) {
        try { await navigator.clipboard.writeText(String(order.number)); copied = true; } catch {}
      }
      if (!disposed) feedback.textContent = copied ? '充值单号已复制' : '充值单号已选中，可手动复制。';
    }

    view.addEventListener('click', async event => {
      const button = event.target.closest('button[data-fc]');
      if (!button || disposed) return;
      switch (button.dataset.fc) {
        case 'copy': await copyNumber(); break;
        case 'orders': onOrders?.(); break;
        case 'return': onReturn?.(); break;
        case 'receipt': if (status === 'paid') onReceipt?.(order.number); break;
        case 'alipay': {
          tick();
          if (!hosted || status!=='pending' || opening) break;
          const tab=window.open('about:blank','_blank');
          if (tab) {tab.opener=null;tab.document.body.textContent='正在打开支付宝收银台。';}
          opening=true;
          button.disabled=true;
          errorMessage.hidden=true;
          try {
            const url=await onPay();
            if (tab && !tab.closed) tab.location.replace(url);
            else if (!disposed) {
              const link=document.createElement('a');
              link.className='fc-primary';link.href=url;link.target='_blank';link.rel='noopener noreferrer';
              link.textContent='继续前往支付宝';
              button.replaceWith(link);
            }
          } catch(error) {if (tab) tab.close();showError(error,'支付宝收银台暂未打开。');}
          finally {opening=false;if (!disposed) button.disabled=false;}
          break;
        }
        case 'check': {
          if (!onCheck || checking) break;
          checking=true;button.disabled=true;errorMessage.hidden=true;
          try {
            const message=await onCheck();
            if (!disposed) {
              let feedback=stage.querySelector('[data-fc-progress]');
              if (!feedback) {feedback=document.createElement('p');feedback.setAttribute('role','status');feedback.className='fc-guidance';stage.append(feedback);}
              feedback.textContent=message || '';
            }
          } catch(error) {showError(error,'暂未取得支付宝交易结果。');}
          finally {checking=false;if (!disposed) button.disabled=false;}
          break;
        }
        case 'simulate':
          tick();
          if (status !== 'pending' || payment.demo !== true || simulating) break;
          simulating = true;
          button.disabled = true;
          errorMessage.hidden = true;
          try { await onSimulate?.(order.number); }
          catch (error) { showError(error, '模拟到账尚未完成，请重试。'); }
          finally { simulating = false; if (!disposed) button.disabled = false; }
          break;
      }
    }, options);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); }, options);
    window.addEventListener('pageshow', tick, options);
    updatePayment();
    tick();
    return () => {
      disposed = true;
      clearTimeout(timer);
      abort.abort();
    };
  }
  window.FoldCashier = {render};
})();
