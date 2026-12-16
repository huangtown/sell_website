'use strict';

// Keep the original fixture IDs and prices for sandbox callers and stored orders.
const demoProducts=[
  {
    id:'coast',name:'代码审查工具授权',en:'Code Review Toolkit',category:'开发工具',format:'激活码',
    subtitle:'为个人或团队提供代码审查工具的示例授权。',
    variants:[['个人版',2900],['团队版',6900]],
    fields:[
      {id:'email',type:'email',label:'联系邮箱',required:true,placeholder:'demo@example.com'},
      {id:'purpose',type:'textarea',label:'使用场景',maxLength:500,placeholder:'例如团队代码审查'},
      {id:'sample',type:'file',label:'配置截图',accept:['image/png','image/jpeg'],maxFileKB:1024}
    ]
  },
  {
    id:'grid',name:'持续集成构建额度',en:'Build Credits',category:'API 额度',format:'额度兑换码',
    subtitle:'用于测试模拟项目的自动化构建计费。',
    variants:[['500 次构建',4900],['2,000 次构建',11900]],
    content:['每笔订单收取一次配置费和开通费。购买多份时，两项费用均只计一次。'],
    fields:[
      {id:'project',type:'select',label:'项目类型',required:true,options:['个人项目','团队项目','其他']},
      {id:'projectNote',type:'text',label:'其他项目名称',required:true,maxLength:80,visibleWhen:{fieldId:'project',equals:'其他'}},
      {id:'email',type:'email',label:'联系邮箱',required:true,placeholder:'demo@example.com'},
      {id:'brief',type:'file',label:'配置资料',accept:['image/png','image/jpeg','application/pdf'],maxFileKB:1024}
    ],
    fees:[{name:'配置费',cents:150},{name:'开通费',cents:100}]
  },
  {
    id:'paper',name:'云端开发环境兑换券',en:'Cloud Workspace Pass',category:'服务兑换',format:'兑换码',
    subtitle:'兑换指定时长的模拟云端开发环境。',
    variants:[['7 天',3900],['30 天',8900]],
    fields:[
      {id:'runtime',type:'multi',label:'所需运行环境',options:['Node.js','Python','Go']},
      {id:'usage',type:'textarea',label:'使用场景',maxLength:500}
    ]
  },
  {
    id:'glyph',name:'日志分析工具授权',en:'Log Analysis Toolkit',category:'开发工具',format:'激活码',
    subtitle:'在模拟环境中测试日志筛选与告警配置。',
    variants:[['个人版',5900],['团队版',13900]],
    fields:[
      {id:'sample',type:'file',label:'环境截图',required:true,accept:['image/png','image/jpeg'],maxFileKB:1024},
      {id:'usage',type:'text',label:'使用场景',maxLength:100}
    ]
  },
  {
    id:'sun',name:'文本处理 API 额度',en:'Text API Credits',category:'API 额度',format:'额度兑换码',
    subtitle:'用于模拟摘要、分类与文本提取接口调用。',
    variants:[['1,000 次调用',2500],['5,000 次调用',5900]]
  },
  {
    id:'dot',name:'接口监控服务兑换券',en:'API Monitoring Pass',category:'服务兑换',format:'兑换码',
    subtitle:'在指定时长内体验模拟接口的可用性监控。',
    variants:[['7 天',3500],['30 天',7900]],
    fields:[
      {id:'interval',type:'radio',label:'检测间隔',options:['1 分钟','5 分钟','15 分钟']},
      {id:'deliveryDay',type:'date',label:'计划启用日期'}
    ]
  }
].map(({variants,content=[],fields=[],fees=[],...product})=>({
  ...product,title:product.name,
  content:[...content,'仅供演示，交付的示例码无法用于真实服务。'],
  tags:['演示商品'],fees,fields,defaultFields:fields,
  variants:variants.map(([name,priceCents],index)=>({id:'demo-'+index,name,priceCents}))
}));

module.exports={demoProducts};
