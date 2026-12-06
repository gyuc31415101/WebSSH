/* ==========================================================================
   WebSSH 控制台 · 全局常量 / API 封装 / 面板路由 / 通用分页（最先加载）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

'use strict';

const SID = window.WS_SID;
const serverAddr = window.WS_ADDR;
/* ---------------- 标签（面板）切换 + URL 哈希路由 ---------------- */
const WS_TABS = [...document.querySelectorAll('[data-tab]')].map(a => a.dataset.tab);

function tabFromHash() {
  const parts = location.hash.replace(/^#/, '').split('/');
  return {tab: WS_TABS.includes(parts[0]) ? parts[0] : 'overview', sub: parts[1] || ''};
}
function tabHash(tab) {
  if (tab === 'docker') return '#docker/' + dkSub;
  if (tab === 'site') return '#site/' + stSub;
  return '#' + tab;
}

async function activateTab(tab, push = true) {
  const a = document.querySelector(`[data-tab="${tab}"]`);
  if (!a) return;
  document.querySelectorAll('[data-tab]').forEach(x => {
    x.classList.remove('active');
    const li = x.closest('li');
    if (li) li.classList.remove('mm-active');
  });
  document.querySelectorAll('.ws-pane').forEach(x => x.classList.remove('active'));
  a.classList.add('active');
  const li = a.closest('li');
  if (li) li.classList.add('mm-active');
  document.getElementById('pane-' + tab).classList.add('active');

  // 同步 Minia 页头标题与面包屑
  const label = a.querySelector('span') ? a.querySelector('span').textContent : '';
  const pt = document.getElementById('wsPageTitle');
  const bc = document.getElementById('wsCrumbCur');
  if (pt) pt.textContent = label;
  if (bc) bc.textContent = label;

  // 功能页写入 URL 哈希，刷新后仍停留在当前功能
  if (push && location.hash !== tabHash(tab)) history.pushState({tab}, '', tabHash(tab));

  if (tab === 'term') setTimeout(fitActive, 30);
  if (tab === 'files' && !filesLoaded) loadFiles();
  if (tab === 'net') { loadNetwork(); loadNetconf(); }
  if (tab === 'fw') { loadFirewall(); loadSshLog(); }
  if (tab === 'logs') {
    if (!logsInited) { logsInited = true; await initLogs(); }
    loadLogs();
  } else if (logTimer) {
    clearInterval(logTimer); logTimer = null;
    document.getElementById('logAuto').checked = false;
  }
  if (tab === 'cron') loadCrons();
  if (tab === 'services' && !svcLoaded) loadServices();
  if (tab === 'docker') dkEnter(); else dkLeave();
  if (tab === 'site') stEnter();
  if (tab === 'overview') startOverview(); else stopOverview();
}
document.querySelectorAll('[data-tab]').forEach(a => a.addEventListener('click', () => activateTab(a.dataset.tab)));

// 浏览器前进 / 后退（或手动修改哈希）时按 URL 恢复功能面板
window.addEventListener('popstate', () => {
  const {tab, sub} = tabFromHash();
  if (tab === 'docker' && DK_SUBS.includes(sub)) dkSub = sub;
  if (tab === 'site' && ST_SUBS.includes(sub)) stSub = sub;
  activateTab(tab, false);
});
function fmtSize(n) {
  if (n === undefined || n === null) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + u[i];
}
async function apiGet(path, params) {
  const q = new URLSearchParams(params || {});
  const resp = await fetch(`/api/servers/${SID}/${path}?` + q);
  const data = await resp.json();
  if (!data.ok && data.msg) { toast(data.msg, false); filesLoaded = false; }
  return data;
}
async function apiPost(path, body) {
  const resp = await fetch(`/api/servers/${SID}/${path}`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body || {})});
  return resp.json();
}

const WS_EMPTY_ROW = colspan =>
  `<tr><td colspan="${colspan}" class="text-center text-muted py-4">加载中...</td></tr>`;
// 骨架屏加载行（shimmer 样式见 style.css）
const WS_SKELETON = (cols, rows = 6) => Array.from({length: rows}, () =>
  `<tr>${Array.from({length: cols}, (_, i) =>
    `<td><span class="ws-skel" style="width:${i === 0 ? '18px' : (50 + (i * 23) % 45) + '%'}"></span></td>`).join('')}</tr>`).join('');
function rateStr(b) {
  if (b < 1024) return b.toFixed(0) + ' B/s';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB/s';
  return (b / 1048576).toFixed(1) + ' MB/s';
}
/* ---------------- 全局全屏 Loading（软件安装等长耗时任务） ---------------- */
let wsLoadingTimer = null;
function wsLoadingShow(msg, sub) {
  document.getElementById('wsLoadingMsg').textContent = msg || '正在处理...';
  document.getElementById('wsLoadingSub').textContent = sub || '请勿关闭或刷新页面';
  const start = Date.now();
  const tick = () => {
    document.getElementById('wsLoadingTime').textContent =
      '已耗时 ' + Math.floor((Date.now() - start) / 1000) + ' 秒';
  };
  tick();
  clearInterval(wsLoadingTimer);
  wsLoadingTimer = setInterval(tick, 1000);
  document.getElementById('wsLoading').classList.remove('d-none');
}
function wsLoadingHide() {
  clearInterval(wsLoadingTimer);
  wsLoadingTimer = null;
  document.getElementById('wsLoading').classList.add('d-none');
}
/* ---------------- 通用客户端分页（页大小按可视区域高度自适应） ---------------- */
function renderPaged(st, items, areaSel, bodySel, rowHtml, emptyHtml, ids, estRowH) {
  const area = document.querySelector(areaSel), body = document.querySelector(bodySel);
  if (!area || !body) return;
  const draw = () => {
    const pages = Math.max(1, Math.ceil(items.length / st.size));
    st.page = Math.min(Math.max(1, st.page), pages);
    body.innerHTML = items.slice((st.page - 1) * st.size, st.page * st.size).map(rowHtml).join('') || emptyHtml;
    document.getElementById(ids.info).textContent = `共 ${items.length} 条`;
    document.getElementById(ids.pg).textContent = `${st.page}/${pages}`;
    document.getElementById(ids.prev).disabled = st.page <= 1;
    document.getElementById(ids.next).disabled = st.page >= pages;
  };
  const thead = area.querySelector('thead');
  const avail = area.clientHeight - (thead ? thead.offsetHeight : 0);
  if (avail > 0 && items.length) {
    st.size = Math.max(3, Math.floor(avail / estRowH));
    draw();
    // 用实际行高再校准一次页大小，避免溢出或留白过多
    const row = body.querySelector('tr, .ws-ssh-row');
    const fit = row ? Math.max(3, Math.floor(avail / row.offsetHeight)) : st.size;
    if (fit !== st.size) { st.size = fit; draw(); }
  } else draw();
}
// 初次进入：按 URL 哈希恢复功能面板（默认设备总览）
// 须等 DOMContentLoaded：冷加载时 0ms 定时器可能抢在后续模块脚本（overview.js 等）
// 的网络加载间隙执行，导致 startOverview 等函数尚未定义而 ReferenceError
function wsBoot() {
  const {tab, sub} = tabFromHash();
  if (tab === 'docker' && DK_SUBS.includes(sub)) dkSub = sub;
  if (tab === 'site' && ST_SUBS.includes(sub)) stSub = sub;
  if (tab !== 'overview') activateTab(tab, false); else startOverview();
  history.replaceState({tab}, '', tabHash(tab));
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wsBoot);
else wsBoot();
