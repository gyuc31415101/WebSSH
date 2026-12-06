/* 验证状态栏快捷按钮（Docker / 防火墙 / 网站管理）：
   1. 禁用矩阵：未安装全禁用；运行中可停止/重启；已停止仅可启动
   2. loadDocker 已安装但守护进程停止分支：显示 dkStopped、保留启动入口
   3. 快捷操作调用正确 API；busy 互斥；失败后按钮恢复
   运行：node _test_scripts/test_quick_btns.js */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

/* 从源码中按大括号配平截取函数 */
function grab(src, name) {
  const re = new RegExp('(?:async )?function ' + name + '\\s*\\(');
  const m = re.exec(src);
  assert(m, '未找到函数 ' + name);
  let i = src.indexOf('{', m.index), depth = 0, j = i;
  for (; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}') { depth--; if (!depth) break; }
  }
  return src.slice(m.index, j + 1);
}
function makeEl(id) {
  const classes = new Set(['d-none']);
  return {
    id, textContent: '', innerHTML: '', disabled: false, style: {},
    classList: {
      add: c => classes.add(c), remove: c => classes.delete(c),
      toggle: (c, on) => on ? classes.add(c) : classes.delete(c),
      contains: c => classes.has(c)
    }
  };
}
function makeDoc(els) {
  return {getElementById: id => els[id] || (els[id] = makeEl(id))};
}
const dockerSrc = fs.readFileSync('d:/Code/WebSSH/static/js/console/docker.js', 'utf8');
const networkSrc = fs.readFileSync('d:/Code/WebSSH/static/js/console/network.js', 'utf8');
const siteSrc = fs.readFileSync('d:/Code/WebSSH/static/js/console/site.js', 'utf8');

/* ---------- 1. Docker 按钮矩阵 + loadDocker 分支 ---------- */
{
  const els = {};
  const ctx = {
    document: makeDoc(els), console, setTimeout: fn => fn(),
    toast: () => {}, confirm: () => true, SID: 1,
    dkLoaded: false, dkReady: false, dkSub: 'overview',
    dkInstalled: false, dkRunning: false,
    dkStopOv: () => {}, dkSwitch: () => {},
    fetch: null, apiPost: null
  };
  vm.createContext(ctx);
  vm.runInContext([
    grab(dockerSrc, 'dkQuickBtns'), grab(dockerSrc, 'dkQuick'), grab(dockerSrc, 'loadDocker')
  ].join('\n'), ctx);

  const dis = () => [els.dkQStop.disabled, els.dkQStart.disabled, els.dkQRestart.disabled];
  // 未安装
  ctx.dkInstalled = false; ctx.dkRunning = false; ctx.dkQuickBtns();
  assert.deepStrictEqual(dis(), [true, true, true], '未安装应全禁用');
  // 已安装已停止
  ctx.dkInstalled = true; ctx.dkRunning = false; ctx.dkQuickBtns();
  assert.deepStrictEqual(dis(), [true, false, true], '已停止仅可启动');
  // 运行中
  ctx.dkRunning = true; ctx.dkQuickBtns();
  assert.deepStrictEqual(dis(), [false, true, false], '运行中可停止/重启');

  // loadDocker：已安装但守护进程停止
  ctx.fetch = () => Promise.resolve({json: () => Promise.resolve(
    {ok: true, installed: true, running: false, containers: [], images: []})});
  (async () => {
    await ctx.loadDocker();
    assert.strictEqual(els.dkState.textContent, '已停止');
    assert(!els.dkStopped.classList.contains('d-none'), 'dkStopped 应显示');
    assert(els.dkSubWrap.classList.contains('d-none'), 'dkSubWrap 应隐藏');
    assert.deepStrictEqual(dis(), [true, false, true], '停止态仅可启动');
    assert.strictEqual(ctx.dkReady, false);

    // loadDocker：运行中
    ctx.fetch = () => Promise.resolve({json: () => Promise.resolve(
      {ok: true, installed: true, running: true, containers: [{}], images: []})});
    await ctx.loadDocker();
    assert(els.dkStopped.classList.contains('d-none'));
    assert(!els.dkSubWrap.classList.contains('d-none'));
    assert.deepStrictEqual(dis(), [false, true, false]);

    // loadDocker：未安装
    ctx.fetch = () => Promise.resolve({json: () => Promise.resolve({ok: true, installed: false})});
    await ctx.loadDocker();
    assert.deepStrictEqual(dis(), [true, true, true], '未安装全禁用');
    assert(!els.dkMissing.classList.contains('d-none'));

    // dkQuick：失败后按钮恢复
    ctx.dkInstalled = true; ctx.dkRunning = true; ctx.dkQuickBtns();
    let posted = null;
    ctx.apiPost = async (path, body) => { posted = {path, body}; return {ok: false, msg: 'x'}; };
    await ctx.dkQuick('stop');
    assert.strictEqual(posted.path, 'docker/settings/service');
    assert.strictEqual(posted.body.action, 'stop');
    assert.deepStrictEqual(dis(), [false, true, false], '失败后应恢复按钮状态');
    console.log('docker quick PASS');
    fwTest();
  })();
}

/* ---------- 2. 防火墙按钮矩阵 + fwQuick ---------- */
function fwTest() {
  const els = {};
  const ctx = {
    document: makeDoc(els), console,
    FW: null, confirm: () => true, fwAction: null
  };
  vm.createContext(ctx);
  vm.runInContext([grab(networkSrc, 'fwQuickBtns'), grab(networkSrc, 'fwQuick')].join('\n'), ctx);
  const dis = () => [els.fwQStop.disabled, els.fwQStart.disabled, els.fwQRestart.disabled];

  ctx.fwQuickBtns();
  assert.deepStrictEqual(dis(), [true, true, true], 'FW=null 全禁用');
  ctx.FW = {installed: false}; ctx.fwQuickBtns();
  assert.deepStrictEqual(dis(), [true, true, true], '未安装全禁用');
  ctx.FW = {installed: true, can_toggle: false, active: true}; ctx.fwQuickBtns();
  assert.deepStrictEqual(dis(), [true, true, true], 'iptables 不支持启停全禁用');
  ctx.FW = {installed: true, can_toggle: true, active: true}; ctx.fwQuickBtns();
  assert.deepStrictEqual(dis(), [false, true, false]);
  ctx.FW = {installed: true, can_toggle: true, active: false}; ctx.fwQuickBtns();
  assert.deepStrictEqual(dis(), [true, false, true]);

  (async () => {
    let body = null;
    ctx.fwAction = async b => { body = b; return {ok: true}; };
    ctx.FW = {installed: true, can_toggle: true, active: true};
    await ctx.fwQuick('restart');
    assert.strictEqual(body.action, 'restart', 'fwQuick restart 应下发 restart');
    await ctx.fwQuick('stop');
    assert.strictEqual(body.action, 'disable');
    ctx.FW.active = false;
    await ctx.fwQuick('start');
    assert.strictEqual(body.action, 'enable');
    console.log('firewall quick PASS');
    stTest();
  })();
}

/* ---------- 3. 网站管理按钮矩阵 + stQuick ---------- */
function stTest() {
  const els = {};
  const toasts = [];
  const ctx = {
    document: makeDoc(els), console,
    stEnv: null, stVerBusy: false, stNgData: null,
    toast: (m, ok) => toasts.push([m, ok]), confirm: () => true,
    apiPost: null, stNgSyncRunning: () => {}, stNgRender: () => {}
  };
  vm.createContext(ctx);
  vm.runInContext([grab(siteSrc, 'stQuickBtns'), grab(siteSrc, 'stQuick')].join('\n'), ctx);
  const dis = () => [els.stQStop.disabled, els.stQStart.disabled, els.stQRestart.disabled];

  ctx.stQuickBtns();
  assert.deepStrictEqual(dis(), [true, true, true], 'stEnv=null 全禁用');
  ctx.stEnv = {envs: {nginx: {installed: false}}, nginx_running: false}; ctx.stQuickBtns();
  assert.deepStrictEqual(dis(), [true, true, true], '未安装全禁用');
  ctx.stEnv = {envs: {nginx: {installed: true}}, nginx_running: true}; ctx.stQuickBtns();
  assert.deepStrictEqual(dis(), [false, true, false]);
  ctx.stEnv.nginx_running = false; ctx.stQuickBtns();
  assert.deepStrictEqual(dis(), [true, false, true]);

  (async () => {
    // busy 互斥：不下发请求
    let posted = null;
    ctx.apiPost = async (p, b) => { posted = {p, b}; return {ok: true, running: false}; };
    ctx.stVerBusy = true; ctx.stEnv.nginx_running = true;
    await ctx.stQuick('stop');
    assert.strictEqual(posted, null, 'busy 时不应下发请求');
    assert(toasts.some(t => t[1] === false));
    // 正常停止：下发并同步运行状态
    ctx.stVerBusy = false;
    let synced = null;
    // 模拟真实 stNgSyncRunning：回写 stEnv.nginx_running
    ctx.stNgSyncRunning = v => { synced = v; ctx.stEnv.nginx_running = v; };
    await ctx.stQuick('stop');
    assert.strictEqual(posted.p, 'sites/nginx');
    assert.strictEqual(posted.b.action, 'stop');
    assert.strictEqual(synced, false);
    assert.deepStrictEqual(dis(), [true, false, true], '停止后仅可启动');
    console.log('site quick PASS');
    console.log('ALL PASS');
  })();
}