// Merchant delivery tables accept CSV or columns pasted directly from a spreadsheet.
(typeof module === "object" && module.exports ? module.exports : window).FoldDeliveryFormat = (() => {
  function parseTable(raw) {
    const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    let quoted = false;
    let separator = ",";
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '"') quoted = !quoted;
      else if (!quoted && text[i] === "\n") break;
      else if (!quoted && text[i] === "\t") { separator = "\t"; break; }
    }
    const table = [];
    let row = [], cell = "", closed = false;
    quoted = false;
    function endCell() { row.push(closed ? cell : cell.trim()); cell = ""; closed = false; }
    function endRow() { endCell(); if (row.some(Boolean)) table.push(row); row = []; }
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch !== '"') cell += ch;
        else if (text[i+1] === '"') { cell += '"'; i++; }
        else { quoted = false; closed = true; }
      } else if (ch === separator) endCell();
      else if (ch === "\n") endRow();
      else if (closed && !ch.trim()) continue;
      else if (closed) throw new Error("引号结束后应接分隔符或换行。");
      else if (ch === '"' && !cell) quoted = true;
      else cell += ch;
    }
    if (quoted) throw new Error("表格中有一处双引号尚未闭合。");
    endRow();
    return {columns:(table.shift() || []).map(name=>name.trim()), rows:table};
  }

  function tableText(columns, rows) {
    return [columns,...rows].map(row => row.map(value =>
      /[",\t\n]|^\s|\s$/.test(value) ? '"'+value.replace(/"/g,'""')+'"' : value
    ).join(",")).join("\n");
  }

  function validate(spec) {
    if (!spec.title.trim()) throw new Error("请填写交付标题。");
    if (!["shared","stock"].includes(spec.mode)) throw new Error("请选择发货方式。");
    if (!spec.columns.length || spec.columns.some(c => !c.trim())) throw new Error("首行必须填写每一列的名称。");
    if (new Set(spec.columns).size !== spec.columns.length) throw new Error("同一份货物的列名不能重复。");
    if (spec.mode === "shared" && spec.rows.length !== 1) throw new Error("通用内容需要一行货物数据；多行不同货物请选择批量库存。");
    const seen = new Set();
    spec.rows.forEach((row,i) => {
      if (row.length !== spec.columns.length || !row.some(v => v.trim())) throw new Error("第 "+(i+1)+" 份货物与首行列数不符，或内容为空。");
      const key = JSON.stringify(row);
      if (spec.mode === "stock" && seen.has(key)) throw new Error("第 "+(i+1)+" 份货物与前面的记录完全相同。");
      seen.add(key);
    });
  }

  function stockValue(value) {
    return typeof value === "string" ? value.trim().normalize("NFC") : "";
  }
  function suggestedStockColumn(columns) {
    if (columns.length === 1) return columns[0];
    const known = /^(卡密|密钥|兑换码|激活码|授权编号|授权码|序列号|货物编号|商品编号|卡号|兑换链接|redeemcode|activationcode|licensekey|code|serial|serialnumber)$/i;
    const matches = columns.filter(name => known.test(name.normalize("NFKC").replace(/[\s_-]/g,"")));
    return matches.length === 1 ? matches[0] : null;
  }
  function stockValues(columns, rows, keyColumn) {
    const index = columns.indexOf(keyColumn);
    if (index < 0) throw new Error("请选择一列作为货物的唯一标识，例如卡密或序列号。");
    const seen = new Set();
    return rows.map((row,i)=>{
      const value = stockValue(row[index]);
      if (!value) throw new Error("第 "+(i+1)+" 份的唯一标识为空。");
      if (seen.has(value)) throw new Error("第 "+(i+1)+" 份的唯一标识在本批中重复。");
      seen.add(value);
      return value;
    });
  }

  function defaults(product, variant) {
    return {
      title:product.name+"交付清单", note:"请保存以下**授权资料**。可从「我的订单」重新查看。",
      mode:"shared", columns:["素材名称","授权规格","文件格式","授权码"],
      rows:[[product.name,product.variants[variant].name,product.format,"{{授权码}}"]]
    };
  }
  function formattedRows(snapshot, quantity) {
    if (snapshot.mode === "stock") return snapshot.rows;
    return Array.from({length:quantity},(_,i) => {
      const code = "FOLD-"+crypto.randomUUID().toUpperCase();
      return snapshot.rows[0].map(value => value.replace(/\{\{(授权码|序号)\}\}/g,(_,key) => key === "序号" ? String(i+1) : code));
    });
  }
  return {parseTable,tableText,validate,stockValue,suggestedStockColumn,stockValues,defaults,formattedRows};
})();
