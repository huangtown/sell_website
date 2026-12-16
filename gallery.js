(() => {
  const swatches = '<i></i>'.repeat(6);
  const artwork = [
    `<span class="ga-coast-label">Coastal<br>Chromatics</span><span class="ga-coast-wave"><i></i><i></i><i></i><i></i><i></i><i></i></span><span class="ga-coast-palette">${swatches}</span>`,
    '<span class="ga-grid-lines"></span><span class="ga-grid-type">Grid<br><em>system</em></span><span class="ga-grid-figure"><i></i><i></i><i></i></span>',
    '<span class="ga-paper-sheet ga-paper-back"></span><span class="ga-paper-sheet ga-paper-mid"></span><span class="ga-paper-sheet ga-paper-top"><i></i><b>Paper<br><em>Studies.</em></b><small>纸张纹理</small></span>',
    '<span class="ga-type-rule"></span><span class="ga-type-big">Aa</span><span class="ga-type-caption">FORM &amp; COUNTERFORM</span>',
    '<span class="ga-sun-disc"></span><span class="ga-sun-type">Day<br><i>light</i></span><span class="ga-sun-scale"></span>',
    '<span class="ga-dot-screen"></span><span class="ga-dot-type">Half<br>tone.</span><span class="ga-dot-dots"><i></i><i></i><i></i><i></i></span>'
  ];

  const currency = new Intl.NumberFormat('zh-CN', {
    style: 'currency', currency: 'CNY', minimumFractionDigits: 0, maximumFractionDigits: 2
  });
  function escapeHtml(value) {
    const escaped = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return String(value ?? '').replace(/[&<>"']/g, char => escaped[char]);
  }

  window.views = window.views || {};
  window.views.gallery = function renderGallery(root, api) {
    const products = api.products;
    const stock = window.FoldCatalogStock;
    let visibleIndices = [];
    let sortBy = 'featured';

    root.innerHTML = `
      <div class="gallery">
        <section class="ga-wrap" aria-label="素材陈列室">
          <header class="ga-hero">
            <h1>素材陈列室</h1>
            <p>浏览配色、版式与印刷纹理，选择封面查看授权与价格。</p>
          </header>
          <div class="ga-toolbar">
            <div class="ga-find"></div>
            <label class="ga-sort"><span aria-hidden="true">⇅</span><select aria-label="商品排序">
              <option value="featured">推荐排序</option><option value="low">价格从低到高</option><option value="high">价格从高到低</option>
            </select></label>
          </div>
          <div class="ga-grid"></div>
        </section>
      </div>`;
    const grid = root.querySelector('.ga-grid');
    function update() {
      const visible = visibleIndices.map(index => ({ product: products[index], index }));
      if (sortBy !== 'featured') {
        const sign = sortBy === 'low' ? 1 : -1;
        visible.sort((a, b) => sign * (a.product.price - b.product.price));
      }
      grid.innerHTML = visible.map(({ product, index }) => {
        const inventory = stock.list(product.variants, escapeHtml);
        return `
        <button class="ga-card" type="button" data-index="${index}" data-category="${escapeHtml(product.category)}" aria-label="购买${escapeHtml(product.name)}，${escapeHtml(currency.format(product.price))}起${inventory.description}">
          <span class="ga-art ga-art-${index % artwork.length}" aria-hidden="true">
            ${artwork[index % artwork.length]}
          </span>
          <span class="ga-card-body">
            <span class="ga-card-meta"><span class="ga-category">${escapeHtml(product.category)}</span><span class="ga-format">${escapeHtml(product.format)}</span></span>
            <span class="ga-card-line"><strong>${escapeHtml(product.name)}</strong><b class="ga-price">${escapeHtml(currency.format(product.price))}<small>起</small></b></span>
            <span class="ga-card-foot"><span>${escapeHtml(product.subtitle)}</span></span>
            ${inventory.html}
          </span>
        </button>`;
      }).join('');
    }
    root.querySelector('.ga-sort select').addEventListener('change', event => {
      sortBy = event.target.value;
      update();
    });
    grid.addEventListener('click', event => {
      const card = event.target.closest('.ga-card');
      if (card) {
        const product = products[Number(card.dataset.index)];
        api.buy(product.id, stock.initial(product.variants));
      }
    });
    grid.addEventListener('pointermove', event => {
      const card = event.target.closest('.ga-card');
      if (!card || event.pointerType === 'touch') return;
      const rect = card.getBoundingClientRect();
      card.style.setProperty('--ga-mx', (event.clientX - rect.left) + 'px');
      card.style.setProperty('--ga-my', (event.clientY - rect.top) + 'px');
    });
    api.mountFilters(root.querySelector('.ga-find'), indices => {
      visibleIndices = indices;
      update();
    });
  };
})();
