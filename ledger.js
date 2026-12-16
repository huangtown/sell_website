(() => {
  const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[char]);
  const money = value => Number(value).toLocaleString('zh-CN', {maximumFractionDigits: 2});
  const art = index => [
    'coast', 'grid', 'paper', 'type', 'light', 'dots'
  ][index % 6];
  const artwork = (product, index, large) => `
    <div class="ld-art ld-art--${art(index)}${large ? ' ld-art--cover' : ''}" aria-hidden="true">
      <span class="ld-art-shape"></span>
      ${large ? `<span class="ld-cover-id">${escape(product.code)}</span><span class="ld-cover-name">${escape(product.en)}</span>` : ''}
    </div>`;
  const arrow = '<span aria-hidden="true">→</span>';
  const productIcon = '<span class="cg-product-icon" aria-hidden="true"><i></i></span>';
  const onlineHero = `
    <section class="cg-hero" aria-labelledby="ld-heading">
      <div class="cg-hero-copy">
        <h1 id="ld-heading">数字商品商城</h1>
        <p>联系管理员预付后，可用账户余额下单。购买记录和交付进度都可在「我的订单」查看。</p>
      </div>
      <div class="cg-pickup-card">
        <div class="cg-pickup-icon" aria-hidden="true"><i></i></div>
        <h2>已有提货码？</h2>
        <p>验证专属提货码，查看订单交付结果。</p>
        <a href="/pickup">前往提货 ${arrow}</a>
      </div>
    </section>`;

  function renderDetail(product, variant, {online = true, preview = false, productIndex = 0} = {}) {
    const stock = window.FoldCatalogStock;
    const fallback = preview ? [] : [{name: '标准版', price: product.price}];
    const options = product.variants?.length ? product.variants : fallback;
    const selected = options[variant];
    const unavailable = stock.unavailable(selected);
    const price = selected?.price;
    const priceLabel = preview && !Number.isFinite(price) ? '—' : `<small>¥</small>${money(price)}`;
    return `
      <div class="ld-detail-cap"><span>当前选购</span><small><i aria-hidden="true"></i>${escape(product.category || (preview ? '商品分类' : ''))}</small></div>
      ${online ? '' : artwork(product, productIndex, true)}
      <h2>${escape(product.name || (preview ? '商品名称' : ''))}</h2>
      <p class="ld-subtitle" dir="auto">${escape(product.subtitle)}</p>
      <fieldset class="ld-options"><legend>选择规格</legend>
        ${options.map((option, index) => `<button type="button" data-option="${index}" aria-pressed="${index === variant}">${escape(option.name || (preview ? '规格 ' + (index + 1) : ''))}${stock.badge(option)}</button>`).join('') || '<span class="ld-subtitle">添加商品规格后显示</span>'}
      </fieldset>
      <div class="ld-total"><span>${online ? '商品单价' : '授权单价'}</span><strong>${priceLabel}</strong></div>
      <button class="ld-buy" type="button" ${preview || unavailable?'disabled':''}><span>${unavailable?stock.label(selected):'立即购买'}</span>${unavailable?'':arrow}</button>`;
  }

  window.FoldCatalogDetail = {render: renderDetail};
  window.views = window.views || {};
  window.views.ledger = function (root, api) {
    const {products, online} = api;
    const stock = window.FoldCatalogStock;
    const empty = online && products.length === 0;
    let selected = -1;
    let variant = 0;
    root.innerHTML = `
      <div class="ledger${online ? ' cg-catalog' : ''}">
        ${online ? onlineHero : `<section class="ld-hero" aria-labelledby="ld-heading">
          <div class="ld-specimen" aria-hidden="true"><i></i><i></i><i></i></div>
          <h1 id="ld-heading">创意素材<span>价目表</span></h1>
          <p>按格式与价格浏览素材，可选个人或商业使用授权。</p>
        </section>`}
        <section aria-labelledby="ld-items-heading">
          <h2 id="ld-items-heading" class="ld-list-title">商品目录</h2>
          ${empty ? '<p class="cg-empty">暂无在售商品，请稍后再来查看。</p>' : `<div class="ld-find"></div>
          <div class="ld-shop">
            <div class="ld-items">
              <div class="ld-colheads" aria-hidden="true">
                <span>商品名称</span><span>${online ? '分类' : '文件格式'}</span><span>起售价</span><span></span>
              </div>
              <div class="ld-rows"></div>
            </div>
            <aside class="ld-detail" aria-label="所选商品" tabindex="-1"></aside>
          </div>`}
        </section>
      </div>`;
    if (empty) return;
    const wrap = root.querySelector('.ledger');
    const rows = wrap.querySelector('.ld-rows');
    const detail = wrap.querySelector('.ld-detail');
    const shop = wrap.querySelector('.ld-shop');

    function renderRow(index) {
      const product = products[index];
      const inventory = stock.list(product.variants, escape);
      const classification = escape(online ? product.category : product.format);
      return `
        <button type="button" class="ld-row" data-item="${index}" data-kind="${escape(product.category)}" aria-pressed="${index === selected}" aria-haspopup="dialog" aria-label="选购${escape(product.name)}，${money(product.price)} 元起，${classification}${inventory.description}">
          <span class="ld-row-item">${online ? productIcon : artwork(product, index, false)}<span class="ld-row-titles">
            <strong>${escape(product.name)}</strong>${online ? '' : `<small>${escape(product.en)}</small>`}
            ${inventory.html}
          </span></span>
          <span class="ld-row-format">${classification}</span>
          <span class="ld-price"><small>¥</small>${money(product.price)}</span>
          <span class="ld-row-arrow" aria-hidden="true">›</span>
        </button>`;
    }
    function showDetail() {
      const product = products[selected];
      detail.dataset.kind = product.category;
      detail.innerHTML = renderDetail(product, variant, {online: Boolean(online), productIndex: selected});
    }
    rows.addEventListener('click', event => {
      const button = event.target.closest('[data-item]');
      if (!button) return;
      const index = Number(button.dataset.item);
      if (index !== selected || stock.unavailable(products[selected].variants?.[variant])) {
        selected = index;
        variant = stock.initial(products[index].variants);
        rows.querySelectorAll('button').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
        showDetail();
      }
      api.buy(products[selected].id, variant);
    });
    detail.addEventListener('click', event => {
      const optionButton = event.target.closest('[data-option]');
      if (optionButton) {
        variant = Number(optionButton.dataset.option);
        showDetail();
        detail.querySelector(`[data-option="${variant}"]`).focus({preventScroll: true});
      } else if (event.target.closest('.ld-buy')) {
        api.buy(products[selected].id, variant);
      }
    });
    api.mountFilters(wrap.querySelector('.ld-find'), visibleIndices => {
      shop.hidden = visibleIndices.length === 0;
      if (!visibleIndices.includes(selected)) {
        selected = visibleIndices[0] ?? -1;
        variant = stock.initial(products[selected]?.variants);
        if (selected === -1) detail.replaceChildren();
        else showDetail();
      }
      rows.innerHTML = visibleIndices.map(renderRow).join('');
    });
  };
})();
