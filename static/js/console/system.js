/* ==========================================================================
   WebSSH 控制台 · 计划任务 / 日志查看 / systemd 服务
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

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
/* ---------------- systemd 服务管理 ---------------- */
let SERVICES = [], svcLoaded = false;
async function loadServices(manual) {
  if (manual) toast('正在读取服务列表...');
  svcLoaded = true;
  document.querySelector('#tblSvc tbody').innerHTML = WS_SKELETON(7);
  const r = await fetch(`/api/servers/${SID}/services`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) {
    svcLoaded = false;
    document.querySelector('#tblSvc tbody').innerHTML =
      `<tr><td colspan="7" class="text-center text-danger py-4">${esc(r.msg || '加载失败（可能不支持 systemd）')}</td></tr>`;
    return;
  }
  SERVICES = r.services || [];
  document.getElementById('svcCount').textContent = SERVICES.length + ' 个';
  renderServices();
}
/* 服务操作按钮：语义配色 + 图标，启动绿/停止红/重启黄/自启蓝/禁启灰 */
const SVC_BTN_STYLE = {
  start:   ['success',   'mdi-play-circle-outline', '启动', '立即启动该服务'],
  stop:    ['danger',    'mdi-stop-circle-outline', '停止', '立即停止该服务'],
  restart: ['warning',   'mdi-restart',             '重启', '重启该服务'],
  enable:  ['primary',   'mdi-toggle-switch',       '自启', '设为开机自启'],
  disable: ['secondary', 'mdi-toggle-switch-off',   '禁启', '取消开机自启']
};
function svcBtn(name, action) {
  const [cls, icon, label, tip] = SVC_BTN_STYLE[action];
  return `<button class="btn btn-sm btn-soft-${cls} waves-effect" title="${tip}" onclick="svcAction('${esc(name)}', '${action}')"><i class="mdi ${icon} me-1"></i>${label}</button>`;
}
/* 开机启动列徽章：enabled 绿/disabled 灰/masked 红，static 等不可切换单元原样展示 */
function svcBootBadge(en) {
  if (['enabled', 'enabled-runtime', 'alias'].includes(en)) return '<span class="badge badge-soft-success">已自启</span>';
  if (en === 'disabled') return '<span class="badge badge-soft-secondary">未自启</span>';
  if (en === 'masked') return '<span class="badge badge-soft-danger" title="单元已被掩码，无法启动">已掩码</span>';
  if (en) return `<span class="badge badge-soft-secondary" title="该单元不支持自启/禁启切换">${esc(en)}</span>`;
  return '<span class="text-muted">-</span>';
}
function renderServices() {
  const q = document.getElementById('svcFilter').value.trim().toLowerCase();
  const runOnly = document.getElementById('svcRunningOnly').checked;
  const rows = SERVICES.filter(s =>
    (!q || s.name.toLowerCase().includes(q) || (s.desc || '').toLowerCase().includes(q)) &&
    (!runOnly || s.sub === 'running'));
  document.querySelector('#tblSvc tbody').innerHTML = rows.map(s => {
    const actCls = s.active === 'active' ? 'success' : s.active === 'failed' ? 'danger' : 'secondary';
    // 状态与操作互斥：运行中→停止/重启；已停止/失败→启动；单元不存在→无操作
    const notFound = s.load !== 'loaded';
    const on = s.active === 'active';
    const switching = ['activating', 'deactivating', 'reloading'].includes(s.active);
    // 自启/禁启互斥：enabled→禁启；disabled→自启；static/masked 等不可切换→无按钮（见开机启动列）
    const en = s.enabled || '';
    const enOn = ['enabled', 'enabled-runtime', 'alias'].includes(en);
    let ops;
    if (notFound) {
      ops = '<span class="text-muted font-size-12"><i class="mdi mdi-help-circle-outline me-1"></i>单元不存在</span>';
    } else {
      ops = switching ? '<span class="text-muted font-size-12"><span class="spinner-border spinner-border-sm me-1" style="width:.7rem;height:.7rem"></span>状态切换中</span>'
        : on ? svcBtn(s.name, 'stop') + svcBtn(s.name, 'restart')
        : svcBtn(s.name, 'start');
      ops += `<button class="btn btn-sm btn-soft-info waves-effect" title="编辑单元文件" onclick="openSvcEdit('${esc(s.name)}')"><i class="mdi mdi-pencil-outline me-1"></i>编辑</button>`;
      if (enOn) ops += svcBtn(s.name, 'disable');
      else if (en === 'disabled') ops += svcBtn(s.name, 'enable');
      else if (!en) ops += svcBtn(s.name, 'enable') + svcBtn(s.name, 'disable');
    }
    return `<tr>
      <td class="ws-mono font-size-12"><b>${esc(s.name)}</b></td>
      <td><span class="badge badge-soft-${s.load === 'loaded' ? 'secondary' : 'warning'}">${esc(s.load)}</span></td>
      <td><span class="badge badge-soft-${actCls}">${esc(s.active)}</span></td>
      <td class="font-size-12 text-muted">${esc(s.sub)}</td>
      <td class="font-size-12 text-muted ws-cmd" title="${esc(s.desc)}">${esc(s.desc)}</td>
      <td>${notFound ? '<span class="text-muted">-</span>' : svcBootBadge(en)}</td>
      <td><div class="d-flex gap-1 flex-wrap align-items-center">${ops}</div></td></tr>`;
  }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">无匹配服务</td></tr>';
}
async function svcAction(name, action) {
  if (['stop', 'restart', 'disable'].includes(action) &&
      !confirm(`对 ${name} 执行 ${action}？停止关键服务可能影响系统或当前连接。`)) return;
  toast(`正在执行 ${action} ${name}...`);
  const r = await apiPost('services/action', {name, action});
  toast(r.ok ? (r.msg || '操作完成') : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(() => loadServices(), 1200);
}
/* ---------------- 服务单元添加/编辑 ---------------- */
let svcModal = null, svcEditName = null;
function svcFormModal() {
  svcModal = svcModal || new bootstrap.Modal(document.getElementById('svcModal'));
  return svcModal;
}
function svcFormMode(edit) {
  document.getElementById('svcFormFields').classList.toggle('d-none', edit);
  document.getElementById('svDescWrap').classList.toggle('d-none', edit);
  document.getElementById('svcRawWrap').classList.toggle('d-none', !edit);
  document.getElementById('svNowLabel').textContent = edit ? '保存后重启服务' : '保存后立即启动';
}
function openSvcForm() {
  svcEditName = null;
  document.getElementById('svcTitle').textContent = '添加服务';
  const nm = document.getElementById('svName');
  nm.value = ''; nm.disabled = false;
  document.getElementById('svDesc').value = '';
  document.getElementById('svExec').value = '';
  document.getElementById('svWorkdir').value = '';
  document.getElementById('svUser').value = '';
  document.getElementById('svRestart').value = 'on-failure';
  document.getElementById('svEnable').checked = true;
  document.getElementById('svNow').checked = true;
  svcFormMode(false);
  svcFormModal().show();
}
async function openSvcEdit(name) {
  toast('正在读取单元文件...');
  const r = await fetch(`/api/servers/${SID}/services/unit?name=${encodeURIComponent(name)}`)
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) { toast(r.msg || '读取失败', false); return; }
  svcEditName = r.name;
  document.getElementById('svcTitle').textContent = '编辑服务 ' + r.name;
  const nm = document.getElementById('svName');
  nm.value = r.name.replace(/\.service$/, ''); nm.disabled = true;
  document.getElementById('svContent').value = r.content;
  document.getElementById('svcPathHint').textContent = '源文件：' + r.path +
    (r.vendor ? '（发行版单元，保存后在 /etc/systemd/system 生成覆盖副本，原文件不动）' : '（保存前自动备份 .bak）');
  document.getElementById('svEnable').checked = ['enabled', 'enabled-runtime', 'alias'].includes(r.enabled);
  document.getElementById('svNow').checked = false;
  svcFormMode(true);
  svcFormModal().show();
}
function closeSvcForm() { svcFormModal().hide(); }
function buildSvcUnit() {
  const exec = document.getElementById('svExec').value.trim();
  if (!exec.startsWith('/')) { toast('运行命令必须以绝对路径开头（systemd 要求）', false); return null; }
  const desc = document.getElementById('svDesc').value.trim() || document.getElementById('svName').value.trim();
  const wd = document.getElementById('svWorkdir').value.trim();
  const user = document.getElementById('svUser').value.trim();
  const rs = document.getElementById('svRestart').value;
  let u = `[Unit]\nDescription=${desc}\nAfter=network.target\n\n[Service]\nType=simple\nExecStart=${exec}\n`;
  if (wd) u += `WorkingDirectory=${wd}\n`;
  if (user) u += `User=${user}\n`;
  if (rs !== 'no') u += `Restart=${rs}\nRestartSec=3\n`;
  u += '\n[Install]\nWantedBy=multi-user.target\n';
  return u;
}
async function saveSvcUnit() {
  const name = document.getElementById('svName').value.trim();
  if (!name) { toast('请填写服务名称', false); return; }
  const content = svcEditName ? document.getElementById('svContent').value : buildSvcUnit();
  if (!content) return;
  toast('正在保存单元并刷新 systemd...');
  const r = await apiPost('services/unit', {
    name, content,
    enable: document.getElementById('svEnable').checked,
    restart: document.getElementById('svNow').checked,
    is_new: !svcEditName
  });
  toast(r.ok ? (r.msg || '已保存') : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { closeSvcForm(); setTimeout(() => loadServices(), 1200); }
}
