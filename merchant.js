// Merchant-authored listing copy and order terms for the offline storefront.
(typeof module === "object" && module.exports ? module.exports : window).FoldListings = {
  coast: {
    title: "海岸配色手册 · 24 组海岸配色",
    content: ["手册按海雾、浅滩与潮线编排，包含 24 组色板。每组附带颜色数值和搭配示例。", "交付包含 PDF 手册与 ASE 色板。请按项目用途选择个人或商业授权，提货完成后可逐份查看交付资料。"],
    tags: ["自动发货", "1 件起购", "含色板"], fees: [],
    fields: [
      {id:"email",type:"email",label:"接收邮箱",required:true,placeholder:"demo@example.com"},
      {id:"purpose",type:"textarea",label:"配色用途",maxLength:500,placeholder:"例如海报背景或品牌色卡"},
      {id:"sample",type:"file",label:"配色参考图",accept:["image/png","image/jpeg"],maxFileKB:1024}
    ]
  },
  grid: {
    title: "网格排版模板 · 12 套可编辑画册版式",
    content: ["模板包包含 12 套网格、段落样式和示范页面，适用于长文、产品手册和画册。交付格式为 INDD 和 IDML。", "每份授权单独发放。每笔订单另收一次文件整理费和打包费，购买多份时两项费用均只计一次。"],
    tags: ["自动发货", "1 件起购", "可编辑源文件"],
    fields: [
      {id:"project",type:"select",label:"项目类型",required:true,options:["画册","产品手册","其他"]},
      {id:"projectNote",type:"text",label:"其他项目名称",required:true,maxLength:80,visibleWhen:{fieldId:"project",equals:"其他"}},
      {id:"email",type:"email",label:"接收邮箱",required:true,placeholder:"demo@example.com"},
      {id:"brief",type:"file",label:"版式参考资料",accept:["image/png","image/jpeg","application/pdf"],maxFileKB:1024}
    ],
    fees: [{name:"文件整理费",cents:150},{name:"打包费",cents:100}]
  },
  paper: {
    title: "纸张纹理合集 · 18 张高分辨率底纹",
    content: ["包含细纹、粗面与纤维纸三组图像，可用作背景或叠加纹理。素材以 PNG 和 JPG 两种格式交付。"],
    tags: ["自动发货", "1 件起购", "高清纹理"], fees: [],
    fields: [
      {id:"textures",type:"multi",label:"偏好的纹理",options:["细纹","粗面","纤维纸"]},
      {id:"usage",type:"textarea",label:"使用场景",maxLength:500}
    ]
  },
  glyph: {
    title: "字形海报模板 · 8 套分层源文件",
    content: ["海报模板保留文字、网格与色块分层，交付 AI 源文件及 PDF 预览。"],
    tags: ["自动发货", "1 件起购", "分层源文件"], fees: [],
    fields: [
      {id:"sample",type:"file",label:"海报参考图",required:true,accept:["image/png","image/jpeg"],maxFileKB:1024,hint:"请提供一张目标版式的参考图。"},
      {id:"usage",type:"text",label:"海报用途",maxLength:100}
    ]
  },
  sun: {
    title: "日光渐变色库 · 32 组渐变预设",
    content: ["从晨光到日落，共 32 组双色和多色渐变。每组附可编辑色标与 PNG 预览图。"],
    tags: ["自动发货", "1 件起购", "渐变预设"], fees: [], fields:[]
  },
  dot: {
    title: "印刷网点素材 · 16 款平铺纹样",
    content: ["包含 16 款不同密度的网点，提供 PNG 与 TIFF 文件。适合海报底纹、包装图形和复古印刷效果。"],
    tags: ["自动发货", "1 件起购", "可平铺"], fees: [],
    fields: [
      {id:"density",type:"radio",label:"偏好网点密度",options:["细密","适中","疏朗"]},
      {id:"deliveryDay",type:"date",label:"项目计划日期"}
    ]
  }
};
