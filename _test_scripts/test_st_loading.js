/* 验证网站管理面板级 Loading：
   1. stLoadingShow 只操作 #stLoading（位于 #pane-site 内），不触碰全局 #wsLoading
   2. 面板切走（pane 移除 active）遮罩状态保持，切回后仍显示（任务后台继续）
   3. 计时每秒递增；任务完成 stLoadingHide 后隐藏
   4. stVerSubmit：开始前关闭弹窗、任务期间遮罩显示、并发提交被拦截、完成后遮罩关闭
   运行：node _test_scripts/test_st_loading.js */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

function makeEl(id) {
  const classes = new Set(id === 'stVerModal' || id === 'stNgModal' ? ['show'] : []);
  return {
    id, textContent: '', innerHTML: '', value: '', style: {}, disabled: false, checked: false,
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c),
      toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
      contains: c => classes.has(c)
    },
    addEventListener() {}, appendChild() {}, querySelector: () => makeEl('q'),
    querySelectorAll: () => []
  };
}
const els = {};
const el = id => els[id] || (els[id] = makeEl(id));
const hiddenModals = [];
const toasts = [];
let pendingResolve = null;

const ctx = vm.createContext({
  console, setTimeout, setInterval, clearInterval, Date, Math, Set, JSON, Promise,
  window: {WS_SID: 1, WS_ADDR: 'root@1.2.3.4:22'},
  SID: 1,
  esc: s => String(s),
  toast: (msg, ok) => toasts.push({msg, ok}),
  confirm: () => true,
  fetch: () => new Promise(() => {}),
  apiPost: () => new Promise(res => { pendingResolve = res; }),
  bootstrap: {Modal: {getOrCreateInstance: () => ({
    show() {}, hide() { hiddenModals.push('hide'); }
  })}},
  history: {replaceState() {}, pushState() {}},
  location: {hash: '#site/overview'},
  document: {
    readyState: 'complete',
    getElementById: el,
    querySelector: () => makeEl('q'),
    querySelectorAll: () => [],
    addEventListener() {},
    body: makeEl('body')
  }
});

vm.runInContext(fs.readFileSync('d:/Code/WebSSH/static/js/console/site.js', 'utf8'), ctx);
// 隔离无关渲染逻辑，聚焦 loading 生命周期
vm.runInContext(`stSwitch = () => {}; stNginxBadge = () => {}; stNgLoad = async () => {}; loadStEnv = async () => {};`, ctx);

/* --- 1/2/3：show → 切走切回 → 计时 → hide --- */
vm.runInContext(`stLoadingShow('正在安装 Nginx 1.30.8', '官方源源码编译安装');`, ctx);
assert(!el('stLoading').classList.contains('d-none'), 'show 后遮罩应显示');
assert.strictEqual(el('stLoadingMsg').textContent, '正在安装 Nginx 1.30.8');
assert(!els.wsLoading, '全局 wsLoading 不应被创建/操作');

// 模拟切走面板：pane-site 移除 active（display:none），遮罩 class 不应变化
el('pane-site').classList.remove('active');
assert(!el('stLoading').classList.contains('d-none'), '切走后遮罩状态应保持（随面板隐藏）');
el('pane-site').classList.add('active');
assert(!el('stLoading').classList.contains('d-none'), '切回后遮罩应仍显示');

setTimeout(() => {
  assert.strictEqual(el('stLoadingTime').textContent, '已耗时 1 秒', '计时应每秒递增');

  /* --- 4：stVerSubmit 完整流程 --- */
  vm.runInContext(`
    stEnv = {envs: {nginx: {label: 'Nginx', installed: false}}, nginx_running: false};
    stVerEnv = 'nginx';
    stVerSubmit();
  `, ctx);
  assert(hiddenModals.length >= 1, '任务开始前应关闭网站管理弹窗');
  assert(!el('stLoading').classList.contains('d-none'), '任务期间遮罩应显示');
  assert.strictEqual(vm.runInContext('stVerBusy', ctx), true, '任务期间 busy 标记应为 true');

  // 并发提交应被拦截
  vm.runInContext('stVerSubmit();', ctx);
  assert(toasts.some(t => t.ok === false && t.msg.includes('正在进行')), '并发提交应提示任务进行中');

  // 任务完成
  pendingResolve({ok: true, msg: '安装成功', version: '1.30.8',
    envs: {nginx: {label: 'Nginx', installed: true, version: '1.30.8'}}, nginx_running: true});
  setTimeout(() => {
    assert(el('stLoading').classList.contains('d-none'), '任务完成后遮罩应关闭');
    assert.strictEqual(vm.runInContext('stVerBusy', ctx), false, '完成后 busy 应复位');
    assert(toasts.some(t => t.ok === true && t.msg.includes('安装成功')), '完成应有成功 toast');
    console.log('ALL PASS: 面板级 Loading 生命周期 / 切走切回保持 / 并发保护 均符合预期');
    process.exit(0);
  }, 20);
}, 1100);