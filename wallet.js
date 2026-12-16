(() => {
  'use strict';

  const storageKey = 'fold.wallet.accounts.v1';
  const sessionKey = 'fold.wallet.session.v1';
  const iterations = 600000;
  let authAttempt = 0;

  const nameKey = name => name.normalize('NFKC').trim().toLowerCase();
  const identity = account => ({id: account.id, username: account.username});
  const balanceOf = account => account?.entries[0]?.balanceCents ?? 0;
  const hex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const random = size => hex(crypto.getRandomValues(new Uint8Array(size)));
  const positiveCents = value => Number.isSafeInteger(value) && value > 0;
  const invalidData = () => new Error('本地账户数据损坏或版本不兼容，无法读取或修改。');

  function load() {
    let raw;
    try { raw = localStorage.getItem(storageKey); }
    catch { throw new Error('无法读取本地账户存储，请检查浏览器的存储权限。'); }
    if (raw === null) return {version: 1, accounts: []};
    let state;
    try { state = JSON.parse(raw); }
    catch { throw invalidData(); }
    if (state?.version !== 1 || !Array.isArray(state.accounts)) throw invalidData();
    const ids = new Set();
    const names = new Set();
    for (const account of state.accounts) {
      if (!account || typeof account.id !== 'string' || !account.id || ids.has(account.id) ||
          typeof account.username !== 'string' || !nameKey(account.username) || names.has(nameKey(account.username)) ||
          !/^[a-f0-9]{32}$/.test(account.salt) || !/^[a-f0-9]{64}$/.test(account.digest) ||
          !Array.isArray(account.entries) || !Array.isArray(account.topups) || !Array.isArray(account.purchases)) throw invalidData();
      ids.add(account.id);
      names.add(nameKey(account.username));
      let balance = 0;
      for (let i = account.entries.length - 1; i >= 0; i--) {
        const row = account.entries[i];
        if (!row || !positiveCents(row.amountCents) || !['credit','purchase'].includes(row.kind)) throw invalidData();
        balance += row.kind === 'credit' ? row.amountCents : -row.amountCents;
        if (!Number.isSafeInteger(balance) || balance < 0 || row.balanceCents !== balance) throw invalidData();
      }
      if (!account.topups.every(row => row?.accountId === account.id && row.kind === 'topup' &&
            ['pending','expired','paid'].includes(row.status) && positiveCents(row.unitCents)) ||
          !account.purchases.every(row => row?.accountId === account.id && row.status === 'paid')) throw invalidData();
    }
    return state;
  }

  function save(state) {
    const raw = JSON.stringify(state);
    try { localStorage.setItem(storageKey, raw); }
    catch { throw new Error('本地账户存储空间不足或不可写，本次变更尚未保存。'); }
  }
  function sessionId() {
    try { return sessionStorage.getItem(sessionKey); }
    catch { return null; }
  }
  function setSession(id) {
    try {
      if (id === null) sessionStorage.removeItem(sessionKey);
      else sessionStorage.setItem(sessionKey, id);
    } catch { throw new Error('本标签页无法保存登录状态，请检查浏览器存储权限。'); }
  }
  function sessionAccount() {
    const id = sessionId();
    return id ? load().accounts.find(account => account.id === id) : null;
  }
  function current() {
    const account = sessionAccount();
    return account ? identity(account) : null;
  }
  async function locked(work) {
    if (!navigator.locks) throw new Error('此浏览器环境无法锁定账户记录，请使用支持 Web Locks 的浏览器打开本地演示。');
    return navigator.locks.request(storageKey, () => work(load()));
  }
  async function owned(work, expectedId = sessionId()) {
    if (!expectedId) throw new Error('请先登录账户。');
    return locked(state => {
      if (expectedId !== sessionId()) throw new Error('登录账户已变更，请重新操作。');
      const account = state.accounts.find(candidate => candidate.id === expectedId);
      if (!account) throw new Error('找不到当前账户，请重新登录。');
      return work(state, account);
    });
  }
  async function digest(password, saltHex) {
    if (!crypto.subtle) throw new Error('当前浏览器环境不支持本地密码校验。');
    const salt = Uint8Array.from(saltHex.match(/../g), pair => parseInt(pair, 16));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({name: 'PBKDF2', hash: 'SHA-256', salt, iterations}, key, 256);
    return hex(new Uint8Array(bits));
  }
  function confirmAttempt(attempt) {
    if (attempt !== authAttempt) throw new Error('登录状态已变更，请重试。');
  }
  async function register(username, password) {
    const attempt = ++authAttempt;
    const name = typeof username === 'string' ? username.normalize('NFKC').trim() : '';
    if (!name) throw new Error('请输入用户名。');
    if (typeof password !== 'string' || Array.from(password).length < 8) throw new Error('密码至少需要 8 个字符。');
    const key = nameKey(name);
    const salt = random(16);
    const passwordDigest = await digest(password, salt);
    return locked(state => {
      confirmAttempt(attempt);
      if (state.accounts.some(account => nameKey(account.username) === key)) throw new Error('该用户名已被注册。');
      const account = {id: 'U-' + random(16), username: name, salt, digest: passwordDigest, entries: [], purchases: [], topups: []};
      state.accounts.push(account);
      const previous = sessionId();
      setSession(account.id);
      try { save(state); }
      catch (error) { setSession(previous); throw error; }
      return identity(account);
    });
  }
  async function login(username, password) {
    const attempt = ++authAttempt;
    const key = typeof username === 'string' ? nameKey(username) : '';
    const account = load().accounts.find(candidate => nameKey(candidate.username) === key);
    if (!account || typeof password !== 'string' || await digest(password, account.salt) !== account.digest) {
      throw new Error('用户名或密码有误。');
    }
    confirmAttempt(attempt);
    setSession(account.id);
    return identity(account);
  }
  function logout() {
    ++authAttempt;
    setSession(null);
  }

  function postEntry(account, kind, cents, ref, date, title) {
    const balanceCents = balanceOf(account) + (kind === 'credit' ? cents : -cents);
    if (balanceCents < 0) throw new Error('账户余额不足，请先充值。');
    if (!Number.isSafeInteger(balanceCents)) throw new Error('金额超出可处理范围。');
    account.entries.unshift({kind, amountCents: cents, balanceCents, ref, date, title});
  }

  function deliveryRule(state, id, variant) {
    const product = window.FoldStore.getProduct(id);
    if (!Number.isInteger(variant) || !product?.variants[variant]) throw new Error('商品或授权规格已失效。');
    return state.deliveryRules?.[id + '/' + variant] ??
      {...FoldDeliveryFormat.defaults(product,variant), revision:0, used:[]};
  }
  function getDeliveryConfig(id,variant) {
    const {used, ...config} = deliveryRule(load(),id,variant);
    return config;
  }
  async function saveDeliveryConfig(id,variant,input,revision) {
    const {title,note,mode,columns,rows} = structuredClone(input);
    const spec = {title:title.trim(),note:note.trim(),mode,columns,rows};
    FoldDeliveryFormat.validate(spec);
    return locked(state => {
      const prior = deliveryRule(state,id,variant);
      if (prior.revision !== revision) throw new Error('库存或设置已更新。请重新载入当前规格，再核对待发货物。');
      if (mode === 'stock') {
        const used = new Set(prior.used);
        if (rows.some(row => used.has(JSON.stringify(row)))) throw new Error('表格中含有已经为订单预留或发出的货物，请移除重复记录。');
      }
      const next = {...spec,revision:prior.revision+1};
      state.deliveryRules ??= {};
      state.deliveryRules[id+'/'+variant] = {...next,used:prior.used};
      save(state);
      return next;
    });
  }
  function reserveGoods(state,id,variant,quantity) {
    const rule = deliveryRule(state,id,variant);
    const {title,note,columns,mode} = rule;
    if (mode === 'shared') return {title,note,columns,mode,rows:rule.rows};
    if (rule.rows.length < quantity) throw new Error('该规格可发货库存仅剩 '+rule.rows.length+' 份，未扣款。请调整数量。');
    const rows = rule.rows.splice(0,quantity);
    for (const row of rows) rule.used.push(JSON.stringify(row));
    rule.revision++;
    return {title,note,columns,mode,rows};
  }
  function buyerOrder(order) {
    // Allocated stock is revealed to the buyer only after the job commits.
    const {reservedGoods,...visible} = order;
    return visible;
  }
  function finishDelivery(number,accountId) {
    return owned((state,account) => {
      const order = account.purchases.find(o=>o.number===number);
      if (!order) throw new Error('当前账户没有这笔商品订单。');
      if (order.fulfillment?.status !== 'processing' || Date.now() < order.fulfillment.readyAt) return buyerOrder(order);
      const reserved = order.reservedGoods;
      if (!reserved) throw new Error('未能读取本单预留的货物。请保留订单号并重试。');
      const rows = FoldDeliveryFormat.formattedRows(reserved,order.quantity);
      if (!reserved.columns.length || rows.length !== order.quantity || rows.some(row=>row.length !== reserved.columns.length)) {
        throw new Error('交付内容与订单预留记录不符，本单仍待处理。');
      }
      order.fulfillment = {status:'delivered',completedAt:Date.now(),title:reserved.title,note:reserved.note,columns:reserved.columns,rows};
      delete order.reservedGoods;
      save(state);
      return buyerOrder(order);
    },accountId);
  }

  async function purchase(order) {
    const input = structuredClone(order);
    if (!input?.accountId || !input.number || typeof input.number !== 'string') throw new Error('购买订单缺少账户或订单号。');
    return owned((state, account) => {
      const previous = account.purchases.find(row => row.number === input.number);
      if (previous) {
        if (previous.id !== input.id || previous.variant !== input.variant || previous.quantity !== input.quantity ||
            previous.amount !== input.amount) throw new Error('该订单号已用于其他购买内容，请重新下单。');
        return buyerOrder(previous);
      }
      if (state.accounts.some(other => other.purchases.some(row => row.number === input.number) ||
            other.topups.some(row => row.number === input.number))) throw new Error('订单号已被使用，请重新下单。');
      const product = window.FoldStore.getProduct(input.id);
      const offer = Number.isInteger(input.variant) ? product?.variants[input.variant] : null;
      if (!offer) throw new Error('商品或授权规格已失效，请重新选择。');
      const unitCents = Math.round(offer.price * 100);
      const quantity = input.quantity;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) throw new Error('购买数量须为 1 至 99 份。');
      const listing = window.FoldListings?.[product.id];
      const fees = (listing?.fees ?? []).map(fee => ({name: fee.name, cents: fee.cents}));
      if (!positiveCents(unitCents) || fees.some(fee => !Number.isSafeInteger(fee.cents) || fee.cents < 0)) throw new Error('商品定价无效。');
      const cents = fees.reduce((sum, fee) => sum + fee.cents, unitCents * quantity);
      if (!positiveCents(cents) || input.unitCents !== unitCents || input.amount !== cents / 100 ||
          !Array.isArray(input.fees) || input.fees.length !== fees.length ||
          fees.some((fee, i) => fee.name !== input.fees[i]?.name || fee.cents !== input.fees[i]?.cents)) {
        throw new Error('商品价格或费用已变更，请重新确认订单。');
      }
      const date = Date.now();
      const title = listing?.title ?? product.name;
      postEntry(account, 'purchase', cents, input.number, date, title);
      const reservedGoods = reserveGoods(state, product.id, input.variant, quantity);
      const paid = {number: input.number, accountId: account.id, kind: 'purchase', status: 'paid', date,
        id: product.id, variant: input.variant, title, variantName: offer.name, quantity, unitCents, fees,
        amount: cents / 100, buyerAnswers: input.buyerAnswers ?? [], catalogView: input.catalogView, reservedGoods,
        fulfillment:{status:'processing',readyAt:date+1800}};
      account.purchases.unshift(paid);
      save(state);
      return buyerOrder(paid);
    }, input.accountId);
  }

  async function newTopup(amountCents, channel) {
    if (!positiveCents(amountCents) || amountCents > 9999999) throw new Error('充值金额须在 ¥0.01 至 ¥99,999.99 之间。');
    const selected = structuredClone(channel);
    return owned((state, account) => {
      const live = window.FoldPayments.getChannels().find(item => item.id === selected?.id);
      if (!live || !live.image || live.image !== selected.image || live.demo !== selected.demo) {
        throw new Error('充值渠道或收款码已变更，请重新选择。');
      }
      const payment = {id: live.id, name: live.name, image: live.image, demo: live.demo === true};
      const date = Date.now();
      const number = 'RC-' + date.toString(36).toUpperCase() + '-' + random(10).toUpperCase();
      const topup = {number, accountId: account.id, kind: 'topup', status: 'pending', title: '账户充值',
        variantName: account.username, amount: amountCents / 100, unitCents: amountCents, quantity: 1,
        fees: [], payment, date, expiresAt: date + 15 * 60 * 1000};
      account.topups.unshift(topup);
      save(state);
      return topup;
    });
  }
  function ownerTopup(account, number) {
    const row = account.topups.find(item => item.number === number);
    if (!row) throw new Error('当前账户没有此充值单。');
    return row;
  }
  function markExpired(state, row, now) {
    if (row.status === 'pending' && row.expiresAt <= now) {
      row.status = 'expired';
      save(state);
    }
  }
  function expireTopup(number) {
    return owned((state, account) => {
      const row = ownerTopup(account, number);
      markExpired(state, row, Date.now());
      return row;
    });
  }
  function confirmTopup(number) {
    return owned((state, account) => {
      const row = ownerTopup(account, number);
      if (row.status === 'paid') return row;
      const date = Date.now();
      markExpired(state, row, date);
      if (row.status !== 'pending') throw new Error('充值单已过期，请重新发起充值。');
      if (row.payment?.demo !== true) throw new Error('商家收款码无法在本地自动核验到账。');
      postEntry(account, 'credit', row.unitCents, row.number, date, row.title);
      row.status = 'paid';
      row.paidAt = date;
      save(state);
      return row;
    });
  }

  // All order-management reads choose the allowed accounts here. Buyer callers
  // cannot provide an account id to widen their scope.
  function orderSources(scope,kind) {
    if (!['purchase','topup'].includes(kind)) throw new Error('订单类型无效。');
    const merchant = scope === 'merchant';
    if (merchant && !FoldMerchant.active()) throw new Error('请先验证店主身份。');
    const user = merchant ? null : sessionAccount();
    if (!merchant && (scope !== 'buyer' || !user)) throw new Error('请先登录买家账户。');
    const accounts = merchant ? load().accounts : [user];
    const groups = accounts.map(a=>({owner:a.id,buyer:a.username,records:kind==='purchase' ? a.purchases : a.topups}));
    if (merchant && kind==='purchase') {
      const old = JSON.parse(localStorage.getItem('fold-shop-demo.orders.v1') || '[]');
      if (Array.isArray(old)) groups.push({owner:'legacy',buyer:'旧版匿名',records:old.filter(o=>
        o && typeof o.number==='string' && Number.isFinite(o.date) && Number.isFinite(o.amount) &&
        (typeof o.key==='string' || ['pending','expired'].includes(o.status)))});
    }
    return groups;
  }
  function orderSummary(row,group,kind,now) {
    const topup = kind === 'topup';
    let status;
    if (row.status==='pending' || row.status==='expired') {
      status = row.status==='expired' || row.expiresAt<=now ? 'expired' : 'pending';
    } else if (topup) status = 'credited';
    else status = row.fulfillment?.status==='processing' ? 'processing' : 'delivered';
    const product = !topup && !row.title ? window.FoldStore.getProduct(row.id) : null;
    return {number:row.number,owner:group.owner,buyer:group.buyer,kind,status,date:row.date,expiresAt:row.expiresAt,
      amount:row.amount,quantity:row.quantity ?? 1, title:row.title || product?.name || (topup?'账户充值':'历史商品'),
      variant:row.variantName || product?.variants[row.variant]?.name || '',
      method:row.payment?.name || (group.owner==='legacy'?'历史支付':'账户余额')};
  }
  function orderList(scope,kind) {
    const now = Date.now();
    return orderSources(scope,kind).flatMap(group=>group.records.map(row=>orderSummary(row,group,kind,now)))
      .sort((a,b)=>b.date-a.date || b.number.localeCompare(a.number));
  }
  function orderRecord(scope,kind,owner,number) {
    const group = orderSources(scope,kind).find(g=>g.owner===owner);
    const row = group?.records.find(r=>r.number===number);
    if (!row) return null;
    const summary = orderSummary(row,group,kind,Date.now());
    const {reservedGoods,payment,...snapshot} = row;
    return {summary,snapshot:{...snapshot,title:summary.title,variantName:summary.variant},demo:payment?.demo};
  }

  window.FoldWallet = Object.freeze({
    storageKey, current, register, login, logout, purchase, newTopup, confirmTopup, expireTopup,
    getDeliveryConfig,saveDeliveryConfig,finishDelivery,orderList,orderRecord,
    available(id,variant) {
      const rule = deliveryRule(load(),id,variant);
      return rule.mode === 'stock' ? rule.rows.length : null;
    },
    balance: () => balanceOf(sessionAccount()),
    entries: () => sessionAccount()?.entries ?? [],
    purchases: () => sessionAccount()?.purchases.map(buyerOrder) ?? [],
    topups: () => sessionAccount()?.topups ?? [],
    findTopup: number => sessionAccount()?.topups.find(row => row.number === number) ?? null
  });
})();
