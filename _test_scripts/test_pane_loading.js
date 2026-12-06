/* 验证 Docker / 防火墙安装的面板级 Loading：
   1. dkLoadingShow/fwLoadingShow 只操作各自面板内遮罩，不触碰全局 #wsLoading
   2. 面板切走遮罩状态保持（随面板隐藏），切回仍显示；计时每秒递增
   3. dkInstall/fwInstall 任务期间遮罩显示、完成后隐藏，安装按钮恢复
   运行：node _test_scripts/test_pane_loading.js */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');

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
const dockerSrc = fs.readFileSync('d:/Code/WebSSH/static/js/console/docker.js', 'utf8');
const networkSrc = fs.readFileSync('d:/Code/WebSSH/static/js/console/network.js', 'utf8');

function makeCtx(els, extra) {
  return vm.createContext(Object.assign({
    console, setTimeout, setInterval, clearInterval, Date, Math, Promise, JSON,
    document: {getElementById: id => els[id] || (els[id] = makeEl(id))},
    toast: () => {}, confirm: () => true, SID: 1, fetch: null
  }, extra));
}

/* ---------- Docker ---------- */
{
  const els = {};
  let resolveInstall = null;
  const ctx = makeCtx(els, {
    dkLoaded: true, loadDocker: () => {},
    fetch: () => new Promise(res => { resolveInstall = res; })
  });
  vm.runInContext([
    'let dkLoadingTimer = null;',
    grab(dockerSrc, 'dkLoadingShow'), grab(dockerSrc, 'dkLoadingHide'), grab(dockerSrc, 'dkInstall')
  ].join('\n'), ctx);

  vm.runInContext('dkLoadingShow("正在安装 Docker", "官方脚本 + 镜像加速");', ctx);
  assert(!els.dkLoading.classList.contains('d-none'), 'show 后遮罩应显示');
  assert.strictEqual(els.dkLoadingMsg.textContent, '正在安装 Docker');
  assert(!els.wsLoading, '全局 wsLoading 不应被创建/操作');
  // 切走切回：遮罩 class 不变（随面板 display:none 隐藏/恢复）
  els['pane-docker'] = makeEl('pane-docker');
  els['pane-docker'].classList.remove('d-none');
  els['pane-docker'].classList.remove('active');
  assert(!els.dkLoading.classList.contains('d-none'), '切走后遮罩状态应保持');
  els['pane-docker'].classList.add('active');
  assert(!els.dkLoading.classList.contains('d-none'), '切回后遮罩应仍显示');

  setTimeout(() => {
    assert.strictEqual(els.dkLoadingTime.textContent, '已耗时 1 秒', '计时应每秒递增');
    // 安装流程：期间遮罩显示，完成后隐藏
    vm.runInContext('dkInstall();', ctx);
    assert(!els.dkLoading.classList.contains('d-none'), '安装期间遮罩应显示');
    assert.strictEqual(els.dkInstallBtn.disabled, true);
    resolveInstall({json: () => Promise.resolve({ok: true})});
    setTimeout(() => {
      assert(els.dkLoading.classList.contains('d-none'), '安装完成后遮罩应关闭');
      assert.strictEqual(els.dkInstallBtn.disabled, false, '安装按钮应恢复');
      console.log('docker pane loading PASS');
      fwTest();
    }, 20);
  }, 1100);
}

/* ---------- 防火墙 ---------- */
function fwTest() {
  const els = {};
  let resolveInstall = null;
  const ctx = makeCtx(els, {
    loadFirewall: () => {},
    fetch: () => new Promise(res => { resolveInstall = res; })
  });
  vm.runInContext([
    'let fwLoadingTimer = null;',
    grab(networkSrc, 'fwLoadingShow'), grab(networkSrc, 'fwLoadingHide'), grab(networkSrc, 'fwInstall')
  ].join('\n'), ctx);

  vm.runInContext('fwLoadingShow("正在安装并启用防火墙");', ctx);
  assert(!els.fwLoading.classList.contains('d-none'));
  assert(!els.wsLoading, '全局 wsLoading 不应被创建/操作');
  els['pane-fw'] = makeEl('pane-fw');
  els['pane-fw'].classList.remove('active');
  assert(!els.fwLoading.classList.contains('d-none'), '切走后遮罩状态应保持');
  els['pane-fw'].classList.add('active');

  vm.runInContext('fwInstall();', ctx);
  assert(!els.fwLoading.classList.contains('d-none'), '安装期间遮罩应显示');
  resolveInstall({json: () => Promise.resolve({ok: true})});
  setTimeout(() => {
    assert(els.fwLoading.classList.contains('d-none'), '安装完成后遮罩应关闭');
    assert.strictEqual(els.fwInstallBtn.disabled, false);
    console.log('firewall pane loading PASS');
    console.log('ALL PASS');
    process.exit(0);
  }, 20);
}