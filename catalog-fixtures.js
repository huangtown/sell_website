/* Demonstration merchandise for the offline prototype and optional test seeding. */
(typeof module === "object" && module.exports ? module.exports : window).FoldCatalog = [
  ["coast", "海岸配色手册", "Coastal Palette", "色彩", "从海雾到潮线，24 组配色与对应色值。", "PDF / ASE", "#3765aa", 29, 69],
  ["grid", "网格排版模板", "Grid Systems", "模板", "12 套可编辑网格，适用于画册与长文排版。", "INDD / IDML", "#e95636", 49, 119],
  ["paper", "纸张纹理合集", "Paper Grain", "纹理", "18 张高分辨率纸纹，含细纹、纤维与粗面纸。", "PNG / JPG", "#b99e81", 39, 89],
  ["glyph", "字形海报模板", "Type Studies", "模板", "8 套可编辑海报版式，保留文字与色块分层。", "AI / PDF", "#947ab6", 59, 139],
  ["sun", "日光渐变色库", "Solar Gradients", "色彩", "32 组日光渐变，含可编辑色标与预览图。", "GRD / PNG", "#ea9549", 25, 59],
  ["dot", "印刷网点素材", "Halftone Screens", "纹理", "16 款可平铺网点，适用于屏幕和纸面设计。", "PNG / TIFF", "#75987a", 35, 79]
].map(([id,name,en,category,subtitle,format,color,price,commercial],i)=>({
  id,name,en,category,subtitle,format,color,price,code:"FL–"+String(i+1).padStart(3,"0"),
  variants:[{name:"个人使用",price},{name:"商业使用",price:commercial}]
}));
