(() => {
  'use strict';
  const types = {
    text: '单行文本', textarea: '多行文本', email: '邮箱', tel: '电话',
    number: '数字', select: '下拉选择', radio: '单选', multi: '多选', date: '日期', file: '附件'
  };
  const formats = { 'image/png': 'PNG', 'image/jpeg': 'JPEG', 'application/pdf': 'PDF' };
  const textTypes = ['text', 'textarea', 'email', 'tel'];
  const choiceTypes = ['select', 'radio', 'multi'];
  const conditionTypes = ['select', 'radio'];
  const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  const option = (value, label, current) => `<option value="${html(value)}"${value === current ? ' selected' : ''}>${html(label)}</option>`;
  const choices = field => (field.options || []).map(value => value.trim()).filter(Boolean);
  const clone = fields => JSON.parse(JSON.stringify(fields));

  function schema(field) {
    const result = { id: field.id, type: field.type, label: field.label.trim(), required: !!field.required };
    if (field.hint?.trim()) result.hint = field.hint.trim();
    if (textTypes.includes(field.type) && field.placeholder?.trim()) result.placeholder = field.placeholder.trim();
    if (choiceTypes.includes(field.type)) result.options = choices(field);
    const limits = textTypes.includes(field.type) ? ['maxLength'] :
      field.type === 'number' ? ['min','max'] : field.type === 'file' ? ['maxFileKB'] : [];
    for (const key of limits) {
      if (field[key] !== undefined && field[key] !== null && field[key] !== '') result[key] = Number(field[key]);
    }
    if (field.type === 'file') result.accept = [...(field.accept || [])];
    if (field.visibleWhen) result.visibleWhen = { ...field.visibleWhen };
    return result;
  }

  function fieldInput(key, label, field, options = '') {
    return `<label class="fe-field">${label}<input data-fe-key="${key}" value="${html(field[key])}" ${options}></label>`;
  }

  function open({products, initialId, getFields, saveFields, resetFields, dialog, show}) {
    if (!products.length) return;
    let productId = products.some(p => p.id === initialId) ? initialId : products[0].id;
    let fields, selected, baseline;
    let busy = false;
    let statusMessage = '';
    let statusIsError = false;
    const events = new AbortController();
    const listen = (el, type, fn, capture = false) => el.addEventListener(type, fn, { signal: events.signal, capture });

    function load() {
      fields = clone(getFields(productId));
      selected = fields[0]?.id ?? null;
      baseline = JSON.stringify(fields);
    }
    load();
    show(`<div class="fe-editor"><h2 id="dialog-title">订单字段配置</h2>
      <label class="fe-product">配置商品<select data-fe-product>${products.map(p => option(p.id,p.name,productId)).join('')}</select></label>
      <div class="fe-work">
        <section class="fe-rail" aria-label="订单字段">
          <div class="fe-rail-top"><h3>字段顺序</h3><button type="button" data-fe-action="add">＋ 添加字段</button></div>
          <div class="fe-list"></div>
        </section>
        <section class="fe-props" aria-label="字段属性"></section>
      </div>
      <p class="fe-status" role="status" aria-live="polite"></p>
      <div class="fe-footer"><button type="button" class="fe-reset" data-fe-action="reset">恢复此商品默认配置</button>
        <button type="button" class="fe-cancel" data-fe-action="cancel">关闭</button>
        <button type="button" class="fe-save" data-fe-action="save">保存配置</button></div>
    </div>`);
    dialog.classList.add('is-field-editor');
    const editor = dialog.querySelector('.fe-editor');
    const list = editor.querySelector('.fe-list');
    const props = editor.querySelector('.fe-props');
    const status = editor.querySelector('.fe-status');
    const productSelect = editor.querySelector('[data-fe-product]');
    const saveButton = editor.querySelector('[data-fe-action="save"]');
    const current = () => fields.find(field => field.id === selected);
    const isDirty = () => JSON.stringify(fields) !== baseline;

    function message(text = '', error = false) {
      statusMessage = text;
      statusIsError = error;
      paintStatus();
    }
    function paintStatus() {
      const dirty = isDirty();
      status.textContent = statusMessage || (dirty ? '有尚未保存的修改。' : '');
      status.classList.toggle('fe-error', statusIsError);
      saveButton.disabled = !dirty;
    }
    function paintList() {
      list.innerHTML = fields.map((field,i) =>
        `<button type="button" class="fe-row" data-fe-field="${html(field.id)}" aria-pressed="${field.id === selected}">
          <small class="fe-index">${i + 1}</small><span class="fe-row-title">${html(field.label || '未命名字段')}</span>
          <span class="fe-row-kind">${types[field.type] || ''}${field.required ? ' · 必填' : ''}</span>
        </button>`).join('');
      if (!fields.length) list.textContent = '尚未添加字段';
    }
    function paintProps() {
      const field = current();
      if (!field) {
        props.innerHTML = '<p class="fe-empty">点击「添加字段」，设置买家下单时需要填写的资料。</p>';
        return;
      }
      const index = fields.indexOf(field);
      const prior = fields.slice(0,index).filter(f => conditionTypes.includes(f.type) && choices(f).length);
      const dependency = fields.find(f => f.id === field.visibleWhen?.fieldId);
      let settings = '';
      if (textTypes.includes(field.type)) {
        settings = fieldInput('placeholder','输入占位文字',field) + fieldInput('maxLength','最多字符（可留空）',field,'type="number" min="1" step="1"');
      } else if (choiceTypes.includes(field.type)) {
        settings = `<label class="fe-field fe-wide">选项（每行一个）<textarea data-fe-key="options" rows="3">${html((field.options || []).join('\n'))}</textarea></label>`;
      } else if (field.type === 'number') {
        settings = fieldInput('min','最小值（可留空）',field,'type="number" step="any"') +
          fieldInput('max','最大值（可留空）',field,'type="number" step="any"');
      } else if (field.type === 'file') {
        settings = `<fieldset class="fe-types fe-wide"><legend>允许的附件格式</legend>
          ${Object.entries(formats).map(([value,label]) => `<label><input type="checkbox" data-fe-format="${value}" ${field.accept?.includes(value) ? 'checked' : ''}>${label}</label>`).join('')}</fieldset>
          ${fieldInput('maxFileKB','单文件上限（KiB）',field,'type="number" min="1" step="1"')}`;
      }
      let condition = '';
      if (prior.length || field.visibleWhen) {
        const values = dependency ? choices(dependency) : [];
        const expected = field.visibleWhen?.equals;
        const missing = expected && !values.includes(expected) ? option(expected,expected+'（已从选项中移除）',expected) : '';
        condition = `<div class="fe-condition fe-wide"><label class="fe-field">显示条件<select data-fe-condition="fieldId">
          ${option('', '始终显示', field.visibleWhen?.fieldId || '')}
          ${prior.map(f => option(f.id,'取决于：'+(f.label || '未命名字段'), field.visibleWhen?.fieldId)).join('')}</select></label>
          ${field.visibleWhen ? `<label class="fe-field">所选值等于<select data-fe-condition="equals">${missing}${values.map(v=>option(v,v,expected)).join('')}</select></label>` : ''}</div>`;
      }
      props.innerHTML = `<div class="fe-detail-top"><h3>字段设置</h3><div class="fe-tools">
        <button type="button" data-fe-action="up"${index === 0 ? ' disabled' : ''}>上移</button>
        <button type="button" data-fe-action="down"${index === fields.length-1 ? ' disabled' : ''}>下移</button>
        <button type="button" data-fe-action="remove">删除</button></div></div>
        <div class="fe-settings">
          ${fieldInput('label','字段名称',field)}
          <label class="fe-field">字段类型<select data-fe-key="type">${Object.entries(types).map(([value,label])=>option(value,label,field.type)).join('')}</select></label>
          <label class="fe-check fe-wide"><input type="checkbox" data-fe-key="required"${field.required ? ' checked' : ''}>买家必须填写</label>
          ${settings}
          <label class="fe-field fe-wide">填写说明（可留空）<textarea data-fe-key="hint" rows="2">${html(field.hint)}</textarea></label>
          ${condition}
        </div>`;
    }
    function paint() { paintList(); paintProps(); paintStatus(); }
    function mayDiscard() {
      return !busy && (!isDirty() || window.confirm('此商品的字段配置尚未保存。确定放弃修改吗？'));
    }
    function guardNumber() {
      const invalid = props.querySelector('input[type="number"]:invalid');
      if (invalid) {
        invalid.reportValidity();
        message('请检查字段设置中的数值。', true);
      }
      return !invalid;
    }
    function dependencyOf(id) { return fields.find(f => f.visibleWhen?.fieldId === id); }

    listen(productSelect,'change',() => {
      if (!mayDiscard()) { productSelect.value = productId; return; }
      productId = productSelect.value;
      load();
      message();
      paint();
    });
    listen(props,'input',event => {
      const control = event.target;
      const key = control.dataset.feKey;
      if (!key || key === 'type' || key === 'required') return;
      current()[key] = key === 'options' ? control.value.split(/\r?\n/) : control.value;
      if (key === 'label') paintList();
      message();
    });
    listen(props,'change',event => {
      const control = event.target;
      const field = current();
      if (!field) return;
      if (control.dataset.feKey === 'type') {
        const next = control.value;
        const dependent = dependencyOf(field.id);
        if (!conditionTypes.includes(next) && dependent) {
          control.value = field.type;
          message('请先修改「'+dependent.label+'」的显示条件，再切换本字段类型。',true);
          return;
        }
        field.type = next;
        if (choiceTypes.includes(next) && !field.options) field.options = ['选项一','选项二'];
        if (next === 'file' && !field.accept) field.accept = ['image/png','image/jpeg'];
        if (next === 'file' && field.maxFileKB === undefined) field.maxFileKB = 1024;
      } else if (control.dataset.feKey === 'required') {
        field.required = control.checked;
        paintList(); message(); return;
      } else if (control.dataset.feFormat) {
        field.accept = [...props.querySelectorAll('[data-fe-format]:checked')].map(input=>input.dataset.feFormat);
        message(); return;
      } else if (control.dataset.feCondition === 'fieldId') {
        const source = fields.find(f=>f.id === control.value);
        if (source) field.visibleWhen = { fieldId: source.id, equals: choices(source)[0] };
        else delete field.visibleWhen;
      } else if (control.dataset.feCondition === 'equals') {
        field.visibleWhen.equals = control.value;
        message(); return;
      } else return;
      message();
      paint();
      if (control.dataset.feKey) props.querySelector('[data-fe-key="type"]').focus();
      else props.querySelector('[data-fe-condition="fieldId"]')?.focus();
    });
    listen(editor,'click',async event => {
      if (busy) return;
      const button = event.target.closest('button');
      if (!button) return;
      if (button.dataset.feField) {
        if (!guardNumber()) return;
        selected = button.dataset.feField; paint();
        list.querySelector('[aria-pressed="true"]')?.focus();
        return;
      }
      const action = button.dataset.feAction;
      const field = current();
      if (action === 'cancel') {
        if (mayDiscard()) dialog.close();
        return;
      }
      if (action === 'reset') {
        if (!window.confirm('恢复此商品的默认字段配置？此商品已保存的自定义配置和当前草稿都会被替换。')) return;
        busy=editor.inert=true;
        try { await resetFields(productId); load(); message('已恢复此商品的默认配置。'); paint(); }
        catch (error) { message(error.message,true); }
        finally { busy=editor.inert=false; }
        return;
      }
      if (action === 'save') {
        if (!guardNumber()) return;
        busy=editor.inert=true;
        try {
          await saveFields(productId,fields.map(schema));
          const former = selected;
          load();
          if (fields.some(f=>f.id===former)) selected = former;
          message('已保存此商品的订单字段配置。');
          paint();
        } catch (error) { message(error.message || '未能保存配置。',true); }
        finally { busy=editor.inert=false; }
        return;
      }
      if (action === 'add') {
        if (!guardNumber()) return;
        const bytes = crypto.getRandomValues(new Uint32Array(2));
        selected = 'f_' + Array.from(bytes,n=>n.toString(16).padStart(8,'0')).join('');
        fields.push({id:selected, label:'新字段', type:'text', required:false});
      } else if (action === 'remove' && field) {
        const dependent = dependencyOf(field.id);
        if (dependent) { message('请先取消「'+dependent.label+'」对本字段的显示条件。',true); return; }
        const index = fields.indexOf(field);
        fields.splice(index,1); selected = (fields[index] || fields[index - 1])?.id ?? null;
      } else if ((action === 'up' || action === 'down') && field) {
        if (!guardNumber()) return;
        const from = fields.indexOf(field);
        const to = from + (action === 'up' ? -1 : 1);
        if (to < 0 || to >= fields.length) return;
        const neighbor = fields[to];
        if (field.visibleWhen?.fieldId === neighbor.id || neighbor.visibleWhen?.fieldId === field.id) {
          message('条件字段必须排在它所依赖的字段后面。请先调整显示条件。',true);
          return;
        }
        [fields[from],fields[to]] = [fields[to],fields[from]];
      } else return;
      message(); paint();
      if (action === 'add') props.querySelector('[data-fe-key="label"]').select();
      else list.querySelector('[aria-pressed="true"]')?.focus();
    });
    listen(dialog,'cancel',event => { if (!mayDiscard()) event.preventDefault(); });
    listen(dialog,'click',event => {
      const rect = dialog.getBoundingClientRect();
      const backdrop = event.target === dialog &&
        (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom);
      if ((backdrop || event.target.closest('.close-button')) && !mayDiscard()) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },true);
    listen(dialog,'close',() => {
      events.abort();
      dialog.classList.remove('is-field-editor');
    });
    paint();
  }
  window.FoldFieldEditor = { open };
})();
