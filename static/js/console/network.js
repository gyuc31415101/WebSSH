/* ==========================================================================
   WebSSH 控制台 · 网络信息 / 网络设置 / 防火墙 / SSH 日志 / IP 屏蔽
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

/* ---------------- 网络信息 ---------------- */
let NET = null;
const ifPg = {page: 1, size: 12};
const portsPg = {page: 1, size: 15};
async function loadNetwork(manual) {
  if (manual) toast('正在采集网络信息...');
  const r = await fetch(`/api/servers/${SID}/network`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '获取网络信息失败', false); return; }
  NET = r.net;
  renderIfPage();
  renderPortsPage();
}
function renderIfPage() {
  if (!NET) return;
  renderPaged(ifPg, NET.ifaces || [], '#ifArea', '#tblIf tbody', i => `<tr>
    <td><b>${esc(i.name)}</b></td>
    <td><span class="badge badge-soft-${i.state === 'UP' ? 'success' : 'secondary'}">${esc(i.state || '-')}</span></td>
    <td>${i.mtu ?? '-'}</td><td class="ws-mono font-size-12">${esc(i.mac || '-')}</td>
    <td class="ws-mono font-size-12">${(i.addrs || []).map(a => esc(a[0] + '/' + a[1])).join('<br>') || '-'}</td>
    <td class="text-success">${fmtSize(i.rx || 0)}</td>
    <td class="text-primary">${fmtSize(i.tx || 0)}</td></tr>`,
    '<tr><td colspan="7" class="text-center text-muted py-3">无数据</td></tr>',
    {info: 'ifInfo', pg: 'ifPage', prev: 'ifPrev', next: 'ifNext'}, 40);
}
function ifGo(d) { ifPg.page += d; renderIfPage(); }
function renderPortsPage() {
  if (!NET) return;
  renderPaged(portsPg, NET.ports || [], '#portsArea', '#tblPorts tbody', p => `<tr>
    <td>${esc(p.proto)}</td><td>${esc(p.state)}</td><td class="ws-mono font-size-12">${esc(p.local)}</td>
    <td class="text-muted">${esc(p.proc || '-')}</td></tr>`,
    '<tr><td colspan="4" class="text-center text-muted py-3">无监听端口</td></tr>',
    {info: 'portsInfo', pg: 'portsPage', prev: 'portsPrev', next: 'portsNext'}, 38);
}
function portsGo(d) { portsPg.page += d; renderPortsPage(); }
// 网络设置/监听端口 tab 切换、配置文件展开收起后重算分页（页大小随新高度自适应）
document.querySelectorAll('a[data-bs-toggle="tab"][href="#netTabCfg"], a[data-bs-toggle="tab"][href="#netTabPorts"]')
  .forEach(a => a.addEventListener('shown.bs.tab', () => { renderIfPage(); renderPortsPage(); }));
document.getElementById('ncRawBox').addEventListener('shown.bs.collapse', renderIfPage);
document.getElementById('ncRawBox').addEventListener('hidden.bs.collapse', renderIfPage);
let netResizeTimer = null;
window.addEventListener('resize', () => {
  if (!document.getElementById('pane-net').classList.contains('active')) return;
  clearTimeout(netResizeTimer);
  netResizeTimer = setTimeout(() => { renderIfPage(); renderPortsPage(); }, 150);
});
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
  fwQuickBtns();
  document.getElementById('fwNote').textContent = FW.note || '';
  renderFwRules();
  document.getElementById('fwRaw').textContent = FW.raw || '';
}
function renderFwRules() {
  if (!FW) return;
  // 已屏蔽 IP 的 DENY/rich 规则已在「已屏蔽 IP」tab 展示，现有规则列表不再重复
  const banned = BANS.map(b => b.ip).filter(Boolean);
  const banRe = banned.length
    ? new RegExp('\\b(' + banned.map(ip => ip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')\\b')
    : null;
  const rules = (FW.rules || []).filter(rl => !banRe || !banRe.test(`${rl.port || ''} ${rl.dir || ''}`));
  renderPaged(fwRulesPg, rules, '#fwRulesArea', '#tblFw tbody', (rl, i) => `<tr>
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
/* 状态栏快捷按钮：未安装 / iptables 不支持整体启停时全禁用 */
function fwQuickBtns() {
  const ins = !!FW && FW.installed !== false && !!FW.can_toggle;
  const run = ins && !!FW.active;
  document.getElementById('fwQStop').disabled = !run;
  document.getElementById('fwQStart').disabled = !ins || run;
  document.getElementById('fwQRestart').disabled = !run;
}
async function fwQuick(action) {
  if (!FW || FW.installed === false || !FW.can_toggle) return;
  if (action === 'start') {
    if (!confirm('启用前将自动放行 SSH 端口与 WebSSH 管理端口，避免断开当前连接。继续？')) return;
  } else if (action === 'stop') {
    if (!confirm('停用防火墙将移除全部包过滤保护，继续？')) return;
  } else if (!confirm('重启防火墙？现有规则保持不变。')) return;
  ['fwQStop', 'fwQStart', 'fwQRestart'].forEach(id => document.getElementById(id).disabled = true);
  const map = {start: ['enable', '防火墙已启用'], stop: ['disable', '防火墙已停用'], restart: ['restart', '防火墙已重启']};
  await fwAction({action: map[action][0]}, map[action][1]);
  fwQuickBtns();
}
/* --- 面板级 Loading：只遮罩防火墙面板，左侧菜单可用；切走随面板隐藏、切回自动恢复 --- */
let fwLoadingTimer = null;
function fwLoadingShow(msg, sub) {
  document.getElementById('fwLoadingMsg').textContent = msg || '正在处理...';
  document.getElementById('fwLoadingSub').textContent = sub || '期间可切换左侧菜单使用其他功能，请勿关闭或刷新页面';
  const start = Date.now();
  const tick = () => { document.getElementById('fwLoadingTime').textContent = '已耗时 ' + Math.floor((Date.now() - start) / 1000) + ' 秒'; };
  tick(); clearInterval(fwLoadingTimer); fwLoadingTimer = setInterval(tick, 1000);
  document.getElementById('fwLoading').classList.remove('d-none');
}
function fwLoadingHide() { clearInterval(fwLoadingTimer); fwLoadingTimer = null; document.getElementById('fwLoading').classList.add('d-none'); }
async function fwInstall() {
  if (!confirm('检测到目标机未安装防火墙。\n自动安装（apt/apk→ufw，yum/dnf/zypper→firewalld）并启用？\n会先放行 SSH 端口与 WebSSH 管理端口，避免断连。')) return;
  const btn = document.getElementById('fwInstallBtn');
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>安装中...';
  fwLoadingShow('正在安装并启用防火墙', '可能需要几分钟，期间可切换左侧菜单使用其他功能');
  const r = await fetch(`/api/servers/${SID}/firewall/install`, {method: 'POST'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  fwLoadingHide();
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
  renderFwRules();  // 屏蔽列表变化后同步过滤现有规则列表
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
let banBusy = false;
// 批量操作期间按钮置为 loading 态，完成后还原；返回还原函数
function banBtnLoading(btn, text) {
  if (!btn) return null;
  const html = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<i class="mdi mdi-loading mdi-spin me-1"></i>${text}`;
  return () => { btn.disabled = false; btn.innerHTML = html; };
}
// 整页进度遮罩：半透明模糊 + 居中 spinner 卡片，比按钮小图标更醒目
function banBusyOverlay(text) {
  let ov = document.getElementById('fwBusyOverlay');
  if (!text) { if (ov) ov.remove(); return; }
  if (!ov) {
    const pane = document.getElementById('pane-fw');
    pane.scrollTop = 0;  // 滚动布局下先回顶，保证遮罩可见
    ov = document.createElement('div');
    ov.id = 'fwBusyOverlay';
    ov.className = 'ws-busy-overlay';
    pane.appendChild(ov);
  }
  ov.innerHTML = `<div class="ws-busy-box">
    <span class="spinner-border text-primary" role="status"></span>
    <span>${esc(text)}</span></div>`;
}
async function banBatch(action, ips, duration = 'perm') {
  const r = await fetch(`/api/servers/${SID}/bans/batch`, {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({action, ips, duration})}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  const fail = (r.results || []).filter(x => !x.ok);
  toast(r.ok ? (fail.length ? `${r.msg}，首个失败: ${fail[0].msg || ''}` : `✅ ${r.msg}`)
             : ('操作失败: ' + (r.msg || '')), r.ok && !fail.length);
  loadSshLog(); loadFirewall(); loadOvSsh();
}
async function banFailedAll(btn) {
  if (banBusy) return;
  const banned = new Set(BANS.map(b => b.ip));
  const ips = SSH_FAIL_IPS.filter(ip => !banned.has(ip));
  if (!ips.length) { toast('近期没有可屏蔽的登录失败 IP', false); return; }
  if (!confirm(`永久屏蔽以下 ${ips.length} 个登录失败 IP？\n${ips.join('\n')}`)) return;
  banBusy = true;
  const restore = banBtnLoading(btn, '屏蔽中...');
  banBusyOverlay(`正在批量屏蔽 ${ips.length} 个 IP，请稍候...`);
  try { await banBatch('add', ips, 'perm'); }
  finally { banBusy = false; banBusyOverlay(null); if (restore) restore(); }
}
async function unbanAll(btn) {
  if (banBusy) return;
  if (!BANS.length) { toast('当前没有已屏蔽 IP', false); return; }
  if (!confirm(`解除全部 ${BANS.length} 个已屏蔽 IP？`)) return;
  banBusy = true;
  const restore = banBtnLoading(btn, '解除中...');
  banBusyOverlay(`正在解除 ${BANS.length} 个 IP 的屏蔽，请稍候...`);
  try { await banBatch('remove', BANS.map(b => b.ip)); }
  finally { banBusy = false; banBusyOverlay(null); if (restore) restore(); }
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
