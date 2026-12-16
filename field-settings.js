/* Each demo product has its own stored form definition. */
(typeof module === "object" && module.exports ? module.exports : window).FoldFieldSettings = (() => {
  const types = new Set(["text","textarea","email","tel","number","select","radio","multi","date","file"]);
  const fileTypes = new Set(["image/png","image/jpeg","application/pdf"]);
  const key = id => "fold-shop-demo.form.v1." + id;
  function validate(fields) {
    if (!Array.isArray(fields)) throw new Error("配置必须是一组字段。");
    const previous = new Map();
    for (const f of fields) {
      if (!f || !types.has(f.type)) throw new Error("请选择有效的字段类型。");
      if (typeof f.label !== "string" || !f.label.trim()) throw new Error("请为每个字段填写名称。");
      if (typeof f.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(f.id) || previous.has(f.id)) {
        throw new Error("字段标识需唯一，请重新添加该字段。");
      }
      function invalid(reason) { throw new Error("「"+f.label+"」"+reason); }
      if (["select","radio","multi"].includes(f.type)) {
        if (!Array.isArray(f.options) || !f.options.length ||
            f.options.some(o => typeof o !== "string" || !o.trim())) invalid("至少需要一个有效选项。");
        if (new Set(f.options).size !== f.options.length) invalid("包含重复选项。");
      }
      if (f.type === "number") {
        if ([f.min,f.max].some(v=>v !== undefined && !Number.isFinite(v))) invalid("的数值边界无效。");
        if (f.min !== undefined && f.max !== undefined && f.min > f.max) invalid("的最小值大于最大值。");
      }
      if (f.maxLength !== undefined && (!Number.isSafeInteger(f.maxLength) || f.maxLength < 1)) invalid("的字数上限须为正整数。");
      if (f.type === "file") {
        if (!Array.isArray(f.accept) || !f.accept.length || f.accept.some(t=>!fileTypes.has(t))) invalid("需要选择允许的附件格式。");
        if (f.maxFileKB !== undefined && (!Number.isSafeInteger(f.maxFileKB) || f.maxFileKB < 1)) invalid("的附件大小上限须为正整数。");
      }
      if (f.visibleWhen) {
        const source = previous.get(f.visibleWhen.fieldId);
        if (!source || !["select","radio"].includes(source.type) || !source.options.includes(f.visibleWhen.equals)) {
          invalid("的显示条件必须引用前面的单选或下拉字段，以及其中的有效选项。");
        }
      }
      previous.set(f.id,f);
    }
    return fields;
  }
  function getFields(id) {
    try {
      const stored = localStorage.getItem(key(id));
      if (stored !== null) return validate(JSON.parse(stored));
    } catch {}
    return structuredClone(window.FoldListings[id]?.fields ?? []);
  }
  function saveFields(id,fields) {
    validate(fields);
    try { localStorage.setItem(key(id),JSON.stringify(fields)); }
    catch { throw new Error("当前浏览器无法保存配置，请检查本地存储后重试。"); }
  }
  function resetFields(id) {
    try { localStorage.removeItem(key(id)); }
    catch { throw new Error("当前浏览器无法恢复默认配置。"); }
  }
  return {validate,getFields,saveFields,resetFields};
})();
