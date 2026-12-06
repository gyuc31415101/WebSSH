// 模拟浏览器按 terminal.html 顺序加载 console/*.js，定位全局声明冲突/运行时错误
const fs = require('fs');
const vm = require('vm');
const path = require('path');
const dir = path.join(__dirname, '..', 'static', 'js', 'console');
const order = ['core', 'term', 'files', 'overview', 'network', 'system', 'docker', 'site'];

const elStub = () => new Proxy(function () {}, {
  get: (t, k) => {
    if (k === Symbol.iterator) return function* () {}();
    if (k === 'classList') return { add() {}, remove() {}, toggle() {} };
    if (k === 'style') return {};
    if (k === 'dataset') return {};
    if (k === 'addEventListener' || k === 'appendChild' || k === 'remove') return () => {};
    if (k === 'querySelectorAll') return () => [];
    if (k === 'querySelector' || k === 'getElementById') return () => null;
    if (k === 'value' || k === 'innerHTML' || k === 'textContent') return '';
    return elStub();
  },
  set: () => true,
  apply: () => elStub(),
});
const documentStub = {
  querySelectorAll: () => [],
  querySelector: () => null,
  getElementById: () => null,
  addEventListener: () => {},
  createElement: () => elStub(),
  body: elStub(),
  documentElement: elStub(),
};
const ctx = vm.createContext({
  window: { WS_SID: 1, WS_ADDR: 'x', addEventListener: () => {}, location: { hash: '' } },
  document: documentStub,
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  location: { hash: '', href: '' },
  history: { replaceState: () => {} },
  navigator: { userAgent: 'node' },
  bootstrap: { Modal: { getOrCreateInstance: () => elStub() } },
  console, setTimeout, clearTimeout, setInterval, clearInterval,
  fetch: () => Promise.resolve({ json: () => Promise.resolve({}) }),
  requestAnimationFrame: () => 0,
  MutationObserver: function () { this.observe = () => {}; },
  ResizeObserver: function () { this.observe = () => {}; },
  WebSocket: function () {},
  Terminal: function () {}, FitAddon: { FitAddon: function () {} },
});
ctx.window.document = documentStub;
ctx.globalThis = ctx;

for (const name of order) {
  const file = path.join(dir, name + '.js');
  const code = fs.readFileSync(file, 'utf8');
  try {
    vm.runInContext(code, ctx, { filename: name + '.js' });
    console.log('OK   ', name + '.js');
  } catch (e) {
    console.log('FAIL ', name + '.js ->', e.constructor.name + ':', e.message);
  }
}
console.log('typeof startOverview =', vm.runInContext('typeof startOverview', ctx));
console.log('typeof loadOverview  =', vm.runInContext('typeof loadOverview', ctx));
// loadOverview 应解析到 overview.js 的版本（fetch /stats），而非 site.js 的站点加载器
console.log('loadOverview owner   =', vm.runInContext("loadOverview.toString().includes('/stats') ? 'overview.js' : 'site.js'", ctx));
console.log('renderOverview owner =', vm.runInContext("renderOverview.toString().includes('ovRings') ? 'overview.js' : 'site.js'", ctx));
process.on('unhandledRejection', e => console.log('async reject (stub DOM):', e.message));
setTimeout(() => process.exit(0), 300);
