'use strict';

(function expose(factory) {
  if (typeof module==='object' && module.exports) {
    module.exports=factory(require('./vendor/markdown-it.min.js'));
  } else {
    window.FoldNoticeMarkdown=factory(window.markdownit);
  }
})(function purchaseNoticeMarkdown(markdownIt) {
  const markdown=markdownIt({html:false,breaks:true,linkify:false});
  markdown.validateLink=value=>{
    if (!/^https?:\/\//i.test(value)) return false;
    try {return Boolean(new URL(value).hostname);}
    catch {return false;}
  };
  markdown.renderer.rules.link_open=(tokens,index,options,env,renderer)=>{
    const token=tokens[index];
    token.attrSet('target','_blank');
    token.attrSet('rel','noopener noreferrer');
    return renderer.renderToken(tokens,index,options);
  };
  // Notices can convey image descriptions without loading third-party resources.
  markdown.renderer.rules.image=(tokens,index,options,env,renderer)=>
    markdown.utils.escapeHtml(renderer.renderInlineAsText(tokens[index].children,options,env));
  return text=>markdown.render(text);
});
