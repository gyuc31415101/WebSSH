// 临时验证：core.js 全屏 Loading 显隐 / 文案 / 耗时计时（DOM stub + vm）
const vm = require('vm');
const fs = require('fs');
const els = {};
function el(id) {
  return els[id] || (els[id] = {
    id, textContent: '',
    classList: {
      _s: new Set(['d-none']),
      add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); },
      contains(c) { return this._s.has(c); }, toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); }
    }
  });
}
const ctx = {
  document: {
    getElementById: el, querySelectorAll: () => [], querySelector: () => null,
    addEventListener: () => {}, readyState: 'complete'
  },
  window: { addEventListener: () => {} },
  location: { hash: '' }, history: { replaceState: () => {} },
  setInterval, clearInterval, setTimeout, Date, console,
  startOverview: () => {}, stopOverview: () => {}
};
ctx.window.WS_SID = 1;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('d:/Code/WebSSH/static/js/console/core.js', 'utf8'), ctx);
vm.runInContext(`
  wsLoadingShow('正在安装 Nginx 1.30.8', '官方源源码编译安装，可能需要 10 分钟以上，请勿关闭或刷新页面');
`, ctx);
const assert = require('assert');
assert(!el('wsLoading').classList.contains('d-none'), 'show 后应可见');
assert.strictEqual(el('wsLoadingMsg').textContent, '正在安装 Nginx 1.30.8');
assert(el('wsLoadingSub').textContent.includes('10 分钟'));
assert.strictEqual(el('wsLoadingTime').textContent, '已耗时 0 秒');
setTimeout(() => {
  assert.strictEqual(el('wsLoadingTime').textContent, '已耗时 1 秒', '计时应每秒递增');
  vm.runInContext('wsLoadingHide();', ctx);
  assert(el('wsLoading').classList.contains('d-none'), 'hide 后应隐藏');
  setTimeout(() => {
    assert.strictEqual(el('wsLoadingTime').textContent, '已耗时 1 秒', 'hide 后计时应停止');
    console.log('LOADING_OK');
  }, 1200);
}, 1100);