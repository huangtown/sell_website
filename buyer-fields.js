(() => {
  'use strict';

  const types = new Set(['text', 'textarea', 'email', 'tel', 'number', 'select', 'radio', 'multi', 'date', 'file']);
  const formatNames = new Map([['image/png', 'PNG'], ['image/jpeg', 'JPEG'], ['application/pdf', 'PDF']]);
  let nextMount = 0;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function fileRules(field) {
    const accept = Array.isArray(field.accept) ? field.accept : ['image/png', 'image/jpeg'];
    const maxKB = Number(field.maxFileKB);
    return {
      accept: [...new Set(accept.filter(type => formatNames.has(type)))],
      maxKB: Number.isFinite(maxKB) && maxKB > 0 ? maxKB : 1024
    };
  }

  function formatList(rules) {
    return rules.accept.map(type => formatNames.get(type)).join('、');
  }

  function fileProblem(file, rules) {
    if (!file) return '';
    if (!file.size) return '文件为空，请重新选择。';
    if (file.size > rules.maxKB * 1024) return `文件不能超过 ${rules.maxKB} KiB，请重新选择。`;
    if (file.type && !rules.accept.includes(file.type)) return `请选择 ${formatList(rules)} 文件。`;
    return '';
  }

  function contentType(bytes) {
    if (bytes.length > 24 && [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b)) return 'image/png';
    if (bytes.length > 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
    const decoder = new TextDecoder('ascii');
    if (/^%PDF-(?:1\.\d|2\.0)/.test(decoder.decode(bytes.subarray(0, 9))) &&
        /%%EOF[\x00\x09\x0a\x0c\x0d\x20]*$/.test(decoder.decode(bytes.subarray(-1024)))) return 'application/pdf';
    return '';
  }

  function asDataURL(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reader.onabort = () => reject(new Error('无法读取文件，请重新选择。'));
      reader.readAsDataURL(blob);
    });
  }

  async function readFile(file, rules) {
    let bytes;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
    } catch {
      throw new Error('无法读取文件，请重新选择。');
    }
    const type = contentType(bytes);
    if (!type || !rules.accept.includes(type) || (file.type && file.type !== type)) {
      throw new Error(`文件内容与允许的格式不符，请选择有效的 ${formatList(rules)} 文件。`);
    }
    const blob = new Blob([bytes], {type});
    const data = await asDataURL(blob);
    if (type.startsWith('image/')) {
      try {
        const image = new Image();
        image.src = data;
        await image.decode();
      } catch {
        throw new Error('图片无法解码，请重新选择完整的 PNG 或 JPEG 文件。');
      }
    }
    return {name: file.name, size: file.size, type, data};
  }

  function buildField(field, domId) {
    const group = field.type === 'radio' || field.type === 'multi';
    const box = element(group ? 'fieldset' : 'div', 'bf-field');
    box.dataset.fieldId = String(field.id);
    box.dataset.fieldType = field.type;
    const heading = element(group ? 'legend' : 'label', 'bf-label', field.label);
    if (!group) heading.htmlFor = domId;
    heading.append(element('span', 'bf-status', field.required ? '必填' : '选填'));
    box.append(heading);

    const options = [...new Set((Array.isArray(field.options) ? field.options : []).map(String))];
    const controls = [];
    const rules = field.type === 'file' ? fileRules(field) : null;
    if (group) {
      const choices = element('div', 'bf-choices');
      for (const option of options) {
        const choice = element('label', 'bf-choice');
        const input = element('input');
        input.type = field.type === 'radio' ? 'radio' : 'checkbox';
        input.name = domId;
        input.value = option;
        input.required = Boolean(field.required && field.type === 'radio');
        choice.append(input, element('span', '', option));
        choices.append(choice);
        controls.push(input);
      }
      box.append(choices);
    } else {
      const tag = ['textarea', 'select'].includes(field.type) ? field.type : 'input';
      const input = element(tag, 'bf-input');
      input.id = domId;
      input.name = domId;
      input.required = Boolean(field.required);
      if (tag === 'input') input.type = field.type;
      if (field.type === 'select') {
        input.add(new Option(field.placeholder || '请选择', ''));
        options.forEach(option => input.add(new Option(option, option)));
      } else {
        if (field.placeholder) input.placeholder = String(field.placeholder);
        if (['text', 'textarea', 'email', 'tel'].includes(field.type) && field.maxLength != null && Number.isInteger(+field.maxLength) && +field.maxLength >= 0) {
          input.maxLength = +field.maxLength;
        }
        if (field.type === 'textarea') input.rows = 2;
        if (field.type === 'number' || field.type === 'date') {
          if (field.min != null) input.min = String(field.min);
          if (field.max != null) input.max = String(field.max);
          if (field.type === 'number') input.step = 'any';
        }
        if (rules) input.accept = rules.accept.join(',');
      }
      controls.push(input);
      box.append(input);
    }

    const guidance = [];
    if (field.hint) guidance.push(String(field.hint));
    if (rules) guidance.push(`支持 ${formatList(rules)}，最大 ${rules.maxKB} KiB。`);
    if (guidance.length) {
      const hint = element('div', 'bf-hint', guidance.join(' '));
      hint.id = domId + '-hint';
      controls.forEach(input => input.setAttribute('aria-describedby', hint.id));
      box.append(hint);
    }
    return {field, controls, box, rules, rejectedFile: null, rejection: ''};
  }

  function currentValue(entry) {
    const {field, controls} = entry;
    switch (field.type) {
      case 'multi': return controls.filter(input => input.checked).map(input => input.value);
      case 'radio': return controls.find(input => input.checked)?.value || '';
      case 'file': return controls[0].files[0] || null;
      default: return controls[0].value.trim();
    }
  }

  function matchesCondition(value, expected) {
    if (Array.isArray(value)) return value.includes(String(expected));
    return typeof value === 'string' && value === String(expected);
  }

  function mount(host, fields) {
    const prefix = 'fold-buyer-' + (++nextMount) + '-';
    const container = element('div', 'bf-fields');
    const entries = [];
    const byId = new Map();
    for (const field of fields || []) {
      if (!field || !types.has(field.type) || byId.has(String(field.id))) continue;
      const entry = buildField(field, prefix + entries.length);
      entries.push(entry);
      byId.set(String(field.id), entry);
      container.append(entry.box);
    }
    host.replaceChildren(container);

    function refresh() {
      const active = new Map();
      function isActive(entry, ancestors) {
        if (!entry || ancestors.has(entry)) return false;
        if (active.has(entry)) return active.get(entry);
        const condition = entry.field.visibleWhen;
        let visible = true;
        if (condition) {
          ancestors.add(entry);
          const parent = byId.get(String(condition.fieldId));
          visible = isActive(parent, ancestors) && matchesCondition(currentValue(parent), condition.equals);
          ancestors.delete(entry);
        }
        active.set(entry, visible);
        return visible;
      }
      for (const entry of entries) {
        const {field, box, controls} = entry;
        const visible = isActive(entry, new Set());
        box.hidden = !visible;
        controls.forEach(input => { input.disabled = !visible; });
        const first = controls[0];
        if (!first) continue;
        let error = '';
        if (visible) {
          const value = currentValue(entry);
          if (field.type === 'file') {
            error = fileProblem(value, entry.rules) || (value && value === entry.rejectedFile ? entry.rejection : '');
          } else if (field.required && field.type === 'multi' && !value.length) {
            error = '请至少选择一项。';
          } else if (field.required && first.value && typeof value === 'string' && !value && !['radio','select'].includes(field.type)) {
            error = '请填写此项。';
          } else if (first.maxLength >= 0 && typeof value === 'string' && value.length > first.maxLength) {
            error = `此项最多可填写 ${first.maxLength} 个字符。`;
          }
        }
        first.setCustomValidity(error);
      }
    }
    container.addEventListener('input', refresh);
    container.addEventListener('change', refresh);
    refresh();

    async function collect() {
      refresh();
      const values = [];
      for (const entry of entries) {
        if (entry.box.hidden) continue;
        const {id, label, type, required} = entry.field;
        const invalid = entry.controls.find(input => !input.checkValidity());
        if (invalid) {
          invalid.reportValidity();
          throw new Error(`${label}：${invalid.validationMessage}`);
        }
        const value = currentValue(entry);
        if (!value || (Array.isArray(value) && !value.length)) {
          if (required) throw new Error(`请填写“${label}”。`);
          continue;
        }
        values.push({entry, snapshot: {id, label, type, value}});
      }
      for (const {entry, snapshot} of values) {
        if (snapshot.type !== 'file') continue;
        const file = snapshot.value;
        try {
          snapshot.value = await readFile(file, entry.rules);
        } catch (error) {
          entry.rejectedFile = file;
          entry.rejection = error.message;
          refresh();
          entry.controls[0].reportValidity();
          throw new Error(`${snapshot.label}：${error.message}`);
        }
      }
      return values.map(item => item.snapshot);
    }
    return {collect};
  }

  window.FoldBuyerFields = {mount};
})();
