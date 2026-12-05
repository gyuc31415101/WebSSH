/* ==========================================================================
   WebSSH 控制台 · SSH 终端（多标签会话 / 重连 / 设置 / 快捷命令）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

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
createTermSession();
setTimeout(() => { if (activeTerm) activeTerm.term.focus(); }, 300);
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
