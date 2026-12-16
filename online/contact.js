window.FoldHumanContact = (() => {
  const channelName={wechat:'微信号',phone:'联系电话',email:'客服邮箱',link:'客服链接'};
  const hint={wechat:'填写客户可以搜索添加的微信号。',phone:'填写可接听的电话号码。',email:'填写客服邮箱地址。',link:'填写可以联系人工客服的 HTTPS 链接。'};
  const esc=value=>String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);

  function copyField(input,message,label) {
    input.focus({preventScroll:true});
    input.select();
    let copied=false;
    try {copied=document.execCommand('copy');} catch {}
    const update=ok=>{message.textContent=ok?label+'已复制。':'已选中'+label+'，可以手动复制。';};
    if (copied || !navigator.clipboard) {update(copied);return;}
    navigator.clipboard.writeText(input.value).then(()=>update(true),()=>update(false));
  }

  async function open({show,dialog,call,number}) {
    show(`<h2 id="dialog-title">联系人工客服</h2>
      <div class="human-contact">
        ${number?`<div class="contact-reference"><label class="on-field">订单号<input id="contact-order-number" readonly value="${esc(number)}"></label>
          <button type="button" class="delivery-secondary" id="contact-order-copy">复制单号</button></div>
          <p class="om-muted">联系客服时请提供该单号。</p>`:''}
        <div class="contact-channel"><p role="status">正在读取客服联系方式。</p></div>
        <p class="om-muted contact-feedback" role="status"></p></div>`);
    const wrapper=dialog.querySelector('.human-contact');
    const target=wrapper.querySelector('.contact-channel');
    const status=wrapper.querySelector('.contact-feedback');
    if (number) {
      const reference=wrapper.querySelector('#contact-order-number');
      wrapper.querySelector('#contact-order-copy').onclick=()=>copyField(reference,status,'订单号');
    }
    try {
      const {contact}=await call('/contact');
      if (!wrapper.isConnected || !dialog.open) return;
      if (!contact) {
        target.textContent='店铺暂未公布客服联系方式。';
        return;
      }
      const {label,channel,value,note}=contact;
      target.innerHTML=`<h3>${esc(label)}</h3><label class="on-field">${channelName[channel] || '联系方式'}
        <input id="support-contact-value" readonly value="${esc(value)}"></label>${note?`<p class="contact-note">${esc(note)}</p>`:''}
        <div class="on-actions"><button type="button" class="${channel==='wechat'?'delivery-primary':'delivery-secondary'}" id="contact-value-copy">复制联系方式</button></div>`;
      target.querySelector('#contact-value-copy').onclick=()=>copyField(target.querySelector('input'),status,'联系方式');
      if (channel!=='wechat') {
        const link=document.createElement('a');
        link.className='delivery-primary';
        if (channel==='email') {
          link.href='mailto:'+encodeURIComponent(value).replace('%40','@');
          link.textContent='发邮件';
        } else if (channel==='phone') {
          link.href='tel:'+value.replace(/[^0-9+]/g,'');
          link.textContent='拨打电话';
        } else if (channel==='link') {
          const url=new URL(value);
          if (url.protocol!=='https:') return;
          link.href=url.href;link.target='_blank';link.rel='noopener noreferrer';link.textContent='打开客服页面';
        } else return;
        target.querySelector('.on-actions').prepend(link);
      }
    } catch {
      if (target.isConnected) target.textContent='暂时无法读取客服联系方式，请稍后重试。';
    }
  }

  function editor(view,{call,settings}) {
    let revision=settings.revision;
    view.innerHTML=`<div class="contact-editor">
      <h2>人工客服入口</h2><p class="om-muted">商品目录、订单和交付页共用这一项联系方式。</p>
      <form id="contact-settings"><div class="on-dual">
        <label class="on-field">客服名称<input name="label" maxlength="60" value="${esc(settings.label)}" required></label>
        <label class="on-field">联系渠道<select name="channel">
          ${Object.entries(channelName).map(([id,name])=>`<option value="${id}" ${id===settings.channel?'selected':''}>${name}</option>`).join('')}
        </select></label></div>
        <label class="on-field"><span data-contact-field></span><input maxlength="400" name="value" value="${esc(settings.value)}" aria-describedby="contact-hint"></label>
        <small class="om-muted" id="contact-hint"></small>
        <label class="on-field">联系说明（可选）<textarea name="note" maxlength="700" rows="3" placeholder="例如工作时间">${esc(settings.note)}</textarea></label>
        <label class="on-field on-check"><input name="enabled" type="checkbox" ${settings.enabled?'checked':''}> 公开此联系方式</label>
        <p role="status" class="om-muted" id="contact-save-result"></p><button type="submit" class="delivery-primary">保存客服渠道</button>
      </form></div>`;
    const form=view.querySelector('#contact-settings');
    const {channel,value,enabled}=form.elements;
    function update() {
      view.querySelector('[data-contact-field]').textContent=channelName[channel.value];
      view.querySelector('#contact-hint').textContent=hint[channel.value];
      value.required=enabled.checked;
    }
    channel.onchange=enabled.onchange=update;
    update();
    form.onsubmit=async event=>{
      event.preventDefault();
      const input=Object.fromEntries(new FormData(form));
      const result=view.querySelector('#contact-save-result');
      form.inert=true;
      try {
        const saved=await call('/staff/contact','PUT',{...input,enabled:enabled.checked,revision});
        revision=saved.revision;
        result.textContent=saved.enabled?'已保存。买家现在可以看到此联系方式。':'已保存。客服联系方式暂不公开。';
      } catch(error) {result.textContent=error.message;}
      finally {form.inert=false;}
    };
  }
  return {open,editor};
})();
