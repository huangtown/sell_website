window.FoldCatalogFilters = (products,state={query:"",category:null}) => {
  const filters = state;
  const categories = [...new Set(products.map(product => product.category))];
  function normalizeText(value) {
    return value.normalize("NFKC").toLowerCase().replace(/[‐‑‒–—]/g,"-").trim();
  }
  const searchText = products.map(product => normalizeText(
    [product.name, product.en, product.category, product.subtitle, product.format, product.code].join(" ")
  ));
  function mountFilters(host, updateView) {
    host.innerHTML = `<div class="product-finder" role="search" aria-label="查找商品">
      <div class="finder-controls">
        <label class="finder-input"><i aria-hidden="true"></i><input type="search" aria-label="搜索商品" placeholder="搜索商品名、简介或格式" autocomplete="off"></label>
        <button type="button" class="finder-clear" aria-label="清空搜索" title="清空搜索">×</button>
      </div>
      <div class="finder-categories" role="group" aria-label="商品分类"></div>
      <span class="finder-count" role="status" aria-atomic="true"></span>
      <div class="finder-empty" hidden><strong>没有匹配的商品</strong><p>试试其他关键词，或选择其他分类。</p><button type="button">重置筛选</button></div>
    </div>`;
    const field = host.querySelector('input');
    const clear = host.querySelector('.finder-clear');
    const chips = host.querySelector('.finder-categories');
    const count = host.querySelector('.finder-count');
    const empty = host.querySelector('.finder-empty');
    field.value = filters.query;
    const options = [null, ...categories].map(category => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'finder-chip';
      button.dataset.category = category ?? '';
      button.textContent = category ?? '全部';
      button.onclick = () => { filters.category = category; apply(); };
      chips.append(button);
      return {category,button};
    });
    function apply() {
      const words = normalizeText(filters.query).split(/\s+/).filter(Boolean);
      const visible = [];
      products.forEach((product,index) => {
        if ((filters.category === null || product.category === filters.category) &&
            words.every(word => searchText[index].includes(word))) visible.push(index);
      });
      for (const {category,button} of options) button.setAttribute('aria-pressed',String(category === filters.category));
      clear.hidden = !field.value;
      count.textContent = visible.length + ' 件商品';
      empty.hidden = visible.length !== 0;
      updateView(visible);
    }
    field.oninput = () => { filters.query = field.value; apply(); };
    function clearQuery() {
      field.value = filters.query = '';
      apply();
      field.focus();
    }
    clear.onclick = clearQuery;
    empty.querySelector('button').onclick = () => { filters.category = null; clearQuery(); };
    apply();
  }
  return mountFilters;
};

// Several variants can share one upstream supply. Never add their counts.
window.FoldCatalogStock = (() => {
  function label(variant) {
    if (variant?.paused || variant?.stockType === 'unmapped') return '暂停销售';
    if (variant?.stockType === 'upstream' && variant.stockStatus && variant.stockStatus !== 'ready' &&
        variant.stockStatus !== 'manual') return '库存待确认';
    if (variant?.available === 0) return '已售罄';
    if (Number.isSafeInteger(variant?.available) && variant.available > 0) {
      return '可售 ' + variant.available.toLocaleString('zh-CN') + ' 份';
    }
    if (variant?.stockType === 'shared') return '库存不限';
    return variant?.stockType ? '库存未知' : '';
  }
  const unavailable = variant => !!variant?.paused || variant?.available === 0 || variant?.stockType === 'unmapped';
  function initial(variants = []) {
    const known = variants.findIndex(v => !unavailable(v) && (v.available > 0 || v.stockType === 'shared'));
    return known >= 0 ? known : Math.max(0, variants.findIndex(v => !unavailable(v)));
  }
  function badge(variant) {
    const value = label(variant);
    if (!value) return '';
    const tone = unavailable(variant) ? 'empty' : variant.available > 0 ? 'ready' : 'neutral';
    return `<span class="catalog-quantity" data-stock="${tone}">${value}</span>`;
  }
  function list(variants = [], escape) {
    const descriptions = [];
    const entries = variants.map(variant => {
      const quantity = badge(variant);
      if (!quantity) return '';
      const name = variants.length > 1 ? escape(variant.name) + ' ' : '';
      descriptions.push(name + label(variant));
      return `<span>${name}${quantity}</span>`;
    }).join('');
    return {
      html:entries ? `<span class="catalog-quantities">${entries}</span>` : '',
      description:descriptions.length ? '，' + descriptions.join('，') : ''
    };
  }
  return {label, unavailable, initial, badge, list};
})();
