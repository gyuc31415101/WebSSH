/* ==========================================================================
   WebSSH 控制台前端逻辑
   --------------------------------------------------------------------------
   页面元素统一使用 moban7103（Minia）模板的 Bootstrap 组件：模态框走
   bootstrap.Modal，提示走 bootstrap.Toast（toast() 定义于 base.html），
   徽章使用 badge-soft-*，按钮使用 btn / btn-soft-* / btn-sm。
   依赖模板中注入的全局变量：WS_SID、WS_ADDR。
   ========================================================================== */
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
  return '#' + tab + (tab === 'docker' ? '/' + dkSub : '');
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
  if (tab === 'overview') startOverview(); else stopOverview();
}
document.querySelectorAll('[data-tab]').forEach(a => a.addEventListener('click', () => activateTab(a.dataset.tab)));

// 浏览器前进 / 后退（或手动修改哈希）时按 URL 恢复功能面板
window.addEventListener('popstate', () => {
  const {tab, sub} = tabFromHash();
  if (tab === 'docker' && DK_SUBS.includes(sub)) dkSub = sub;
  activateTab(tab, false);
});

/* ---------------- SSH 终端（多标签会话 + 断线自动重连） ---------------- */
const TERM_THEMES = {
  dark: { background: '#212529', foreground: '#E9E9EF', cursor: '#5156BE', selectionBackground: '#454aa9',
          black: '#343a40', red: '#FD625E', green: '#34C38F', yellow: '#F1B44C',
          blue: '#5156BE', magenta: '#777ACA', cyan: '#34c3cf', white: '#E9E9EF' },
  light: { background: '#FDFDFE', foreground: '#33383E', cursor: '#5156BE', selectionBackground: '#c9cdf3',
           black: '#343a40', red: '#d3455b', green: '#1f9d6b', yellow: '#c88a1e',
           blue: '#3d47c2', magenta: '#8f47b3', cyan: '#1791a8', white: '#e9e9ef' },
  solarized: { background: '#002B36', foreground: '#839496', cursor: '#93A1A1', selectionBackground: '#073642',
               black: '#073642', red: '#DC322F', green: '#859900', yellow: '#B58900',
               blue: '#268BD2', magenta: '#D33682', cyan: '#2AA198', white: '#EEE8D5' },
  monokai: { background: '#272822', foreground: '#F8F8F2', cursor: '#F8F8F0', selectionBackground: '#49483E',
             black: '#272822', red: '#F92672', green: '#A6E22E', yellow: '#F4BF75',
             blue: '#66D9EF', magenta: '#AE81FF', cyan: '#A1EFE4', white: '#F8F8F2' },
};
const TERM_DEFAULT_FONT = 'Consolas, "Courier New", monospace';
const RETRY_BACKOFF = [1000, 2000, 5000, 10000, 10000];  // 最多自动重连 5 次

function termPrefs() {
  try { return JSON.parse(localStorage.getItem('ws_term_prefs')) || {}; } catch (e) { return {}; }
}
function termOptions() {
  const p = termPrefs();
  return {
    cursorBlink: true,
    fontSize: Math.min(24, Math.max(12, +p.fontSize || 14)),
    fontFamily: p.fontFamily || TERM_DEFAULT_FONT,
    cursorStyle: p.cursorStyle || 'block',
    theme: TERM_THEMES[p.theme] || TERM_THEMES.dark,
  };
}

let termSessions = [], activeTerm = null, termSeq = 0;
const termWrap = document.getElementById('terminal-wrap');

function createTermSession(wsUrl, label) {
  const holder = document.createElement('div');
  holder.className = 'ws-term-holder';
  termWrap.appendChild(holder);
  const term = new Terminal(termOptions());
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(holder);
  const s = {id: ++termSeq, term, fit, holder, ws: null, retry: 0, retryTimer: null,
             closedByUser: false, pendingRetry: false, connected: false,
             wsUrl: wsUrl || null, label: label || null};
  term.onData(d => wsSend(s, {type: 'input', data: d}));
  termSessions.push(s);
  switchTerm(s.id);
  connectWS(s);
  return s;
}
function renderTermTabs() {
  const bar = document.getElementById('termTabs');
  if (!bar) return;
  bar.innerHTML = termSessions.map(s => `
    <span class="ws-term-tab ${s === activeTerm ? 'active' : ''}" onclick="switchTerm(${s.id})">
      <span class="ws-dot" style="background:${s.connected ? '#2AB57D' : '#FD625E'}"></span>
      ${esc(s.label || ('终端 ' + s.id))}
      <i class="mdi mdi-close ws-term-x" title="关闭" onclick="event.stopPropagation();closeTerm(${s.id})"></i>
    </span>`).join('') +
    `<button type="button" class="btn btn-sm btn-light waves-effect py-0 px-1" title="新建终端" onclick="createTermSession()"><i class="mdi mdi-plus"></i></button>`;
}
function switchTerm(id) {
  const s = termSessions.find(x => x.id === id);
  if (!s) return;
  activeTerm = s;
  termSessions.forEach(x => { x.holder.style.display = x === s ? '' : 'none'; });
  renderTermTabs();
  setWsState(s.connected);
  if (s.connected) document.getElementById('wsText').textContent = serverAddr;
  setTimeout(fitActive, 30);
}
function closeTerm(id) {
  const i = termSessions.findIndex(x => x.id === id);
  if (i < 0) return;
  const s = termSessions[i];
  s.closedByUser = true;
  clearTimeout(s.retryTimer);
  if (s.ws) { try { s.ws.close(); } catch (e) {} }
  s.term.dispose();
  s.holder.remove();
  termSessions.splice(i, 1);
  if (activeTerm === s) {
    activeTerm = null;
    if (termSessions.length) switchTerm(termSessions[Math.min(i, termSessions.length - 1)].id);
    else createTermSession();
  } else renderTermTabs();
}
function connectWS(s) {
  clearTimeout(s.retryTimer);
  s.closedByUser = false;
  s.pendingRetry = false;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(s.wsUrl || `${proto}://${location.host}/ws/terminal/${SID}`);
  s.ws = ws;
  ws.onopen = () => {
    if (s.ws !== ws) return;
    s.retry = 0; s.connected = true;
    if (s === activeTerm) setWsState(true);
    renderTermTabs();
    wsSend(s, {type: 'resize', cols: s.term.cols, rows: s.term.rows});
  };
  ws.onmessage = e => s.term.write(typeof e.data === 'string' ? e.data : '');
  ws.onclose = () => {
    if (s.ws !== ws) return;
    s.connected = false;
    if (s === activeTerm) setWsState(false);
    renderTermTabs();
    scheduleRetry(s);
  };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}
function scheduleRetry(s) {
  if (s.closedByUser) return;
  if (s.retry >= RETRY_BACKOFF.length) {
    if (s === activeTerm)
      document.getElementById('wsText').textContent = '自动重连失败，请点击右侧「重连」';
    return;
  }
  const delay = RETRY_BACKOFF[s.retry];
  s.retry++;
  if (s === activeTerm)
    document.getElementById('wsText').textContent = `连接断开，正在重连 ${s.retry}/${RETRY_BACKOFF.length}...`;
  s.retryTimer = setTimeout(() => {
    if (s.closedByUser) return;
    if (document.hidden) { s.pendingRetry = true; return; }  // 页面隐藏时暂停重连
    connectWS(s);
  }, delay);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  termSessions.forEach(s => { if (s.pendingRetry && !s.closedByUser) connectWS(s); });
});
function wsSend(s, obj) { if (s && s.ws && s.ws.readyState === 1) s.ws.send(JSON.stringify(obj)); }
function setWsState(on) {
  const dot = document.getElementById('wsDot');
  dot.className = 'badge badge-soft-' + (on ? 'success' : 'danger');
  dot.textContent = on ? '已连接' : '未连接';
  if (on) document.getElementById('wsText').textContent = serverAddr;
}
function reconnect() {
  if (!activeTerm) return;
  activeTerm.retry = 0;
  if (activeTerm.ws) { const old = activeTerm.ws; activeTerm.ws = null; try { old.close(); } catch (e) {} }
  connectWS(activeTerm);
}
function sendCmd(cmd) {
  if (!activeTerm) return;
  wsSend(activeTerm, {type: 'input', data: cmd.replace(/\\n/g, '\r').replace(/\\x03/g, '\x03')});
  activeTerm.term.focus();
}
function clearActiveTerm() { if (activeTerm) activeTerm.term.clear(); }

// 容器尺寸变化时自适应（修复终端溢出/截断）；仅作用于激活会话
function fitActive() {
  if (!activeTerm || termWrap.clientHeight <= 0 ||
      !document.getElementById('pane-term').classList.contains('active')) return;
  activeTerm.fit.fit();
  wsSend(activeTerm, {type: 'resize', cols: activeTerm.term.cols, rows: activeTerm.term.rows});
}
if (window.ResizeObserver) new ResizeObserver(fitActive).observe(termWrap);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitActive);
window.addEventListener('resize', fitActive);
window.addEventListener('resize', () => { if (OV) drawOvChart(); });
createTermSession();
setTimeout(() => { if (activeTerm) activeTerm.term.focus(); }, 300);
// 初次进入：按 URL 哈希恢复功能面板（默认设备总览，待脚本全部解析后启动）
setTimeout(() => {
  const {tab, sub} = tabFromHash();
  if (tab === 'docker' && DK_SUBS.includes(sub)) dkSub = sub;
  if (tab !== 'overview') activateTab(tab, false); else startOverview();
  history.replaceState({tab}, '', tabHash(tab));
}, 0);

/* ---------------- 文件管理 ---------------- */
let filesLoaded = false;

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

/* --- 文件类型图标 / 多选 / 视图 --- */
const FILE_TYPE_MAP = [
  [/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i, 'mdi-file-image-outline', 'text-success'],
  [/\.(mp4|mkv|avi|mov|wmv|flv|webm)$/i, 'mdi-file-video-outline', 'text-danger'],
  [/\.(mp3|wav|flac|ogg|m4a|aac)$/i, 'mdi-file-music-outline', 'text-warning'],
  [/\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i, 'mdi-folder-zip-outline', 'text-warning'],
  [/\.(sh|bash|zsh|py|js|ts|jsx|tsx|c|h|cpp|go|rs|java|php|rb|pl|lua|sql|html|css|scss|vue)$/i, 'mdi-file-code-outline', 'text-primary'],
  [/\.(json|ya?ml|toml|ini|conf|cfg|env|xml|properties)$/i, 'mdi-file-cog-outline', 'text-info'],
  [/\.(md|txt|docx?|pdf|xlsx?|pptx?|csv|log)$/i, 'mdi-file-document-outline', 'text-secondary'],
  [/\.(deb|rpm|apk|appimage|bin|exe|iso|img)$/i, 'mdi-package-variant', 'text-danger'],
];
const IMG_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;
const ARC_RE = /(\.tar\.(gz|bz2|xz)|\.tgz|\.tar|\.zip)$/i;
function fileIcon(e) {
  if (e.is_dir) return ['mdi-folder-outline', 'text-primary'];
  const hit = FILE_TYPE_MAP.find(([re]) => re.test(e.name));
  return hit ? [hit[1], hit[2]] : ['mdi-file-document-outline', 'text-muted'];
}
let ENTRIES = [];
let selectedFiles = new Set();
let fileView = localStorage.getItem('ws_file_view') || 'list';

async function loadFiles() {
  const path = document.getElementById('curPath').value.trim() || '/';
  filesLoaded = true;
  document.getElementById('fileTbody').innerHTML = WS_SKELETON(6);
  const data = await apiGet('files', {path});
  if (!data.ok) {
    document.getElementById('fileTbody').innerHTML =
      '<tr><td colspan="6" class="text-center text-danger py-4">加载失败，请检查路径或权限</td></tr>';
    return;
  }
  renderEntries(data);
}
function entryOpen(e) {
  if (e.is_dir) return `cd('${esc(e.path)}')`;
  if (IMG_RE.test(e.name)) return `previewImage('${esc(e.path)}', '${esc(e.name)}')`;
  return `viewFile('${esc(e.path)}', '${esc(e.name)}')`;
}
function renderEntries(data) {
  document.getElementById('curPath').value = data.path;
  ENTRIES = data.entries || [];
  selectedFiles.clear();
  const tbody = document.getElementById('fileTbody');
  if (!ENTRIES.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">空目录</td></tr>';
  } else {
    tbody.innerHTML = ENTRIES.map(e => {
      const [ic, cls] = fileIcon(e);
      const nameCls = e.is_dir ? 'ws-fname text-primary fw-medium' : 'ws-fname';
      return `<tr>
        <td><input type="checkbox" class="form-check-input file-check" data-path="${esc(e.path)}" onchange="toggleFile(this.dataset.path, this.checked)"></td>
        <td><span class="${nameCls}" onclick="${entryOpen(e)}"><i class="mdi ${ic} ${cls} me-2"></i>${esc(e.name)}</span></td>
        <td class="text-muted">${e.is_dir ? '-' : fmtSize(e.size)}</td>
        <td class="text-muted font-size-13">${e.mtime}</td>
        <td class="ws-mono text-muted font-size-12">${e.permissions}</td>
        <td><div class="ws-ops">
          ${e.is_dir ? '' : `<button class="btn btn-sm btn-light waves-effect" title="下载" onclick="dl('${esc(e.path)}')"><i class="mdi mdi-download"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="编辑" onclick="viewFile('${esc(e.path)}', '${esc(e.name)}', true)"><i class="mdi mdi-pencil-outline"></i></button>`}
          ${ARC_RE.test(e.name) ? `<button class="btn btn-sm btn-light waves-effect" title="解压" onclick="extractOne('${esc(e.path)}')"><i class="mdi mdi-folder-open-outline"></i></button>` : ''}
          <button class="btn btn-sm btn-light waves-effect" title="压缩" onclick="openCompress(['${esc(e.path)}'])"><i class="mdi mdi-folder-zip-outline"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="权限/属主" onclick="openPerm('${esc(e.path)}', '${esc(e.permissions)}')"><i class="mdi mdi-key-outline"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="复制" onclick="copyDlg('${esc(e.path)}', '${esc(e.name)}', ${e.is_dir})"><i class="mdi mdi-content-copy"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="重命名" onclick="renameDlg('${esc(e.path)}', '${esc(e.name)}')"><i class="mdi mdi-swap-horizontal"></i></button>
          <button class="btn btn-sm btn-soft-danger waves-effect" title="删除" onclick="delPath('${esc(e.path)}', ${e.is_dir})"><i class="mdi mdi-delete-outline"></i></button>
        </div></td>
      </tr>`;
    }).join('');
  }
  renderFileGrid();
  syncChecks();
}
function renderFileGrid() {
  const el = document.getElementById('fileGridView');
  el.innerHTML = ENTRIES.map(e => {
    const [ic, cls] = fileIcon(e);
    return `<div class="ws-fcell border rounded p-2 text-center position-relative">
      <input type="checkbox" class="form-check-input file-check ws-fcell-check" data-path="${esc(e.path)}" onchange="toggleFile(this.dataset.path, this.checked)">
      <div role="button" onclick="${entryOpen(e)}">
        <i class="mdi ${ic} ${cls} font-size-32 d-block"></i>
        <div class="font-size-12 text-truncate mt-1" title="${esc(e.name)}">${esc(e.name)}</div>
        <div class="font-size-11 text-muted">${e.is_dir ? '目录' : fmtSize(e.size)}</div>
      </div></div>`;
  }).join('') || '<div class="text-muted text-center py-4 w-100">空目录</div>';
}
function setFileView(v) {
  fileView = v;
  localStorage.setItem('ws_file_view', v);
  document.getElementById('fileListView').classList.toggle('d-none', v !== 'list');
  document.getElementById('fileGridView').classList.toggle('d-none', v !== 'grid');
  [['viewListBtn', 'list'], ['viewGridBtn', 'grid']].forEach(([id, k]) => {
    const b = document.getElementById(id);
    b.classList.toggle('btn-primary', v === k);
    b.classList.toggle('btn-light', v !== k);
  });
}
function syncChecks() {
  document.querySelectorAll('.file-check').forEach(c => { c.checked = selectedFiles.has(c.dataset.path); });
  const all = document.getElementById('fileCheckAll');
  if (all) all.checked = ENTRIES.length > 0 && selectedFiles.size === ENTRIES.length;
  document.getElementById('bulkBar').classList.toggle('d-none', !selectedFiles.size);
  document.getElementById('bulkCount').textContent = selectedFiles.size;
}
function toggleFile(path, on) { on ? selectedFiles.add(path) : selectedFiles.delete(path); syncChecks(); }
function toggleAllFiles(on) { selectedFiles = on ? new Set(ENTRIES.map(e => e.path)) : new Set(); syncChecks(); }
function clearSelection() { selectedFiles.clear(); syncChecks(); }
function selEntries() { return ENTRIES.filter(e => selectedFiles.has(e.path)); }
function refreshFiles() { loadFiles(); }
function cd(path) { document.getElementById('curPath').value = path; loadFiles(); }
function cdUp() {
  const p = document.getElementById('curPath').value.replace(/\/+$/, '');
  const parent = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) || '/' : '/';
  cd(parent);
}
async function mkdirDlg() {
  const name = prompt('新目录名称：');
  if (!name) return;
  const base = document.getElementById('curPath').value.replace(/\/+$/, '');
  const data = await apiPost('mkdir', {path: base + '/' + name});
  toast(data.ok ? '目录已创建' : (data.msg || '失败'), data.ok);
  if (data.ok) loadFiles();
}
async function renameDlg(path, name) {
  const nn = prompt('重命名为：', name);
  if (!nn || nn === name) return;
  const parent = path.slice(0, path.lastIndexOf('/'));
  const data = await apiPost('rename', {from: path, to: parent + '/' + nn});
  toast(data.ok ? '已重命名' : (data.msg || '失败'), data.ok);
  if (data.ok) loadFiles();
}
async function delPath(path, isDir) {
  if (!confirm('确定删除 ' + path + ' ？')) return;
  const data = await apiPost('delete', {path, is_dir: isDir});
  toast(data.ok ? '已删除' : (data.msg || '失败'), data.ok);
  if (data.ok) loadFiles();
}
function dl(path) { window.location = `/api/servers/${SID}/download?path=${encodeURIComponent(path)}`; }

/* --- 多选批量操作 --- */
async function bulkDelete() {
  const items = selEntries();
  if (!items.length) return;
  if (!confirm(`确定删除选中的 ${items.length} 项？此操作不可恢复。`)) return;
  let ok = 0, fail = 0;
  for (const e of items) {
    const r = await apiPost('delete', {path: e.path, is_dir: e.is_dir});
    r.ok ? ok++ : fail++;
  }
  toast(`删除完成：成功 ${ok}，失败 ${fail}`, !fail);
  loadFiles();
}
async function bulkDownload() {
  const items = selEntries();
  if (!items.length) return;
  toast('正在服务端打包...');
  const r = await apiPost('compress', {paths: items.map(e => e.path), name: 'webssh_dl_' + Date.now(), fmt: 'tar'});
  if (!r.ok) { toast(r.msg || '打包失败', false); return; }
  dl(r.dest);
  toast('已开始下载，服务端临时包将在 1 分钟后自动清理');
  setTimeout(() => apiPost('delete', {path: r.dest, is_dir: false}), 60000);
  loadFiles();
}
async function bulkCopyMove(isMove) {
  const items = selEntries();
  if (!items.length) return;
  const dir = prompt(isMove ? '移动选中项到目录：' : '复制选中项到目录：', document.getElementById('curPath').value);
  if (!dir) return;
  const target = dir.trim().replace(/\/+$/, '') || '/';
  let ok = 0, fail = 0;
  for (const e of items) {
    const to = target + '/' + e.name;
    const r = isMove ? await apiPost('rename', {from: e.path, to})
                     : await apiPost('copy', {from: e.path, to, is_dir: e.is_dir});
    r.ok ? ok++ : fail++;
  }
  toast(`${isMove ? '移动' : '复制'}完成：成功 ${ok}，失败 ${fail}`, !fail);
  loadFiles();
}
function bulkCopy() { bulkCopyMove(false); }
function bulkMove() { bulkCopyMove(true); }
function bulkCompress() {
  const items = selEntries();
  if (items.length) openCompress(items.map(e => e.path));
}

/* --- 压缩 / 解压 --- */
let compressPaths = [], cmModal = null;
function compressDlg() {
  cmModal = cmModal || new bootstrap.Modal(document.getElementById('compressModal'));
  return cmModal;
}
function openCompress(paths) {
  compressPaths = paths;
  document.getElementById('cmName').value = 'archive_' + new Date().toISOString().slice(0, 10).replace(/-/g, '');
  document.getElementById('cmInfo').textContent = `共 ${paths.length} 项，打包到所在目录`;
  compressDlg().show();
}
async function saveCompress() {
  const name = document.getElementById('cmName').value.trim();
  if (!name) { toast('请填写包名', false); return; }
  compressDlg().hide();
  toast('正在压缩，请稍候...');
  const r = await apiPost('compress', {paths: compressPaths, name, fmt: document.getElementById('cmFmt').value});
  toast(r.ok ? (r.msg || '压缩完成') : ('压缩失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadFiles();
}
async function extractOne(path) {
  toast('正在解压...');
  const r = await apiPost('extract', {path});
  toast(r.ok ? (r.msg || '解压完成') : ('解压失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadFiles();
}

/* --- 权限 / 属主 --- */
let permPath = null, pmModal = null;
function permDlg() {
  pmModal = pmModal || new bootstrap.Modal(document.getElementById('permModal'));
  return pmModal;
}
function permToOctal(p) {
  const s = String(p || '').slice(-9);
  if (s.length !== 9) return '';
  let out = '';
  for (let i = 0; i < 9; i += 3)
    out += (s[i] === 'r' ? 4 : 0) + (s[i + 1] === 'w' ? 2 : 0) + (/[xst]/i.test(s[i + 2]) ? 1 : 0);
  return out;
}
function openPerm(path, perms) {
  permPath = path;
  document.getElementById('pmPath').textContent = path;
  document.getElementById('pmCur').textContent = '当前：' + (perms || '-');
  document.getElementById('pmMode').value = permToOctal(perms);
  document.getElementById('pmUser').value = '';
  document.getElementById('pmGroup').value = '';
  permDlg().show();
}
async function savePerm() {
  const mode = document.getElementById('pmMode').value.trim();
  const user = document.getElementById('pmUser').value.trim();
  const group = document.getElementById('pmGroup').value.trim();
  if (!mode && !user) { toast('请填写权限或属主', false); return; }
  let ok = true, msg = [];
  if (mode) {
    const r = await apiPost('chmod', {path: permPath, mode});
    if (!r.ok) { ok = false; msg.push(r.msg || 'chmod 失败'); }
  }
  if (user) {
    const r = await apiPost('chown', {path: permPath, user, group});
    if (!r.ok) { ok = false; msg.push(r.msg || 'chown 失败'); }
  }
  toast(ok ? '已保存' : msg.join('；'), ok);
  if (ok) { permDlg().hide(); loadFiles(); }
}

/* --- 图片预览 --- */
let ipModal = null;
function previewImage(path, name) {
  document.getElementById('ipName').textContent = name;
  document.getElementById('ipImg').src = `/api/servers/${SID}/preview?path=${encodeURIComponent(path)}`;
  document.getElementById('ipDownload').onclick = () => dl(path);
  ipModal = ipModal || new bootstrap.Modal(document.getElementById('imgPreviewModal'));
  ipModal.show();
}

/* --- 文件搜索（find 深度 3） --- */
let srModal = null;
function searchDlg() {
  srModal = srModal || new bootstrap.Modal(document.getElementById('searchResultsModal'));
  return srModal;
}
async function searchFiles() {
  const q = document.getElementById('fileSearch').value.trim();
  if (!q) { toast('请输入搜索关键字', false); return; }
  const path = document.getElementById('curPath').value.trim() || '/';
  toast('搜索中（含子目录，深度 3，最多 200 条）...');
  const r = await apiGet('search', {path, q});
  if (!r.ok) return;
  document.getElementById('srTitle').textContent = `“${q}” 的搜索结果（${r.results.length} 条）`;
  document.getElementById('srList').innerHTML = r.results.map(x => {
    const isFile = /\.[a-z0-9]{1,8}$/i.test(x.name);
    const act = isFile ? `srOpenFile('${esc(x.path)}', '${esc(x.name)}')` : `srCd('${esc(x.path)}')`;
    return `<a href="javascript:void(0);" class="d-flex align-items-center gap-2 py-1 px-2 border-bottom font-size-13 text-body"
        onclick="${act}"><i class="mdi ${isFile ? 'mdi-file-document-outline text-muted' : 'mdi-folder-outline text-primary'}"></i>
      <span class="ws-mono text-break">${esc(x.path)}</span></a>`;
  }).join('') || '<div class="text-muted text-center py-3">无匹配结果</div>';
  searchDlg().show();
}
function srCd(path) { searchDlg().hide(); cd(path); }
function srOpenFile(path, name) {
  searchDlg().hide();
  if (IMG_RE.test(name)) previewImage(path, name); else viewFile(path, name);
}
setFileView(fileView);

/* --- 文件预览 / 在线编辑（Bootstrap 模态框） --- */
let currentViewPath = null;
let fvEditing = false;
let fvBinary = false;
let fvModal = null;
function fileViewerModal() {
  fvModal = fvModal || new bootstrap.Modal(document.getElementById('fileViewer'));
  return fvModal;
}

async function viewFile(path, name, editAfter) {
  currentViewPath = path;
  setEditMode(false);
  document.getElementById('fvName').textContent = name + '  (' + path + ')';
  document.getElementById('fvContent').textContent = '加载中...';
  fileViewerModal().show();
  const data = await apiGet('file', {path});
  if (data.ok) {
    fvBinary = !!data.binary;
    document.getElementById('fvEditBtn').style.display = fvBinary ? 'none' : '';
    document.getElementById('fvContent').textContent = fvBinary
      ? '(二进制文件，无法预览/编辑，可下载)' : (data.content || '(空文件)');
    if (editAfter && !fvBinary) setEditMode(true);
  } else {
    fvBinary = true;
    document.getElementById('fvEditBtn').style.display = 'none';
    document.getElementById('fvContent').textContent = '无法读取该文件';
  }
}
function setEditMode(on) {
  fvEditing = on;
  document.getElementById('fvEditor').classList.toggle('d-none', !on);
  document.getElementById('fvContent').classList.toggle('d-none', on);
  const btn = document.getElementById('fvEditBtn');
  btn.innerHTML = on ? '<i class="mdi mdi-content-save-outline me-1"></i>保存'
                     : '<i class="mdi mdi-pencil-outline me-1"></i>编辑';
  btn.className = on ? 'btn btn-sm btn-primary waves-effect waves-light' : 'btn btn-sm btn-light waves-effect';
  if (on) {
    const ta = document.getElementById('fvEditor');
    ta.value = document.getElementById('fvContent').textContent;
    ta.focus();
  }
}
async function toggleEdit() {
  if (!fvEditing) { setEditMode(true); return; }
  const content = document.getElementById('fvEditor').value;
  const r = await apiPost('save', {path: currentViewPath, content});
  toast(r.ok ? `💾 ${r.msg || '已保存'}` : `保存失败: ${r.msg || ''}`, r.ok);
  if (r.ok) {
    document.getElementById('fvContent').textContent = content;
    setEditMode(false);
    if (filesLoaded) loadFiles();
  }
}
async function copyDlg(path, name, isDir) {
  const dir = path.slice(0, path.lastIndexOf('/'));
  const def = (dir || '/') + '/副本_' + name;
  const to = prompt(isDir ? '复制目录到：' : '复制文件到：', def);
  if (!to || to === path) return;
  const r = await apiPost('copy', {from: path, to, is_dir: isDir});
  toast(r.ok ? (r.msg || '已复制') : `复制失败: ${r.msg || ''}`, r.ok);
  if (r.ok) loadFiles();
}
function closeViewer() { setEditMode(false); fileViewerModal().hide(); }
function downloadCurrent() { if (currentViewPath) dl(currentViewPath); }

/* --- 上传（拖拽 + 选择，XMLHttpRequest 带进度） --- */
const dropZone = document.getElementById('dropZone');
['dragover', 'dragenter'].forEach(ev => dropZone.addEventListener(ev, e => { e.preventDefault(); dropZone.classList.add('drag'); }));
['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, e => { e.preventDefault(); dropZone.classList.remove('drag'); }));
dropZone.addEventListener('drop', e => uploadFiles(e.dataTransfer.files));
// 防止文件拖放到页面其他区域时浏览器直接跳转（表现为“上传失败”）
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => e.preventDefault());
document.getElementById('fileInput').addEventListener('change', e => { uploadFiles(e.target.files); e.target.value = ''; });

async function uploadFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  const remoteDir = document.getElementById('curPath').value.trim() || '/';
  const bar = document.getElementById('upBar'), fill = bar.firstElementChild;
  const info = document.getElementById('uploadInfo');
  const list = document.getElementById('upList');
  const okNames = [];
  bar.classList.remove('d-none');
  list.classList.remove('d-none');
  list.innerHTML = files.map((f, i) => `
    <div class="d-flex align-items-center gap-2 font-size-12 py-1" id="up-row-${i}">
      <span class="text-truncate" style="max-width:220px" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="text-muted flex-shrink-0">${fmtSize(f.size)}</span>
      <div class="progress ws-progress flex-grow-1"><div class="progress-bar" role="progressbar" style="width:0"></div></div>
      <span class="ws-mono text-muted flex-shrink-0" style="width:44px" id="up-pct-${i}">0%</span>
      <span class="ws-mono text-muted flex-shrink-0" style="width:86px" id="up-spd-${i}"></span>
      <span class="flex-shrink-0" style="width:64px" id="up-st-${i}"><span class="text-muted">等待</span></span>
    </div>`).join('');
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rowFill = document.querySelector(`#up-row-${i} .progress-bar`);
    const pctEl = document.getElementById('up-pct-' + i);
    const spdEl = document.getElementById('up-spd-' + i);
    const stEl = document.getElementById('up-st-' + i);
    stEl.innerHTML = '<span class="text-primary">上传中</span>';
    info.textContent = `上传中 (${i + 1}/${files.length}) ${f.name} (${fmtSize(f.size)})`;
    await new Promise(resolve => {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('path', remoteDir);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/servers/${SID}/upload`);
      xhr.timeout = 600000;
      let lastLoaded = 0, lastT = Date.now();
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) {
          const pct = Math.round(e.loaded * 100 / e.total);
          fill.style.width = pct + '%';
          rowFill.style.width = pct + '%';
          pctEl.textContent = pct + '%';
          const now = Date.now(), dt = (now - lastT) / 1000;
          if (dt >= 0.5) {
            spdEl.textContent = rateStr((e.loaded - lastLoaded) / dt);
            lastLoaded = e.loaded; lastT = now;
          }
          info.textContent = `上传中 (${i + 1}/${files.length}) ${f.name} ${pct}%`;
        }
      };
      const done = (ok, msg) => {
        rowFill.style.width = '100%';
        rowFill.classList.add(ok ? 'bg-success' : 'bg-danger');
        pctEl.textContent = '100%';
        spdEl.textContent = '';
        stEl.innerHTML = ok ? '<span class="text-success">✓ 完成</span>'
                            : `<span class="text-danger" title="${esc(msg || '')}">✕ 失败</span>`;
        resolve();
      };
      xhr.onload = () => {
        let d = {}; try { d = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status !== 200 || !d.ok) {
          const detail = d.msg || xhr.responseText.slice(0, 120) || xhr.statusText;
          toast(`❌ ${f.name}: [HTTP ${xhr.status}] ${detail}`, false);
          done(false, detail);
        } else if (typeof d.size === 'number' && d.size !== f.size) {
          toast(`❌ ${f.name}: 远端大小 ${d.size} 与本地 ${f.size} 不一致`, false);
          done(false, '大小不一致');
        } else {
          okNames.push(f.name);
          done(true);
        }
      };
      xhr.onerror = () => { toast(`${f.name} 上传失败：网络中断或服务不可达`, false); done(false, '网络中断'); };
      xhr.ontimeout = () => { toast(`${f.name} 上传超时`, false); done(false, '超时'); };
      xhr.send(fd);
    });
  }
  info.textContent = `上传完成：成功 ${okNames.length}/${files.length}，刷新列表核对...`;
  const chk = await apiGet('files', {path: remoteDir});
  if (chk.ok) {
    renderEntries(chk);
    const missing = okNames.filter(n => !chk.entries.some(e => e.name === n));
    if (missing.length) {
      toast(`上传成功但列表未显示: ${missing.join(', ')}（实际位于 ${chk.path}）`, false);
    }
  } else {
    toast('上传完成，但列表刷新失败，请手动刷新', false);
  }
  setTimeout(() => { bar.classList.add('d-none'); fill.style.width = '0'; info.textContent = ''; }, 1500);
}

/* ---------------- 网络信息 ---------------- */
async function loadNetwork(manual) {
  if (manual) toast('正在采集网络信息...');
  const r = await fetch(`/api/servers/${SID}/network`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '获取网络信息失败', false); return; }
  const n = r.net;
  document.querySelector('#tblIf tbody').innerHTML = n.ifaces.map(i => `<tr>
    <td><b>${esc(i.name)}</b></td>
    <td><span class="badge badge-soft-${i.state === 'UP' ? 'success' : 'secondary'}">${esc(i.state || '-')}</span></td>
    <td>${i.mtu ?? '-'}</td><td class="ws-mono font-size-12">${esc(i.mac || '-')}</td>
    <td class="ws-mono font-size-12">${(i.addrs || []).map(a => esc(a[0] + '/' + a[1])).join('<br>') || '-'}</td>
    <td class="text-success">${fmtSize(i.rx || 0)}</td>
    <td class="text-primary">${fmtSize(i.tx || 0)}</td></tr>`).join('')
    || '<tr><td colspan="7" class="text-center text-muted py-3">无数据</td></tr>';
  document.querySelector('#tblPorts tbody').innerHTML = n.ports.map(p => `<tr>
    <td>${esc(p.proto)}</td><td>${esc(p.state)}</td><td class="ws-mono font-size-12">${esc(p.local)}</td>
    <td class="text-muted">${esc(p.proc || '-')}</td></tr>`).join('')
    || '<tr><td colspan="4" class="text-center text-muted py-3">无监听端口</td></tr>';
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

/* ---------------- 防火墙 ---------------- */
let FW = null;
const fwRulesPg = {page: 1, size: 12};
async function loadFirewall(manual) {
  if (manual) toast('正在读取防火墙状态...');
  const r = await fetch(`/api/servers/${SID}/firewall`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '获取防火墙信息失败', false); return; }
  FW = r.fw;
  const missing = FW.installed === false;
  document.getElementById('fwMissing').classList.toggle('d-none', !missing);
  const t = document.getElementById('fwType'), s = document.getElementById('fwState');
  t.textContent = '类型: ' + (missing ? '未安装' : FW.type); t.className = 'badge badge-soft-secondary';
  s.textContent = missing ? '未安装' : (FW.active ? '运行中' : '已停用');
  s.className = 'badge badge-soft-' + (missing ? 'warning' : (FW.active ? 'success' : 'danger'));
  const tg = document.getElementById('fwToggle');
  tg.innerHTML = FW.active
    ? '<i class="mdi mdi-stop-circle-outline me-1"></i>停用防火墙'
    : '<i class="mdi mdi-play-outline me-1"></i>启用防火墙';
  tg.className = 'btn btn-sm waves-effect ' + (FW.active ? 'btn-soft-danger' : 'btn-primary');
  tg.style.display = FW.can_toggle && !missing ? '' : 'none';
  document.getElementById('fwNote').textContent = FW.note || '';
  renderFwRules();
  document.getElementById('fwRaw').textContent = FW.raw || '';
}
function renderFwRules() {
  if (!FW) return;
  renderPaged(fwRulesPg, FW.rules || [], '#fwRulesArea', '#tblFw tbody', (rl, i) => `<tr>
    <td>${rl.num ?? ((fwRulesPg.page - 1) * fwRulesPg.size + i + 1)}</td><td><b>${esc(rl.port || '-')}</b></td><td>${esc(rl.proto || '-')}</td>
    <td><span class="badge badge-soft-${/ALLOW|ACCEPT/.test(rl.action) ? 'success' : 'danger'}">${esc(rl.action)}</span></td>
    <td>${esc(rl.dir || 'IN')}</td>
    <td><button class="btn btn-sm btn-soft-danger waves-effect" onclick='fwDel(${JSON.stringify(rl).replace(/'/g, "&#39;")})'><i class="mdi mdi-delete-outline"></i></button></td></tr>`,
    '<tr><td colspan="6" class="text-center text-muted py-3">无端口规则</td></tr>',
    {info: 'fwRulesInfo', pg: 'fwRulesPage', prev: 'fwRulesPrev', next: 'fwRulesNext'}, 38);
}
function fwRulesGo(d) { fwRulesPg.page += d; renderFwRules(); }
async function fwAction(body, okMsg) {
  const r = await fetch(`/api/servers/${SID}/firewall/action`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? okMsg : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok && r.fw) { FW = r.fw; loadFirewall(); }
  return r;
}
function fwAdd() {
  const port = document.getElementById('fwPort').value.trim();
  if (!port) { toast('请输入端口', false); return; }
  fwAction({action: document.getElementById('fwAct').value, port,
            proto: document.getElementById('fwProto').value}, '规则操作完成');
}
function fwDel(rl) {
  if (!confirm(`删除规则：${rl.port}/${rl.proto} ${rl.action} ？`)) return;
  fwAction({action: 'delete', num: rl.num, port: rl.port, proto: rl.proto, rule_action: rl.action}, '规则已删除');
}
function fwToggle() {
  const enabling = !FW.active;
  const warn = enabling
    ? '启用前将自动放行 SSH 端口与 WebSSH 管理端口，避免断开当前连接。继续？'
    : '停用防火墙将移除全部包过滤保护，继续？';
  if (!confirm(warn)) return;
  fwAction({action: enabling ? 'enable' : 'disable'}, '操作完成');
}
async function fwInstall() {
  if (!confirm('检测到目标机未安装防火墙。\n自动安装（apt/apk→ufw，yum/dnf/zypper→firewalld）并启用？\n会先放行 SSH 端口与 WebSSH 管理端口，避免断连。')) return;
  const btn = document.getElementById('fwInstallBtn');
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>安装中...';
  const r = await fetch(`/api/servers/${SID}/firewall/install`, {method: 'POST'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  btn.disabled = false;
  btn.innerHTML = '<i class="mdi mdi-download me-1"></i>自动安装防火墙';
  toast(r.ok ? '防火墙已安装并启用' : ('安装失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadFirewall();
}

/* ---------------- SSH 登录日志 ---------------- */
async function loadSshLog() {
  const [r, br] = await Promise.all([
    fetch(`/api/servers/${SID}/sshlog?lines=300`).then(x => x.json()).catch(e => ({ok: false, msg: e.message})),
    fetch(`/api/servers/${SID}/bans`).then(x => x.json()).catch(() => ({ok: false, bans: []})),
  ]);
  if (!r.ok) { toast(r.msg || '获取 SSH 日志失败', false); return; }
  const L = r.log;
  const bans = br.bans || [];
  const banned = new Set(bans.map(b => b.ip));
  // 已屏蔽 IP 的记录不再展示（含统计与 TOP 榜）
  const events = L.events.filter(e => !banned.has(e.ip));
  const hidden = L.events.length - events.length;
  const fails = events.filter(e => e.type !== 'ok');
  SSH_FAIL_IPS = [...new Set(fails.map(e => e.ip))];  // 供「一键屏蔽失败 IP」使用
  const top = (key) => {
    const m = {};
    fails.forEach(e => { m[e[key]] = (m[e[key]] || 0) + 1; });
    return Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, 5);
  };
  const s = {ok: events.length - fails.length, fail: fails.length,
             top_ips: top('ip'), top_users: top('user')};
  document.getElementById('sshLogSrc').textContent = L.path;
  document.getElementById('sshLogStats').innerHTML = `
    <span class="badge badge-soft-success">成功 ${s.ok}</span>
    <span class="badge badge-soft-danger">失败 ${s.fail}</span>
    <span class="font-size-12 text-muted">最近 300 行认证日志${hidden ? ` · 已隐藏 ${hidden} 条已屏蔽 IP 记录` : ''}</span>`;
  const chips = (arr) => arr.map(([k, n]) =>
    `<span class="badge badge-soft-secondary ws-mono">${esc(k)} ×${n}</span>`).join(' ');
  document.getElementById('sshLogTop').innerHTML =
    (s.top_ips.length ? `<div class="mb-1"><span class="text-muted">失败来源 TOP：</span>${chips(s.top_ips)}</div>` : '') +
    (s.top_users.length ? `<div class="mb-1"><span class="text-muted">被试账户 TOP：</span>${chips(s.top_users)}</div>` : '') +
    (!s.top_ips.length && !s.top_users.length ? '<span class="text-muted">近期无失败记录 ✅</span>' : '');
  SSH_SHOWN = events.slice().reverse();  // 时间倒序：最新在上
  renderSshPage();
  renderBanList(bans);
}
const sshPg = {page: 1, size: 15};
let SSH_SHOWN = [];
const SSH_META = {ok: ['成功', 'success'], fail: ['失败', 'danger'], invalid: ['非法用户', 'warning']};
function renderSshPage() {
  renderPaged(sshPg, SSH_SHOWN, '#sshLogList', '#sshLogList', e => {
    const [label, cls] = SSH_META[e.type] || ['未知', 'secondary'];
    const banBtn = e.type === 'ok' ? '' :
      `<button class="btn btn-sm btn-soft-danger waves-effect flex-shrink-0" title="永久屏蔽该 IP" onclick="banIp('${esc(e.ip)}', 'perm')"><i class="mdi mdi-shield-lock-outline"></i></button>`;
    return `<div class="ws-ssh-row font-size-13">
      <span class="t">${esc(e.time)}</span>
      <span class="badge badge-soft-${cls} flex-shrink-0">${label}</span>
      <span class="who"><b>${esc(e.user)}</b> @ ${esc(e.ip)}${e.port ? ':' + esc(e.port) : ''}</span>
      <span class="text-muted flex-shrink-0">${esc(e.method)}</span>${banBtn}</div>`;
  }, '<div class="text-muted p-3">无 SSH 认证记录</div>',
    {info: 'sshInfo', pg: 'sshPage', prev: 'sshPrev', next: 'sshNext'}, 31);
}
function sshGo(d) { sshPg.page += d; renderSshPage(); }

/* ---------------- IP 屏蔽 ----------------
   屏蔽列表位于防火墙页「已屏蔽 IP」tab（#tblBans），SSH 日志卡内不再展示 */
const BAN_LABEL = {'1h': '1 小时', '5h': '5 小时', '24h': '24 小时', 'perm': '永久'};
let BANS = [], SSH_FAIL_IPS = [];
const banPg = {page: 1, size: 12};
function fmtLeft(exp) {
  if (!exp) return '永久';
  let s = Math.max(0, Math.floor(exp - Date.now() / 1000));
  const h = Math.floor(s / 3600); s %= 3600;
  const m = Math.floor(s / 60);
  return `剩 ${h}h${String(m).padStart(2, '0')}m`;
}
function renderBanList(bans) {
  BANS = bans || [];
  const cnt = document.getElementById('banCount');
  if (cnt) cnt.textContent = BANS.length;
  renderBanPage();
}
function renderBanPage() {
  renderPaged(banPg, BANS, '#banArea', '#tblBans tbody', b => `<tr>
    <td class="ws-mono">${esc(b.ip)}</td>
    <td>${BAN_LABEL[b.duration] || esc(b.duration)}</td>
    <td class="text-muted font-size-12">${b.expire_at ? fmtLeft(b.expire_at) : '-'}</td>
    <td class="text-end"><button class="btn btn-sm btn-soft-secondary waves-effect py-0" title="解除屏蔽" onclick="unbanIp('${esc(b.ip)}')">解除</button></td>
  </tr>`, '<tr><td colspan="4" class="text-center text-muted py-3">暂无已屏蔽 IP</td></tr>',
    {info: 'banInfo', pg: 'banPage', prev: 'banPrev', next: 'banNext'}, 38);
}
function banGo(d) { banPg.page += d; renderBanPage(); }

// 规则/屏蔽 tab 切换、窗口尺寸变化后重算分页（页大小随新高度自适应）
document.querySelectorAll('a[data-bs-toggle="tab"][href="#fwTabRules"], a[data-bs-toggle="tab"][href="#fwTabBans"]')
  .forEach(a => a.addEventListener('shown.bs.tab', () => { renderFwRules(); renderBanPage(); }));
let fwResizeTimer = null;
window.addEventListener('resize', () => {
  if (!document.getElementById('pane-fw').classList.contains('active')) return;
  clearTimeout(fwResizeTimer);
  fwResizeTimer = setTimeout(() => { renderFwRules(); renderBanPage(); renderSshPage(); }, 150);
});
// dur 默认永久；可传 '1h' | '5h' | '24h' | 'perm'
async function banIp(ip, dur = 'perm') {
  ip = String(ip || '').trim();
  if (!ip) { toast('请输入要屏蔽的 IP', false); return; }
  if (!confirm(`屏蔽 ${ip}（${BAN_LABEL[dur] || dur}）？屏蔽期间该 IP 的所有入站连接将被丢弃。`)) return;
  const r = await fetch(`/api/servers/${SID}/bans/add`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ip, duration: dur})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? ('✅ ' + r.msg) : ('屏蔽失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { loadSshLog(); loadFirewall(); loadOvSsh(); }
}
async function unbanIp(ip) {
  if (!confirm(`解除对 ${ip} 的屏蔽？`)) return;
  const r = await fetch(`/api/servers/${SID}/bans/remove`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ip})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? ('✅ ' + r.msg) : ('解除失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { loadSshLog(); loadFirewall(); loadOvSsh(); }
}

/* --- 一键批量：屏蔽登录失败 IP / 解除全部屏蔽 --- */
async function banBatch(action, ips, duration = 'perm') {
  const r = await fetch(`/api/servers/${SID}/bans/batch`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action, ips, duration})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  const fail = (r.results || []).filter(x => !x.ok);
  toast(r.ok ? (fail.length ? `${r.msg}，首个失败: ${fail[0].msg || ''}` : `✅ ${r.msg}`)
             : ('操作失败: ' + (r.msg || '')), r.ok && !fail.length);
  loadSshLog(); loadFirewall(); loadOvSsh();
}
async function banFailedAll() {
  const banned = new Set(BANS.map(b => b.ip));
  const ips = SSH_FAIL_IPS.filter(ip => !banned.has(ip));
  if (!ips.length) { toast('近期没有可屏蔽的登录失败 IP', false); return; }
  if (!confirm(`永久屏蔽以下 ${ips.length} 个登录失败 IP？\n${ips.join('\n')}`)) return;
  await banBatch('add', ips, 'perm');
}
async function unbanAll() {
  if (!BANS.length) { toast('当前没有已屏蔽 IP', false); return; }
  if (!confirm(`解除全部 ${BANS.length} 个已屏蔽 IP？`)) return;
  await banBatch('remove', BANS.map(b => b.ip));
}

/* ---------------- 计划任务 ---------------- */
const CRON_TYPE_LABEL = {shell: 'Shell 脚本', get: 'URL GET', post: 'URL POST'};
const CRON_WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
let cronModal = null, cronLogModal = null;
function cronFormModal() {
  cronModal = cronModal || new bootstrap.Modal(document.getElementById('cronModal'));
  return cronModal;
}
function cronLogDlg() {
  cronLogModal = cronLogModal || new bootstrap.Modal(document.getElementById('cronLogModal'));
  return cronLogModal;
}
function cronDescOf(k, n, h, m, w, md) {
  const pad = x => String(x).padStart(2, '0');
  return {min: `每 ${n} 分钟`, hour: `每 ${n} 小时第 ${m} 分钟`,
    daily: `每天 ${pad(h)}:${pad(m)}`, weekly: `每${CRON_WEEK[w] || '周'} ${pad(h)}:${pad(m)}`,
    monthly: `每月 ${md} 日 ${pad(h)}:${pad(m)}`}[k] || '-';
}
async function loadCrons() {
  const r = await fetch(`/api/servers/${SID}/crons`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  const tb = document.querySelector('#tblCron tbody');
  if (!r.ok) { tb.innerHTML = `<tr><td colspan="6" class="text-center text-danger py-3">${esc(r.msg || '加载失败')}</td></tr>`; return; }
  tb.innerHTML = r.tasks.map(t => `<tr>
    <td><b>${esc(t.name)}</b></td>
    <td><span class="badge badge-soft-secondary">${CRON_TYPE_LABEL[t.type] || t.type}</span></td>
    <td class="text-muted">${esc(cronDescOf(t.kind, t.every_n, t.hour, t.minute, t.weekday, t.monthday))}
      <br><span class="ws-mono font-size-11">${esc(t.expr || '')}</span></td>
    <td><span class="badge badge-soft-${t.enabled ? 'success' : 'danger'}">${t.enabled ? '正常' : '停用'}</span></td>
    <td class="text-muted font-size-13">${t.last_run ? new Date(t.last_run * 1000).toLocaleString() : '--'}</td>
    <td><div class="d-flex gap-1 flex-wrap">
      <button class="btn btn-sm btn-light waves-effect" onclick="cronRun(${t.id})">执行</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="cronLogOpen(${t.id}, '${esc(t.name)}')">日志</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="openCronForm(${t.id})">编辑</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="cronToggle(${t.id}, ${t.enabled ? 0 : 1})">${t.enabled ? '停用' : '启用'}</button>
      <button class="btn btn-sm btn-soft-danger waves-effect" onclick="cronDel(${t.id}, '${esc(t.name)}')">删除</button>
    </div></td></tr>`).join('')
    || '<tr><td colspan="6" class="text-center text-muted py-4">暂无计划任务，点击右上角「添加任务」</td></tr>';
}
let cronEditId = null;
let cronLogId = null;
function cronTypeChange() {
  const t = document.getElementById('cType').value;
  document.getElementById('fContent').classList.toggle('d-none', t !== 'shell');
  document.getElementById('fUrl').classList.toggle('d-none', t === 'shell');
  document.getElementById('fPost').classList.toggle('d-none', t !== 'post');
}
function cronKindChange() {
  const k = document.getElementById('cKind').value;
  const showIt = (id, on) => {
    const el = document.getElementById(id);
    el.classList.toggle('d-none', !on);
    const lb = el.nextElementSibling;
    if (lb && lb.tagName === 'SPAN') lb.classList.toggle('d-none', !on);
  };
  document.getElementById('cEvery').classList.toggle('d-none', !(k === 'min' || k === 'hour'));
  document.getElementById('cWeek').classList.toggle('d-none', k !== 'weekly');
  document.getElementById('cMonthday').classList.toggle('d-none', k !== 'monthly');
  showIt('cHour', k !== 'min' && k !== 'hour');
  showIt('cMin', k !== 'min');
  document.getElementById('cDesc').textContent = '执行周期：' + cronDescOf(
    k, +document.getElementById('cEvery').value || 1, +document.getElementById('cHour').value || 0,
    +document.getElementById('cMin').value || 0, +document.getElementById('cWeek').value || 0,
    +document.getElementById('cMonthday').value || 1);
}
async function openCronForm(id) {
  cronEditId = id || null;
  document.getElementById('cronTitle').textContent = id ? '编辑计划任务' : '添加计划任务';
  let t = {type: 'shell', name: '', kind: 'daily', every_n: 5, hour: 1, minute: 30,
           weekday: 1, monthday: 1, enabled: 1, content: '', post_data: ''};
  if (id) {
    const r = await fetch(`/api/servers/${SID}/crons`).then(x => x.json()).catch(() => ({tasks: []}));
    t = (r.tasks || []).find(x => x.id === id) || t;
  }
  document.getElementById('cType').value = t.type;
  document.getElementById('cName').value = t.name;
  document.getElementById('cKind').value = t.kind;
  document.getElementById('cEvery').value = t.every_n;
  document.getElementById('cWeek').value = t.weekday;
  document.getElementById('cMonthday').value = t.monthday;
  document.getElementById('cHour').value = t.hour;
  document.getElementById('cMin').value = t.minute;
  document.getElementById('cContent').value = t.type === 'shell' ? t.content : '';
  document.getElementById('cUrl').value = t.type !== 'shell' ? t.content : '';
  document.getElementById('cPostData').value = t.post_data || '';
  document.getElementById('cEnabled').checked = !!t.enabled;
  cronTypeChange(); cronKindChange();
  cronFormModal().show();
}
function closeCronForm() { cronFormModal().hide(); }
async function saveCron() {
  const body = {
    name: document.getElementById('cName').value.trim(),
    type: document.getElementById('cType').value,
    kind: document.getElementById('cKind').value,
    every_n: +document.getElementById('cEvery').value || 1,
    hour: +document.getElementById('cHour').value || 0,
    minute: +document.getElementById('cMin').value || 0,
    weekday: +document.getElementById('cWeek').value || 0,
    monthday: +document.getElementById('cMonthday').value || 1,
    enabled: document.getElementById('cEnabled').checked,
    content: document.getElementById('cType').value === 'shell'
      ? document.getElementById('cContent').value
      : document.getElementById('cUrl').value.trim(),
    post_data: document.getElementById('cPostData').value,
  };
  const r = await fetch(cronEditId ? `/api/servers/${SID}/crons/${cronEditId}` : `/api/servers/${SID}/crons`, {
    method: cronEditId ? 'PUT' : 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? '✅ 已保存并同步到 crontab' : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { closeCronForm(); loadCrons(); }
}
async function cronToggle(id, enabled) {
  const r = await fetch(`/api/servers/${SID}/crons/${id}/toggle`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({enabled})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? (enabled ? '已启用' : '已停用') : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadCrons();
}
async function cronRun(id) {
  toast('正在执行任务...');
  const r = await fetch(`/api/servers/${SID}/crons/${id}/run`, {method: 'POST'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (r.ok) {
    document.getElementById('cronLogView').textContent = r.output || '(无输出)';
    document.getElementById('cronLogTitle').textContent = '执行输出';
    cronLogDlg().show();
    loadCrons();
  } else toast('执行失败: ' + (r.msg || ''), false);
}
function cronLogOpen(id, name) {
  cronLogId = id;
  document.getElementById('cronLogTitle').textContent = '任务日志: ' + name;
  cronLogDlg().show();
  loadCronLog();
}
async function loadCronLog() {
  if (!cronLogId) return;
  const r = await fetch(`/api/servers/${SID}/crons/${cronLogId}/log?lines=300`)
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  document.getElementById('cronLogView').textContent = r.ok ? r.content : ('读取失败: ' + (r.msg || ''));
}
async function cronDel(id, name) {
  if (!confirm(`删除任务「${name}」？将同时移除远端 crontab 条目与脚本`)) return;
  const r = await fetch(`/api/servers/${SID}/crons/${id}`, {method: 'DELETE'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? '已删除' : ('删除失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadCrons();
}

/* ---------------- 网络设置 ---------------- */
let NC = null;
async function loadNetconf() {
  const r = await fetch(`/api/servers/${SID}/netconf`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '获取网络配置失败', false); return; }
  NC = r.conf;
  document.getElementById('ncMgr').textContent = '配置方式: ' + NC.manager;
  document.getElementById('ncHost').value = NC.hostname || '';
  const sel = document.getElementById('ncIf');
  sel.innerHTML = NC.ifaces.filter(i => i.name !== 'lo').map(i => {
    const v4 = (i.addrs || []).find(a => !String(a[0]).includes(':'));
    return `<option value="${esc(i.name)}"${i.name === NC.def_if ? ' selected' : ''}>${esc(i.name)}${v4 ? ' (' + esc(v4[0]) + ')' : ''}</option>`;
  }).join('');
  sel.onchange = () => fillNc(sel.value);
  document.getElementById('ncRaw').textContent = NC.raw || '(无)';
  fillNc(NC.def_if);
}
function fillNc(name) {
  if (!NC) return;
  const i = NC.ifaces.find(x => x.name === name);
  const v4 = i && (i.addrs || []).find(a => !String(a[0]).includes(':') && a[0] !== '127.0.0.1');
  document.getElementById('ncAddr').value = v4 ? v4[0] : '';
  document.getElementById('ncPrefix').value = v4 ? v4[1] : 24;
  document.getElementById('ncGw').value = NC.gateway || '';
  document.getElementById('ncDns').value = (NC.dns || []).join(', ');
}
async function ncApply() {
  if (!confirm('应用网络配置可能短暂中断 SSH 连接（系统会先备份原配置）。继续？')) return;
  const body = {
    hostname: document.getElementById('ncHost').value.trim(),
    iface: document.getElementById('ncIf').value,
    address: document.getElementById('ncAddr').value.trim(),
    prefix: +document.getElementById('ncPrefix').value || 24,
    gateway: document.getElementById('ncGw').value.trim(),
    dns: document.getElementById('ncDns').value.split(/[,，\s]+/).filter(Boolean),
  };
  const r = await fetch(`/api/servers/${SID}/netconf/apply`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body)}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? ('✅ ' + (r.msg || '已应用')) : ('应用失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(() => { loadNetconf(); loadNetwork(); }, 2000);
}

/* ---------------- 日志查看 ---------------- */
let LOG_RAW = '';
let logTimer = null;
let logsInited = false;
async function initLogs() {
  const r = await fetch(`/api/servers/${SID}/logs/list`).then(x => x.json()).catch(() => ({ok: false}));
  const opts = ['dmesg', 'journal', ...(r.ok ? r.files : [])];
  document.getElementById('logPick').innerHTML =
    opts.map(o => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
  const def = opts.find(o => /syslog|messages/.test(o)) || opts[0] || '/var/log/syslog';
  document.getElementById('logPath').value = def;
  document.getElementById('logPick').value = def;
}
async function loadLogs() {
  const path = document.getElementById('logPath').value.trim();
  const lines = +document.getElementById('logLines').value;
  if (!path) return;
  const r = await fetch(`/api/servers/${SID}/logs?path=${encodeURIComponent(path)}&lines=${lines}`)
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '读取日志失败', false); return; }
  LOG_RAW = r.content;
  renderLog();
}
function renderLog() {
  const f = document.getElementById('logFilter').value;
  const el = document.getElementById('logView');
  el.textContent = f ? LOG_RAW.split('\n').filter(l => l.includes(f)).join('\n') || '(无匹配行)' : (LOG_RAW || '(空)');
  el.scrollTop = el.scrollHeight;
}
function logAutoToggle() {
  if (document.getElementById('logAuto').checked) logTimer = setInterval(loadLogs, 5000);
  else { clearInterval(logTimer); logTimer = null; }
}

/* ---------------- 设备总览 ---------------- */
let ovTimer = null, ovPrevNets = null, ovPrevT = 0, ovHist = [], OV = null;
let ovChartMode = 'net';
let ovRangeMode = 'live', OV_HIST = [], lastHistFetch = 0;
function startOverview() { loadOverview(); ovTimer = setInterval(loadOverview, 5000); }
function stopOverview() { if (ovTimer) { clearInterval(ovTimer); ovTimer = null; } }

/* --- 历史范围切换（实时 / 1h / 24h / 7d） --- */
async function ovRangeChange() {
  ovRangeMode = document.getElementById('ovRange').value;
  document.getElementById('ovIfSelWrap').classList.toggle('d-none', ovChartMode !== 'net' || ovRangeMode !== 'live');
  if (ovRangeMode !== 'live') await loadHistory();
  renderChips(); drawOvChart();
}
async function loadHistory() {
  lastHistFetch = Date.now();
  const r = await fetch(`/api/servers/${SID}/history?range=${ovRangeMode}`)
    .then(x => x.json()).catch(() => ({ok: false}));
  if (r.ok) { OV_HIST = r.points || []; renderChips(); drawOvChart(); }
}
function histTime(ts) {
  const d = new Date(ts * 1000);
  const hm = d.toTimeString().slice(0, 5);
  return ovRangeMode === '7d' ? `${d.getMonth() + 1}/${d.getDate()} ${hm}` : hm;
}
// 统一实时/历史点形状；历史 rx/tx 为累计值，相邻差分换算速率
function chartPts() {
  if (ovRangeMode === 'live') return ovHist;
  return OV_HIST.map((p, i) => {
    const prev = OV_HIST[i - 1];
    const dt = prev ? Math.max(1, p.ts - prev.ts) : 60;
    const rate = (cur, old) => prev && cur >= old ? (cur - old) / dt : 0;
    return {time: histTime(p.ts),
            nets: {all: {rx: rate(p.rx, prev ? prev.rx : 0), tx: rate(p.tx, prev ? prev.tx : 0)}},
            io: {r: 0, w: 0}, load: [p.load1 || 0, 0, 0],
            cum: {rx: p.rx, tx: p.tx, r: 0, w: 0},
            cpu: p.cpu, mem: p.mem, disk: p.disk};
  });
}
function rateStr(b) {
  if (b < 1024) return b.toFixed(0) + ' B/s';
  if (b < 1048576) return (b / 1024).toFixed(1) + ' KB/s';
  return (b / 1048576).toFixed(1) + ' MB/s';
}
// 读取 Minia 主题变量，保证图表在深色模式下同样清晰
function themeColor(varName, fallback) {
  const v = getComputedStyle(document.body).getPropertyValue(varName).trim();
  return v || fallback;
}
function ovChartTab(m) {
  ovChartMode = m;
  document.getElementById('tabNet').classList.toggle('active', m === 'net');
  document.getElementById('tabIo').classList.toggle('active', m === 'io');
  document.getElementById('tabLoad').classList.toggle('active', m === 'load');
  document.getElementById('ovIfSelWrap').classList.toggle('d-none', m !== 'net' || ovRangeMode !== 'live');
  document.getElementById('ovLoadNow').classList.toggle('d-none', m !== 'load');
  renderChips(); drawOvChart();
}
async function loadOverview() {
  const r = await fetch(`/api/servers/${SID}/stats`).then(x => x.json()).catch(() => ({ok: false}));
  if (!r.ok || !document.getElementById('pane-overview').classList.contains('active')) return;
  OV = r.stats;
  const now = Date.now();
  const rates = {};
  if (ovPrevNets && now - ovPrevT > 500) {
    const dt = (now - ovPrevT) / 1000;
    (OV.nets || []).forEach(n => {
      const p = ovPrevNets[n.iface];
      if (p && n.iface !== 'lo')
        rates[n.iface] = {rx: Math.max(0, (n.rx - p.rx) / dt), tx: Math.max(0, (n.tx - p.tx) / dt)};
    });
  }
  ovPrevNets = Object.fromEntries((OV.nets || []).map(n => [n.iface, n]));
  ovPrevT = now;
  const io = OV.io || {read_rate: 0, write_rate: 0, read_total: 0, write_total: 0};
  const cumRx = (OV.nets || []).filter(n => n.iface !== 'lo').reduce((a, n) => a + n.rx, 0);
  const cumTx = (OV.nets || []).filter(n => n.iface !== 'lo').reduce((a, n) => a + n.tx, 0);
  ovHist.push({time: new Date().toTimeString().slice(0, 8), nets: rates,
               io: {r: io.read_rate, w: io.write_rate},
               load: (OV.load || ['0', '0', '0']).map(Number),
               cum: {rx: cumRx, tx: cumTx, r: io.read_total, w: io.write_total}});
  if (ovHist.length > 60) ovHist.shift();
  if (ovRangeMode !== 'live' && Date.now() - lastHistFetch > 60000) loadHistory();
  renderOverview();
  loadOvSsh();
}
function ovRingSvg(pct, color) {
  const c = 2 * Math.PI * 35;
  const v = Math.max(0, Math.min(100, pct || 0));
  const col = color || '#2AB57D';
  const track = themeColor('--bs-border-color', '#eceef2');
  return `<svg width="86" height="86" viewBox="0 0 86 86">
    <circle cx="43" cy="43" r="35" fill="none" stroke="${track}" stroke-width="7"/>
    <circle cx="43" cy="43" r="35" fill="none" stroke="${col}" stroke-width="7" stroke-linecap="round"
      stroke-dasharray="${(c * v / 100).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 43 43)"/></svg>
    <span class="pct" style="color:${col}">${Math.round(v)}<i>%</i></span>`;
}
function renderOverview() {
  const s = OV;
  const mem = s.mem || {percent: 0, used: 0, total: 0};
  const root = (s.disks || []).find(d => d.mount === '/') || (s.disks || [])[0] || {percent: 0, used: 0, total: 0};
  const load1 = parseFloat((s.load || ['0'])[0]) || 0;
  const loadPct = s.cpu_count ? Math.min(100, load1 * 100 / s.cpu_count) : 0;
  const loadTxt = loadPct < 50 ? '运行流畅' : loadPct < 80 ? '负载偏高' : '负载过高';
  const upCard = `<div class="card"><div class="card-body ws-ring ws-plain">
    <div class="flex-grow-1 overflow-hidden">
      <div class="ws-k">运行时间</div>
      <div class="ws-v" style="font-size:21px" title="${esc(s.uptime || '')}">${esc(s.uptime || '-')}</div>
      <div class="ws-sub" title="${esc(s.os || '')}">${esc(s.os || '-')}</div>
      <div class="ws-sub">主机 ${esc(s.hostname || '')}</div>
    </div></div></div>`;
  const ringCol = p => p < 60 ? '#2AB57D' : p <= 80 ? '#F1B44C' : '#FD625E';
  document.getElementById('ovRings').innerHTML = upCard + [
    ['负载', loadTxt, loadPct, ''],
    ['CPU', `${s.cpu_count || 0}核心`, s.cpu_percent, s.model || ''],
    ['内存', `${fmtSize(mem.used)} / ${fmtSize(mem.total)}`, mem.percent, ''],
    ['磁盘', `${fmtSize(root.used)} / ${fmtSize(root.total)}`, root.percent, `挂载 ${root.mount || '/'}`],
  ].map(([k, v, p, sub]) => `<div class="card"><div class="card-body ws-ring">
    <div class="flex-grow-1 overflow-hidden">
      <div class="ws-k">${k}</div>
      <div class="ws-v" title="${esc(String(v))}">${esc(String(v))}</div>
      ${sub ? `<div class="ws-sub" title="${esc(sub)}">${esc(sub)}</div>` : ''}
    </div><div class="ws-rg">${ovRingSvg(p, ringCol(p))}</div></div></div>`).join('');
  const sel = document.getElementById('ovIfSel');
  const cur = sel.value || 'all';
  sel.innerHTML = '<option value="all">全部</option>' + (s.nets || []).filter(n => n.iface !== 'lo')
    .map(n => `<option value="${esc(n.iface)}">${esc(n.iface)}</option>`).join('');
  sel.value = cur;
  const procRows = rows => (rows || []).map(p => `<tr>
    <td>${esc(p.pid)}</td><td>${esc(p.cpu)}</td><td>${esc(p.mem)}</td><td>${esc(p.user)}</td>
    <td class="ws-cmd text-muted" title="${esc(p.cmd)}">${esc(p.cmd)}</td>
    <td><button class="btn btn-sm btn-soft-danger waves-effect" onclick="killProc(${parseInt(p.pid, 10)}, '${esc(p.cmd)}')">结束</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="text-center text-muted py-3">暂无数据</td></tr>';
  document.querySelector('#ovTopCpu tbody').innerHTML = procRows(s.top_cpu);
  document.querySelector('#ovTopMem tbody').innerHTML = procRows(s.top_mem);
  const ld = s.load || ['-', '-', '-'];
  document.getElementById('ovLoadNow').innerHTML =
    `<span class="text-success">1m ${ld[0]}</span> · <span style="color:#F79F3F">5m ${ld[1]}</span> · <span class="text-primary">15m ${ld[2]}</span>`;
  renderChips(); drawOvChart();
}
async function killProc(pid, cmd) {
  if (!confirm(`结束进程 PID ${pid}？\n命令：${cmd}\n\n将发送 SIGTERM 信号；结束关键进程可能影响服务或当前连接。`)) return;
  const r = await fetch(`/api/servers/${SID}/process/kill`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({pid})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? ('✅ ' + r.msg) : ('结束失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(loadOverview, 1500);
}
function ovSeries() {
  const pts = chartPts();
  if (ovChartMode === 'net') {
    const sel = ovRangeMode !== 'live' ? 'all' : (document.getElementById('ovIfSel').value || 'all');
    return {
      a: pts.map(h => sel === 'all' ? Object.values(h.nets).reduce((x, v) => x + v.rx, 0) : (h.nets[sel] ? h.nets[sel].rx : 0)),
      b: pts.map(h => sel === 'all' ? Object.values(h.nets).reduce((x, v) => x + v.tx, 0) : (h.nets[sel] ? h.nets[sel].tx : 0)),
    };
  }
  return {a: pts.map(h => h.io.r), b: pts.map(h => h.io.w)};
}
function renderChips() {
  const pts = chartPts();
  const last = pts[pts.length - 1];
  if (!last) return;
  let items;
  if (ovRangeMode !== 'live') {
    items = [
      ['#2AB57D', 'CPU', (last.cpu || 0) + '%'], ['#F79F3F', '内存', (last.mem || 0) + '%'],
      ['#5156BE', '磁盘', (last.disk || 0) + '%'], ['none', '负载1m', Number(last.load[0]).toFixed(2)],
    ];
  } else if (ovChartMode === 'load') {
    const ld = last.load || [0, 0, 0];
    items = [
      ['#2AB57D', '1分钟', Number(ld[0]).toFixed(2)], ['#F79F3F', '5分钟', Number(ld[1]).toFixed(2)],
      ['#5156BE', '15分钟', Number(ld[2]).toFixed(2)], ['none', 'CPU核心', String((OV && OV.cpu_count) || 0)],
    ];
  } else {
    const {a, b} = ovSeries();
    const la = a[a.length - 1] || 0, lb = b[b.length - 1] || 0;
    items = ovChartMode === 'net' ? [
      ['#2AB57D', '下行', rateStr(la)], ['#F79F3F', '上行', rateStr(lb)],
      ['none', '总接收', fmtSize(last.cum.rx)], ['none', '总发送', fmtSize(last.cum.tx)],
    ] : [
      ['#2AB57D', '读取', rateStr(la)], ['#F79F3F', '写入', rateStr(lb)],
      ['none', '总读取', fmtSize(last.cum.r)], ['none', '总写入', fmtSize(last.cum.w)],
    ];
  }
  document.getElementById('ovChips').innerHTML = items.map(([c, k, v]) =>
    `<div class="col-6 col-xl-3"><div class="border rounded px-2 py-1 d-flex align-items-center font-size-12 text-muted">
      ${c !== 'none' ? `<span class="ws-dot me-2" style="background:${c}"></span>` : ''}
      <span class="text-truncate">${k}</span><b class="ms-auto ps-2 text-body font-size-13">${v}</b></div></div>`).join('');
}
function drawOvChart() {
  const cv = document.getElementById('ovChart');
  if (!cv || !cv.clientWidth) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = Math.max(110, cv.clientHeight || 150);
  cv.width = w * dpr; cv.height = h * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);
  const pts = chartPts();
  const hist = ovRangeMode !== 'live';
  const centerMsg = t => {
    ctx.fillStyle = themeColor('--bs-secondary-color', '#74788D');
    ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(t, w / 2, h / 2);
    ctx.textAlign = 'start';
  };
  if (hist && ovChartMode === 'io') { centerMsg('磁盘 IO 未做历史采样，请切换到「实时」范围查看'); return; }
  const isLoad = ovChartMode === 'load';
  let series, colors, fills, fmtY;
  if (isLoad) {
    series = hist ? [pts.map(p => p.load[0])]
                  : [0, 1, 2].map(i => pts.map(p => (p.load || [0, 0, 0])[i] || 0));
    colors = hist ? ['#2AB57D'] : ['#2AB57D', '#F79F3F', '#5156BE'];
    fills = series.map(() => null);
    fmtY = v => v.toFixed(1);
  } else {
    const {a, b} = ovSeries();
    series = [b, a];
    colors = ['#F79F3F', '#2AB57D'];
    fills = ['rgba(247,159,63,.22)', 'rgba(42,181,125,.18)'];
    fmtY = v => rateStr(v).replace('/s', '');
  }
  if (series[0].length < 2) {
    if (hist) centerMsg('暂无历史采样数据（采样周期 60s，请稍候）');
    return;
  }
  const gridColor = themeColor('--bs-border-color', '#E9E9EF');
  const textColor = themeColor('--bs-secondary-color', '#74788D');
  const padL = 56, padB = 22, padT = 8;
  const cw = w - padL - 8, ch = h - padB - padT;
  const max = Math.max(isLoad ? 1 : 1024, ...series.flat()) * 1.15;
  ctx.font = '11px Consolas, monospace';
  ctx.strokeStyle = gridColor;
  ctx.setLineDash([4, 4]);
  for (let i = 0; i <= 4; i++) {
    const y = padT + ch - ch * i / 4;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - 8, y); ctx.stroke();
    ctx.fillStyle = textColor;
    ctx.fillText(fmtY(max * i / 4), 4, y + 4);
  }
  ctx.setLineDash([]);
  const n = series[0].length;
  const x = i => padL + cw * i / Math.max(1, n - 1);
  const y = v => padT + ch - (v / max) * ch;
  series.forEach((arr, si) => {
    ctx.beginPath();
    arr.forEach((v, i) => i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v)));
    ctx.strokeStyle = colors[si]; ctx.lineWidth = 1.6; ctx.stroke();
    if (fills[si]) {
      ctx.lineTo(x(n - 1), padT + ch); ctx.lineTo(x(0), padT + ch); ctx.closePath();
      ctx.fillStyle = fills[si]; ctx.fill();
    }
  });
  ctx.fillStyle = textColor; ctx.textAlign = 'center';
  const step = Math.max(1, Math.ceil(62 * (n - 1) / cw));  // 保证相邻时间标签间距≥62px，避免重叠
  for (let i = n - 1; i >= 0; i -= step)
    ctx.fillText(pts[i].time, Math.min(Math.max(x(i), padL + 27), w - 30), h - 6);
  ctx.textAlign = 'start';
}
async function loadOvSsh() {
  const [r, br] = await Promise.all([
    fetch(`/api/servers/${SID}/sshlog?lines=150`).then(x => x.json()).catch(() => ({ok: false})),
    fetch(`/api/servers/${SID}/bans`).then(x => x.json()).catch(() => ({ok: false, bans: []})),
  ]);
  if (!r.ok || !document.getElementById('pane-overview').classList.contains('active')) return;
  const L = r.log;
  const banned = new Set((br.bans || []).map(b => b.ip));
  const events = L.events.filter(e => !banned.has(e.ip));
  const st = L.stats;
  document.getElementById('ovSshStat').innerHTML =
    `<span class="text-success">成功 ${st.ok}</span>&nbsp; <span class="text-danger">失败 ${st.fail}</span>`;
  const meta = {ok: ['成功', 'success'], fail: ['失败', 'danger'], invalid: ['非法', 'warning']};
  document.getElementById('ovSshList').innerHTML = events.slice().reverse().slice(0, 60).map(e => {
    const [label, cls] = meta[e.type] || ['未知', 'secondary'];
    const banBtn = e.type === 'ok' ? '' :
      `<button class="btn btn-sm btn-soft-danger waves-effect flex-shrink-0 py-0 ms-auto" title="永久屏蔽该 IP" onclick="banIp('${esc(e.ip)}', 'perm')"><i class="mdi mdi-shield-lock-outline"></i></button>`;
    return `<div class="ws-ssh-row"><span class="t">${esc(e.time)}</span>
      <span class="badge badge-soft-${cls} flex-shrink-0">${label}</span>
      <span class="who" title="${esc(e.user)}@${esc(e.ip)}"><b>${esc(e.user)}</b> @ ${esc(e.ip)}</span>${banBtn}</div>`;
  }).join('') || '<div class="text-muted p-3 font-size-13">无 SSH 认证记录</div>';
}

// 主题（明/暗、侧边栏配色）切换后重绘图表，保证配色跟随 Minia 主题
new MutationObserver(() => { if (OV) drawOvChart(); })
  .observe(document.body, {attributes: true, attributeFilter: ['data-bs-theme']});

/* ---------------- 终端个性化 / 全屏 ---------------- */
let tsModal = null;
function openTermSettings() {
  const p = termPrefs();
  document.getElementById('tsFontSize').value = Math.min(24, Math.max(12, +p.fontSize || 14));
  document.getElementById('tsFont').value = p.fontFamily || TERM_DEFAULT_FONT;
  document.getElementById('tsTheme').value = p.theme || 'dark';
  document.getElementById('tsCursor').value = p.cursorStyle || 'block';
  tsModal = tsModal || new bootstrap.Modal(document.getElementById('termSettingsModal'));
  tsModal.show();
}
function saveTermSettings() {
  const p = {
    fontSize: Math.min(24, Math.max(12, +document.getElementById('tsFontSize').value || 14)),
    fontFamily: document.getElementById('tsFont').value,
    theme: document.getElementById('tsTheme').value,
    cursorStyle: document.getElementById('tsCursor').value,
  };
  localStorage.setItem('ws_term_prefs', JSON.stringify(p));
  const opt = termOptions();
  termSessions.forEach(s => {
    s.term.options.fontSize = opt.fontSize;
    s.term.options.fontFamily = opt.fontFamily;
    s.term.options.cursorStyle = opt.cursorStyle;
    s.term.options.theme = opt.theme;
  });
  tsModal.hide();
  fitActive();
  toast('终端设置已应用');
}
function termFullscreen() {
  const el = document.getElementById('termCard');
  if (document.fullscreenElement) document.exitFullscreen();
  else if (el.requestFullscreen) el.requestFullscreen();
}
document.addEventListener('fullscreenchange', () => setTimeout(fitActive, 60));

/* ---------------- 快捷命令片段 ---------------- */
let SNIPPETS = [], snModal = null;
async function loadSnippetMenu() {
  const r = await fetch('/api/snippets').then(x => x.json()).catch(() => ({ok: false}));
  SNIPPETS = r.ok ? (r.snippets || []) : [];
  document.getElementById('snippetMenu').innerHTML = (SNIPPETS.map(s => `
    <a class="dropdown-item d-flex align-items-center gap-2" href="javascript:void(0);" onclick="sendSnippet(${s.id})">
      <span class="text-truncate" style="max-width:140px">${esc(s.name)}</span>
      <span class="ws-mono font-size-11 text-muted text-truncate ms-auto" style="max-width:180px">${esc(s.content)}</span>
    </a>`).join('') || '<span class="dropdown-item-text text-muted font-size-12">暂无片段</span>') +
    '<div class="dropdown-divider"></div>' +
    '<a class="dropdown-item font-size-13" href="javascript:void(0);" onclick="openSnippetMgr()"><i class="mdi mdi-cog-outline me-1"></i>管理片段</a>';
}
function sendSnippet(id) {
  const s = SNIPPETS.find(x => x.id === id);
  if (!s || !activeTerm) return;
  wsSend(activeTerm, {type: 'input', data: s.content});  // 不自动回车，便于检查
  activeTerm.term.focus();
}
function snipMgrDlg() {
  snModal = snModal || new bootstrap.Modal(document.getElementById('snippetMgrModal'));
  return snModal;
}
function openSnippetMgr() { renderSnipList(); snipMgrDlg().show(); }
function renderSnipList() {
  document.getElementById('snipList').innerHTML = SNIPPETS.map(s => `
    <div class="d-flex align-items-center gap-2 px-3 py-2 border-bottom font-size-13">
      <b class="flex-shrink-0">${esc(s.name)}</b>
      <span class="ws-mono text-muted text-truncate flex-grow-1" title="${esc(s.content)}">${esc(s.content)}</span>
      <button class="btn btn-sm btn-soft-danger waves-effect flex-shrink-0" onclick="delSnippet(${s.id})"><i class="mdi mdi-delete-outline"></i></button>
    </div>`).join('') || '<div class="text-muted text-center py-3 font-size-13">暂无片段，请在下方添加</div>';
}
async function addSnippet() {
  const name = document.getElementById('snName').value.trim();
  const content = document.getElementById('snContent').value.trim();
  if (!name || !content) { toast('名称与命令内容必填', false); return; }
  const r = await fetch('/api/snippets', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({name, content})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? '已添加' : (r.msg || '添加失败'), r.ok);
  if (r.ok) {
    document.getElementById('snName').value = '';
    document.getElementById('snContent').value = '';
    await loadSnippetMenu();
    renderSnipList();
  }
}
async function delSnippet(id) {
  if (!confirm('删除该快捷命令片段？')) return;
  const r = await fetch('/api/snippets/' + id, {method: 'DELETE'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? '已删除' : (r.msg || '删除失败'), r.ok);
  if (r.ok) { await loadSnippetMenu(); renderSnipList(); }
}

/* ---------------- systemd 服务管理 ---------------- */
let SERVICES = [], svcLoaded = false;
async function loadServices(manual) {
  if (manual) toast('正在读取服务列表...');
  svcLoaded = true;
  document.querySelector('#tblSvc tbody').innerHTML = WS_SKELETON(6);
  const r = await fetch(`/api/servers/${SID}/services`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) {
    svcLoaded = false;
    document.querySelector('#tblSvc tbody').innerHTML =
      `<tr><td colspan="6" class="text-center text-danger py-4">${esc(r.msg || '加载失败（可能不支持 systemd）')}</td></tr>`;
    return;
  }
  SERVICES = r.services || [];
  document.getElementById('svcCount').textContent = SERVICES.length + ' 个';
  renderServices();
}
function renderServices() {
  const q = document.getElementById('svcFilter').value.trim().toLowerCase();
  const runOnly = document.getElementById('svcRunningOnly').checked;
  const rows = SERVICES.filter(s =>
    (!q || s.name.toLowerCase().includes(q) || (s.desc || '').toLowerCase().includes(q)) &&
    (!runOnly || s.sub === 'running'));
  document.querySelector('#tblSvc tbody').innerHTML = rows.map(s => {
    const actCls = s.active === 'active' ? 'success' : s.active === 'failed' ? 'danger' : 'secondary';
    return `<tr>
      <td class="ws-mono font-size-12"><b>${esc(s.name)}</b></td>
      <td><span class="badge badge-soft-${s.load === 'loaded' ? 'secondary' : 'warning'}">${esc(s.load)}</span></td>
      <td><span class="badge badge-soft-${actCls}">${esc(s.active)}</span></td>
      <td class="font-size-12 text-muted">${esc(s.sub)}</td>
      <td class="font-size-12 text-muted ws-cmd" title="${esc(s.desc)}">${esc(s.desc)}</td>
      <td><div class="d-flex gap-1 flex-wrap">
        <button class="btn btn-sm btn-light waves-effect" onclick="svcAction('${esc(s.name)}', 'start')">启动</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="svcAction('${esc(s.name)}', 'stop')">停止</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="svcAction('${esc(s.name)}', 'restart')">重启</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="svcAction('${esc(s.name)}', 'enable')">自启</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="svcAction('${esc(s.name)}', 'disable')">禁启</button>
      </div></td></tr>`;
  }).join('') || '<tr><td colspan="6" class="text-center text-muted py-4">无匹配服务</td></tr>';
}
async function svcAction(name, action) {
  if (['stop', 'restart', 'disable'].includes(action) &&
      !confirm(`对 ${name} 执行 ${action}？停止关键服务可能影响系统或当前连接。`)) return;
  toast(`正在执行 ${action} ${name}...`);
  const r = await apiPost('services/action', {name, action});
  toast(r.ok ? (r.msg || '操作完成') : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(() => loadServices(), 1200);
}

/* ---------------- Docker 管理 ---------------- */
let dkLoaded = false, dkReady = false, dkSub = 'overview';
let dkLogId = null, dkLogModalObj = null, dkCpLogProject = null;
let dkOvTimer = null, dkOvContainers = [], dkOvStats = [];
let dkSel = new Set(), dkImgSel = new Set(), dkImages = [], dkCpProjects = [];
let dkCpCur = null, dkSettings = null;
const DK_SUBS = ['overview', 'containers', 'images', 'compose', 'networks', 'volumes', 'registries', 'settings'];

function dkModal(id) { return bootstrap.Modal.getOrCreateInstance(document.getElementById(id)); }
function dkStopOv() { if (dkOvTimer) { clearInterval(dkOvTimer); dkOvTimer = null; } }
function dkEnter() { if (!dkLoaded) loadDocker(); else if (dkReady) dkSwitch(dkSub); }
function dkLeave() { dkStopOv(); }
function dkRefresh() { if (!dkReady) loadDocker(true); else dkSwitch(dkSub); }
const dkGet = path => fetch(`/api/servers/${SID}/docker/${path}`)
  .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));

async function loadDocker(manual) {
  if (manual) toast('正在检测 Docker...');
  dkLoaded = true;
  const state = document.getElementById('dkState');
  state.textContent = '检测中'; state.className = 'badge badge-soft-secondary';
  const r = await fetch(`/api/servers/${SID}/docker`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) {
    dkLoaded = false; dkReady = false;
    state.textContent = '检测失败'; state.className = 'badge badge-soft-danger';
    document.getElementById('dkSubWrap').classList.add('d-none');
    toast('Docker 检测失败: ' + (r.msg || ''), false);
    return;
  }
  if (!r.installed) {
    dkReady = false;
    state.textContent = '未安装'; state.className = 'badge badge-soft-warning';
    document.getElementById('dkMissing').classList.remove('d-none');
    document.getElementById('dkSubWrap').classList.add('d-none');
    return;
  }
  dkReady = true;
  document.getElementById('dkMissing').classList.add('d-none');
  document.getElementById('dkSubWrap').classList.remove('d-none');
  state.textContent = `${(r.containers || []).length} 个容器`; state.className = 'badge badge-soft-success';
  dkSwitch(dkSub);
}

function dkSwitch(sub) {
  if (!DK_SUBS.includes(sub)) sub = 'overview';
  dkSub = sub;
  // Docker 子页同步到 URL 哈希（replace 避免产生大量历史记录）
  if (document.getElementById('pane-docker').classList.contains('active'))
    history.replaceState({tab: 'docker'}, '', '#docker/' + sub);
  document.querySelectorAll('#dkSubNav [data-dksub]').forEach(b => b.classList.toggle('active', b.dataset.dksub === sub));
  document.querySelectorAll('.dk-sub').forEach(p => p.classList.toggle('d-none', p.id !== 'dksub-' + sub));
  dkStopOv();
  if (sub === 'overview') { loadDkOverview(); dkOvTimer = setInterval(loadDkStats, 10000); }
  else if (sub === 'containers') loadDkContainers();
  else if (sub === 'images') loadDkImages();
  else if (sub === 'compose') loadDkCompose();
  else if (sub === 'networks') loadDkNetworks();
  else if (sub === 'volumes') loadDkVolumes();
  else if (sub === 'registries') loadDkRegistries();
  else if (sub === 'settings') loadDkSettings();
}

/* --- 总览 --- */
async function loadDkOverview() {
  document.getElementById('dkOvGrid').innerHTML = '<div class="text-muted text-center py-5">加载中...</div>';
  const [ov, cs, st] = await Promise.all([dkGet('overview'), dkGet('containers'), dkGet('stats')]);
  if (!ov.ok) {
    document.getElementById('dkOvGrid').innerHTML =
      `<div class="text-danger text-center py-5">${esc(ov.msg || '加载失败')}</div>`;
    return;
  }
  const df = ov.df || {};
  const card = (icon, color, label, val, sub) => `
    <div class="col-6 col-md-4 col-xl-2"><div class="card"><div class="card-body py-3 d-flex align-items-center gap-2">
      <span class="avatar-sm flex-shrink-0"><span class="avatar-title bg-${color} bg-opacity-25 rounded-circle"><i class="mdi ${icon} font-size-20 text-${color}"></i></span></span>
      <div class="flex-grow-1" style="min-width:0"><div class="text-muted font-size-12">${label}</div>
      <div class="font-size-16 fw-semibold">${val}</div><div class="text-muted font-size-11 text-truncate">${sub || ''}</div></div>
    </div></div></div>`;
  document.getElementById('dkOvCards').innerHTML =
    card('mdi-package-variant-closed', 'primary', '容器', `${ov.running}/${ov.containers}`, '运行中/总数') +
    card('mdi-disc', 'info', '镜像', ov.images, (df.Images || {}).size || '') +
    card('mdi-lan', 'success', '网络', ov.networks, '') +
    card('mdi-harddisk', 'warning', '存储卷', ov.volumes, (df['Local Volumes'] || {}).size || '') +
    card('mdi-file-tree-outline', 'secondary', '编排项目', ov.projects, '') +
    card('mdi-recycle', 'danger', '镜像可回收', (df.Images || {}).reclaimable || '-', '');
  dkOvContainers = cs.containers || []; dkOvStats = st.stats || [];
  renderDkOvGrid();
}
async function loadDkStats() {
  if (dkSub !== 'overview' || !document.getElementById('pane-docker').classList.contains('active')) return;
  const [cs, st] = await Promise.all([dkGet('containers'), dkGet('stats')]);
  if (cs.ok) dkOvContainers = cs.containers || [];
  if (st.ok) dkOvStats = st.stats || [];
  renderDkOvGrid();
}
function renderDkOvGrid() {
  const q = (document.getElementById('dkOvSearch').value || '').trim().toLowerCase();
  const f = document.getElementById('dkOvFilter').value;
  const sm = {}; dkOvStats.forEach(s => { sm[s.name] = s; });
  const list = dkOvContainers.filter(c => {
    const run = /^up/i.test(c.Status || '');
    if (f === 'running' && !run) return false;
    if (f === 'exited' && run) return false;
    return !q || (c.Names || '').toLowerCase().includes(q) || (c.Image || '').toLowerCase().includes(q);
  });
  document.getElementById('dkOvGrid').innerHTML = list.map(c => {
    const run = /^up/i.test(c.Status || '');
    const s = sm[c.Names] || {};
    const perc = Math.min(100, parseFloat(s.mem_perc) || 0);
    return `<div class="dk-card">
      <div class="d-flex align-items-center gap-2 mb-1">
        <span class="ws-dot" style="background:${run ? '#2AB57D' : '#9aa0a6'}"></span>
        <b class="text-truncate font-size-13">${esc(c.Names)}</b>
        <span class="badge badge-soft-${run ? 'success' : 'secondary'} ms-auto">${run ? '运行中' : '已停止'}</span>
      </div>
      <div class="ws-mono font-size-11 text-muted text-truncate mb-2" title="${esc(c.Image)}">${esc(c.Image)}</div>
      <div class="d-flex justify-content-between font-size-12"><span class="text-muted">CPU</span><b>${esc(s.cpu || '-')}</b></div>
      <div class="d-flex justify-content-between font-size-12 mb-1"><span class="text-muted">内存</span><b>${esc(s.mem_used || '-')} / ${esc(s.mem_total || '-')}</b></div>
      <div class="dk-bar mb-2"><i style="width:${perc}%"></i></div>
      <div class="d-flex justify-content-between font-size-11 text-muted mb-2"><span>创建 ${esc(c.CreatedSince || '')}</span><span>PIDs ${esc(s.pids || '-')}</span></div>
      <div class="d-flex gap-1">
        ${run ? `<button class="btn btn-sm btn-light waves-effect py-0" onclick="dkTerm('${esc(c.ID)}', '${esc(c.Names)}')">终端</button>` : ''}
        <button class="btn btn-sm btn-light waves-effect py-0" onclick="dkLogs('${esc(c.ID)}', '${esc(c.Names)}')">日志</button>
        <button class="btn btn-sm btn-light waves-effect py-0" onclick="dkInspect('${esc(c.ID)}', '${esc(c.Names)}')">详情</button>
      </div></div>`;
  }).join('') || '<div class="text-muted text-center py-5">无匹配容器</div>';
}

/* --- 容器 --- */
async function loadDkContainers() {
  document.querySelector('#tblDk tbody').innerHTML = WS_SKELETON(6);
  const r = await dkGet('containers');
  if (!r.ok) {
    document.querySelector('#tblDk tbody').innerHTML =
      `<tr><td colspan="6" class="text-center text-danger py-4">${esc(r.msg || '加载失败')}</td></tr>`;
    return;
  }
  dkOvContainers = r.containers || [];
  [...dkSel].forEach(id => { if (!dkOvContainers.some(c => c.ID === id)) dkSel.delete(id); });
  renderDkContainers();
}
function renderDkContainers() {
  document.querySelector('#tblDk tbody').innerHTML = dkOvContainers.map(c => {
    const run = /^up/i.test(c.Status || '');
    return `<tr>
      <td><input type="checkbox" class="form-check-input" ${dkSel.has(c.ID) ? 'checked' : ''} onchange="dkToggleSel('${esc(c.ID)}', this.checked)"></td>
      <td><b>${esc(c.Names)}</b></td>
      <td class="ws-mono font-size-12">${esc(c.Image)}</td>
      <td><span class="badge badge-soft-${run ? 'success' : 'secondary'}">${esc(c.Status)}</span></td>
      <td class="ws-mono font-size-11 text-muted ws-cmd" title="${esc(c.Ports || '')}">${esc(c.Ports || '-')}</td>
      <td><div class="d-flex gap-1 flex-wrap">
        ${run ? '' : `<button class="btn btn-sm btn-light waves-effect" onclick="dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'start')">启动</button>`}
        ${run ? `<button class="btn btn-sm btn-light waves-effect" onclick="dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'stop')">停止</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'restart')">重启</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="dkTerm('${esc(c.ID)}', '${esc(c.Names)}')">终端</button>` : ''}
        <button class="btn btn-sm btn-light waves-effect" onclick="dkInspect('${esc(c.ID)}', '${esc(c.Names)}')">详情</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="dkLogs('${esc(c.ID)}', '${esc(c.Names)}')">日志</button>
        <button class="btn btn-sm btn-soft-danger waves-effect" onclick="dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'rm')">删除</button>
      </div></td></tr>`;
  }).join('') || '<tr><td colspan="6" class="text-center text-muted py-4">暂无容器</td></tr>';
  document.getElementById('dkSelAll').checked = dkOvContainers.length > 0 && dkSel.size === dkOvContainers.length;
  dkUpdateBatchBar();
}
function dkToggleSel(id, on) {
  if (on) dkSel.add(id); else dkSel.delete(id);
  document.getElementById('dkSelAll').checked = dkSel.size === dkOvContainers.length;
  dkUpdateBatchBar();
}
function dkToggleAll(box) {
  dkSel = box.checked ? new Set(dkOvContainers.map(c => c.ID)) : new Set();
  renderDkContainers();
}
function dkUpdateBatchBar() {
  document.getElementById('dkSelCount').textContent = dkSel.size;
  document.getElementById('dkBatchBar').classList.toggle('d-none', dkSel.size === 0);
}
async function dkBatch(action) {
  if (!dkSel.size) return;
  if (action !== 'start' &&
      !confirm(`${action === 'rm' ? '强制删除' : action === 'stop' ? '停止' : '重启'}选中的 ${dkSel.size} 个容器？`)) return;
  toast(`正在批量 ${action}...`);
  const r = await apiPost('docker/batch', {ids: [...dkSel], action});
  if (!r.ok) { toast('批量操作失败: ' + (r.msg || ''), false); return; }
  const fail = (r.results || []).filter(x => !x.ok);
  toast(fail.length ? `${fail.length} 个失败: ${fail[0].msg || ''}` : '批量操作完成', !fail.length);
  dkSel.clear(); loadDkContainers();
}
async function dkPrune() {
  if (!confirm('清理所有已停止的容器？此操作不可恢复。')) return;
  const r = await apiPost('docker/prune', {});
  toast(r.ok ? (r.msg || '清理完成') : ('清理失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkContainers();
}
function dkTerm(cid, name) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  createTermSession(`${proto}://${location.host}/ws/docker/${SID}/${cid}`, '容器·' + name);
  document.querySelector('[data-tab="term"]').click();
}
async function dkOpenRun(image) {
  ['dkRunImage', 'dkRunName', 'dkRunPorts', 'dkRunVols', 'dkRunEnvs'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('dkRunImage').value = image || '';
  document.getElementById('dkRunRestart').value = 'unless-stopped';
  const sel = document.getElementById('dkRunNet');
  sel.innerHTML = '<option value="">默认（bridge）</option>';
  dkGet('networks').then(r => {
    if (r.ok) sel.innerHTML += (r.networks || []).map(n => `<option value="${esc(n.Name)}">${esc(n.Name)}</option>`).join('');
  });
  dkModal('dkRunModal').show();
}
async function dkSubmitRun() {
  const lines = id => document.getElementById(id).value.split('\n').map(x => x.trim()).filter(Boolean);
  const body = {
    image: document.getElementById('dkRunImage').value.trim(),
    name: document.getElementById('dkRunName').value.trim(),
    restart: document.getElementById('dkRunRestart').value,
    network: document.getElementById('dkRunNet').value,
    ports: lines('dkRunPorts'), volumes: lines('dkRunVols'), envs: lines('dkRunEnvs')};
  if (!body.image) { toast('请填写镜像名', false); return; }
  const btn = document.getElementById('dkRunSubmit');
  btn.disabled = true; btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>创建中...';
  const r = await apiPost('docker/run', body);
  btn.disabled = false; btn.textContent = '创建';
  toast(r.ok ? '容器创建成功' : ('创建失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkModal('dkRunModal').hide(); dkSwitch('containers'); }
}
async function dkInspect(id, name) {
  document.getElementById('dkInspectTitle').textContent = '容器详情: ' + name;
  document.getElementById('dkInspectBody').innerHTML = '<div class="text-muted text-center py-4">加载中...</div>';
  dkModal('dkInspectModal').show();
  const r = await dkGet('inspect?id=' + encodeURIComponent(id));
  if (!r.ok) {
    document.getElementById('dkInspectBody').innerHTML = `<div class="text-danger">${esc(r.msg || '加载失败')}</div>`;
    return;
  }
  const d = r.detail || {};
  const cfg = d.Config || {}, host = d.HostConfig || {}, net = d.NetworkSettings || {};
  const row = (k, v) => `<tr><td class="text-muted" style="width:130px">${k}</td><td class="ws-mono font-size-12">${v}</td></tr>`;
  const mounts = (d.Mounts || []).map(m => `${esc(m.Source || '')} → ${esc(m.Destination || '')} (${esc(m.Mode || 'rw')})`).join('<br>') || '-';
  const envs = (cfg.Env || []).map(esc).join('<br>') || '-';
  const nets = Object.entries(net.Networks || {}).map(([k, v]) => `${esc(k)}: ${esc(v.IPAddress || '')}`).join('<br>') || '-';
  const ports = Object.entries(net.Ports || {}).map(([k, v]) => `${esc(k)} → ${esc((v || []).map(x => x.HostPort).join(','))}`).join('<br>') || '-';
  document.getElementById('dkInspectBody').innerHTML = `
    <table class="table table-sm mb-3"><tbody>
      ${row('镜像', esc(cfg.Image || ''))}${row('创建时间', esc((d.Created || '').slice(0, 19).replace('T', ' ')))}
      ${row('状态', esc((d.State || {}).Status || ''))}${row('重启策略', esc((host.RestartPolicy || {}).Name || 'no'))}
      ${row('启动命令', esc((cfg.Cmd || []).join(' ')))}
    </tbody></table>
    <h6 class="font-size-13">端口映射</h6><div class="ws-mono font-size-12 mb-3">${ports}</div>
    <h6 class="font-size-13">挂载</h6><div class="ws-mono font-size-12 mb-3">${mounts}</div>
    <h6 class="font-size-13">网络</h6><div class="ws-mono font-size-12 mb-3">${nets}</div>
    <h6 class="font-size-13">环境变量</h6><div class="ws-mono font-size-12 mb-0" style="max-height:200px;overflow:auto">${envs}</div>`;
}
async function dkInstall() {
  if (!confirm('检测到目标机未安装 Docker。\n自动安装 Docker 并启动服务？\n（官方脚本 + Aliyun 镜像，失败回退系统包源，可能耗时数分钟）')) return;
  const btn = document.getElementById('dkInstallBtn');
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>安装中，请稍候...';
  toast('开始安装 Docker，可能需要数分钟...');
  const r = await fetch(`/api/servers/${SID}/docker/install`, {method: 'POST'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  btn.disabled = false;
  btn.innerHTML = '<i class="mdi mdi-download me-1"></i>自动安装 Docker';
  toast(r.ok ? 'Docker 安装完成' : ('安装失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkLoaded = false; loadDocker(); }
}
async function dkAction(id, name, action) {
  if (['stop', 'restart', 'rm'].includes(action) &&
      !confirm(`${action === 'rm' ? '强制删除' : action} 容器 ${name}？`)) return;
  toast(`正在执行 ${action}...`);
  const r = await apiPost('docker/action', {id, action});
  toast(r.ok ? (r.msg || '操作完成') : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(() => { if (dkSub === 'containers') loadDkContainers(); else if (dkSub === 'overview') loadDkOverview(); }, 1200);
}
function dkLogDlg() {
  dkLogModalObj = dkLogModalObj || new bootstrap.Modal(document.getElementById('dkLogModal'));
  return dkLogModalObj;
}
function dkLogs(id, name) {
  dkCpLogProject = null;
  dkLogId = id;
  document.getElementById('dkLogTitle').textContent = '容器日志: ' + name;
  dkLogDlg().show();
  dkLogRefresh();
}
function dkCpLogs(project) {
  dkLogId = null;
  dkCpLogProject = project;
  document.getElementById('dkLogTitle').textContent = '编排日志: ' + project;
  dkLogDlg().show();
  dkLogRefresh();
}
async function dkLogRefresh() {
  if (!dkLogId && !dkCpLogProject) return;
  document.getElementById('dkLogView').textContent = '加载中...';
  const r = dkCpLogProject
    ? await dkGet('compose/logs?project=' + encodeURIComponent(dkCpLogProject))
    : await dkGet(`logs?id=${encodeURIComponent(dkLogId)}&lines=200`);
  document.getElementById('dkLogView').textContent = r.ok ? (r.content || '(无日志)') : ('读取失败: ' + (r.msg || ''));
}

/* --- 镜像 --- */
async function loadDkImages() {
  document.querySelector('#tblDkImg tbody').innerHTML = WS_SKELETON(7);
  const r = await dkGet('images');
  if (!r.ok) {
    document.querySelector('#tblDkImg tbody').innerHTML =
      `<tr><td colspan="7" class="text-center text-danger py-4">${esc(r.msg || '加载失败')}</td></tr>`;
    return;
  }
  dkImages = r.images || [];
  [...dkImgSel].forEach(id => { if (!dkImages.some(i => i.ID === id)) dkImgSel.delete(id); });
  document.getElementById('dkImgCount').textContent = `${dkImages.length} 个镜像`;
  renderDkImages();
}
function renderDkImages() {
  document.querySelector('#tblDkImg tbody').innerHTML = dkImages.map(i => {
    const ref = `${i.Repository}:${i.Tag}`;
    return `<tr>
      <td><input type="checkbox" class="form-check-input" ${dkImgSel.has(i.ID) ? 'checked' : ''} onchange="dkImgToggleSel('${esc(i.ID)}', this.checked)"></td>
      <td class="ws-mono font-size-12">${esc(i.Repository)}</td>
      <td>${esc(i.Tag)}</td>
      <td class="ws-mono font-size-11 text-muted">${esc((i.ID || '').slice(0, 12))}</td>
      <td>${esc(i.Size)}</td>
      <td class="font-size-12 text-muted">${esc((i.UsedBy || []).join(', ') || '-')}</td>
      <td><div class="d-flex gap-1 flex-wrap">
        <button class="btn btn-sm btn-light waves-effect" onclick="dkOpenRun('${esc(ref)}')">创建容器</button>
        <button class="btn btn-sm btn-light waves-effect" onclick="dkImgSave('${esc(ref)}')">导出</button>
        <button class="btn btn-sm btn-soft-danger waves-effect" onclick="dkImgRm(['${esc(i.ID)}'])">删除</button>
      </div></td></tr>`;
  }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">暂无镜像</td></tr>';
  document.getElementById('dkImgSelAll').checked = dkImages.length > 0 && dkImgSel.size === dkImages.length;
}
function dkImgToggleSel(id, on) {
  if (on) dkImgSel.add(id); else dkImgSel.delete(id);
  document.getElementById('dkImgSelAll').checked = dkImgSel.size === dkImages.length;
}
function dkImgToggleAll(box) {
  dkImgSel = box.checked ? new Set(dkImages.map(i => i.ID)) : new Set();
  renderDkImages();
}
async function dkHubSearch() {
  const q = document.getElementById('dkHubQ').value.trim();
  const tb = document.querySelector('#tblDkHub tbody');
  tb.innerHTML = WS_SKELETON(5, 4);
  const r = await dkGet('hub?q=' + encodeURIComponent(q));
  if (!r.ok) {
    tb.innerHTML = `<tr><td colspan="5" class="text-center text-danger py-3">搜索失败: ${esc(r.msg || '')}（需 WebSSH 主机可访问 hub.docker.com）</td></tr>`;
    return;
  }
  tb.innerHTML = (r.results || []).map(x => `<tr>
    <td class="ws-mono font-size-12"><b>${esc(x.name)}</b></td>
    <td>${x.stars}</td>
    <td>${x.official ? '<span class="badge badge-soft-primary">官方</span>' : ''}</td>
    <td class="font-size-12 text-muted">${esc(x.desc)}</td>
    <td><div class="d-flex gap-1">
      <button class="btn btn-sm btn-light waves-effect" onclick="dkPull('${esc(x.name)}')">拉取</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="dkOpenRun('${esc(x.name)}')">创建容器</button>
    </div></td></tr>`).join('')
    || '<tr><td colspan="5" class="text-center text-muted py-3">无搜索结果</td></tr>';
}
async function dkPull(image) {
  image = image || document.getElementById('dkPullName').value.trim();
  if (!image) { toast('请填写镜像名', false); return; }
  toast(`正在拉取 ${image}，可能耗时数分钟...`);
  const r = await apiPost('docker/pull', {image});
  toast(r.ok ? `拉取完成: ${image}` : ('拉取失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { document.getElementById('dkPullName').value = ''; loadDkImages(); }
}
async function dkImgRm(ids) {
  if (!ids.length) { toast('请先勾选镜像', false); return; }
  if (!confirm(`删除选中的 ${ids.length} 个镜像？使用中的镜像会删除失败。`)) return;
  const r = await apiPost('docker/image/rm', {ids});
  toast(r.ok ? '镜像删除完成' : ('删除失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkImgSel.clear(); loadDkImages(); }
}
function dkImgBatchRm() { dkImgRm([...dkImgSel]); }
async function dkImgPrune() {
  if (!confirm('清理所有悬空（dangling）镜像？')) return;
  const r = await apiPost('docker/image/prune', {});
  toast(r.ok ? (r.msg || '清理完成') : ('清理失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkImages();
}
async function dkImgSave(image) {
  toast(`正在导出 ${image} 为 tar，大镜像耗时较长...`);
  const r = await apiPost('docker/image/save', {image});
  if (!r.ok) { toast('导出失败: ' + (r.msg || ''), false); return; }
  toast('导出完成，开始下载...');
  window.location.href = `/api/servers/${SID}/download?path=${encodeURIComponent(r.path)}`;
  // POSIX 下已打开的文件 unlink 后仍可读完，延迟清理远程临时 tar
  setTimeout(() => apiPost('delete', {path: r.path}), 5000);
}

/* --- 编排 --- */
async function loadDkCompose() {
  const list = document.getElementById('dkCpList');
  list.innerHTML = '<div class="text-muted font-size-12 text-center py-3">加载中...</div>';
  const r = await dkGet('compose');
  if (!r.ok) {
    list.innerHTML = `<div class="text-danger font-size-12 text-center py-3">${esc(r.msg || '加载失败')}</div>`;
    document.getElementById('dkCpDetail').innerHTML = '';
    return;
  }
  dkCpProjects = r.projects || [];
  if (!dkCpProjects.some(p => p.name === dkCpCur)) dkCpCur = dkCpProjects.length ? dkCpProjects[0].name : null;
  renderDkCpList();
  if (dkCpCur) dkSelectCp(dkCpCur); else
    document.getElementById('dkCpDetail').innerHTML = '<div class="text-muted text-center py-5">暂无编排项目，点击“添加编排”创建</div>';
}
function renderDkCpList() {
  document.getElementById('dkCpList').innerHTML = dkCpProjects.map(p => `
    <div class="dk-cp-item ${p.name === dkCpCur ? 'active' : ''}" onclick="dkSelectCp('${esc(p.name)}')">
      <div class="d-flex align-items-center gap-2">
        <i class="mdi mdi-file-tree-outline text-primary"></i>
        <b class="font-size-13 text-truncate">${esc(p.name)}</b>
      </div>
      <div class="font-size-11 text-muted text-truncate">${esc(p.status || '')}</div>
    </div>`).join('') || '<div class="text-muted font-size-12 text-center py-3">暂无项目</div>';
}
async function dkSelectCp(name) {
  dkCpCur = name;
  renderDkCpList();
  const box = document.getElementById('dkCpDetail');
  box.innerHTML = '<div class="text-muted text-center py-4">加载中...</div>';
  const [info, cs] = await Promise.all([
    dkGet('compose'), dkGet('compose/containers?project=' + encodeURIComponent(name))]);
  const p = (info.projects || []).find(x => x.name === name) || {};
  const rows = (cs.containers || []).map(c => {
    const run = /^up/i.test(c.Status || '');
    return `<tr>
      <td><b>${esc(c.Names)}</b></td>
      <td class="ws-mono font-size-12">${esc(c.Image)}</td>
      <td><span class="badge badge-soft-${run ? 'success' : 'secondary'}">${esc(c.Status)}</span></td>
      <td><div class="d-flex gap-1">
        ${run ? `<button class="btn btn-sm btn-light waves-effect" onclick="dkTerm('${esc(c.ID)}', '${esc(c.Names)}')">终端</button>` : ''}
        <button class="btn btn-sm btn-light waves-effect" onclick="dkLogs('${esc(c.ID)}', '${esc(c.Names)}')">日志</button>
      </div></td></tr>`;
  }).join('') || '<tr><td colspan="4" class="text-center text-muted py-3">无容器</td></tr>';
  box.innerHTML = `
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <h5 class="mb-0 font-size-15">${esc(name)}</h5>
      <span class="badge badge-soft-success">${esc(p.status || '')}</span>
      <span class="ws-mono font-size-11 text-muted text-truncate ms-auto" title="${esc(p.config || '')}">${esc(p.config || '')}</span>
    </div>
    <div class="d-flex gap-1 flex-wrap mb-3">
      <button class="btn btn-sm btn-light waves-effect" onclick="dkCpAction('restart')">重启</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="dkCpAction('update')">更新镜像</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="dkCpAction('rebuild')">重建</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="dkOpenCpFile()">编辑配置</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="dkCpLogs('${esc(name)}')">日志</button>
      <button class="btn btn-sm btn-light waves-effect" onclick="dkCpAction('stop')">停止</button>
      <button class="btn btn-sm btn-soft-danger waves-effect" onclick="dkCpAction('delete')">删除</button>
    </div>
    <div class="table-responsive">
      <table class="table table-sm table-hover align-middle mb-0">
        <thead><tr><th>容器</th><th>镜像</th><th>状态</th><th style="width:130px">操作</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}
async function dkCpAction(action) {
  const label = {stop: '停止(down)', restart: '重启', update: '更新镜像并拉起', rebuild: '强制重建', delete: '删除(down)'}[action];
  const extra = action === 'delete' ? '\n容器与网络将被移除，部署目录保留。' : '';
  if (!confirm(`对编排项目 ${dkCpCur} 执行「${label}」？${extra}`)) return;
  toast(`正在${label}，可能耗时数分钟...`);
  const r = await apiPost('docker/compose/action', {project: dkCpCur, action});
  toast(r.ok ? `${label}完成` : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkCompose();
}
function dkOpenCpCreate() {
  ['dkCpName', 'dkCpDir', 'dkCpContent'].forEach(id => { document.getElementById(id).value = ''; });
  dkModal('dkCpCreateModal').show();
}
async function dkSubmitCpCreate() {
  const body = {name: document.getElementById('dkCpName').value.trim(),
    directory: document.getElementById('dkCpDir').value.trim(),
    content: document.getElementById('dkCpContent').value};
  if (!body.name || !body.directory || !body.content.trim()) { toast('项目名/目录/内容均不能为空', false); return; }
  const btn = document.getElementById('dkCpCreateSubmit');
  btn.disabled = true; btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>部署中...';
  const r = await apiPost('docker/compose/create', body);
  btn.disabled = false; btn.textContent = '创建并启动';
  toast(r.ok ? '编排创建并启动成功' : ('创建失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkModal('dkCpCreateModal').hide(); dkCpCur = body.name; loadDkCompose(); }
}
async function dkOpenCpFile() {
  const r = await dkGet('compose/file?project=' + encodeURIComponent(dkCpCur));
  if (!r.ok) { toast('读取配置失败: ' + (r.msg || ''), false); return; }
  document.getElementById('dkCpFileTitle').textContent = r.path || '配置文件';
  document.getElementById('dkCpFileContent').value = r.content || '';
  dkModal('dkCpFileModal').show();
}
async function dkSaveCpFile() {
  const r = await apiPost('docker/compose/file', {
    project: dkCpCur, content: document.getElementById('dkCpFileContent').value});
  toast(r.ok ? '配置已保存（原文件备份为 .bak）' : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok) dkModal('dkCpFileModal').hide();
}

/* --- 网络 --- */
async function loadDkNetworks() {
  document.querySelector('#tblDkNet tbody').innerHTML = WS_SKELETON(7);
  const r = await dkGet('networks');
  if (!r.ok) {
    document.querySelector('#tblDkNet tbody').innerHTML =
      `<tr><td colspan="7" class="text-center text-danger py-4">${esc(r.msg || '加载失败')}</td></tr>`;
    return;
  }
  document.querySelector('#tblDkNet tbody').innerHTML = (r.networks || []).map(n => {
    const builtin = ['bridge', 'host', 'none'].includes(n.Name);
    return `<tr>
      <td><b>${esc(n.Name)}</b>${builtin ? ' <span class="badge badge-soft-secondary">内置</span>' : ''}</td>
      <td>${esc(n.Driver)}</td>
      <td class="ws-mono font-size-12">${esc(n.subnet || '-')}</td>
      <td class="ws-mono font-size-12">${esc(n.gateway || '-')}</td>
      <td class="font-size-11 text-muted ws-cmd" title="${esc(n.labels || '')}">${esc(n.labels || '-')}</td>
      <td class="font-size-12 text-muted">${esc(n.created || n.CreatedSince || '')}</td>
      <td>${builtin ? '' : `<button class="btn btn-sm btn-soft-danger waves-effect" onclick="dkNetRm('${esc(n.Name)}')">删除</button>`}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">暂无网络</td></tr>';
}
function dkOpenNet() {
  ['dkNetName', 'dkNetSubnet', 'dkNetGateway'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('dkNetDriver').value = 'bridge';
  dkModal('dkNetModal').show();
}
async function dkSubmitNet() {
  const body = {name: document.getElementById('dkNetName').value.trim(),
    driver: document.getElementById('dkNetDriver').value,
    subnet: document.getElementById('dkNetSubnet').value.trim(),
    gateway: document.getElementById('dkNetGateway').value.trim()};
  if (!body.name) { toast('请填写网络名', false); return; }
  const r = await apiPost('docker/networks', body);
  toast(r.ok ? '网络创建成功' : ('创建失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkModal('dkNetModal').hide(); loadDkNetworks(); }
}
async function dkNetRm(name) {
  if (!confirm(`删除网络 ${name}？使用中的网络会删除失败。`)) return;
  const r = await apiPost('docker/networks/rm', {name});
  toast(r.ok ? '网络已删除' : ('删除失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkNetworks();
}
async function dkNetPrune() {
  if (!confirm('清理所有未被容器使用的网络？')) return;
  const r = await apiPost('docker/networks/prune', {});
  toast(r.ok ? (r.msg || '清理完成') : ('清理失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkNetworks();
}

/* --- 存储卷 --- */
async function loadDkVolumes() {
  document.querySelector('#tblDkVol tbody').innerHTML = WS_SKELETON(6);
  const r = await dkGet('volumes');
  if (!r.ok) {
    document.querySelector('#tblDkVol tbody').innerHTML =
      `<tr><td colspan="6" class="text-center text-danger py-4">${esc(r.msg || '加载失败')}</td></tr>`;
    return;
  }
  document.querySelector('#tblDkVol tbody').innerHTML = (r.volumes || []).map(v => `<tr>
    <td><b>${esc(v.Name)}</b></td>
    <td class="ws-mono font-size-11 text-muted ws-cmd" title="${esc(v.mountpoint || '')}">${esc(v.mountpoint || '-')}</td>
    <td class="font-size-12">${esc((v.UsedBy || []).join(', ') || '-')}</td>
    <td>${esc(v.Driver)}</td>
    <td class="font-size-12 text-muted">${esc(v.created || '')}</td>
    <td><button class="btn btn-sm btn-soft-danger waves-effect" onclick="dkVolRm('${esc(v.Name)}')">删除</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="text-center text-muted py-4">暂无存储卷</td></tr>';
}
function dkOpenVol() {
  document.getElementById('dkVolName').value = '';
  dkModal('dkVolModal').show();
}
async function dkSubmitVol() {
  const name = document.getElementById('dkVolName').value.trim();
  if (!name) { toast('请填写存储卷名', false); return; }
  const r = await apiPost('docker/volumes', {name});
  toast(r.ok ? '存储卷创建成功' : ('创建失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkModal('dkVolModal').hide(); loadDkVolumes(); }
}
async function dkVolRm(name) {
  if (!confirm(`删除存储卷 ${name}？\n卷内数据将永久丢失，使用中的卷会删除失败。`)) return;
  const r = await apiPost('docker/volumes/rm', {name});
  toast(r.ok ? '存储卷已删除' : ('删除失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkVolumes();
}
async function dkVolPrune() {
  if (!confirm('清理所有未被容器使用的存储卷？\n卷内数据将永久丢失，不可恢复！')) return;
  const r = await apiPost('docker/volumes/prune', {});
  toast(r.ok ? (r.msg || '清理完成') : ('清理失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkVolumes();
}

/* --- 仓库 --- */
async function loadDkRegistries() {
  document.querySelector('#tblDkReg tbody').innerHTML = WS_SKELETON(2, 3);
  const r = await dkGet('registries');
  if (!r.ok) {
    document.querySelector('#tblDkReg tbody').innerHTML =
      `<tr><td colspan="2" class="text-center text-danger py-4">${esc(r.msg || '加载失败')}</td></tr>`;
    return;
  }
  document.querySelector('#tblDkReg tbody').innerHTML = (r.registries || []).map(x => `<tr>
    <td class="ws-mono font-size-12">${esc(x.url)}
      ${x.default ? '<span class="badge badge-soft-primary ms-1">默认</span>' : ''}
      ${x.logged_in ? '<span class="badge badge-soft-success ms-1">已登录</span>' : ''}</td>
    <td>${x.logged_in
      ? `<button class="btn btn-sm btn-soft-danger waves-effect" onclick="dkRegLogout('${esc(x.url)}')">登出</button>`
      : `<button class="btn btn-sm btn-light waves-effect" onclick="dkOpenReg('${esc(x.url)}')">登录</button>`}</td></tr>`).join('')
    || '<tr><td colspan="2" class="text-center text-muted py-4">暂无仓库</td></tr>';
}
function dkOpenReg(url) {
  ['dkRegUser', 'dkRegPass'].forEach(id => { document.getElementById(id).value = ''; });
  document.getElementById('dkRegUrl').value = url || 'docker.io';
  dkModal('dkRegModal').show();
}
async function dkSubmitReg() {
  const body = {url: document.getElementById('dkRegUrl').value.trim(),
    user: document.getElementById('dkRegUser').value.trim(),
    password: document.getElementById('dkRegPass').value};
  if (!body.url || !body.user || !body.password) { toast('地址/用户/密码均不能为空', false); return; }
  const r = await apiPost('docker/registries/login', body);
  toast(r.ok ? '仓库登录成功' : ('登录失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkModal('dkRegModal').hide(); loadDkRegistries(); }
}
async function dkRegLogout(url) {
  if (!confirm(`登出仓库 ${url}？`)) return;
  const r = await apiPost('docker/registries/logout', {url});
  toast(r.ok ? '已登出' : ('登出失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadDkRegistries();
}

/* --- 设置 --- */
async function loadDkSettings() {
  document.getElementById('dkInfoBox').innerHTML = '<div class="text-muted">加载中...</div>';
  const r = await dkGet('settings');
  if (!r.ok) { document.getElementById('dkInfoBox').innerHTML = `<div class="text-danger">${esc(r.msg || '')}</div>`; return; }
  dkSettings = r;
  const st = document.getElementById('dkSvcState');
  const on = r.active === 'active';
  st.textContent = on ? '运行中' : (r.active || '未知');
  st.className = 'badge badge-soft-' + (on ? 'success' : 'danger');
  const info = r.info || {}, ver = (r.version || {}).Server || {};
  const row = (k, v) => `<tr><td class="text-muted" style="width:110px">${k}</td><td class="ws-mono font-size-12">${esc(v || '-')}</td></tr>`;
  document.getElementById('dkInfoBox').innerHTML = `<table class="table table-sm mb-0"><tbody>
    ${row('Docker 版本', ver.Version)}${row('Compose 版本', r.compose)}
    ${row('根目录', info.DockerRootDir)}${row('操作系统', info.OperatingSystem)}
    ${row('架构', info.Architecture)}${row('内核', info.KernelVersion)}
    ${row('CPU 核数', info.NCPU)}${row('总内存', fmtSize(info.MemTotal || 0))}
  </tbody></table>`;
  const d = dkDaemonObj();
  document.getElementById('dkMirror').value = (d['registry-mirrors'] || []).join(',');
  document.getElementById('dkSwIpv6').checked = d.ipv6 === true;
  document.getElementById('dkSwIptables').checked = d.iptables !== false;
  document.getElementById('dkSwLiveRestore').checked = d['live-restore'] === true;
}
function dkDaemonObj() {
  try { return JSON.parse((dkSettings || {}).daemon || '{}') || {}; } catch (e) { return {}; }
}
async function dkWriteDaemon(obj, msg) {
  const r = await apiPost('docker/settings/daemon', {content: JSON.stringify(obj, null, 2)});
  toast(r.ok ? (msg || '已保存，重启 Docker 后生效') : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok && dkSettings) dkSettings.daemon = JSON.stringify(obj, null, 2);
  return r.ok;
}
async function dkSaveMirror() {
  const mirrors = document.getElementById('dkMirror').value.split(',').map(x => x.trim()).filter(Boolean);
  const obj = dkDaemonObj();
  if (mirrors.length) obj['registry-mirrors'] = mirrors; else delete obj['registry-mirrors'];
  await dkWriteDaemon(obj);
}
async function dkDaemonSwitch() {
  const obj = dkDaemonObj();
  obj.ipv6 = document.getElementById('dkSwIpv6').checked;
  obj.iptables = document.getElementById('dkSwIptables').checked;
  obj['live-restore'] = document.getElementById('dkSwLiveRestore').checked;
  await dkWriteDaemon(obj);
}
function dkOpenDaemon() {
  document.getElementById('dkDaemonContent').value = (dkSettings || {}).daemon || '{\n}';
  dkModal('dkDaemonModal').show();
}
async function dkSaveDaemon(restart) {
  const content = document.getElementById('dkDaemonContent').value;
  try { JSON.parse(content); } catch (e) { toast('JSON 格式错误: ' + e.message, false); return; }
  if (restart && !confirm('保存并立即重启 Docker 服务？\n重启期间所有容器会短暂中断。')) return;
  const r = await apiPost('docker/settings/daemon', {content});
  if (!r.ok) { toast('保存失败: ' + (r.msg || ''), false); return; }
  if (dkSettings) dkSettings.daemon = content;
  dkModal('dkDaemonModal').hide();
  if (restart) { await dkService('restart', true); } else toast('已保存（备份 .bak），重启 Docker 后生效');
}
async function dkService(action, silentConfirm) {
  const label = {start: '启动', stop: '停止', restart: '重启'}[action];
  if (!silentConfirm && !confirm(`${label} Docker 服务？\n停止/重启期间所有容器会中断。`)) return;
  toast(`正在${label} Docker 服务...`);
  const r = await apiPost('docker/settings/service', {action});
  toast(r.ok ? `Docker 服务${label}完成` : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(loadDkSettings, 1500);
}
