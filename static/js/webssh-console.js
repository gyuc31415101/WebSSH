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

/* ---------------- 标签（面板）切换 ---------------- */
document.querySelectorAll('[data-tab]').forEach(a => a.addEventListener('click', async () => {
  const tab = a.dataset.tab;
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

  if (tab === 'term') setTimeout(() => { fitAddon.fit(); wsSend({type: 'resize', cols: term.cols, rows: term.rows}); }, 30);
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
  if (tab === 'overview') startOverview(); else stopOverview();
}));

/* ---------------- SSH 终端 (xterm.js + WebSocket) ---------------- */
const term = new Terminal({
  cursorBlink: true,
  fontSize: 14,
  fontFamily: 'Consolas, "Courier New", monospace',
  theme: { background: '#212529', foreground: '#E9E9EF',
           cursor: '#5156BE', selectionBackground: '#454aa9',
           black: '#343a40', red: '#FD625E', green: '#34C38F', yellow: '#F1B44C',
           blue: '#5156BE', magenta: '#777ACA', cyan: '#34c3cf', white: '#E9E9EF' },
});
const fitAddon = new FitAddon.FitAddon();
term.loadAddon(fitAddon);
term.open(document.getElementById('terminal'));
fitAddon.fit();

let ws = null;
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/terminal/${SID}`);
  ws.onopen = () => {
    setWsState(true);
    wsSend({type: 'resize', cols: term.cols, rows: term.rows});
  };
  ws.onmessage = e => term.write(typeof e.data === 'string' ? e.data : '');
  ws.onclose = () => setWsState(false);
  ws.onerror = () => setWsState(false);
}
function wsSend(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function setWsState(on) {
  const dot = document.getElementById('wsDot');
  dot.className = 'badge badge-soft-' + (on ? 'success' : 'danger');
  dot.textContent = on ? '已连接' : '未连接';
  document.getElementById('wsText').textContent =
    on ? serverAddr : '连接已断开（可点击右侧重连）';
}
function reconnect() { if (ws) { try { ws.close(); } catch (e) {} } connectWS(); }
function sendCmd(cmd) {
  if (ws && ws.readyState === 1) wsSend({type: 'input', data: cmd.replace(/\\n/g, '\r').replace(/\\x03/g, '\x03')});
  term.focus();
}

term.onData(d => wsSend({type: 'input', data: d}));
window.addEventListener('resize', () => {
  fitAddon.fit();
  wsSend({type: 'resize', cols: term.cols, rows: term.rows});
});
connectWS();
setTimeout(() => term.focus(), 300);

// 容器尺寸变化时自适应（修复终端溢出/截断）
const termWrap = document.getElementById('terminal-wrap');
const doFit = () => {
  if (termWrap.clientHeight > 0) {
    fitAddon.fit();
    wsSend({type: 'resize', cols: term.cols, rows: term.rows});
  }
};
if (window.ResizeObserver) new ResizeObserver(doFit).observe(termWrap);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(doFit);
window.addEventListener('resize', () => { if (OV) drawOvChart(); });
setTimeout(startOverview, 0);  // 默认页为设备总览（待脚本全部解析后启动）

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

async function loadFiles() {
  const path = document.getElementById('curPath').value.trim() || '/';
  filesLoaded = true;
  document.getElementById('fileTbody').innerHTML = WS_EMPTY_ROW(5);
  const data = await apiGet('files', {path});
  if (!data.ok) {
    document.getElementById('fileTbody').innerHTML =
      '<tr><td colspan="5" class="text-center text-danger py-4">加载失败，请检查路径或权限</td></tr>';
    return;
  }
  renderEntries(data);
}
function renderEntries(data) {
  document.getElementById('curPath').value = data.path;
  const tbody = document.getElementById('fileTbody');
  if (!data.entries.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="text-center text-muted py-4">空目录</td></tr>';
    return;
  }
  tbody.innerHTML = data.entries.map(e => {
    const icon = e.is_dir
      ? '<i class="mdi mdi-folder-outline text-primary me-2"></i>'
      : '<i class="mdi mdi-file-document-outline text-muted me-2"></i>';
    const nameCls = e.is_dir ? 'ws-fname text-primary fw-medium' : 'ws-fname';
    const open = e.is_dir ? `cd('${esc(e.path)}')` : `viewFile('${esc(e.path)}', '${esc(e.name)}')`;
    return `<tr>
      <td><span class="${nameCls}" onclick="${open}">${icon}${esc(e.name)}</span></td>
      <td class="text-muted">${e.is_dir ? '-' : fmtSize(e.size)}</td>
      <td class="text-muted font-size-13">${e.mtime}</td>
      <td class="ws-mono text-muted font-size-12">${e.permissions}</td>
      <td><div class="ws-ops">
        ${e.is_dir ? '' : `<button class="btn btn-sm btn-light waves-effect" title="下载" onclick="dl('${esc(e.path)}')"><i class="mdi mdi-download"></i></button>
        <button class="btn btn-sm btn-light waves-effect" title="编辑" onclick="viewFile('${esc(e.path)}', '${esc(e.name)}', true)"><i class="mdi mdi-pencil-outline"></i></button>`}
        <button class="btn btn-sm btn-light waves-effect" title="复制" onclick="copyDlg('${esc(e.path)}', '${esc(e.name)}', ${e.is_dir})"><i class="mdi mdi-content-copy"></i></button>
        <button class="btn btn-sm btn-light waves-effect" title="重命名" onclick="renameDlg('${esc(e.path)}', '${esc(e.name)}')"><i class="mdi mdi-swap-horizontal"></i></button>
        <button class="btn btn-sm btn-soft-danger waves-effect" title="删除" onclick="delPath('${esc(e.path)}', ${e.is_dir})"><i class="mdi mdi-delete-outline"></i></button>
      </div></td>
    </tr>`;
  }).join('');
}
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
  const okNames = [];
  bar.classList.remove('d-none');
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    info.textContent = `上传中 (${i + 1}/${files.length}) ${f.name} (${fmtSize(f.size)})`;
    await new Promise(resolve => {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('path', remoteDir);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/servers/${SID}/upload`);
      xhr.timeout = 600000;
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) {
          const pct = Math.round(e.loaded * 100 / e.total);
          fill.style.width = pct + '%';
          info.textContent = `上传中 (${i + 1}/${files.length}) ${f.name} ${pct}%`;
        }
      };
      xhr.onload = () => {
        let d = {}; try { d = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status !== 200 || !d.ok) {
          const detail = d.msg || xhr.responseText.slice(0, 120) || xhr.statusText;
          toast(`❌ ${f.name}: [HTTP ${xhr.status}] ${detail}`, false);
        } else if (typeof d.size === 'number' && d.size !== f.size) {
          toast(`❌ ${f.name}: 远端大小 ${d.size} 与本地 ${f.size} 不一致`, false);
        } else {
          okNames.push(f.name);
          toast(`✅ ${f.name} 上传成功`);
        }
        resolve();
      };
      xhr.onerror = () => { toast(`${f.name} 上传失败：网络中断或服务不可达`, false); resolve(); };
      xhr.ontimeout = () => { toast(`${f.name} 上传超时`, false); resolve(); };
      xhr.send(fd);
    });
  }
  info.textContent = '上传完成，刷新列表核对...';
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

/* ---------------- 防火墙 ---------------- */
let FW = null;
async function loadFirewall(manual) {
  if (manual) toast('正在读取防火墙状态...');
  const r = await fetch(`/api/servers/${SID}/firewall`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '获取防火墙信息失败', false); return; }
  FW = r.fw;
  const t = document.getElementById('fwType'), s = document.getElementById('fwState');
  t.textContent = '类型: ' + FW.type; t.className = 'badge badge-soft-secondary';
  s.textContent = FW.active ? '运行中' : '已停用';
  s.className = 'badge badge-soft-' + (FW.active ? 'success' : 'danger');
  const tg = document.getElementById('fwToggle');
  tg.innerHTML = FW.active
    ? '<i class="mdi mdi-stop-circle-outline me-1"></i>停用防火墙'
    : '<i class="mdi mdi-play-outline me-1"></i>启用防火墙';
  tg.className = 'btn btn-sm waves-effect ' + (FW.active ? 'btn-soft-danger' : 'btn-primary');
  tg.style.display = FW.can_toggle ? '' : 'none';
  document.getElementById('fwNote').textContent = FW.note || '';
  document.querySelector('#tblFw tbody').innerHTML = FW.rules.map((rl, i) => `<tr>
    <td>${rl.num ?? (i + 1)}</td><td><b>${esc(rl.port || '-')}</b></td><td>${esc(rl.proto || '-')}</td>
    <td><span class="badge badge-soft-${/ALLOW|ACCEPT/.test(rl.action) ? 'success' : 'danger'}">${esc(rl.action)}</span></td>
    <td>${esc(rl.dir || 'IN')}</td>
    <td><button class="btn btn-sm btn-soft-danger waves-effect" onclick='fwDel(${JSON.stringify(rl).replace(/'/g, "&#39;")})'><i class="mdi mdi-delete-outline"></i></button></td></tr>`).join('')
    || '<tr><td colspan="6" class="text-center text-muted py-3">无端口规则</td></tr>';
  document.getElementById('fwRaw').textContent = FW.raw || '';
}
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
    ? '警告：若未放行 SSH 端口，启用防火墙可能断开当前连接！继续？'
    : '停用防火墙将移除全部包过滤保护，继续？';
  if (!confirm(warn)) return;
  fwAction({action: enabling ? 'enable' : 'disable'}, '操作完成');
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
  const meta = {ok: ['成功', 'success'], fail: ['失败', 'danger'], invalid: ['非法用户', 'warning']};
  const shown = events.slice().reverse();  // 时间倒序：最新在上
  document.getElementById('sshLogList').innerHTML = shown.map(e => {
    const [label, cls] = meta[e.type] || ['未知', 'secondary'];
    const banBtn = e.type === 'ok' ? '' :
      `<button class="btn btn-sm btn-soft-danger waves-effect flex-shrink-0" title="永久屏蔽该 IP" onclick="banIp('${esc(e.ip)}', 'perm')"><i class="mdi mdi-shield-lock-outline"></i></button>`;
    return `<div class="ws-ssh-row font-size-13">
      <span class="t">${esc(e.time)}</span>
      <span class="badge badge-soft-${cls} flex-shrink-0">${label}</span>
      <span class="who"><b>${esc(e.user)}</b> @ ${esc(e.ip)}${e.port ? ':' + esc(e.port) : ''}</span>
      <span class="text-muted flex-shrink-0">${esc(e.method)}</span>${banBtn}</div>`;
  }).join('') || '<div class="text-muted p-3">无 SSH 认证记录</div>';
  document.getElementById('sshLogList').scrollTop = 0;
  renderBanList(bans);
}

/* ---------------- IP 屏蔽 ----------------
   屏蔽列表内嵌在防火墙页「SSH 登录日志」卡内（#banList），无屏蔽时整行为空 */
const BAN_LABEL = {'1h': '1 小时', '5h': '5 小时', '24h': '24 小时', 'perm': '永久'};
function fmtLeft(exp) {
  if (!exp) return '永久';
  let s = Math.max(0, Math.floor(exp - Date.now() / 1000));
  const h = Math.floor(s / 3600); s %= 3600;
  const m = Math.floor(s / 60);
  return `剩 ${h}h${String(m).padStart(2, '0')}m`;
}
function renderBanList(bans) {
  const el = document.getElementById('banList');
  if (!el) return;
  if (!bans.length) { el.innerHTML = ''; return; }
  el.innerHTML = '<span class="text-muted me-1"><i class="mdi mdi-shield-lock-outline me-1"></i>已屏蔽 IP：</span>' +
    bans.map(b => `<span class="d-inline-flex align-items-center gap-1">
      <span class="badge badge-soft-danger ws-mono">${esc(b.ip)}</span>
      <span class="text-muted font-size-12">${BAN_LABEL[b.duration] || esc(b.duration)}${b.expire_at ? ' · ' + fmtLeft(b.expire_at) : ''}</span>
      <button class="btn btn-sm btn-soft-secondary waves-effect py-0 font-size-12" title="解除屏蔽" onclick="unbanIp('${esc(b.ip)}')">解除</button></span>`).join('');
}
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
function startOverview() { loadOverview(); ovTimer = setInterval(loadOverview, 5000); }
function stopOverview() { if (ovTimer) { clearInterval(ovTimer); ovTimer = null; } }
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
  document.getElementById('ovIfSelWrap').classList.toggle('d-none', m !== 'net');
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
  if (ovChartMode === 'net') {
    const sel = document.getElementById('ovIfSel').value || 'all';
    return {
      a: ovHist.map(h => sel === 'all' ? Object.values(h.nets).reduce((x, v) => x + v.rx, 0) : (h.nets[sel] ? h.nets[sel].rx : 0)),
      b: ovHist.map(h => sel === 'all' ? Object.values(h.nets).reduce((x, v) => x + v.tx, 0) : (h.nets[sel] ? h.nets[sel].tx : 0)),
    };
  }
  return {a: ovHist.map(h => h.io.r), b: ovHist.map(h => h.io.w)};
}
function renderChips() {
  const last = ovHist[ovHist.length - 1];
  if (!last) return;
  let items;
  if (ovChartMode === 'load') {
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
  const isLoad = ovChartMode === 'load';
  let series, colors, fills, fmtY;
  if (isLoad) {
    series = [0, 1, 2].map(i => ovHist.map(p => (p.load || [0, 0, 0])[i] || 0));
    colors = ['#2AB57D', '#F79F3F', '#5156BE'];
    fills = [null, null, null];
    fmtY = v => v.toFixed(1);
  } else {
    const {a, b} = ovSeries();
    series = [b, a];
    colors = ['#F79F3F', '#2AB57D'];
    fills = ['rgba(247,159,63,.22)', 'rgba(42,181,125,.18)'];
    fmtY = v => rateStr(v).replace('/s', '');
  }
  if (series[0].length < 2) return;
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
  const x = i => padL + cw * i / 59;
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
  const step = Math.max(1, Math.ceil(62 * 59 / cw));  // 保证相邻时间标签间距≥62px，避免重叠
  for (let i = n - 1; i >= 0; i -= step)
    ctx.fillText(ovHist[i].time, Math.min(Math.max(x(i), padL + 27), w - 30), h - 6);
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
