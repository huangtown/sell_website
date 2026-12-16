window.FoldDeliveryEditor = (() => {
  function open({products,initialId,dialog,show,getConfig,saveConfig,dedupeStock=false}) {
    let product = products.find(p=>p.id===initialId) || products[0];
    let variant = 0, revision = 0, baseline = "", busy = false, mode = "shared", loaded = false;
    let tables = {};
    show(`<section class="goods-editor"><h2 id="dialog-title">出货内容</h2>
      <div class="ge-selects"><label>商品<select data-ge="product"></select></label>
        <label>授权规格<select data-ge="variant"></select></label></div>
      <form class="ge-form"><div class="ge-body">
        <div class="ge-inputs">
          <label>交付标题<input name="title" required></label>
          <label>交付说明（选填）<textarea name="note" rows="3" placeholder="填写使用步骤或领取说明"></textarea></label>
          <small>可用 **加粗**、以 - 开头的列表和 [链接名称](https://…) 排版。</small>
          <label>发货方式<select name="mode"><option value="shared">通用内容 · 每份使用同一模板</option><option value="stock">批量库存 · 一行发给一份</option></select></label>
          <label><span data-ge="table-label"></span><textarea name="table" rows="6" spellcheck="false" required></textarea></label>
          <small data-ge="mode-hint"></small>
          ${dedupeStock?`<div data-ge="stock-identity" hidden>
            <label>唯一标识列<select name="stockKeyColumn"></select></label>
            <small>请选择卡密或序列号所在的列。同一商品内的各规格共用去重记录。</small>
            <p class="ge-preview-count" data-ge="legacy-stock-warning" role="status"></p>
          </div>`:''}
        </div>
        <aside class="ge-preview" aria-label="买家视角预览"><h3>买家视角预览</h3><div data-ge="preview"></div></aside>
      </div><p class="ge-status" role="status"></p>
      <div class="ge-actions"><button type="button" class="delivery-link" data-ge="reload">重新载入此规格</button>
        <button type="button" class="delivery-secondary" data-ge="close">关闭</button>
        <button type="submit" class="delivery-primary" data-ge="save">保存此规格</button></div>
      </form></section>`);
    dialog.classList.add("is-delivery-editor");
    const root = dialog.querySelector(".goods-editor");
    const form = root.querySelector("form");
    const f = form.elements;
    const pick = key => root.querySelector('[data-ge="'+key+'"]');
    const status = root.querySelector(".ge-status");
    const signature = () => JSON.stringify([f.title.value,f.note.value,f.mode.value,f.table.value,f.stockKeyColumn?.value]);
    const mayLeave = () => !busy && (signature()===baseline || window.confirm("放弃当前规格尚未保存的修改？"));
    function identityOptions(columns,preferred=f.stockKeyColumn?.value) {
      if (!dedupeStock) return;
      const select=f.stockKeyColumn;
      const selected=columns.includes(preferred)?preferred:FoldDeliveryFormat.suggestedStockColumn(columns);
      select.replaceChildren(new Option("请选择唯一标识列",""),...columns.map(column=>new Option(column,column)));
      select.value=selected ?? "";
    }
    function values() {
      const spec = {title:f.title.value,note:f.note.value,mode:f.mode.value,...FoldDeliveryFormat.parseTable(f.table.value)};
      FoldDeliveryFormat.validate(spec);
      if (dedupeStock && spec.mode==="stock") {
        identityOptions(spec.columns);
        spec.stockKeyColumn=f.stockKeyColumn.value;
        FoldDeliveryFormat.stockValues(spec.columns,spec.rows,spec.stockKeyColumn);
      }
      return spec;
    }
    function preview() {
      const target = pick("preview");
      target.replaceChildren();
      const h = document.createElement("h4");
      h.textContent = f.title.value || "交付标题";
      target.append(h,FoldDeliveryView.note(f.note.value));
      const message = document.createElement("p");
      message.className = "ge-preview-count";
      try {
        const spec = values();
        const rows = spec.rows.slice(0,2);
        if (spec.mode === "shared" && rows.length) rows[0] = rows[0].map(value=>value.replaceAll("{{授权码}}","FOLD-DEMO").replaceAll("{{序号}}","1"));
        message.textContent = mode === "shared" ? "单份交付示例" : "待发 "+spec.rows.length+" 份"+(spec.rows.length>2?"，预览前 2 份":"");
        target.append(message,FoldDeliveryView.goodsTable(spec.columns,rows));
      } catch (error) {
        message.textContent = error.message;
        target.append(message);
      }
      pick("save").disabled = busy || !loaded || signature()===baseline;
    }
    function hints() {
      pick("table-label").textContent = mode === "shared" ? "列名与单份模板" : "待发库存表";
      pick("mode-hint").textContent = "首行为自定义列名，使用英文逗号分隔或直接粘贴表格。" + (mode === "shared" ?
        "第二行填写交付内容，可用 {{授权码}} 和 {{序号}} 生成每份的独立值。" :
        "每个后续数据行是一份货物，按行序发放。已预留的行会移出待发库存。");
      if (dedupeStock) {
        pick("stock-identity").hidden=mode!=="stock";
        f.stockKeyColumn.disabled=mode!=="stock";
      }
    }
    async function load() {
      busy=root.inert=true;
      loaded=false;
      pick("product").value = product.id;
      pick("variant").replaceChildren(...product.variants.map((v,i)=>new Option(v.name+(v.enabled===false?"（停售）":""),String(i))));
      pick("variant").value = String(variant);
      try {
        const rule = getConfig?await getConfig(product,variant):FoldWallet.getDeliveryConfig(product.id,variant);
        revision = rule.revision;
        f.title.value = rule.title;
        f.note.value = rule.note;
        f.mode.value = mode = rule.mode;
        f.table.value = FoldDeliveryFormat.tableText(rule.columns,rule.rows);
        tables = {[mode]:f.table.value};
        if (dedupeStock) {
          identityOptions(rule.columns,rule.stockKeyColumn);
          pick("legacy-stock-warning").textContent=rule.unverifiedCount?
            "有 "+rule.unverifiedCount+" 份旧库存的唯一标识待核对，当前暂停发放。请核对相应行后重新保存。":"";
        }
        loaded=true;
        status.textContent = "";
      } catch(error) { status.textContent=error.message; }
      finally { busy=root.inert=false;baseline=signature();hints();preview(); }
    }
    pick("product").append(...products.map(p=>new Option(p.name,p.id)));
    pick("product").onchange = event => {
      if (!mayLeave()) { event.target.value=product.id; return; }
      product = products.find(p=>p.id===event.target.value);
      variant=0; load();
    };
    pick("variant").onchange = event => {
      if (!mayLeave()) { event.target.value=String(variant); return; }
      variant=Number(event.target.value); load();
    };
    f.mode.onchange = () => {
      tables[mode]=f.table.value; mode=f.mode.value;
      f.table.value = tables[mode] ?? (mode === "stock" ? "商品内容,授权码\n" : "商品内容,授权码\n"+product.name+",{{授权码}}");
      hints(); preview();
    };
    form.oninput = () => { status.textContent=""; preview(); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy || !loaded || !form.reportValidity()) return;
      try {
        const spec = values();
        busy=true; root.inert=true;
        if (saveConfig) await saveConfig(product,variant,spec,revision);
        else await FoldWallet.saveDeliveryConfig(product.id,variant,spec,revision);
        await load();
        if (loaded) status.textContent = "已保存。新订单将使用这份交付内容。";
      } catch (error) { status.textContent=error.message; }
      finally { busy=false; root.inert=false; preview(); }
    };
    pick("reload").onclick = () => { if (mayLeave()) load(); };
    pick("close").onclick = () => { if (mayLeave()) dialog.close(); };
    const events = new AbortController();
    dialog.addEventListener("cancel",event=>{if (!mayLeave()) event.preventDefault();},{signal:events.signal});
    dialog.addEventListener("click",event=>{
      const r=dialog.getBoundingClientRect();
      const outside=event.target===dialog && (event.clientX<r.left || event.clientX>r.right || event.clientY<r.top || event.clientY>r.bottom);
      if ((outside || event.target.closest(".close-button")) && !mayLeave()) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    },{capture:true,signal:events.signal});
    dialog.addEventListener("close",()=>{events.abort();dialog.classList.remove("is-delivery-editor");},{once:true});
    load();
  }
  return {open};
})();
