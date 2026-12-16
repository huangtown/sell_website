(() => {
  'use strict';
  const channels = [
    {id:'alipay', name:'支付宝'},
    {id:'wechat', name:'微信支付'}
  ];
  const storageKey = 'fold-shop-demo.payments.v1';
  const maxBytes = 1024 * 1024;

  function mimeOf(bytes) {
    if (bytes.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
    if (bytes.startsWith('\xff\xd8\xff')) return 'image/jpeg';
    return '';
  }
  function uploadIsValid(url) {
    if (typeof url !== 'string' || url.length > Math.ceil(maxBytes / 3) * 4 + 24) return false;
    const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
    if (!match) return false;
    const base64 = match[2];
    const size = base64.length * 3 / 4 - (base64.match(/=*$/)[0].length);
    if (base64.length % 4 || size > maxBytes) return false;
    try { return mimeOf(atob(base64.slice(0, 12))) === match[1]; }
    catch { return false; }
  }
  function configuration(raw) {
    let parsed;
    try { parsed = JSON.parse(raw || 'null'); } catch { parsed = null; }
    const stored = parsed?.version === 1 ? parsed.channels : null;
    return Object.fromEntries(channels.map(({id}) => {
      const item = stored?.[id];
      return [id,{
        enabled: typeof item?.enabled === 'boolean' ? item.enabled : true,
        upload: uploadIsValid(item?.upload) ? item.upload : null
      }];
    }));
  }
  function readRaw() {
    try { return window.localStorage.getItem(storageKey); } catch { return null; }
  }
  function imageOf(id, config) {
    return config[id].upload || window.FoldDemoCodes?.[id] || '';
  }
  function getChannels() {
    const config = configuration(readRaw());
    return channels.filter(({id}) => config[id].enabled).map(({id,name}) => ({
      id, name, image:imageOf(id,config), demo:!config[id].upload
    }));
  }
  function readData(file) {
    return new Promise((resolve,reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reader.onabort = () => reject(new Error('图片读取失败，请重新选择文件。'));
      reader.readAsDataURL(file);
    });
  }
  async function validateUpload(file) {
    if (!file.size || file.size > maxBytes) throw new Error('请选择不超过 1 MiB 的非空图片。');
    const source = await readData(file);
    const base64 = source.slice(source.indexOf(',') + 1);
    const mime = mimeOf(atob(base64.slice(0,12)));
    if (!mime || (file.type && file.type !== mime)) throw new Error('图片内容与格式不符，请上传 PNG 或 JPEG。');
    const url = 'data:' + mime + ';base64,' + base64;
    if (!uploadIsValid(url)) throw new Error('图片数据无效，请重新导出后上传。');
    const decoded = new Image();
    await new Promise((resolve,reject) => {
      decoded.onload = () => decoded.naturalWidth && decoded.naturalHeight ? resolve() : reject(new Error('无法识别图片尺寸。'));
      decoded.onerror = () => reject(new Error('图片无法解码，请选择可正常打开的 PNG 或 JPEG。'));
      decoded.src = url;
    });
    if (typeof decoded.decode === 'function') {
      try { await decoded.decode(); }
      catch { throw new Error('图片无法完整解码，请重新导出后上传。'); }
    }
    return url;
  }

  function openEditor({dialog, show, back}) {
    let originalRaw = readRaw();
    let saved = configuration(originalRaw);
    const draft = Object.fromEntries(channels.map(({id}) => [id,{...saved[id]}]));
    const pending = new Map();
    const events = new AbortController();
    const dirty = () => channels.some(({id}) => saved[id].enabled !== draft[id].enabled || saved[id].upload !== draft[id].upload);
    const leave = () => (!dirty() && !pending.size) || window.confirm('收款设置尚未保存。确定放弃本次修改吗？');
    const listen = (el, type, fn, capture = false) => el.addEventListener(type,fn,{signal:events.signal,capture});
    function cleanup() {
      events.abort();
      pending.clear();
      dialog.classList.remove('is-payment-settings');
    }
    show(`<div class="ps-editor"><h2 id="dialog-title">账户充值渠道</h2>
      <p class="ps-intro">客户通过启用的渠道充值，购买商品时使用账户余额。二维码可上传 PNG 或 JPEG，单张最大 1 MiB。</p>
      <div class="ps-grid">${channels.map(({id,name})=>`<section class="ps-card" data-pay-channel="${id}">
        <div class="ps-card-head"><h3>${name}</h3><label class="ps-enable"><input type="checkbox" role="switch" aria-label="启用${name}" data-pay-enable="${id}"><span>启用</span></label></div>
        <div class="ps-preview"><img data-pay-preview="${id}" alt="${name}收款码预览"></div>
        <div class="ps-image-controls"><span class="ps-source" data-pay-source="${id}"></span>
          <label class="ps-upload">更换二维码<input type="file" accept="image/png,image/jpeg" aria-label="上传${name}收款码" data-pay-upload="${id}"></label></div>
        <p class="ps-file-status" role="status" data-pay-feedback="${id}"></p>
      </section>`).join('')}</div>
      <p class="ps-status" role="status" data-pay-status></p>
      <div class="ps-actions">${typeof back === 'function' ? '<button type="button" class="ps-back" data-pay-action="back">返回商家配置</button>' : ''}
        <button type="button" class="ps-cancel" data-pay-action="cancel">取消</button>
        <button type="button" class="ps-save" data-pay-action="save">保存设置</button>
      </div></div>`);
    dialog.classList.add('is-payment-settings');
    const editor = dialog.querySelector('.ps-editor');
    const saveButton = editor.querySelector('.ps-save');
    const status = editor.querySelector('.ps-status');
    function syncActions() {
      saveButton.disabled = !dirty() || !!pending.size;
    }
    function notice(text = '', error = false) {
      status.textContent = text;
      status.classList.toggle('ps-error',error);
      syncActions();
    }
    function drawCard(id) {
      const card = editor.querySelector(`[data-pay-channel="${id}"]`);
      card.dataset.enabled = String(draft[id].enabled);
      card.querySelector('[data-pay-enable]').checked = draft[id].enabled;
      const image = card.querySelector('img');
      const source = imageOf(id,draft);
      if (source) image.src = source;
      else image.removeAttribute('src');
      const badge = card.querySelector('.ps-source');
      badge.textContent = draft[id].upload ? '商家上传' : '示例码 · 不可付款';
      badge.dataset.uploaded = String(!!draft[id].upload);
    }
    function fileNotice(id,text,error = false) {
      const feedback = editor.querySelector(`[data-pay-feedback="${id}"]`);
      feedback.textContent = text;
      feedback.classList.toggle('ps-error',error);
    }
    channels.forEach(({id}) => drawCard(id));
    syncActions();
    listen(editor,'change',async event => {
      const input = event.target;
      if (input.dataset.payEnable) {
        draft[input.dataset.payEnable].enabled = input.checked;
        drawCard(input.dataset.payEnable);
        notice(dirty() ? '有尚未保存的修改。' : '');
        return;
      }
      const id = input.dataset.payUpload;
      const file = input.files?.[0];
      if (!id || !file) return;
      const request = {};
      pending.set(id,request);
      input.value = '';
      fileNotice(id,'正在校验图片…');
      notice();
      try {
        const url = await validateUpload(file);
        if (pending.get(id) !== request || !editor.isConnected) return;
        draft[id].upload = url;
        drawCard(id);
        fileNotice(id,'已载入 '+file.name+'，保存后生效。');
      } catch (error) {
        if (pending.get(id) !== request || !editor.isConnected) return;
        fileNotice(id,error.message || '图片无法读取，请重新选择。',true);
      } finally {
        if (pending.get(id) === request) {
          pending.delete(id);
          syncActions();
        }
      }
    });
    listen(editor,'click',event => {
      const action = event.target.closest('button')?.dataset.payAction;
      if (action === 'save') {
        if (pending.size || !dirty()) return;
        try {
          if (window.localStorage.getItem(storageKey) !== originalRaw) {
            notice('另一页面已更新收款设置。请返回商家配置后重新打开，核对最新设置。',true);
            return;
          }
          const snapshot = JSON.stringify({version:1,channels:draft});
          window.localStorage.setItem(storageKey,snapshot);
          originalRaw = snapshot;
          saved = configuration(snapshot);
          channels.forEach(({id}) => fileNotice(id,''));
          notice(channels.some(({id})=>draft[id].enabled) ? '已保存店铺收款设置。' : '已保存。当前没有启用的收款渠道。');
        } catch {
          notice('保存失败。请确认本地存储可用，或选用较小的二维码图片后重试。',true);
        }
      } else if ((action === 'cancel' || action === 'back') && leave()) {
        cleanup();
        if (action === 'back' && typeof back === 'function') back();
        else dialog.close();
      }
    });
    listen(dialog,'cancel',event => { if (!leave()) event.preventDefault(); });
    listen(dialog,'click',event => {
      const rect = dialog.getBoundingClientRect();
      const outside = event.target === dialog &&
        (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom);
      if ((outside || event.target.closest('.close-button')) && !leave()) {
        event.preventDefault(); event.stopImmediatePropagation();
      }
    },true);
    listen(dialog,'close',cleanup);
  }
  window.FoldPayments = { getChannels, openEditor };
})();
