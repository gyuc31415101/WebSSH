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
