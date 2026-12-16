'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const render=require('../online/notice-markdown');

test('purchase notices render Markdown and retain plain text line breaks',()=>{
  const html=render([
    '## 使用说明',
    '第一行',
    '第二行',
    '',
    '1. **核对商品**',
    '2. 阅读 *交付说明*',
    '',
    '> 请保留订单号。',
    '',
    '| 规格 | 期限 |',
    '| --- | --- |',
    '| 标准版 | 30 天 |',
    '',
    '```text',
    'SAMPLE-CODE',
    '```'
  ].join('\n'));
  assert.match(html,/<h2>使用说明<\/h2>/);
  assert.match(html,/<p>第一行<br>\n第二行<\/p>/);
  assert.match(html,/<ol>\n<li><strong>核对商品<\/strong><\/li>/);
  assert.match(html,/<em>交付说明<\/em>/);
  assert.match(html,/<blockquote>\n<p>请保留订单号。<\/p>/);
  assert.match(html,/<table>/);
  assert.match(html,/<pre><code class="language-text">SAMPLE-CODE\n<\/code><\/pre>/);
});

test('purchase notices escape embedded HTML and only make HTTP and HTTPS links clickable',()=>{
  const html=render([
    '<strong>原样显示</strong>',
    '[帮助](https://example.com/help)',
    '[说明](http://example.com/docs)',
    '[非法协议](javascript&#58;example)',
    '[相对地址](/account)',
    '![图片替代文字](https://example.com/picture.png)'
  ].join('\n'));
  assert.match(html,/&lt;strong&gt;原样显示&lt;\/strong&gt;/);
  assert.match(html,/<a href="https:\/\/example\.com\/help" target="_blank" rel="noopener noreferrer">帮助<\/a>/);
  assert.match(html,/<a href="http:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">说明<\/a>/);
  assert.match(html,/\[非法协议\]/);
  assert.match(html,/\[相对地址\]/);
  assert.match(html,/图片替代文字/);
  assert.doesNotMatch(html,/<strong>|<img|href="javascript:|href="\/account|picture\.png/);
});
