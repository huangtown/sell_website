window.FoldOnlineMerchant = (() => {
  const money=cents=>'¥'+(cents/100).toFixed(2);
  const toCents=value=>{
    const s=value.trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(s)) throw new Error('价格和费用须为至多两位小数的金额。');
    const [a,b='']=s.split('.');
    return Number(a)*100+Number(b.padEnd(2,'0'));
  };
  const split=value=>value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  const blank=()=>({id:null,name:'',en:'',category:'',format:'',subtitle:'',title:'',purchaseNotice:'',tags:[],content:[],fees:[],variants:[],listed:false});
  const requiredMark=(visible=true)=>`<small class="product-required" aria-hidden="true" ${visible?'':'hidden'}>必填</small>`;

  function mount(root,api) {
    const {account,call,show,dialog,go,logout,escape,back,alive,renderMerchantCard}=api;
    const owner=account.role==='owner';
    const productsAllowed=owner || account.role==='operations';
    const paymentsAllowed=owner || account.role==='finance';
    const viewOptions=[
      ...(productsAllowed?[['products','商品与库存'],['upstream','上游提货'],['purchases','采购记录']]:[]),...(paymentsAllowed?[['finance','充值与对账']]:[]),
      ...(owner?[['purchase-settings','上游采购设置'],['stock-settings','库存同步设置'],['contact','客服设置'],['team','员工权限']]:[]),['logs','操作日志']
    ];
    let items=[];
    let seq=0;
    root.innerHTML=`<section class="om-page on-workbench"><header class="om-header"><div><h1>商家工作台</h1>
      <p>${escape(account.username)} · ${({owner:'店主',operations:'运营',support:'客服',finance:'财务'})[account.role]}</p></div>
      <div class="on-actions"><button class="delivery-link" data-work="back">返回商品目录</button><button class="delivery-secondary" data-work="orders">全店订单</button><button class="delivery-secondary" data-work="logout">退出登录</button></div></header>
      ${viewOptions.length?`<div class="om-tabs" role="group" aria-label="工作台栏目">${viewOptions.map(([id,label])=>`<button data-tab="${id}" type="button">${label}</button>`).join('')}</div>`:''}
      ${productsAllowed?'<aside id="delivery-health" class="on-health" role="status"></aside>':''}
      <section class="on-work-body" id="merchant-body"></section></section>`;
    const view=root.querySelector('#merchant-body');
    const health=productsAllowed && root.querySelector('#delivery-health');
    function drawHealth(report) {
      if (!health || !report) return;
      const text=[];
      if (report.state==='offline') text.push('提货进程离线，请检查服务');
      else if (report.active && report.state==='mismatch') text.push('提货进程和店铺配置不一致，暂停上游下单');
      else if (report.active && report.state==='unconfigured') text.push('上游提货未就绪，请核对密钥版本和采购配置');
      else text.push(report.state==='ready'?'提货进程在线':'本地提货进程在线');
      if (report.overdue) text.push('有任务已等待超过 2 分钟');
      if (report.accountBlocked) text.push(report.accountBlocked+' 笔订单的上游账户与当前配置不符，已暂停采购');
      if (report.review) text.push(report.review+' 笔上游采购待核对');
      const backup=report.backup;
      if (!backup) text.push('自动备份未配置');
      else if (backup.state==='verified') text.push('备份校验通过 '+new Date(backup.at).toLocaleString('zh-CN'));
      else if (backup.state==='checking') text.push('备份校验中');
      else text.push('自动备份未通过，请检查备份目录及数据库');
      health.dataset.warning=String(report.status!=='ok' || report.state==='offline' || !!report.review);
      health.textContent=text.join(' · ');
    }
    async function monitor() {
      if (!health?.isConnected || !alive()) return;
      try {drawHealth(await call('/staff/delivery-health'));}
      catch {health.dataset.warning='true';health.textContent='暂时无法读取提货进程和备份状态。';}
      if (health.isConnected && alive()) setTimeout(monitor,15000);
    }
    if (productsAllowed) monitor();
    const nodes=root.querySelectorAll('[data-tab]');
    root.querySelector('[data-work=back]').onclick=back;
    root.querySelector('[data-work=orders]').onclick=()=>go('#merchant-orders');
    root.querySelector('[data-work=logout]').onclick=()=>logout().catch(error=>{view.textContent=error.message;});
    nodes.forEach(node=>{node.onclick=()=>choose(node.dataset.tab);});
    function itemPath(product,mode='',variant) {
      return '/staff/catalog/'+product.id+mode+(variant==null?'':'/'+product.variants[variant].id);
    }
    function delivery(product) {
      let current=seq;
      FoldDeliveryEditor.open({products:[{...product,variants:product.variants.map(v=>({...v,price:v.priceCents/100}))}],
        initialId:product.id,dialog,show,dedupeStock:true,getConfig:(p,v)=>call(itemPath(p,'/delivery',v)),
        saveConfig:async(p,v,settings,revision)=>{
          await call(itemPath(p,'/delivery',v),'PUT',{...settings,revision});
          if (alive() && current===seq) {choose('products');current=seq;}
        }});
    }
    function fields(product) {
      let current=product;
      async function replace(details) {
        current=await call(itemPath(current,'/fields'),'PUT',{...details,revision:current.revision});
        items=items.map(p=>p.id===current.id?current:p);
      }
      FoldFieldEditor.open({products:[product],initialId:product.id,dialog,show,getFields:()=>current.fields,
        saveFields:(_,list)=>replace({fields:list}),resetFields:()=>replace({reset:true})});
    }
    function copy(product) {
      const {name,en,category,format,subtitle,title,purchaseNotice,tags,content,fields,fees,variants}=product;
      edit({
        ...blank(),name,en,category,format,subtitle,title,purchaseNotice,tags,content,fields,fees,
        variants:variants.map(({name,priceCents,enabled})=>({name,priceCents,enabled}))
      },{copied:true});
    }
    function edit(product,{copied=false}={}) {
      const field=(label,key,{required=false,placeholder=''}={})=>`<label class="on-field">${label}${required?requiredMark():''}
        <input name="${key}" value="${escape(product[key])}" placeholder="${placeholder}" ${required?'required':''}></label>`;
      const area=(label,key,value)=>`<label class="on-field">${label}<textarea name="${key}" rows="3">${escape(value)}</textarea></label>`;
      show(`<h2 id="dialog-title">${copied?'复制商品':product.id?'编辑商品':'新建商品'}</h2>
        <div class="product-editor-layout" data-mobile-view="form">
          <div class="product-editor-switch" role="group" aria-label="商品编辑视图">
            <button type="button" data-editor-view="form" aria-pressed="true" aria-controls="product-editor">填写资料</button>
            <button type="button" data-editor-view="preview" aria-pressed="false" aria-controls="product-preview">实时预览</button>
          </div>
          <form id="product-editor">
            ${copied?'<p class="om-muted product-copy-note">已带入原商品的资料、规格、费用和订购表单。新商品默认不上架，请单独配置出货库存或上游提货。</p>':''}
            <p class="om-muted editor-instructions">标有「必填」的项目须填写，其余可留空。</p>
            <div class="on-dual">
              ${field('商品名称','name',{required:true})}${field('分类','category',{required:true})}
              ${field('英文名称','en')}${field('交付格式','format',{placeholder:'例如兑换码、下载链接'})}
              ${field('商品摘要','subtitle')}${field('订购卡标题','title',{placeholder:'留空时使用商品名称'})}
              ${area('商品说明（每行一段）','content',product.content.join('\n'))}
              ${area('商品标签（每行一个）','tags',product.tags.join('\n'))}
            </div>
            <h3><label for="product-purchase-notice">购买须知（选填）</label></h3>
            <div class="on-field">
              <textarea id="product-purchase-notice" name="purchaseNotice" rows="4" maxlength="3000"
                aria-describedby="product-purchase-notice-hint">${escape(product.purchaseNotice ?? '')}</textarea>
            </div>
            <p class="om-muted" id="product-purchase-notice-hint">支持 Markdown，例如 ## 标题、**加粗**、- 列表。填写后，结算时会单独弹出须知。最多 3000 字。</p>
            <h3>商品规格${requiredMark()}</h3>
            <p class="om-muted">至少保留一个规格，商品售价填写在这里。在售规格必须填写单价。${copied && product.variants.length>20?'新商品最多保存 20 个规格，请移除不需要的规格。':''}</p>
            <div id="edit-variants"></div><button type="button" class="delivery-link" id="add-variant">＋ 添加规格</button>
            <h3>按单费用</h3>
            <p class="om-muted">有额外费用时再添加。每笔订单只收一次，与购买数量无关。</p>
            <div id="edit-fees"></div><button type="button" class="delivery-link" id="add-fee">＋ 添加费用</button>
            <label class="on-field on-check"><input name="listed" type="checkbox" ${product.listed?'checked':''}> 商品上架（须有在售规格）</label>
            <p role="alert" class="on-error"></p><button class="delivery-primary" type="submit">保存商品</button>
          </form>
          <aside id="product-preview" aria-labelledby="product-preview-heading">
            <header class="product-preview-head">
              <h3 id="product-preview-heading">买家视角预览</h3>
              <div class="product-preview-switch" role="group" aria-label="预览卡片">
                <button type="button" data-preview-card="order" aria-pressed="true" aria-controls="preview-order">订购卡</button>
                <button type="button" data-preview-card="catalog" aria-pressed="false" aria-controls="preview-catalog">商品目录</button>
              </div>
            </header>
            <div class="product-preview-body">
              <div id="preview-order">
                <div data-order-card></div>
                <label class="shop-field product-preview-spec">商品规格<select data-preview-spec></select></label>
                <section class="fee-section product-preview-fees" aria-label="费用明细">
                  <div class="fee-heading"><h3>费用明细</h3><span>按 1 件预览</span></div>
                  <dl class="fee-lines"></dl>
                  <div class="checkout-total"><span>应付总价</span><strong></strong></div>
                </section>
              </div>
              <div id="preview-catalog" class="ledger cg-catalog" hidden><div class="ld-detail"></div></div>
            </div>
          </aside>
        </div>`,'on-product-editor');
      const layout=dialog.querySelector('.product-editor-layout');
      const form=layout.querySelector('#product-editor');
      const variantList=form.querySelector('#edit-variants'),feeList=form.querySelector('#edit-fees');
      const preview=layout.querySelector('#product-preview');
      const order=preview.querySelector('#preview-order'),catalog=preview.querySelector('#preview-catalog');
      const detail=catalog.querySelector('.ld-detail'),spec=order.querySelector('[data-preview-spec]');
      const savedVariants=new Map(product.variants.map(v=>[v.id,v]));
      let previewVariant=null;
      let previewRows=[];

      function draft() {
        const input=Object.fromEntries(new FormData(form));
        input.title=input.title.trim();
        input.purchaseNotice=input.purchaseNotice.trim();
        input.listed=form.elements.listed.checked;
        input.content=split(input.content);
        input.tags=split(input.tags);
        return input;
      }
      function priceRows(holder) {
        return [...holder.children].map(row=>({
          row,id:row.dataset.id,name:row.querySelector('[data-entry="name"]').value.trim(),
          amount:row.querySelector('[data-entry="amount"]').value,
          enabled:row.querySelector('[data-entry="enabled"]')?.checked ?? true
        }));
      }
      function previewCents(value,min) {
        try {
          const cents=toCents(value);
          return Number.isSafeInteger(cents) && cents>=min && cents<=99999999?cents:null;
        } catch { return null; }
      }
      const previewMoney=cents=>cents===null?'—':money(cents);
      function updatePreview() {
        const input=draft();
        const name=input.name.trim();
        previewRows=priceRows(variantList).filter(v=>v.enabled);
        const variants=previewRows.map((variant,index)=>{
          const cents=previewCents(variant.amount,1);
          return {...savedVariants.get(variant.id),name:variant.name || '规格 '+(index+1),priceCents:cents,price:cents===null?null:cents/100};
        });
        const preferred=previewRows.findIndex(v=>v.row===previewVariant);
        const selected=preferred>=0?preferred:FoldCatalogStock.initial(variants);
        previewVariant=previewRows[selected]?.row ?? null;
        const price=variants[selected]?.priceCents ?? null;
        const fees=priceRows(feeList).map(f=>({name:f.name,cents:previewCents(f.amount,0)}));
        const total=price===null || fees.some(f=>!f.name || f.cents===null)?null:price+fees.reduce((sum,f)=>sum+f.cents,0);

        const category=input.category.trim();
        detail.dataset.kind=category;
        detail.innerHTML=FoldCatalogDetail.render({name,category,subtitle:input.subtitle.trim(),variants},selected,{preview:true});
        order.querySelector('[data-order-card]').innerHTML=renderMerchantCard({
          title:input.title || name || '商品名称',content:input.content,tags:[...new Set(input.tags)],
          purchaseNotice:input.purchaseNotice
        });
        spec.disabled=!variants.length;
        spec.innerHTML=variants.map((v,i)=>`<option value="${i}">${escape(v.name)} · ${previewMoney(v.priceCents)}</option>`).join('')
          || '<option>添加在售规格后显示</option>';
        if (variants.length) spec.value=String(selected);
        order.querySelector('.fee-lines').innerHTML=`<div><dt>商品小计</dt><dd>${previewMoney(price)}</dd></div>`+
          (fees.map(f=>`<div><dt>${escape(f.name || '费用名称')}（每单）</dt><dd>${previewMoney(f.cents)}</dd></div>`).join('')
            || '<div><dt>其他费用</dt><dd>¥0.00</dd></div>');
        order.querySelector('.checkout-total strong').textContent=previewMoney(total);
      }
      const mobileButtons=layout.querySelectorAll('[data-editor-view]');
      mobileButtons.forEach(button=>{button.onclick=()=>{
        layout.dataset.mobileView=button.dataset.editorView;
        mobileButtons.forEach(item=>item.setAttribute('aria-pressed',String(item===button)));
        dialog.scrollTop=0;
      };});
      const cardButtons=preview.querySelectorAll('[data-preview-card]');
      cardButtons.forEach(button=>{button.onclick=()=>{
        const isOrder=button.dataset.previewCard==='order';
        order.hidden=!isOrder;
        catalog.hidden=isOrder;
        cardButtons.forEach(item=>item.setAttribute('aria-pressed',String(item===button)));
      };});
      spec.onchange=()=>{
        previewVariant=previewRows[Number(spec.value)]?.row;
        updatePreview();
      };
      detail.onclick=event=>{
        const option=event.target.closest('[data-option]');
        if (!option) return;
        const index=Number(option.dataset.option);
        previewVariant=previewRows[index]?.row;
        updatePreview();
        detail.querySelector(`[data-option="${index}"]`)?.focus({preventScroll:true});
      };
      const row=(holder,name='',amount='',id,enabled=true)=>{
        const item=document.createElement('div');item.className='on-price-row';item.dataset.id=id ?? '';
        const isVariant=holder===variantList,suffix=isVariant?'规格':'费用';
        const savedSku=isVariant && !!id;
        const canSetAvailability=isVariant && (savedSku || copied);
        item.innerHTML=`<label class="on-field">${suffix}名称${requiredMark()}<input data-entry="name" value="${escape(name)}" required></label>
          <label class="on-field">${isVariant?'单价（元）':'金额（元）'}${requiredMark(enabled)}<input data-entry="amount" inputmode="decimal" value="${escape(amount)}" ${enabled?'required':''}></label>
          <div class="product-row-actions">
            ${canSetAvailability?`<label class="on-field on-sku-state"><input type="checkbox" data-entry="enabled" ${enabled?'checked':''}> 在售</label>`:''}
            ${savedSku?'':`<button type="button" class="delivery-secondary" aria-label="移除此${suffix}">移除</button>`}
          </div>`;
        if (canSetAvailability) {
          const selling=item.querySelector('[data-entry=enabled]');
          const price=item.querySelector('[data-entry=amount]');
          selling.onchange=()=>{
            price.required=selling.checked;
            price.closest('label').querySelector('.product-required').hidden=!selling.checked;
          };
        }
        if (!savedSku) item.querySelector('button').onclick=()=>{item.remove();updatePreview();};
        holder.append(item);
      };
      product.variants.forEach(v=>row(variantList,v.name,v.priceCents===null?'':(v.priceCents/100).toFixed(2),v.id,v.enabled!==false));
      if (!product.variants.length) row(variantList,'标准版');
      product.fees.forEach(f=>row(feeList,f.name,(f.cents/100).toFixed(2)));
      form.querySelector('#add-variant').onclick=()=>{row(variantList);updatePreview();};
      form.querySelector('#add-fee').onclick=()=>{row(feeList);updatePreview();};
      form.oninput=updatePreview;
      updatePreview();
      form.onsubmit=async(event)=>{
        event.preventDefault();
        form.inert=true;
        const error=form.querySelector('.on-error');error.textContent='';
        try {
          const input=draft();
          input.revision=product.revision;
          const variants=priceRows(variantList);
          if (!variants.length) throw new Error('请至少添加一个商品规格。');
          input.variants=variants.map(({id,name,enabled,amount})=>({id,name,enabled,
            priceCents:!enabled && !amount.trim()?null:toCents(amount)}));
          input.fees=priceRows(feeList).map(({name,amount})=>({name,cents:toCents(amount)}));
          if (copied) input.fields=product.fields;
          await (product.id?call(itemPath(product),'PUT',input):call('/staff/catalog','POST',input));
          if (form.isConnected) dialog.close();
          if (alive()) choose('products');
        } catch (problem) {error.textContent=problem.message;}
        finally {form.inert=false;}
      };
    }
    function showProducts() {
      view.innerHTML=`<div class="on-list-head"><h2>商品目录</h2><button class="delivery-primary" id="new-product">新建商品</button></div>
        <div class="om-table-wrap"><table class="om-table"><thead><tr><th>商品</th><th>分类</th><th>起售价</th><th>规格与库存</th><th>销售状态</th><th>管理</th></tr></thead><tbody>
        ${items.map((p,i)=>`<tr><td><strong>${escape(p.name)}</strong><small>${escape(p.id)}</small></td><td>${escape(p.category)}</td>
          <td>${p.price===null?'—':money(p.price*100)}</td>
          <td>${p.variants.map(v=>`<div class="om-inventory">${escape(v.name)} · ${v.enabled===false?'已停售':FoldCatalogStock.label(v)}</div>`).join('')}</td>
          <td><span class="om-badge ${p.listed && p.price!==null?'om-credited':''}">${!p.listed?'已下架':p.price===null?'规格均停售':'已上架'}</span></td>
          <td><button data-row="${i}" data-action="edit" class="delivery-link">编辑</button><button data-row="${i}" data-action="copy" class="delivery-link">复制</button><button data-row="${i}" data-action="fields" class="delivery-link">订购资料</button><button data-row="${i}" data-action="delivery" class="delivery-link">出货库存</button></td></tr>`).join('')}
        </tbody></table></div>${items.length?'':'<p>创建商品后，可配置订购字段和交付内容。</p>'}`;
      view.querySelector('#new-product').onclick=()=>edit(blank());
      view.querySelectorAll('[data-action]').forEach(b=>{b.onclick=()=>({edit,copy,fields,delivery})[b.dataset.action](items[Number(b.dataset.row)]);});
    }
    function showStockSettings(settings) {
      const endpoint='/staff/upstream/stock/settings';
      const keySources={environment:'服务器配置',purchase:'上游采购设置',saved:'商家工作台',none:'未配置',unavailable:'已保存，暂不可读取'};
      const syncStates={
        off:'同步已关闭',missing_key:'缺少查询密钥',key_unavailable:'已保存的密钥无法读取',
        idle:'等待首次查询',ready:'上游库存已同步',failed:'上游库存查询失败',stale:'库存数据已过期'
      };
      view.innerHTML=`<div class="on-list-head"><h2>库存同步设置</h2>
        <button type="button" class="delivery-link" id="back-to-upstream">返回上游提货</button></div>
        <div class="stock-settings-layout">
          <form id="stock-settings" class="stock-settings-panel" autocomplete="off">
            <fieldset>
              <legend>查询配置</legend>
              <label class="on-field">库存同步<select name="enabled" aria-describedby="stock-settings-mode-hint">
                <option value="default">使用服务器默认值</option>
                <option value="on">开启同步</option>
                <option value="off">关闭同步</option>
              </select></label>
              <p class="om-muted" id="stock-settings-mode-hint">保存后立即生效。关闭同步时按本店手动库存处理。</p>
              <label class="on-field">库存查询密钥<input type="password" name="apiKey" maxlength="512" autocomplete="new-password"
                spellcheck="false" autocapitalize="none" aria-describedby="stock-settings-key-hint"></label>
              <p class="om-muted" id="stock-settings-key-hint">留空保留当前密钥。密钥保存后仅显示来源。</p>
              <label class="on-field on-check" id="stock-settings-clear" hidden><input type="checkbox" name="clearApiKey">
                移除已保存的密钥，恢复使用默认密钥</label>
              <button type="submit" class="delivery-primary">保存设置</button>
            </fieldset>
            <p role="status" id="stock-settings-result" class="om-muted"></p>
          </form>
          <section class="stock-settings-panel stock-settings-status" aria-labelledby="stock-settings-heading">
            <h3 id="stock-settings-heading">运行状态</h3>
            <dl aria-live="polite">
              <div><dt>同步开关</dt><dd data-stock-setting="enabled"></dd></div>
              <div><dt>密钥来源</dt><dd data-stock-setting="key"></dd></div>
              <div><dt>查询状态</dt><dd data-stock-setting="state"></dd></div>
              <div><dt>最近查询</dt><dd data-stock-setting="time"></dd></div>
            </dl>
            <button type="button" class="delivery-secondary" id="check-stock-settings">测试连接</button>
            <p class="om-muted">测试使用已保存的配置，只查询库存。</p>
            <p role="status" id="stock-settings-check-result" class="om-muted"></p>
          </section>
        </div>`;
      view.querySelector('#back-to-upstream').onclick=()=>choose('upstream');
      const form=view.querySelector('#stock-settings'), fields=form.querySelector('fieldset');
      const {enabled,apiKey,clearApiKey}=form.elements;
      const remove=form.querySelector('#stock-settings-clear'), result=form.querySelector('#stock-settings-result');
      const check=view.querySelector('#check-stock-settings');
      const checkResult=view.querySelector('#stock-settings-check-result');
      const display=name=>view.querySelector(`[data-stock-setting="${name}"]`);
      let current=settings,busy=false;
      function updateControls() {
        fields.disabled=busy || !current.available;
        apiKey.disabled=clearApiKey.checked;
        check.disabled=busy || !current.available || !current.enabled || !['environment','purchase','saved'].includes(current.keySource);
      }
      function paint() {
        display('enabled').textContent=current.enabled?'已开启':'已关闭';
        display('key').textContent=keySources[current.keySource] || '未配置';
        display('state').textContent=current.available?(syncStates[current.state] || '等待首次查询'):'当前运行模式不支持连接真实上游';
        display('state').dataset.warning=String(current.available && ['missing_key','key_unavailable','failed','stale'].includes(current.state));
        display('time').textContent=Number.isFinite(current.checkedAt)?new Date(current.checkedAt).toLocaleString('zh-CN',{hour12:false}):'尚未查询';
        updateControls();
      }
      function resetForm() {
        enabled.value=current.override===null?'default':current.override?'on':'off';
        apiKey.value='';
        clearApiKey.checked=false;
        remove.hidden=!['saved','unavailable'].includes(current.keySource);
        paint();
      }
      function feedback(target,message,warning=false) {
        target.textContent=message;
        target.dataset.warning=String(warning);
      }
      clearApiKey.onchange=updateControls;
      resetForm();
      form.onsubmit=async event=>{
        event.preventDefault();
        if (busy || !current.available) return;
        const next={revision:current.revision,enabled:enabled.value==='default'?null:enabled.value==='on'};
        if (clearApiKey.checked) next.clearApiKey=true;
        else if (apiKey.value.trim()) next.apiKey=apiKey.value.trim();
        busy=true;
        updateControls();
        checkResult.textContent='';
        feedback(result,'正在保存设置。');
        try {
          current=await call(endpoint,'PUT',next);
          if (form.isConnected) {
            resetForm();
            feedback(result,'设置已保存。');
          }
        } catch(error) {
          if (form.isConnected) feedback(result,error.message,true);
        } finally {busy=false;if (form.isConnected) updateControls();}
      };
      check.onclick=async()=>{
        if (check.disabled) return;
        busy=true;
        updateControls();
        feedback(checkResult,'正在查询上游库存。');
        try {
          const checked=await call(endpoint+'/check','POST',{});
          if (!form.isConnected) return;
          if (checked.revision!==current.revision) {
            feedback(checkResult,'设置已更新，请重新打开本页后再试。',true);
            return;
          }
          current=checked;
          paint();
          feedback(checkResult,checked.state==='ready'?'连接成功，已取得上游库存响应。':syncStates[checked.state] || '未取得库存响应。',checked.state!=='ready');
        } catch(error) {
          if (form.isConnected) feedback(checkResult,error.message,true);
        } finally {busy=false;if (form.isConnected) updateControls();}
      };
    }
    function showPurchaseSettings(settings) {
      const endpoint='/staff/upstream/purchase-settings';
      const modes={off:'已暂停',live:'正式采购',mock:'模拟采购'};
      const keySources={environment:'服务器配置',saved:'商家工作台',none:'未配置',unavailable:'已保存，暂不可读取'};
      const idempotencyStates={auto:'按订单自动生成',saved:'下一笔订单使用',unavailable:'已保存，暂不可读取'};
      const workerStates={ready:'配置已同步',unconfigured:'提货进程配置未就绪',mismatch:'等待提货进程同步',offline:'提货进程离线'};
      view.innerHTML=`<div class="on-list-head"><h2>上游采购设置</h2>
        <button type="button" class="delivery-link" id="back-to-upstream">返回上游提货</button></div>
        <div class="stock-settings-layout">
          <form id="purchase-settings" class="stock-settings-panel" method="post" autocomplete="off">
            <fieldset>
              <legend>采购配置</legend>
              <label class="on-field">采购模式<select name="mode" aria-describedby="purchase-mode-hint">
                <option value="default">使用服务器默认值</option>
                <option value="off">暂停采购</option>
                <option value="live">开启正式采购</option>
              </select></label>
              <p class="om-muted" id="purchase-mode-hint">正式采购会在买家提交提货码后向上游下单。暂停后保留待处理订单。</p>
              <label class="on-field">身份密钥（JSON key）<input type="password" name="apiKey" maxlength="512" autocomplete="new-password"
                spellcheck="false" autocapitalize="none" aria-describedby="purchase-key-hint"></label>
              <p class="om-muted" id="purchase-key-hint">留空保留当前密钥。已付款订单绑定原采购账户，更换密钥后可能暂停处理。</p>
              <label class="on-field on-check" id="purchase-key-clear" hidden><input type="checkbox" name="clearApiKey">
                移除已保存的密钥，恢复使用服务器配置</label>
              <label class="on-field">Idempotency-Key（请求头）<input type="password" name="nextIdempotencyKey" maxlength="128"
                pattern="[!-~]{1,128}" title="1 至 128 个可见 ASCII 字符，不含空格" autocomplete="new-password" spellcheck="false"
                autocapitalize="none" aria-describedby="purchase-idempotency-hint"></label>
              <p class="om-muted" id="purchase-idempotency-hint">请填写未用于其他交易的完整值。下一笔付款成功的上游订单会原样使用，重试时沿用。留空保留当前设置，无预设时按订单自动生成。</p>
              <label class="on-field on-check" id="purchase-idempotency-clear" hidden><input type="checkbox" name="clearNextIdempotencyKey">
                清除下一笔订单的预设值</label>
              <label class="on-field">临时故障重试<select name="retrySafe" aria-describedby="purchase-retry-hint">
                <option value="default">使用服务器默认值</option>
                <option value="off">转人工核对</option>
                <option value="on">已确认上游幂等，允许重试</option>
              </select></label>
              <p class="om-muted" id="purchase-retry-hint">仅在上游明确保证同一幂等键不会重复扣款时开启重试。</p>
              <button type="submit" class="delivery-primary">保存采购设置</button>
            </fieldset>
            <p role="status" id="purchase-settings-result" class="om-muted"></p>
          </form>
          <section class="stock-settings-panel stock-settings-status" aria-labelledby="purchase-status-heading">
            <h3 id="purchase-status-heading">运行状态</h3>
            <dl aria-live="polite">
              <div><dt>采购模式</dt><dd data-purchase-setting="mode"></dd></div>
              <div><dt>身份密钥</dt><dd data-purchase-setting="key"></dd></div>
              <div><dt>Idempotency-Key</dt><dd data-purchase-setting="idempotency"></dd></div>
              <div><dt>提货码签名</dt><dd data-purchase-setting="signing"></dd></div>
              <div><dt>临时故障</dt><dd data-purchase-setting="retry"></dd></div>
              <div><dt>提货进程</dt><dd data-purchase-setting="worker"></dd></div>
              <div><dt>最近在线</dt><dd data-purchase-setting="time"></dd></div>
            </dl>
            <div class="on-actions">
              <button type="button" class="delivery-secondary" id="refresh-purchase-settings">刷新状态</button>
              <button type="button" class="delivery-link" id="open-inventory-settings">库存同步设置</button>
            </div>
            <p class="om-muted">网站和提货进程共用采购配置。刷新状态只读取当前配置和进程状态。</p>
            <p role="status" id="purchase-status-result" class="om-muted"></p>
          </section>
        </div>`;
      view.querySelector('#back-to-upstream').onclick=()=>choose('upstream');
      view.querySelector('#open-inventory-settings').onclick=()=>choose('stock-settings');
      const form=view.querySelector('#purchase-settings'),fields=form.querySelector('fieldset');
      const {mode,retrySafe,apiKey,clearApiKey,nextIdempotencyKey,clearNextIdempotencyKey}=form.elements;
      const remove=form.querySelector('#purchase-key-clear'),result=form.querySelector('#purchase-settings-result');
      const removeIdempotency=form.querySelector('#purchase-idempotency-clear');
      const refresh=view.querySelector('#refresh-purchase-settings'),status=view.querySelector('#purchase-status-result');
      const display=name=>view.querySelector(`[data-purchase-setting="${name}"]`);
      let current=settings,busy=false;
      const modeValue=()=>current.override ?? 'default';
      const retryValue=()=>current.retryOverride===null?'default':current.retryOverride?'on':'off';
      const hasDraft=()=>mode.value!==modeValue() || retrySafe.value!==retryValue() ||
        Boolean(apiKey.value || nextIdempotencyKey.value || clearApiKey.checked || clearNextIdempotencyKey.checked);
      function controls() {
        fields.disabled=busy || !current.available;
        apiKey.disabled=clearApiKey.checked;
        nextIdempotencyKey.disabled=clearNextIdempotencyKey.checked;
        refresh.disabled=busy;
      }
      function paint() {
        const worker=current.health;
        display('mode').textContent=modes[current.mode] || '—';
        display('key').textContent=[keySources[current.keySource] || '未配置',current.keyPreview].filter(Boolean).join(' · ');
        display('key').dataset.warning=String(current.mode==='live' && !['environment','saved'].includes(current.keySource));
        display('idempotency').textContent=[idempotencyStates[current.nextIdempotencyKeyState] || idempotencyStates.auto,
          current.nextIdempotencyKeyPreview].filter(Boolean).join(' · ');
        display('idempotency').dataset.warning=String(current.nextIdempotencyKeyState==='unavailable');
        display('signing').textContent=current.pickupKeyReady?'已配置':'请检查服务器的提货码签名密钥';
        display('signing').dataset.warning=String(current.mode==='live' && !current.pickupKeyReady);
        display('retry').textContent=current.retrySafe?'可按原幂等键重试':'转人工核对';
        display('worker').textContent=current.mode==='off' && worker?.state==='unconfigured'?'采购已暂停':
          workerStates[worker?.state] || '尚未取得状态';
        display('worker').dataset.warning=String(current.mode==='live' && (!current.ready || worker?.state!=='ready'));
        display('time').textContent=Number.isFinite(worker?.lastSeen)?new Date(worker.lastSeen).toLocaleString('zh-CN',{hour12:false}):'—';
        controls();
      }
      function resetForm() {
        mode.value=modeValue();
        retrySafe.value=retryValue();
        apiKey.value='';
        clearApiKey.checked=false;
        remove.hidden=!['saved','unavailable'].includes(current.keySource);
        nextIdempotencyKey.value='';
        clearNextIdempotencyKey.checked=false;
        removeIdempotency.hidden=!['saved','unavailable'].includes(current.nextIdempotencyKeyState);
        paint();
      }
      function feedback(target,message,warning=false) {
        target.textContent=message;
        target.dataset.warning=String(warning);
      }
      clearApiKey.onchange=controls;
      clearNextIdempotencyKey.onchange=controls;
      resetForm();
      if (!current.available) feedback(result,'当前运行模式下仅可查看采购状态。');
      form.onsubmit=async event=>{
        event.preventDefault();
        if (busy || !current.available) return;
        const next={revision:current.revision,mode:mode.value==='default'?null:mode.value,
          retrySafe:retrySafe.value==='default'?null:retrySafe.value==='on'};
        if (clearApiKey.checked) next.clearApiKey=true;
        else if (apiKey.value.trim()) next.apiKey=apiKey.value.trim();
        if (clearNextIdempotencyKey.checked) next.clearNextIdempotencyKey=true;
        else if (nextIdempotencyKey.value) next.nextIdempotencyKey=nextIdempotencyKey.value;
        busy=true;
        controls();
        feedback(status,'');
        feedback(result,'正在保存采购设置。');
        try {
          current=await call(endpoint,'PUT',next);
          if (form.isConnected) {
            resetForm();
            feedback(result,'采购设置已保存。');
          }
        } catch(error) {
          if (form.isConnected) feedback(result,error.message,true);
        } finally {busy=false;if (form.isConnected) controls();}
      };
      refresh.onclick=async()=>{
        if (busy) return;
        busy=true;
        controls();
        feedback(status,'正在读取运行状态。');
        try {
          const next=await call(endpoint);
          if (!form.isConnected) return;
          const revisionChanged=next.revision!==current.revision;
          if (revisionChanged && hasDraft()) {
            feedback(status,'设置已更新。请记录未保存的改动，重新打开本页以载入最新配置。',true);
            return;
          }
          current=next;
          if (revisionChanged) resetForm();
          else paint();
          feedback(status,'运行状态已刷新。');
        } catch(error) {
          if (form.isConnected) feedback(status,error.message,true);
        } finally {busy=false;if (form.isConnected) controls();}
      };
    }
    function showUpstream(settings,number) {
      drawHealth(settings.health);
      const stamp=ms=>Number.isFinite(ms)?new Date(ms).toLocaleString('zh-CN',{hour12:false}):'';
      const canRevoke=job=>job.pickupRevokedAt==null &&
        (['review','failed'].includes(job.state) || job.state==='queued' && job.attempts>0);
      const jobStates={queued:'排队中',processing:'处理中',succeeded:'已完成',failed:'失败',review:'待核对',refunded:'已退回余额'};
      const problems={worker_interrupted:'工作进程中断',upstream_product_mismatch:'商品 ID 缺失或不符',
        upstream_private_delivery:'涉及账号认证信息，已停止自动交付',
        upstream_quantity_mismatch:'交付数量不符',upstream_invalid_item:'兑换码无效或重复',
        upstream_unconfirmed:'上游未确认成功',upstream_invalid_json:'返回格式异常',
        upstream_response_too_large:'返回内容过大',upstream_network_error:'连接中断',
        upstream_http_error:'上游请求失败',upstream_http_transient:'上游暂不可用',
        upstream_duplicate_code:'兑换码已用于其他订单',upstream_duplicate_purchase:'上游采购单号重复',
        upstream_account_unverified:'历史订单未记录采购账户',upstream_account_mismatch:'原采购账户待核对',
        upstream_invalid_reference:'上游采购单号无效',upstream_delivery_error:'交付保存失败',
        upstream_unconfigured:'上游提货配置不完整'};
      function jobStatus(job) {
        if (job.state==='revoked') {
          const note=job.closureNote?`<details class="audit-details"><summary>结单说明</summary><pre>${escape(job.closureNote)}</pre></details>`:'';
          return `<span class="om-badge">已结束 · 提货码已作废</span><small>${escape(stamp(job.pickupRevokedAt))}</small>${note}`;
        }
        const status=job.accountBlocked?'采购暂停 · 账户不符':jobStates[job.state] || escape(job.state);
        const problem=Object.hasOwn(problems,job.errorCode)?' · '+problems[job.errorCode]:'';
        const history=job.pickupRevokedAt!=null?`<small>提货码已作废 · ${escape(stamp(job.pickupRevokedAt))}</small>`:'';
        return status+(job.resolution==='manual'?' · 人工核对':'')+problem+history;
      }
      view.innerHTML=`<div class="on-list-head"><h2>上游提货</h2><div class="on-actions">
        ${owner?`<button id="open-purchase-settings" class="delivery-secondary" type="button">上游采购设置</button>
        <button id="open-stock-settings" class="delivery-secondary" type="button">库存同步设置</button>`:''}
        <button id="refresh-upstream" class="delivery-secondary" type="button">刷新</button></div></div>
        <p class="om-muted">选择上游采购后，按规格填写上游商品 ID。留空的规格暂停购买。修改映射后，未付款的买家须重新确认商品，已付款订单仍按原映射交付。</p>
        <p class="om-muted">${settings.mode==='mock'?'本地模拟提货只生成示例数据，不会发送任何上游请求。':settings.configured?'正式上游配置已加载，请确认提货进程在线。':'上游提货当前关闭，暂不能签发提货码。'}</p>
        ${settings.products.length?settings.products.map(product=>`<form class="upstream-product-form" data-product="${escape(product.productId)}" data-revision="${product.revision}">
          <div><strong>${escape(product.name)}</strong><small>${escape(product.productId)}</small></div>
          <label class="on-field">交付方式<select name="fulfillmentMode"><option value="local" ${product.fulfillmentMode==='local'?'selected':''}>本地库存</option><option value="upstream" ${product.fulfillmentMode==='upstream'?'selected':''}>上游采购</option></select></label>
          <div class="upstream-ids">
            ${product.variants.map(variant=>`<label class="on-field">${product.variants.length===1?'上游商品 ID':escape(variant.name)+' · 上游商品 ID'}${variant.enabled?'':'（已停售）'}
              <input name="upstreamProductId" data-sku="${escape(variant.sku)}" value="${escape(variant.upstreamProductId || '')}" maxlength="100" autocomplete="off" placeholder="留空暂停购买">
            </label>`).join('')}
          </div>
          <button class="delivery-secondary" type="submit">保存映射</button><span role="status"></span>
        </form>`).join(''):'<p class="om-muted">先创建本店商品。</p>'}
        <section class="upstream-stock-section">
          <div class="on-list-head"><h3>本店可售库存</h3><button id="reload-stock" type="button" class="delivery-link">刷新库存</button></div>
          <p class="om-muted" id="stock-mode"></p>
          <p class="om-muted">正常售罄后，取消订单退额会回补库存。<strong>手动填 0 保存后持续停售，退额也不会恢复销售。</strong>核实库存后，填入正数并保存即可恢复。</p>
          <p class="om-muted" id="stock-info" role="status"></p><div id="stock-limits"></div>
        </section>
        <h3>采购任务</h3>
        ${settings.jobs.some(job=>job.accountBlocked && job.state==='queued')?'<p class="om-muted">采购账户变更后，原任务会等待匹配的配置。若原账户已停用，可转人工核对，先查原单再决定交付或退额。</p>':''}
        <form id="upstream-search" class="on-actions">
          <label class="on-field">按完整单号查找<input type="search" name="number" maxlength="120" placeholder="本店订单号或上游采购单号" autocomplete="off" value="${escape(number)}"></label>
          <button class="delivery-secondary" type="submit">查找任务</button>
          ${number?'<button class="delivery-link" type="reset">清除筛选</button>':'<span class="om-muted">优先显示待核对任务，最多显示 100 笔。</span>'}
        </form>
        ${settings.jobs.length?`<div class="om-table-wrap"><table class="om-table pa-tasks" aria-label="采购任务"><thead><tr><th>订单</th><th>商品</th><th>买家</th><th>任务状态</th><th>最近 HTTP 状态</th><th>尝试次数</th><th>处理</th></tr></thead><tbody>
          ${settings.jobs.map(job=>`<tr><td>${escape(job.number)}${job.purchaseReference!=null?'<small>上游单号 '+escape(job.purchaseReference)+'</small>':''}</td><td>${escape(job.title)} · ${escape(job.variant)} × ${job.quantity}</td>
          <td>${escape(job.buyer)}</td><td>${jobStatus(job)}</td>${window.FoldPurchaseArchive.httpStatusCell(job)}<td>${job.attempts}</td>
          <td><div class="on-actions">${job.attempts?`<button class="delivery-link" type="button" data-archive="${escape(job.number)}">采购记录</button>`:''}
            ${job.state==='queued' && job.accountBlocked?`<button class="delivery-link" type="button" data-hold="${escape(job.number)}">转人工核对</button>`:''}
            ${canRevoke(job)?`<button class="delivery-link" type="button" data-revoke-code="${escape(job.number)}">作废提货码</button>`:''}
            ${job.state==='review' && job.pickupRevokedAt==null?`<button class="delivery-link" type="button" data-review="${escape(job.number)}">录入核对结果</button>`:''}</div></td></tr>`).join('')}</tbody></table></div>`:'<p class="om-muted">暂无提货码兑换任务。</p>'}`;
      view.querySelector('#refresh-upstream').onclick=()=>choose('upstream',number);
      if (owner) {
        view.querySelector('#open-purchase-settings').onclick=()=>choose('purchase-settings');
        view.querySelector('#open-stock-settings').onclick=()=>choose('stock-settings');
      }
      const limits=view.querySelector('#stock-limits'),stockInfo=view.querySelector('#stock-info');
      const reload=view.querySelector('#reload-stock'),stockMode=view.querySelector('#stock-mode');
      const stockIssues={failed:'上游库存查询失败',missing_key:'未配置库存查询密钥',key_unavailable:'已保存的库存查询密钥无法读取',missing:'未查到有效的上游商品库存',
        idle:'等待首次同步',stale:'上游库存已过期'};
      const units=n=>Number.isSafeInteger(n)?n.toLocaleString('zh-CN')+' 份':'—';
      let stockRequest=0,sync=settings.stockSync;
      function drawStock(rows,stockSync=sync) {
        sync=stockSync;
        const linked=!!sync?.enabled;
        reload.textContent=linked?'同步上游库存':'刷新库存';
        stockMode.textContent=linked?
          '相同上游商品 ID 共用库存。系统先扣除已售待提的份数，再按本店剩余上限计算可售量。选择「跟随上游」可取消上限。':
          '相同上游商品 ID 共用库存。请扣除已售待提的份数后填写剩余可售量。未设置时显示“库存未知”，仍可下单。';
        const issue=linked && stockIssues[sync.state];
        const missing=linked && rows.filter(row=>row.stockStatus==='missing').length;
        stockInfo.dataset.warning=String(!!issue || !!missing);
        stockInfo.textContent=linked?[issue || '上游库存已同步',stamp(sync.checkedAt),
          missing?missing+' 个商品库存缺失，请核对上游商品 ID 和上游可售数量':'',
          (issue || missing) && rows.length?'库存异常的商品已暂停下单':''].filter(Boolean).join(' · '):
          '上游库存同步未启用，当前显示本店手动库存。';
        const group=new Map();
        for (const product of settings.products) for (const variant of product.variants) {
          if (!variant.upstreamProductId) continue;
          const names=group.get(variant.upstreamProductId) || [];
          names.push(product.name+' · '+variant.name);
          group.set(variant.upstreamProductId,names);
        }
        limits.innerHTML=rows.length?rows.map((row,i)=>`<form class="stock-limit${linked?' stock-linked':''}" data-limit="${i}">
          <div><strong>${escape(group.get(row.upstreamProductId)?.join('、') || '上游商品')}</strong><small>${escape(row.upstreamProductId)}</small></div>
          ${linked?`<dl class="stock-metrics">
            <div><dt>上游可供</dt><dd data-supplier></dd></div>
            <div><dt>已售待提</dt><dd data-pending></dd></div>
            <div><dt>本店剩余上限</dt><dd data-limit-value></dd></div>
            <div><dt>客户可售</dt><dd><b data-current></b></dd></div>
          </dl>`:'<div><b data-current></b><small>已售待提 '+row.pending+' 份</small><small data-updated></small></div>'}
          <label class="on-field">${linked?'剩余上限（份）':'剩余可售量（份）'}<input name="stockCount" type="number" step="1" min="0" required placeholder="输入新数量" autocomplete="off"></label>
          <button type="submit" class="delivery-secondary">保存数量</button>
          ${linked?'<div class="stock-source"><small data-updated></small><button type="button" class="delivery-link" data-follow hidden>跟随上游</button></div>':''}
          <span role="status"></span>
        </form>`).join(''):'<p class="om-muted">保存上游商品映射后，即可在这里设置库存。</p>';
        limits.querySelectorAll('[data-limit]').forEach(form=>{
          const row=rows[Number(form.dataset.limit)],input=form.elements.stockCount;
          const status=form.querySelector('[role=status]'),submit=form.querySelector('[type=submit]');
          const follow=linked && form.querySelector('[data-follow]');
          function updateAction() {
            const quantity=input.valueAsNumber;
            submit.textContent=input.value!=='' && quantity===0?'暂停销售':
              row.paused && input.value!=='' && quantity>0?'恢复销售':linked?'保存上限':'保存数量';
          }
          function paint() {
            const current=form.querySelector('[data-current]'),updated=form.querySelector('[data-updated]');
            current.dataset.paused=String(!!row.paused);
            const blocked=linked && row.stockStatus!=='ready';
            current.textContent=row.paused?'已暂停销售 · 0 份':blocked?'暂不可售 · 0 份':row.available===null?'库存未知':
              row.available===0?'已售罄 · 0 份':'可售 '+units(row.available);
            if (linked) {
              form.querySelector('[data-supplier]').textContent=blocked?'—':units(row.supplierAvailable);
              form.querySelector('[data-pending]').textContent=units(row.pending);
              form.querySelector('[data-limit-value]').textContent=row.manualAvailable==null?'跟随上游':units(row.manualAvailable);
              updated.textContent=[stockIssues[row.stockStatus],row.checkedAt?'上游查询 '+stamp(row.checkedAt):'',
                row.updatedAt?'本店更新 '+stamp(row.updatedAt):''].filter(Boolean).join(' · ');
              updated.dataset.warning=String(blocked);
              follow.hidden=row.paused || row.manualAvailable==null;
            } else updated.textContent=stamp(row.updatedAt) || '尚未设置';
            updateAction();
          }
          paint();
          input.oninput=()=>{status.textContent='';updateAction();};
          async function saveCount(followSupplier) {
            if (form.inert || (followSupplier?(!linked || row.paused || row.manualAvailable==null):!form.reportValidity())) return;
            form.inert=true;
            status.textContent='正在保存…';
            try {
              const wasPaused=row.paused;
              const saved=await call('/staff/upstream/stock','PUT',{upstreamProductId:row.upstreamProductId,
                ...(followSupplier?{followSupplier:true}:{available:input.valueAsNumber}),revision:row.revision,expectedPending:row.pending});
              Object.assign(row,saved);
              input.value='';
              paint();
              status.textContent=row.paused?'已暂停销售，退额不会恢复销售。':followSupplier?'已取消本店上限，库存跟随上游。':
                wasPaused && row.available>0?'已恢复销售。':linked && !row.available?'已保存，当前暂无可售库存。':'已保存。';
            } catch(error) {status.textContent=error.message;}
            finally {form.inert=false;}
          }
          form.onsubmit=event=>{event.preventDefault();return saveCount(false);};
          if (follow) follow.onclick=()=>saveCount(true);
        });
      }
      async function refreshStock(force=false) {
        const ticket=++stockRequest;
        reload.disabled=limits.inert=true;
        stockInfo.dataset.warning='false';
        stockInfo.textContent=force?'正在同步上游库存…':'正在读取库存…';
        try {
          const {rows,stockSync}=await (force?call('/staff/upstream/stock/refresh','POST',{}):call('/staff/upstream/stock'));
          if (ticket!==stockRequest || !limits.isConnected) return;
          drawStock(rows,stockSync);
        } catch(error) {
          if (ticket!==stockRequest) return;
          stockInfo.dataset.warning='true';
          stockInfo.textContent='刷新失败，以下为上次读取的库存。'+error.message;
        }
        finally {if (ticket===stockRequest) reload.disabled=limits.inert=false;}
      }
      drawStock(settings.stock || []);
      reload.onclick=()=>refreshStock(!!sync?.enabled);
      const search=view.querySelector('#upstream-search');
      search.onsubmit=event=>{event.preventDefault();choose('upstream',search.elements.number.value.trim());};
      search.onreset=()=>choose('upstream');
      view.querySelectorAll('.upstream-product-form').forEach(form=>{
        const mode=form.elements.fulfillmentMode;
        const ids=form.querySelector('.upstream-ids');
        const fields=Array.from(ids.querySelectorAll('input[data-sku]'));
        const status=form.querySelector('[role=status]');
        function showBindings() {
          ids.hidden=mode.value!=='upstream';
        }
        mode.onchange=showBindings;
        form.oninput=()=>{status.textContent='';};
        showBindings();
        form.onsubmit=async event=>{
          event.preventDefault();
          const input={revision:Number(form.dataset.revision),fulfillmentMode:mode.value};
          if (mode.value==='upstream') {
            if (fields.length===1) input.upstreamProductId=fields[0].value.trim();
            else input.variants=fields.map(field=>({sku:field.dataset.sku,upstreamProductId:field.value.trim()}));
          }
          form.inert=true;
          try {
            const saved=await call('/staff/upstream/products/'+encodeURIComponent(form.dataset.product),'PUT',input);
            const product=settings.products.find(item=>item.productId===form.dataset.product);
            if (product) Object.assign(product,saved);
            form.dataset.revision=String(saved.revision);
            const links=new Map(saved.variants.map(v=>[v.sku,v.upstreamProductId]));
            fields.forEach(field=>{field.value=links.get(field.dataset.sku) || '';});
            const missing=saved.variants.filter(v=>v.enabled && !v.upstreamProductId).length;
            status.textContent=mode.value==='upstream' && missing?'已保存，'+missing+' 个规格未绑定，暂停购买。':'已保存。';
            if (limits.isConnected) await refreshStock(!!sync?.enabled && saved.variants.some(v=>v.upstreamProductId));
          } catch(error) {status.textContent=error.message;}
          finally {form.inert=false;}
        };
      });
      view.querySelectorAll('[data-hold]').forEach(button=>{
        button.onclick=()=>{
          const ref=button.dataset.hold;
          show(`<h2 id="dialog-title">转人工核对</h2>
            <p>订单 ${escape(ref)} 转入人工核对后，即使恢复原账户也不会自动采购。此操作不会发货或退额。</p>
            <p role="alert" class="on-error"></p>
            <button type="button" id="confirm-hold" class="delivery-primary">确认停止自动采购</button>`);
          const confirm=dialog.querySelector('#confirm-hold'),error=dialog.querySelector('[role=alert]');
          confirm.onclick=async()=>{
            confirm.disabled=true;
            try {
              await call('/staff/upstream/orders/'+encodeURIComponent(ref)+'/hold','POST',{});
              if (confirm.isConnected && dialog.open) dialog.close();
              if (alive() && button.isConnected) choose('upstream',number);
            } catch(problem) {error.textContent=problem.message;confirm.disabled=false;}
          };
        };
      });
      view.querySelectorAll('[data-archive]').forEach(button=>{
        button.onclick=()=>choose('purchases',button.dataset.archive);
      });
      view.querySelectorAll('[data-review]').forEach(button=>{
        button.onclick=()=>resolveReview(settings.jobs.find(job=>job.number===button.dataset.review));
      });
      view.querySelectorAll('[data-revoke-code]').forEach(button=>{
        button.onclick=()=>revokePickupCode(button.dataset.revokeCode,button);
      });
    }
    function revokePickupCode(number,trigger) {
      show(`<h2 id="dialog-title">作废提货码并结束订单</h2>
        <p>确认后，订单 ${escape(number)} 立即结束，提货码永久失效。自动重试将停止，商家也无法再补录交付。</p>
        <p class="om-muted">作废不会自动退额。确认上游未成交后，店主或财务可在全店订单详情办理退额。</p>
        <form id="revoke-pickup-code">
          <label class="on-field">作废原因（内部记录）<textarea name="reason" rows="3" maxlength="500" required></textarea></label>
          <label class="on-field">结单说明（买家可见，选填）<textarea name="closureNote" rows="3" maxlength="500" placeholder="提货码已作废，订单已结束。"></textarea></label>
          <p role="alert" class="on-error"></p>
          <div class="on-actions"><button type="button" class="delivery-secondary" data-revoke-cancel>取消</button>
          <button type="submit" class="delivery-primary">确认作废并结单</button></div>
        </form>`);
      const form=dialog.querySelector('#revoke-pickup-code');
      const submit=form.querySelector('[type=submit]'),error=form.querySelector('[role=alert]');
      form.querySelector('[data-revoke-cancel]').onclick=()=>dialog.close();
      form.onsubmit=async event=>{
        event.preventDefault();
        if (submit.disabled) return;
        const reason=form.elements.reason.value.trim();
        if (!reason) {
          error.textContent='请填写作废原因。';
          form.elements.reason.focus();
          return;
        }
        const closureNote=form.elements.closureNote.value.trim() || '提货码已作废，订单已结束。';
        submit.disabled=true;
        error.textContent='';
        try {
          await call('/staff/upstream/orders/'+encodeURIComponent(number)+'/revoke-code','POST',{reason,closureNote});
          if (form.isConnected && dialog.open) dialog.close();
          if (alive() && trigger.isConnected) choose('upstream',number);
        } catch(problem) {
          if (form.isConnected) error.textContent=problem.message;
        } finally {submit.disabled=false;}
      };
    }
    function resolveReview(job) {
      const {number,upstreamProductId,quantity,requestKey,startedAt,errorCode,evidence,purchaseReference}=job;
      show(`<h2 id="dialog-title">核对上游采购结果</h2>
        <p>订单 ${escape(number)} · 上游商品 ID <strong>${escape(upstreamProductId)}</strong> · 应交付 ${quantity} 份</p>
        <dl class="om-data">
          <dt>请求标识</dt><dd>${escape(requestKey)}</dd>
          <dt>发起时间</dt><dd>${startedAt?new Date(startedAt).toLocaleString('zh-CN'):'未记录'}</dd>
          <dt>异常类型</dt><dd>${escape(errorCode || '待核对')}</dd>
          <dt>上游采购单号</dt><dd>${escape(purchaseReference ?? evidence?.purchaseReference ?? '上游未提供')}</dd>
          <dt>HTTP 状态</dt><dd>${escape(window.FoldPurchaseArchive.httpStatusText(job))}</dd>
          <dt>返回明细</dt><dd>${escape(evidence?.receivedCount ?? '未知')} 份</dd>
          ${evidence?.responseHash?'<dt>响应摘要</dt><dd>'+escape(evidence.responseHash)+'</dd>':''}
        </dl>
        <p class="om-muted">结果不明时，请凭请求标识向上游查单，避免再次采购。核实未成交后，店主或财务可在全店订单详情中退回余额。</p>
        <p>请在上游后台核实采购成功，确认 product_id 与本单一致，items 中每份都有独立的 code。保存后将向客户交付兑换码。请勿粘贴账号密码或验证密钥。</p>
        <form id="upstream-review-form">
          <label class="on-field">上游返回的 JSON<textarea name="result" rows="9" required spellcheck="false"></textarea></label>
          <label class="on-field">内部核对记录（仅写入操作日志）<input name="note" maxlength="500" required placeholder="请记录核对依据，勿填写密钥或兑换码"></label>
          <p role="alert" class="on-error"></p><button type="submit" class="delivery-primary">确认采购成功并交付</button>
        </form>`,'on-wide');
      const form=dialog.querySelector('#upstream-review-form');
      form.elements.result.placeholder=JSON.stringify({success:true,product_id:upstreamProductId,quantity,
        items:Array.from({length:quantity},()=>({code:''}))},null,2);
      form.onsubmit=async event=>{
        event.preventDefault();
        const error=form.querySelector('[role=alert]');
        const button=form.querySelector('button');
        button.disabled=true;
        error.textContent='';
        try {
          const result=JSON.parse(form.elements.result.value,(field,value,context)=>{
            if (field==='orderCode' && typeof value==='number' && !Number.isSafeInteger(value)) {
              if (/^-?\d+$/.test(context?.source ?? '')) return context.source;
              throw new Error('请将上游采购单号作为字符串填写，以免丢失数字。');
            }
            return value;
          });
          await call('/staff/upstream/orders/'+encodeURIComponent(number)+'/resolve','POST',
            {confirmedPurchase:true,result,note:form.elements.note.value.trim()});
          dialog.close();
          if (alive()) choose('upstream');
        } catch(problem) {error.textContent=problem instanceof SyntaxError?'JSON 格式无效，请检查后重试。':problem.message;}
        finally {button.disabled=false;}
      };
    }
    function showFinance(report,session) {
      const reasons={amount_mismatch:'入账金额与充值单不一致',order_state_changed:'充值单已处理或已关闭',
        manual_credit_already_applied:'该交易号已有手工加额，请核对原记录',
        payment_time_unknown:'付款时间待核对',late_payment:'超过充值有效期'};
      const rowStates={matched:'已匹配',awaiting_credit:'待补记入账',missing_recharge:'找不到本地充值单',
        amount_mismatch:'金额不一致',trade_mismatch:'交易号或原收款不一致',late_payment:'迟到或时间异常',
        receipt_review:'待核对系统入账',refund_review:'退款待核对',duplicate_statement:'账单中重复交易',
        missing_from_statement:'系统有记录，账单缺失',resolved:'已记录处理结果'};
      let buyers=[];
      let selectedBuyer=null;
      let pendingAdjustment=null;
      let currentBatch=null;
      view.innerHTML=`<h2>充值与对账</h2><div class="on-stats" id="finance-stats"></div>
        <h3>待核对到账通知</h3>${report.review.length?`<div class="om-table-wrap"><table class="om-table"><thead><tr><th>充值单号</th><th>渠道交易号</th><th>通知金额</th><th>待核对原因</th></tr></thead><tbody>
          ${report.review.map(r=>'<tr><td>'+escape(r.number)+'</td><td>'+escape(r.trade)+'</td><td>'+money(r.amountCents)+'</td><td>'+escape(reasons[r.reason] || '需核对渠道记录')+'</td></tr>').join('')}</tbody></table></div>`:'<p class="om-muted">暂无待核对记录。</p>'}
        ${report.queryIssues?.length?`<h3>等待重新查单</h3><div class="om-table-wrap"><table class="om-table"><thead><tr><th>充值单号</th><th>应付</th><th>已查次数</th></tr></thead><tbody>
          ${report.queryIssues.map(r=>'<tr><td>'+escape(r.number)+'</td><td>'+money(r.amountCents)+'</td><td>'+r.attempts+'</td></tr>').join('')}</tbody></table></div>`:''}
        ${report.refunds?.length?`<h3>待核对渠道退款</h3><ul>${report.refunds.map(r=>'<li>'+escape(r.number)+' · 原充值单 '+money(r.amountCents)+'</li>').join('')}</ul>`:''}
        <section class="finance-section"><h3>客户余额调整</h3><p class="om-muted">调整原因仅供商家核对。取消未交付的上游订单，请从全店订单按单退回余额，单独加额不会作废提货码。</p>
          <form id="finance-buyer-search"><label class="on-field">按用户名或账户编号搜索<input name="q" maxlength="100" autocomplete="off"></label><button class="delivery-secondary">搜索客户</button></form>
          <div id="finance-buyers"></div><div id="finance-adjustment-panel"></div>
        </section>
        <section class="finance-section"><div class="on-list-head"><h3>渠道账单</h3><button id="statement-template" class="delivery-secondary" type="button">下载 CSV 模板</button></div>
          <p class="om-muted">线下加额及其退款请留空 recharge_number。退款时在 related_provider_ref 填原收款交易号。线上退款如同时填写两个编号，须指向同一笔收款。</p>
          <form id="statement-import-form" class="statement-import-form">
            <label class="on-field">支付渠道<select name="channel"><option value="alipay">支付宝</option><option value="wechat">微信支付</option></select></label>
            <label class="on-field">账单开始日期<input name="periodStart" type="date" required></label>
            <label class="on-field">账单结束日期<input name="periodEnd" type="date" required></label>
            <label class="on-field">CSV 文件<input name="file" type="file" accept=".csv,text/csv" required></label>
            <p role="status" class="statement-import-status"></p><button class="delivery-primary" type="submit">导入并核对</button>
          </form>
          <div id="statement-batches"></div><div id="statement-detail"></div>
        </section>
        <h3>验收渠道设置</h3>${session.sandbox?`<form id="test-channels"><p class="om-muted">以下为验收渠道，使用示例二维码。</p>
          <label><input type="checkbox" name="channel" value="alipay" ${session.channels.some(c=>c.id==='alipay')?'checked':''}> 支付宝</label>
          <label><input type="checkbox" name="channel" value="wechat" ${session.channels.some(c=>c.id==='wechat')?'checked':''}> 微信支付</label>
          <p role="status"></p><button class="delivery-primary">保存渠道</button></form>`:session.mode==='alipay-sandbox'?
          '<p class="om-muted">支付宝官方沙箱 · 电脑网站支付。</p>':'<p class="om-muted">真实充值渠道待签约确认。</p>'}`;
      function drawStats(current) {
        view.querySelector('#finance-stats').innerHTML=[
          ['充值已入账',current.credited],['账本充值',current.ledgerCredit],['余额调整净额（含退额）',current.adjustmentNet],
          ['订单累计扣款',current.ledgerPurchase],['已退店内余额',current.orderRefundCents],['实际消费',current.netPurchaseCents],
          ['账户余额合计',current.balance],['充值差额',current.creditDifference],
          ['余额差额',current.walletDifference]
        ].map(([label,value])=>'<div><span>'+label+'</span><b>'+money(value)+'</b></div>').join('');
      }
      const form=view.querySelector('#test-channels');
      if (form) form.onsubmit=async event=>{
        event.preventDefault();
        const values=new FormData(form).getAll('channel');
        form.inert=true;
        try {await call('/staff/payments','PUT',{channels:values});form.querySelector('[role=status]').textContent='验收充值渠道已更新。';}
        catch(error) {form.querySelector('[role=status]').textContent=error.message;}
        finally {form.inert=false;}
      };
      drawStats(report);
      const buyerHolder=view.querySelector('#finance-buyers');
      const adjustmentHolder=view.querySelector('#finance-adjustment-panel');
      const buyerSearch=view.querySelector('#finance-buyer-search');
      async function loadBuyers(query='') {
        const result=await call('/staff/finance/buyers?'+new URLSearchParams({q:query}));
        buyers=result.rows;
        buyerHolder.innerHTML=buyers.length?`<div class="om-table-wrap"><table class="om-table"><thead><tr><th>客户</th><th>账户编号</th><th>当前余额</th><th>操作</th></tr></thead><tbody>
          ${buyers.map((buyer,index)=>`<tr><td>${escape(buyer.username)}</td><td>${escape(buyer.id)}</td><td>${money(buyer.balanceCents)}</td><td><button class="delivery-link" type="button" data-select-buyer="${index}">调整与记录</button></td></tr>`).join('')}</tbody></table></div>`:'<p class="om-muted">没有找到客户账户。</p>';
        buyerHolder.querySelectorAll('[data-select-buyer]').forEach(button=>{
          button.onclick=()=>{selectedBuyer=buyers[Number(button.dataset.selectBuyer)];pendingAdjustment=null;void renderAdjustments();};
        });
      }
      async function renderAdjustments() {
        if (!selectedBuyer) {adjustmentHolder.replaceChildren();return;}
        const selected=selectedBuyer;
        const result=await call('/staff/finance/adjustments?'+new URLSearchParams({userId:selected.id}));
        if (!adjustmentHolder.isConnected || selectedBuyer!==selected) return;
        const displayedBalance=selected.balanceCents;
        adjustmentHolder.innerHTML=`<div class="finance-selected-buyer"><h4>${escape(selected.username)} · ${money(displayedBalance)}</h4>
          <form id="wallet-adjustment-form"><label class="on-field">调整方式<select name="operation"><option value="add">添加金额</option><option value="overwrite">覆盖为指定余额</option><option value="subtract">扣除金额</option></select></label>
            <label class="on-field" data-funding-channel>添加来源<select name="sourceChannel"><option value="manual">人工添加</option><option value="alipay">支付宝转账</option><option value="wechat">微信转账</option></select></label>
            <label class="on-field" data-funding-reference>渠道交易号<input name="providerRef" maxlength="120" autocomplete="off"></label>
            <label class="on-field">金额（元）<input name="amount" inputmode="decimal" required></label>
            <label class="on-field">内部原因<input name="note" maxlength="500" required></label>
            <p role="status" class="wallet-adjustment-status"></p><button type="submit" class="delivery-primary">保存余额调整</button>
            <button type="button" class="delivery-secondary" data-refresh-balance hidden>刷新余额并重新填写</button></form>
          <h4>调整记录</h4>${result.rows.length?`<div class="om-table-wrap"><table class="om-table"><thead><tr><th>调整编号</th><th>时间</th><th>方式</th><th>来源</th><th>渠道交易号</th><th>差额</th><th>调整前</th><th>调整后</th><th>操作人</th><th>原因</th></tr></thead><tbody>
            ${result.rows.map(item=>`<tr><td>${escape(item.id)}</td><td>${new Date(item.date).toLocaleString('zh-CN')}</td><td>${item.refundedOrder?'订单退额 · '+escape(item.refundedOrder):({add:'添加',overwrite:'覆盖',subtract:'扣除'})[item.operation]}</td>
              <td>${({manual:'人工',alipay:'支付宝',wechat:'微信支付'})[item.sourceChannel]||escape(item.sourceChannel)}</td><td>${escape(item.providerRef||'—')}</td>
              <td>${item.deltaCents>0?'+'+money(item.deltaCents):item.deltaCents<0?'−'+money(-item.deltaCents):money(0)}</td><td>${money(item.balanceBefore)}</td><td>${money(item.balanceAfter)}</td><td>${escape(item.actor)}</td><td>${escape(item.note)}</td></tr>`).join('')}</tbody></table></div>`:'<p class="om-muted">暂无余额调整记录。</p>'}</div>`;
        const adjustmentForm=adjustmentHolder.querySelector('#wallet-adjustment-form');
        const operationField=adjustmentForm.elements.operation;
        const sourceField=adjustmentForm.elements.sourceChannel;
        const referenceField=adjustmentForm.elements.providerRef;
        const fundingChannel=adjustmentForm.querySelector('[data-funding-channel]');
        const fundingReference=adjustmentForm.querySelector('[data-funding-reference]');
        const refreshBalance=adjustmentForm.querySelector('[data-refresh-balance]');
        refreshBalance.onclick=async()=>{
          refreshBalance.disabled=true;
          try {
            await loadBuyers(selected.id);
            if (selectedBuyer!==selected || !adjustmentForm.isConnected) return;
            selectedBuyer=buyers.find(item=>item.id===selected.id);
            buyerSearch.elements.q.value=selected.id;
            pendingAdjustment=null;
            await renderAdjustments();
          } catch(error) {adjustmentForm.querySelector('[role=status]').textContent=error.message;}
          finally {refreshBalance.disabled=false;}
        };
        function updateFundingFields() {
          const externalFunding=operationField.value==='add'&&sourceField.value!=='manual';
          fundingChannel.hidden=operationField.value!=='add';
          fundingReference.hidden=!externalFunding;
          referenceField.required=externalFunding;
        }
        operationField.onchange=updateFundingFields;
        sourceField.onchange=updateFundingFields;
        updateFundingFields();
        adjustmentForm.onsubmit=async event=>{
          event.preventDefault();
          const status=adjustmentForm.querySelector('[role=status]');
          const button=adjustmentForm.querySelector('[type=submit]');
          if (selectedBuyer!==selected || button.disabled) return;
          let amountCents;
          try {amountCents=toCents(adjustmentForm.elements.amount.value);}
          catch(error) {status.textContent=error.message;return;}
          const payload={operation:operationField.value,amountCents,note:adjustmentForm.elements.note.value.trim(),
            expectedBalanceCents:operationField.value==='overwrite'?displayedBalance:undefined,
            sourceChannel:operationField.value==='add'?sourceField.value:'manual',
            providerRef:operationField.value==='add'&&sourceField.value!=='manual'?referenceField.value.trim():undefined};
          const samePending=pendingAdjustment&&pendingAdjustment.userId===selected.id&&
            pendingAdjustment.operation===payload.operation&&pendingAdjustment.amountCents===payload.amountCents&&
            pendingAdjustment.note===payload.note&&pendingAdjustment.sourceChannel===payload.sourceChannel&&
            pendingAdjustment.providerRef===payload.providerRef&&pendingAdjustment.expectedBalanceCents===payload.expectedBalanceCents;
          if (!samePending) pendingAdjustment={...payload,userId:selected.id,requestId:crypto.randomUUID()};
          button.disabled=true;
          try {
            const saved=await call('/staff/finance/buyers/'+encodeURIComponent(selected.id)+'/adjustments','POST',
              {...payload,requestId:pendingAdjustment.requestId});
            if (selectedBuyer!==selected || !adjustmentForm.isConnected) return;
            selected.balanceCents=saved.balanceCents;
            const latest=await call('/staff/reconciliation');
            if (selectedBuyer!==selected || !adjustmentForm.isConnected) return;
            drawStats(latest);
            await loadBuyers(buyerSearch.elements.q.value.trim());
            if (selectedBuyer!==selected || !adjustmentForm.isConnected) return;
            selectedBuyer=buyers.find(item=>item.id===selected.id)||selected;
            pendingAdjustment=null;
            await renderAdjustments();
          } catch(error) {
            status.textContent=error.message;
            if (error.code==='balance_changed') refreshBalance.hidden=false;
          } finally {button.disabled=!refreshBalance.hidden;}
        };
      }
      buyerSearch.onsubmit=event=>{event.preventDefault();loadBuyers(buyerSearch.elements.q.value.trim()).catch(error=>{buyerHolder.textContent=error.message;});};
      loadBuyers().catch(error=>{buyerHolder.textContent=error.message;});

      const template=view.querySelector('#statement-template');
      template.onclick=()=>{
        const csv='provider_ref,recharge_number,related_provider_ref,amount_cents,settlement_cents,occurred_at,status\n'+
          'TRADE-001,RC_00000000000000000000000000000000,,10000,9800,2026-01-01 12:30:00,paid\n'+
          'OFFLINE-001,,,5000,5000,2026-01-02 12:30:00,paid\n'+
          'REFUND-001,,TRADE-001,1000,-1000,2026-01-03 12:30:00,refund\n';
        const blob=new Blob(['\uFEFF'+csv],{type:'text/csv;charset=utf-8'});
        const url=URL.createObjectURL(blob);
        const link=document.createElement('a');
        link.href=url;link.download='channel-statement-template.csv';link.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
      };
      const batchHolder=view.querySelector('#statement-batches');
      const detailHolder=view.querySelector('#statement-detail');
      async function loadBatches() {
        const result=await call('/staff/statements');
        batchHolder.innerHTML=result.rows.length?`<h4>已导入账单</h4><div class="om-table-wrap"><table class="om-table"><thead><tr><th>渠道</th><th>日期范围</th><th>文件</th><th>记录数</th><th>未完成</th><th>状态</th><th></th></tr></thead><tbody>
          ${result.rows.map(batch=>`<tr><td>${batch.channel==='alipay'?'支付宝':'微信支付'}</td><td>${new Date(batch.periodStart).toLocaleDateString('zh-CN')} – ${new Date(batch.periodEnd).toLocaleDateString('zh-CN')}</td>
            <td>${escape(batch.fileName)}</td><td>${batch.rowCount}</td><td>${batch.openCount}</td><td>${batch.state==='closed'?'已结账 · '+escape(batch.closedBy||'')+' · '+new Date(batch.closedAt).toLocaleString('zh-CN'):'待核对'}</td>
            <td><button class="delivery-link" type="button" data-open-batch="${escape(batch.id)}">查看</button></td></tr>`).join('')}</tbody></table></div>`:'<p class="om-muted">还没有导入渠道账单。</p>';
        batchHolder.querySelectorAll('[data-open-batch]').forEach(button=>{button.onclick=()=>showBatch(button.dataset.openBatch);});
      }
      async function showBatch(batchId,page=1) {
        currentBatch=batchId;
        const batch=await call('/staff/statements/'+encodeURIComponent(batchId)+'?page='+page);
        if (!detailHolder.isConnected || currentBatch!==batchId) return;
        const stateSummary=Object.entries(batch.summary).map(([state,count])=>`${rowStates[state]||state} ${count}`).join(' · ');
        detailHolder.innerHTML=`<section class="statement-detail"><div class="on-list-head"><h4>${escape(batch.fileName)} · ${stateSummary||'无交易行'}</h4>
          ${batch.state==='open'&&batch.canClose?'<button class="delivery-primary" id="close-statement">完成对账并结账</button>':''}</div>
          <p class="om-muted">付款总额 ${money(batch.totals.paymentsCents)} · 退款总额 ${money(batch.totals.refundsCents)} · 渠道结算净额 ${money(batch.totals.settlementCents)}</p>
          <div class="om-table-wrap"><table class="om-table"><thead><tr><th>行</th><th>类型</th><th>渠道交易号</th><th>充值单</th><th>客户</th><th>账单金额</th><th>结算净额</th><th>本地金额</th><th>状态</th><th>处理</th></tr></thead><tbody>
            ${batch.rows.map(row=>`<tr><td>${row.lineNumber>0?row.lineNumber:'站内'}</td><td>${row.type==='refund'?'退款':row.type==='system_missing'?'系统流水':'付款'}</td>
              <td>${escape(row.providerRef)}</td><td>${escape(row.rechargeNumber||'—')}${row.relatedProviderRef?' · 原交易 '+escape(row.relatedProviderRef):''}</td><td>${escape(row.buyer||'—')}</td><td>${money(row.amountCents)}</td>
              <td>${row.type==='refund'?'−':''}${money(Math.abs(row.settlementCents))}</td><td>${row.expectedCents==null?'—':money(row.expectedCents)}</td><td>${row.isDuplicate?'账单重复 · ':''}${rowStates[row.state]||escape(row.state)}${row.resolvedBy?' · '+escape(row.resolvedBy)+' · '+new Date(row.resolvedAt).toLocaleString('zh-CN'):''}${row.linkedAdjustmentId?' · '+escape(row.linkedAdjustmentId):''}${row.resolutionNote?' · '+escape(row.resolutionNote):''}</td>
              <td>${row.state==='awaiting_credit'?`<button class="delivery-link" type="button" data-credit-row="${row.id}">补记入账</button>`:
                row.type==='refund'&&!['resolved','refund_review','duplicate_statement'].includes(row.state)?'<span class="om-muted">请先核对原收款及可退金额</span>':
                !['matched','resolved'].includes(row.state)?`<button class="delivery-link" type="button" data-resolve-row="${row.id}">记录核对结果</button>`:''}</td></tr>`).join('')}
          </tbody></table></div>
          ${batch.pages>1?`<div class="on-actions"><button class="delivery-secondary" type="button" data-page="${batch.page-1}" ${batch.page===1?'disabled':''}>上一页</button><span>第 ${batch.page} / ${batch.pages} 页</span><button class="delivery-secondary" type="button" data-page="${batch.page+1}" ${batch.page===batch.pages?'disabled':''}>下一页</button></div>`:''}</section>`;
        detailHolder.querySelector('#close-statement')?.addEventListener('click',async()=>{
          try {await call('/staff/statements/'+encodeURIComponent(batchId)+'/close','POST',{});await loadBatches();await showBatch(batchId,page);}
          catch(error) {
            await loadBatches();
            await showBatch(batchId,page);
            if (currentBatch===batchId) detailHolder.prepend(document.createTextNode(error.message));
          }
        });
        detailHolder.querySelectorAll('[data-page]').forEach(button=>{button.onclick=()=>showBatch(batchId,Number(button.dataset.page));});
        detailHolder.querySelectorAll('[data-credit-row]').forEach(button=>{button.onclick=async()=>{
          button.disabled=true;
          try {await call('/staff/statements/rows/'+button.dataset.creditRow+'/credit','POST',{});await showBatch(batchId,page);await loadBatches();}
          catch(error) {button.disabled=false;button.textContent=error.message;}
        };});
        detailHolder.querySelectorAll('[data-resolve-row]').forEach(button=>{
          const row=batch.rows.find(item=>item.id===Number(button.dataset.resolveRow));
          button.onclick=()=>resolveStatementRow(row,batchId,page);
        });
      }
      function resolveStatementRow(row,batchId,page) {
        const requiresAdjustment=row.type==='refund'&&row.state==='refund_review';
        show(`<h2 id="dialog-title">记录账单核对结果</h2><p>${escape(row.providerRef)} · ${escape(row.buyer||'待核对客户')} · ${money(row.amountCents)}</p>
          <form id="statement-resolve-form">${requiresAdjustment?`<p class="om-muted">请选择原收款入账后的对应扣款。已提前扣款的，请勿重复扣款。关联记录不会再次扣减余额。</p>
            <div data-debits></div>`:''}
          <label class="on-field">核对记录<input name="note" maxlength="500" required></label>
          <p role="alert" class="on-error"></p><button type="submit" class="delivery-primary" ${requiresAdjustment?'disabled':''}>保存核对记录</button></form>`);
        const form=dialog.querySelector('#statement-resolve-form');
        const save=form.querySelector('[type=submit]');
        const error=form.querySelector('[role=alert]');
        async function loadDebits(number) {
          const holder=form.querySelector('[data-debits]');
          save.disabled=true;
          error.textContent='';
          holder.textContent='正在查找可关联的扣款。';
          try {
            const result=await call('/staff/statements/rows/'+row.id+'/debits?page='+number);
            if (!form.isConnected) return;
            if (!result.rows.length) {
              holder.textContent='未找到可关联的等额扣款。请核对客户余额流水和已关联记录，避免重复扣款。';
              return;
            }
            holder.innerHTML=`<label class="on-field">对应的客户余额扣款<select name="adjustmentId" required>
              <option value="">选择扣除 ${money(row.amountCents)} 的记录</option>
              ${result.rows.map(item=>`<option value="${escape(item.id)}">${new Date(item.date).toLocaleString('zh-CN')} · ${escape(item.id)} · ${escape(item.note)}</option>`).join('')}
              </select></label>
              ${result.pages>1?`<div class="on-actions"><button class="delivery-secondary" type="button" data-debit-page="${result.page-1}" ${result.page===1?'disabled':''}>上一页</button>
                <span>第 ${result.page} / ${result.pages} 页</span><button class="delivery-secondary" type="button" data-debit-page="${result.page+1}" ${result.page===result.pages?'disabled':''}>下一页</button></div>`:''}`;
            holder.querySelectorAll('[data-debit-page]').forEach(button=>{button.onclick=()=>loadDebits(Number(button.dataset.debitPage));});
            save.disabled=false;
          } catch(problem) {holder.textContent=problem.message;}
        }
        if (requiresAdjustment) loadDebits(1);
        form.onsubmit=async event=>{
          event.preventDefault();
          if (save.disabled) return;
          save.disabled=true;
          try {
            await call('/staff/statements/rows/'+row.id+'/resolve','POST',{
              note:form.elements.note.value.trim(),adjustmentId:requiresAdjustment?form.elements.adjustmentId.value:undefined});
            dialog.close();await showBatch(batchId,page);await loadBatches();
          } catch(problem) {error.textContent=problem.message;}
          finally {save.disabled=false;}
        };
      }
      const importForm=view.querySelector('#statement-import-form');
      importForm.onsubmit=async event=>{
        event.preventDefault();
        const status=importForm.querySelector('[role=status]');
        const file=importForm.elements.file.files[0];
        if (!file) return;
        if (file.size>5*1024*1024) {status.textContent='账单 CSV 不能超过 5 MiB。';return;}
        importForm.inert=true;status.textContent='正在导入并核对账单。';
        try {
          const csv=await file.text();
          const batch=await call('/staff/statements','POST',{channel:importForm.elements.channel.value,fileName:file.name,
            periodStart:importForm.elements.periodStart.value,periodEnd:importForm.elements.periodEnd.value,csv});
          status.textContent='账单已导入，请处理所有差异后结账。';
          importForm.reset();
          await loadBatches();await showBatch(batch.id);
        } catch(error) {status.textContent=error.message;}
        finally {importForm.inert=false;}
      };
      loadBatches().catch(error=>{batchHolder.textContent=error.message;});
    }
    async function showAudit(settings={q:'',action:'',page:1}) {
      const actionLabels={
        'upstream.archive_read':'查看采购记录详情',
        'upstream.stock':'调整上游商品可售量',
        'orders.refund':'取消订单并退回余额','upstream.legacy_duplicate':'历史上游交付重复',
        'catalog.create':'创建商品','catalog.update':'更新商品','catalog.delivery':'更新库存与交付',
        'wallet.adjusted':'调整客户余额','finance.statement_imported':'导入渠道账单',
        'finance.statement_reopened':'重新打开对账批次','finance.statement_credit':'补记充值到账',
        'finance.statement_row_resolved':'处理对账差异','finance.statement_closed':'关闭对账批次',
        'payments.channels':'修改验收收款渠道','payments.review':'充值待核对','payments.refund_notice':'收到渠道退款通知',
        'payments.credited':'充值到账','payments.duplicate_receipt':'重复支付通知',
        'upstream.product':'更新商品上游映射','upstream.purchase_queued':'客户兑换提货码',
        'upstream.pickup_revoked':'作废提货码',
        'upstream.purchase_review':'上游采购待核对','upstream.purchase_review_resolved':'人工确认上游采购',
        'upstream.purchase_succeeded':'上游采购完成','orders.read':'查看订单详情','orders.attachment':'查看订单附件',
        'store.contact':'更新客服设置','store.stock_sync':'更新库存同步设置','store.purchase_settings':'更新上游采购设置',
        'delivery.retry':'重试本地交付','delivery.failed':'本地交付失败',
        'staff.invited':'创建员工','staff.role_changed':'修改员工角色','staff.enabled':'启用员工',
        'staff.disabled':'停用员工','staff.setup_reissued':'重发员工设置码',
        'account.recovery_issued':'生成账户恢复码','account.password_changed':'修改账户密码',
        'account.password_recovered':'通过恢复码重设密码','account.setup_completed':'完成员工密码设置'
      };
      const actionLabel=action=>actionLabels[action]||action;
      view.innerHTML=`<div class="on-list-head"><h2>操作日志</h2><button type="button" class="delivery-secondary" id="refresh-audit">刷新</button></div>
        <p class="om-muted">商家和财务操作会长期保留，并记录时间、操作人、对象及可安全保存的变更详情。</p>
        <form id="audit-filter" class="audit-filter">
          <label class="on-field">搜索<input name="q" maxlength="160" value="${escape(settings.q)}" placeholder="操作人、对象或操作类型"></label>
          <label class="on-field">操作类型<select name="action"><option value="">全部操作</option></select></label>
          <button class="delivery-secondary" type="submit">筛选</button>
        </form>
        <div id="audit-results" role="status">正在读取操作日志。</div>`;
      const form=view.querySelector('#audit-filter');
      const holder=view.querySelector('#audit-results');
      view.querySelector('#refresh-audit').onclick=()=>load(settings);
      let current=settings;
      async function load(filters) {
        current=filters;
        holder.textContent='正在读取操作日志。';
        try {
          const result=await call('/staff/audit?'+new URLSearchParams({q:filters.q,action:filters.action,page:String(filters.page)}));
          if (!holder.isConnected) return;
          const select=form.elements.action;
          const selected=filters.action;
          select.innerHTML='<option value="">全部操作</option>'+result.actions.map(item=>`<option value="${escape(item.action)}">${escape(actionLabel(item.action))}（${item.count}）</option>`).join('');
          select.value=selected;
          holder.innerHTML=`<p class="om-muted">共 ${result.total} 条日志</p>${result.rows.length?`<div class="om-table-wrap"><table class="om-table"><thead><tr><th>时间</th><th>操作人</th><th>操作</th><th>对象</th><th>详情</th></tr></thead><tbody>
            ${result.rows.map(row=>`<tr><td>${new Date(row.date).toLocaleString('zh-CN')}</td><td>${escape(row.actor)}</td><td>${escape(actionLabel(row.action))}</td><td>${escape(row.subject)}</td>
              <td>${row.details?`<details class="audit-details"><summary>查看变更</summary><pre>${escape(JSON.stringify(row.details,null,2))}</pre></details>`:'—'}</td></tr>`).join('')}</tbody></table></div>`:'<p class="om-muted">没有符合条件的操作日志。</p>'}
            <div class="on-actions audit-pagination"><button class="delivery-secondary" type="button" data-audit-page="${result.page-1}" ${result.page<=1?'disabled':''}>上一页</button>
              <span>第 ${result.page} / ${result.pages} 页</span><button class="delivery-secondary" type="button" data-audit-page="${result.page+1}" ${result.page>=result.pages?'disabled':''}>下一页</button></div>`;
          holder.querySelectorAll('[data-audit-page]').forEach(button=>{button.onclick=()=>load({...current,page:Number(button.dataset.auditPage)});});
        } catch(error) {if(holder.isConnected) holder.textContent=error.message;}
      }
      form.onsubmit=event=>{event.preventDefault();load({q:form.elements.q.value.trim(),action:form.elements.action.value,page:1});};
      load(settings);
    }
    async function choose(section,orderNumber='') {
      const current=++seq;
      nodes.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.tab===section)));
      view.textContent='正在读取。';
      const usable=()=>alive() && seq===current;
      try {
        if (section==='purchases') await FoldPurchaseArchive.mount(view,{call,show,dialog,escape,alive:usable,initialQuery:orderNumber});
        if (section==='products') {const data=await call('/staff/catalog');if (usable()) {items=data;showProducts();}}
        if (section==='upstream') {
          const data=await call('/staff/upstream/products'+(orderNumber?'?number='+encodeURIComponent(orderNumber):''));
          if (usable()) showUpstream(data,orderNumber);
        }
        if (section==='stock-settings' && owner) {
          const settings=await call('/staff/upstream/stock/settings');
          if (usable()) showStockSettings(settings);
        }
        if (section==='purchase-settings' && owner) {
          const settings=await call('/staff/upstream/purchase-settings');
          if (usable()) showPurchaseSettings(settings);
        }
        if (section==='finance') {const data=await Promise.all([call('/staff/reconciliation'),call('/session')]);if (usable()) showFinance(...data);}
        if (section==='logs') {if (usable()) showAudit();}
        if (section==='contact') {const settings=await call('/staff/contact');if (usable()) FoldHumanContact.editor(view,{call,settings});}
        if (section==='team') FoldTeam.mount(view,{call,dialog,show,escape,alive:usable});
      } catch(error) {if(usable()) view.textContent=error.message;}
    }
    if (viewOptions.length) choose(viewOptions[0][0]);
    else view.innerHTML='<p class="om-muted">客服可以在「全店订单」按单号核对买家的订单和交付记录。</p>';
  }
  return {mount};
})();
