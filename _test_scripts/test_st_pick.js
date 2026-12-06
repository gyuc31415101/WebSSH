/* 验证 Nginx 接管文件选择器：
   1. stNgPickOpen 从已填路径所在目录开始加载，渲染目录/文件列表
   2. 单击文件选中（高亮 + 启用确认按钮），确认后回填接管路径并关闭弹窗
   3. 上级目录导航正确
   运行：node _test_scripts/test_st_pick.js */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

function makeEl(id) {
  const classes = new Set();
  return {
    id, textContent: '', innerHTML: '', value: '', style: {}, disabled: false, dataset: {},
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c),
      toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
      contains: c => classes.has(c)
    },
    addEventListener() {}, appendChild() {},
    querySelector: () => makeEl('q'), querySelectorAll: () => []
  };
}
const els = {};
const el = id => els[id] || (els[id] = makeEl(id));
const modalCalls = [];
let apiGetArgs = null;
const DIRS = {
  '/etc/nginx': {ok: true, path: '/etc/nginx', entries: [
    {name: 'nginx.conf', path: '/etc/nginx/nginx.conf', is_dir: false, size: 2048},
    {name: 'conf.d', path: '/etc/nginx/conf.d', is_dir: true, size: 0}]},
  '/etc': {ok: true, path: '/etc', entries: [
    {name: 'nginx', path: '/etc/nginx', is_dir: true, size: 0}]}
};

const ctx = vm.createContext({
  console, setTimeout, setInterval, clearInterval, Date, Math, Set, JSON, Promise,
  window: {WS_SID: 1}, SID: 1,
  esc: s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
  toast: () => {}, confirm: () => true,
  fetch: () => new Promise(() => {}),
  apiGet: async (path, params) => { apiGetArgs = params; return DIRS[params.path] || {ok: false, msg: '目录不存在'}; },
  apiPost: async () => ({ok: true}),
  fileIcon: e => e.is_dir ? ['mdi-folder-outline', 'text-primary'] : ['mdi-file-cog-outline', 'text-info'],
  fmtSize: n => n + 'B',
  bootstrap: {Modal: {getOrCreateInstance: () => ({
    show() { modalCalls.push('show'); }, hide() { modalCalls.push('hide'); }
  })}},
  history: {replaceState() {}, pushState() {}},
  location: {hash: '#site/overview'},
  document: {
    readyState: 'complete',
    getElementById: el,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    body: makeEl('body')
  }
});

vm.runInContext(fs.readFileSync('d:/Code/WebSSH/static/js/console/site.js', 'utf8'), ctx);

(async () => {
  // 1. 已填路径 → 从所在目录开始
  el('stNgTakePath').value = '/etc/nginx/nginx.conf';
  vm.runInContext('stNgPickOpen()', ctx);
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(apiGetArgs.path, '/etc/nginx', '应从已填路径所在目录开始');
  assert(modalCalls.includes('show'), '应打开文件选择弹窗');
  const html = el('stNgPickList').innerHTML;
  assert(html.includes('nginx.conf') && html.includes('conf.d'), '应渲染文件与目录');
  assert(html.indexOf('conf.d') < html.indexOf('nginx.conf'), '目录应排在文件前');
  assert.strictEqual(el('stNgPickPath').value, '/etc/nginx');
  assert(el('stNgPickOk').disabled, '未选中文件时确认按钮应禁用');

  // 2. 选中文件 → 确认回填
  const tr = {dataset: {path: '/etc/nginx/nginx.conf'}, classList: makeEl('tr').classList};
  vm.runInContext('stNgPickSel', ctx)(tr);
  assert(!el('stNgPickOk').disabled, '选中后确认按钮应启用');
  assert.strictEqual(el('stNgPickSel').textContent, '/etc/nginx/nginx.conf');
  el('stNgTakePath').value = '';
  vm.runInContext('stNgPickConfirm()', ctx);
  assert.strictEqual(el('stNgTakePath').value, '/etc/nginx/nginx.conf', '确认后应回填接管路径');
  assert(modalCalls.includes('hide'), '确认后应关闭选择弹窗');

  // 3. 上级目录
  vm.runInContext('stNgPickUp()', ctx);
  await new Promise(r => setTimeout(r, 10));
  assert.strictEqual(apiGetArgs.path, '/etc', '上级目录应为 /etc');

  console.log('ALL PASS: 文件选择器 打开/渲染/选中/确认回填/上级导航 均符合预期');
  process.exit(0);
})();