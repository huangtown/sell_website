(() => {
  'use strict';
  const maximum = 9999999;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
  const currency = cents => '¥' + (cents / 100).toFixed(2);
  const dateFormat = new Intl.DateTimeFormat('zh-CN', {
    timeZone:'Asia/Shanghai', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hourCycle:'h23'
  });
  function time(value) {
    const date = new Date(value);
    return value != null && Number.isFinite(date.getTime()) ? dateFormat.format(date) : '—';
  }
  function toCents(raw) {
    const text = raw.normalize('NFKC').trim();
    if (!/^(?:\d+|\d*\.\d{1,2})$/.test(text)) return null;
    const [whole, fraction = ''] = text.split('.');
    const cents = Number(whole || 0) * 100 + Number(fraction.padEnd(2, '0'));
    return Number.isSafeInteger(cents) && cents >= 1 && cents <= maximum ? cents : null;
  }
  function displayError(region, reason) {
    region.textContent = typeof reason?.message === 'string' ? reason.message : '操作未完成，请重试。';
  }

  function auth(api) {
    let mode = 'login';
    let busy = false;
    api.show(`<section class="ac-auth">
      <h2 id="dialog-title">登录账户</h2>
      <p class="ac-caption">登录后可查看预付余额、充值和购买记录。${api.online ? '请使用本机验收环境的账户。' : '演示账户保存在本浏览器。'}</p>
      ${api.loginOnly?'':'<div class="ac-modes" role="group" aria-label="账户操作">'+
        '<button type="button" data-account-mode="login" aria-pressed="true">登录</button>'+
        '<button type="button" data-account-mode="register" aria-pressed="false">注册</button></div>'}
      <form data-account-form="auth">
        <label class="ac-field">用户名<input name="username" data-account-username autocomplete="username" required></label>
        <label class="ac-field">密码<input type="password" name="password" data-account-password autocomplete="current-password" minlength="8" required aria-describedby="ac-password-note"></label>
        <p class="ac-note" id="ac-password-note">密码至少 8 个字符。</p>
        <p class="ac-error" role="alert" data-account-error></p>
        <button type="submit" class="ac-primary" data-account-action="auth">登录账户</button>
      </form>
      ${api.onRecover?'<button type="button" class="ac-link" data-account-action="recover">找回或设置密码</button>':''}
    </section>`);
    const root = api.dialog.querySelector('.ac-auth');
    const form = root.querySelector('form');
    const username = form.elements.username;
    const password = form.elements.password;
    const submit = root.querySelector('[type="submit"]');
    const error = root.querySelector('[data-account-error]');
    const modes = root.querySelectorAll('[data-account-mode]');
    const recover=root.querySelector('[data-account-action=recover]');
    if (recover) recover.onclick=()=>{if (!busy) api.onRecover();};
    function renderMode() {
      const isLogin = mode === 'login';
      root.querySelector('h2').textContent = isLogin ? '登录账户' : '注册账户';
      submit.textContent = busy ? (isLogin ? '正在登录…' : '正在注册…') : (isLogin ? '登录账户' : '注册账户');
      password.autocomplete = isLogin ? 'current-password' : 'new-password';
      submit.disabled = busy;
      modes.forEach(button => {
        button.setAttribute('aria-pressed', String(button.dataset.accountMode === mode));
        button.disabled = busy;
      });
    }
    modes.forEach(button => button.addEventListener('click', () => {
      if (busy || mode === button.dataset.accountMode) return;
      mode = button.dataset.accountMode;
      password.value = '';
      error.textContent = '';
      renderMode();
    }));
    form.addEventListener('input', () => { username.setCustomValidity(''); error.textContent = ''; });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy) return;
      username.setCustomValidity(username.value.trim() ? '' : '请输入用户名。');
      if (!form.reportValidity()) return;
      if (password.value.length < 8) { error.textContent = '密码至少 8 个字符。'; password.focus(); return; }
      busy = true; error.textContent = ''; renderMode();
      try { await api[mode](username.value.trim(), password.value); }
      catch (reason) { displayError(error, reason); }
      finally { busy = false; if (root.isConnected) renderMode(); }
    });
  }

  function rechargeRows(rows, canResume) {
    if (!rows.length) return '';
    return `<details class="ac-history ac-pending" ${rows.some(r=>['pending','verifying'].includes(r.status)) ? 'open':''}><summary>充值记录（${rows.length}）</summary>
      <ul>${rows.map(row => {
        const cents = Number.isSafeInteger(row.amountCents) ? row.amountCents : Math.round(Number(row.amount) * 100);
        const label = ({pending:'待到账',paid:'已入账',expired:'已过期',review:'待核对',verifying:'渠道确认中'})[row.status];
        return `<li><div><strong>${currency(cents)} · ${label}</strong><span>${escape(row.number)}</span></div>
          <time>${escape(time(row.date))}</time>
          ${canResume ? `<button type="button" class="ac-link" data-wallet-resume="${escape(row.number)}">${row.status==='pending'?'继续充值':row.status==='verifying'?'查看进度':'查看明细'}</button>` : ''}</li>`;
      }).join('')}</ul>
    </details>`;
  }
  function ledgerRows(entries) {
    if (!entries.length) return '<p class="ac-empty">暂无余额变动记录。</p>';
    return `<div class="ac-table-wrap" role="region" aria-label="收支记录" tabindex="0"><table>
      <thead><tr><th scope="col">项目与单号</th><th scope="col">时间</th><th scope="col">变动</th><th scope="col">变动后余额</th></tr></thead>
      <tbody>${entries.map(entry => {
        const incoming = entry.kind === 'credit' || entry.kind==='adjustment' && entry.deltaCents>0;
        const outgoing = entry.kind==='purchase' || entry.kind==='adjustment' && entry.deltaCents<0;
        const sign=incoming?'+':outgoing?'−':'';
        return `<tr><td><strong>${escape(entry.title || (incoming ? '充值到账' : '商品购买'))}</strong><small>${escape(entry.ref)}</small></td>
          <td class="ac-time">${escape(time(entry.date))}</td>
          <td class="ac-delta${incoming ? ' ac-credit' : ''}">${sign}${currency(entry.amountCents)}</td>
          <td>${currency(entry.balanceCents)}</td></tr>`;
      }).join('')}</tbody></table></div>`;
  }

  function wallet(api) {
    const {account, balance, channels = [], shortfall = 0, entries = [], topups = []} = api;
    const hasCheckout = typeof api.continueShopping === 'function';
    const hasGap = hasCheckout && shortfall > 0;
    const suggested = hasGap ? Math.min(shortfall, maximum) : 5000;
    const amounts = [2000,5000,10000];
    api.show(`<section class="ac-wallet">
      <div class="ac-title-row"><h2 id="dialog-title">我的钱包</h2>
        <div class="ac-account-tools"><span class="ac-user">${escape(account.username)}</span>
          ${api.onSecurity?'<button type="button" class="ac-link" data-wallet-action="security">账户安全</button>':''}
          <button type="button" class="ac-link" data-wallet-action="logout">退出登录</button></div></div>
      <div class="ac-balance">
        <div class="ac-balance-value"><span>可用余额</span><strong data-wallet-balance>${currency(balance)}</strong></div>
        <div class="ac-balance-links">
          ${hasCheckout ? '<button type="button" class="ac-secondary" data-wallet-action="continue">返回结算</button>' : ''}
          <button type="button" class="ac-link" data-wallet-action="orders">我的订单</button>
        </div>
      </div>
      <form class="ac-topup" data-wallet-form="topup">
        <div class="ac-topup-head"><h3>${api.allowTopup===false?'需要添加额度？':'账户充值'}</h3>${hasGap ? `<span class="ac-shortfall" data-wallet-shortfall>本次结算还差 ${currency(shortfall)}</span>` : ''}</div>
        ${api.allowTopup===false?`<div class="ac-manual-credit">
          <p>当前不开放线上充值。需要添加预付额度，请联系管理员并提供账户编号。额度添加后可刷新余额，再返回本次结算。</p>
          <dl><dt>账户用户名</dt><dd>${escape(account.username)}</dd><dt>账户编号</dt><dd><code>${escape(account.id)}</code></dd></dl>
          <div class="ac-manual-credit-actions"><button type="button" class="ac-secondary" data-wallet-action="copy-account">复制账户编号</button>
            <button type="button" class="ac-secondary" data-wallet-action="refresh">刷新余额</button>
            ${api.onContact?'<button type="button" class="ac-primary" data-wallet-action="contact">联系管理员</button>':''}</div>
          <p class="ac-note" role="status" data-manual-credit-status></p>
        </div>`:channels.length ? `<div class="ac-topup-grid">
          <div><label class="ac-field">充值金额（元）<input type="text" inputmode="decimal" name="amount" data-wallet-amount required autocomplete="off" value="${(suggested / 100).toFixed(2)}"></label>
            <div class="ac-presets" role="group" aria-label="快捷充值金额">${amounts.map(c => `<button type="button" data-wallet-preset="${c}">${currency(c).replace('.00','')}</button>`).join('')}
              ${hasGap && shortfall <= maximum ? `<button type="button" data-wallet-preset="${shortfall}">补足差额</button>` : ''}</div></div>
          <fieldset class="ac-channels"><legend>充值渠道</legend>
            ${channels.map((channel,i) => `<label><input type="radio" name="channel" value="${escape(channel.id)}" ${i === 0 ? 'checked' : ''} required>
              <span>${escape(channel.name)}</span>${channel.demo ? '<small>示例码</small>' : ''}</label>`).join('')}</fieldset>
        </div><p class="ac-note">${api.paymentMode==='alipay-sandbox'?'请使用支付宝官方沙箱买家账户。':api.online?'测试充值仅记录在验收账本中。':'演示充值仅在本浏览器记账，'}待确认的充值不会计入可用余额。</p>
          <button type="submit" class="ac-primary" data-wallet-action="topup">前往充值收银台</button>`
        : '<p class="ac-empty">店铺暂未启用充值渠道。</p>'}
        <p class="ac-error" role="alert" data-wallet-error></p>
      </form>
      ${rechargeRows(topups,typeof api.onResume === 'function')}
      <section class="ac-history" aria-labelledby="ac-ledger-title"><h3 id="ac-ledger-title">收支明细</h3>${ledgerRows(entries)}</section>
    </section>`);
    const root = api.dialog.querySelector('.ac-wallet');
    const form = root.querySelector('.ac-topup');
    const error = root.querySelector('[data-wallet-error]');
    const amount = form.elements.amount;
    const presets = root.querySelectorAll('[data-wallet-preset]');
    const pay = root.querySelector('[data-wallet-action="topup"]');
    let busy = false;
    function markPreset() {
      const cents = toCents(amount.value);
      presets.forEach(button => button.setAttribute('aria-pressed', String(Number(button.dataset.walletPreset) === cents)));
    }
    async function run(callback) {
      if (busy) return;
      busy = true;
      error.textContent = '';
      root.setAttribute('aria-busy','true');
      try { await callback(); }
      catch (reason) { displayError(error,reason); }
      finally { busy = false; root.removeAttribute('aria-busy'); }
    }
    if (amount) {
      markPreset();
      amount.addEventListener('input', () => {
        amount.setCustomValidity('');
        error.textContent = '';
        markPreset();
      });
    }
    root.addEventListener('click', event => {
      if (busy) return;
      const button = event.target.closest('button');
      if (!button) return;
      if (button.dataset.walletPreset) {
        amount.value = (Number(button.dataset.walletPreset) / 100).toFixed(2);
        amount.setCustomValidity(''); error.textContent = ''; markPreset(); return;
      }
      if (button.dataset.walletResume) { run(()=>api.onResume(button.dataset.walletResume)); return; }
      const handlers = { logout:api.logout, orders:api.onOrders, continue:api.continueShopping, security:api.onSecurity,refresh:api.onRefresh };
      if (button.dataset.walletAction==='contact') {run(api.onContact);return;}
      if (button.dataset.walletAction==='copy-account') {
        run(async()=>{
          const status=root.querySelector('[data-manual-credit-status]');
          try {await navigator.clipboard.writeText(account.id);status.textContent='账户编号已复制。';}
          catch {status.textContent='账户编号：'+account.id;}
        });
        return;
      }
      const handler = handlers[button.dataset.walletAction];
      if (typeof handler === 'function') run(handler);
    });
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (busy || !amount || !pay) return;
      const cents = toCents(amount.value);
      amount.setCustomValidity(cents === null ? '请输入 0.01 至 99999.99 元的金额，最多两位小数。' : '');
      if (!form.reportValidity() || cents === null) return;
      const choice = form.querySelector('input[name="channel"]:checked');
      if (!choice || !channels.some(c=>c.id === choice.value)) { error.textContent = '请选择已启用的充值渠道。'; return; }
      pay.disabled = true; pay.textContent = '正在创建充值单…';
      try { await run(()=>api.onTopup(cents,choice.value)); }
      finally { if (root.isConnected) { pay.disabled = false; pay.textContent = '前往充值收银台'; } }
    });
  }
  function open(api) {
    if (api.account) wallet(api);
    else auth(api);
    api.dialog.classList.add('is-account');
  }
  window.FoldAccountUI = {open};
})();
