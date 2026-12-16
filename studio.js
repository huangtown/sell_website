(() => {
  const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const money = (n) => Number(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  const sheets = [
    { key: 'tide', words: ['Tidal', 'Atlas'], label: 'CHROMATIC STUDIES', tones: ['#d0e7aa','#076455','#112d27','#f1e9c9'] },
    { key: 'grid', words: ['Grid', 'System'], label: 'MODULAR LAYOUT', tones: ['#fad19c','#eb6045','#291e1c','#faedd0'] },
    { key: 'fiber', words: ['Paper', 'Grain'], label: 'SURFACE STUDIES', tones: ['#d7cec3','#908977','#3f4736','#ebe4d0'] },
    { key: 'type', words: ['Type', 'Forms'], label: 'TYPE SPECIMEN', tones: ['#ccbfe9','#7346ad','#242031','#e6dfed'] },
    { key: 'sun', words: ['Solar', 'Field'], label: 'SPECTRAL STUDIES', tones: ['#eed3a2','#f68639','#b33447','#f4edc2'] },
    { key: 'dot', words: ['Half', 'Tone'], label: 'PRINT STUDIES', tones: ['#afcfe0','#2d6caa','#142d43','#f5eada'] }
  ];

  // The proof reproduces the type, geometry and inks of each sample product.
  function plate(key) {
    if (key === 'tide') {
      return Array.from({ length: 42 }, (_, index) => {
        const t = index / 41;
        const x = (11 + 56 * t).toFixed(2);
        const y = (31 + 12 * Math.sin(Math.PI * t * 2 - .45)).toFixed(2);
        const tilt = (-36 + 95 * Math.sin(Math.PI * t - .6)).toFixed(2);
        return `<i style="left:${x}%;top:${y}%;transform:rotate(${tilt}deg)"></i>`;
      }).join('');
    }
    if (key === 'grid') {
      return Array.from({ length: 12 }, (_, index) => `<i style="--j:${index}"></i>`).join('');
    }
    if (key === 'fiber') return '<i></i><i></i><i></i><i></i>';
    if (key === 'type') return '<b>Aa</b>';
    return '<i></i><i></i><i></i>';
  }

  function paper(p, sheet) {
    return `<article class="st-paper st-${sheet.key}" aria-label="${escape(p.name)}封面样张">
      <div class="st-sheet-meta"><strong>FOLD <em>editions</em></strong><span>${escape(p.code)}</span></div>
      <div class="st-sheet-name">${sheet.words[0]}<br><em>${sheet.words[1]}</em></div>
      <div class="st-plate" aria-hidden="true">${plate(sheet.key)}</div>
      <div class="st-sheet-foot"><span>${sheet.label}</span><i class="st-inks" aria-hidden="true"></i></div>
    </article>`;
  }

  window.views = window.views || {};
  window.views.studio = function (root, api) {
    const products = api.products;
    const stock = window.FoldCatalogStock;
    let active = null;
    let variant = 0;
    let zoom = false;
    root.innerHTML = `<div class="studio"><div class="st-inner">
      <header class="st-title"><h1>素材预览台</h1><p>查看封面全幅与局部细节，选择适合项目的授权。</p></header>
      <div class="st-filter-host"></div>
      <div class="st-workspace">
        <section class="st-shelf" aria-labelledby="st-shelf-title"><div class="st-pane-label"><h2 id="st-shelf-title">素材目录</h2></div>
          <div class="st-catalog"></div>
        </section>
        <section class="st-preview" aria-label="商品样张预览"><div class="st-pane-label"><h2>样张预览</h2><span class="st-file-id"></span></div>
          <div class="st-stage"><div class="st-easel"></div></div>
          <div class="st-preview-footer"><span><i class="st-print-sign" aria-hidden="true"></i><span class="st-proof-name"></span></span>
            <div class="st-zoom-group" aria-label="预览大小"><button type="button" data-st-zoom="fit">全幅</button><button type="button" data-st-zoom="detail">局部</button></div>
          </div>
        </section>
        <section class="st-inspector" aria-label="素材购买选项"><div class="st-specs"></div></section>
      </div>
    </div></div>`;
    const view = root.querySelector('.studio');
    const easel = view.querySelector('.st-easel');
    const specs = view.querySelector('.st-specs');
    const workspace = view.querySelector('.st-workspace');
    const catalog = view.querySelector('.st-catalog');
    function showZoom() {
      easel.parentElement.classList.toggle('st-is-zoomed', zoom);
      view.querySelectorAll('[data-st-zoom]').forEach(button => {
        button.setAttribute('aria-pressed', (button.dataset.stZoom === 'detail') === zoom);
      });
    }
    function showPrice() {
      const current = products[active].variants[variant];
      specs.querySelector('.st-price strong').textContent = money(current.price);
      const buy = specs.querySelector('.st-buy');
      buy.disabled = stock.unavailable(current);
      buy.innerHTML = buy.disabled ? stock.label(current) : '选购此素材<span aria-hidden="true">→</span>';
      specs.querySelectorAll('[data-st-variant]').forEach((button, index) => {
        button.setAttribute('aria-pressed', index === variant);
      });
    }
    function showProduct() {
      const p = products[active];
      const s = sheets[active % sheets.length];
      s.tones.forEach((tone, index) => easel.style.setProperty('--ink' + index, tone));
      easel.innerHTML = paper(p, s);
      view.querySelector('.st-file-id').textContent = p.code;
      view.querySelector('.st-proof-name').textContent = p.name;
      catalog.querySelectorAll('[data-st-product]').forEach(button => button.setAttribute('aria-pressed', Number(button.dataset.stProduct) === active));
      specs.dataset.stCategory = p.category;
      specs.innerHTML = `<div class="st-inspect-head"><span class="st-classification">${escape(p.category)}</span>
        <h2>${escape(p.name)}</h2><p>${escape(p.subtitle)}</p></div>
        <dl class="st-product-spec"><div><dt>文件格式</dt><dd>${escape(p.format)}</dd></div><div><dt>交付方式</dt><dd>在线自助提货</dd></div></dl>
        <div class="st-choose"><h3>使用授权</h3><div class="st-options">${p.variants.map((v, index) => `
          <button type="button" data-st-variant="${index}"><span><i aria-hidden="true"></i><span>${escape(v.name)}${stock.badge(v)}</span></span><b>¥${money(v.price)}</b></button>`).join('')}</div></div>
        <div class="st-check"><div class="st-price"><span>授权单价</span><span>¥ <strong></strong></span></div>
          <button class="st-buy" type="button"></button>
        </div>`;
      showPrice();
      showZoom();
    }
    function chooseProduct(index) {
      if (active === index) return;
      active = index;
      variant = stock.initial(products[active].variants);
      zoom = false;
      showProduct();
    }
    workspace.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      if (button.hasAttribute('data-st-product')) {
        chooseProduct(Number(button.dataset.stProduct));
        const p = products[active];
        if (stock.unavailable(p.variants[variant])) {
          variant = stock.initial(p.variants);
          showPrice();
        }
        api.buy(p.id, variant);
      } else if (button.hasAttribute('data-st-preview')) {
        chooseProduct(Number(button.dataset.stPreview));
      } else if (button.hasAttribute('data-st-variant')) {
        variant = Number(button.dataset.stVariant);
        showPrice();
      } else if (button.hasAttribute('data-st-zoom')) {
        zoom = button.dataset.stZoom === 'detail';
        showZoom();
      } else if (button.matches('.st-buy')) {
        api.buy(products[active].id, variant);
      }
    });
    api.mountFilters(view.querySelector('.st-filter-host'), indices => {
      workspace.hidden = indices.length === 0;
      catalog.innerHTML = indices.map(index => {
        const p = products[index];
        const s = sheets[index % sheets.length];
        const inventory = stock.list(p.variants, escape);
        return `<div class="st-catalog-entry" data-st-category="${escape(p.category)}">
          <button type="button" data-st-product="${index}" aria-pressed="${index === active}" aria-haspopup="dialog" aria-label="选购${escape(p.name)}，${money(p.price)} 元起${inventory.description}">
          <span class="st-thumbnail st-thumb-${s.key}" aria-hidden="true" style="--face:${s.tones[0]};--print:${s.tones[2]}"><i></i></span>
          <span class="st-list-copy"><b>${escape(p.name)}</b><small>¥${money(p.price)} 起</small>${inventory.html}</span></button>
          <button type="button" data-st-preview="${index}" aria-label="预览${escape(p.name)}" title="预览${escape(p.name)}"><i aria-hidden="true"></i></button>
        </div>`;
      }).join('');
      if (!indices.length) {
        active = null;
        easel.replaceChildren();
        specs.replaceChildren();
        view.querySelector('.st-file-id').textContent = '';
        view.querySelector('.st-proof-name').textContent = '';
      } else if (!indices.includes(active)) {
        chooseProduct(indices[0]);
      }
    });
  };
})();
