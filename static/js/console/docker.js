/* ==========================================================================
   WebSSH 控制台 · Docker 管理（容器 / 镜像 / 编排 / 网络 / 存储卷 / 仓库 / 设置）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

/* ---------------- Docker 管理 ---------------- */
let dkLoaded = false, dkReady = false, dkSub = 'overview';
let dkInstalled = false, dkRunning = false, dkUninstallable = false;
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
/* 操作按钮：语义配色纯文字不带图标（与服务管理同风格），启动绿/停止红/重启黄/删除红/查看灰/入口青/创建蓝 */
function dkBtn(color, label, onclick, tip, extra) {
  return `<button class="btn btn-sm btn-soft-${color} waves-effect${extra ? ' ' + extra : ''}" title="${tip || label}" onclick="${onclick}">${label}</button>`;
}

/* 状态栏快捷按钮：未安装全禁用；运行中可停止/重启，已停止仅可启动 */
function dkQuickBtns() {
  document.getElementById('dkQStop').disabled = !dkRunning;
  document.getElementById('dkQStart').disabled = !dkInstalled || dkRunning;
  document.getElementById('dkQRestart').disabled = !dkRunning;
}
async function dkQuick(action) {
  if (!dkInstalled) return;
  const label = {start: '启动', stop: '停止', restart: '重启'}[action];
  if (action !== 'start' && !confirm(`${label} Docker 服务？\n停止/重启期间所有容器会中断。`)) return;
  ['dkQStop', 'dkQStart', 'dkQRestart'].forEach(id => document.getElementById(id).disabled = true);
  toast(`正在${label} Docker 服务...`);
  const r = await apiPost('docker/settings/service', {action});
  toast(r.ok ? `Docker 服务${label}完成` : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) setTimeout(loadDocker, 1500); else dkQuickBtns();
}

async function loadDocker(manual) {
  if (manual) toast('正在检测 Docker...');
  dkLoaded = true;
  dkInstalled = false; dkRunning = false; dkUninstallable = false; dkQuickBtns();
  const state = document.getElementById('dkState');
  state.textContent = '检测中'; state.className = 'badge badge-soft-secondary';
  const r = await fetch(`/api/servers/${SID}/docker`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!r.ok) {
    dkLoaded = false; dkReady = false;
    state.textContent = '检测失败'; state.className = 'badge badge-soft-danger';
    document.getElementById('dkSubWrap').classList.add('d-none');
    document.getElementById('dkStopped').classList.add('d-none');
    toast('Docker 检测失败: ' + (r.msg || ''), false);
    return;
  }
  // 卸载入口：仅发行版包 / WebSSH 安装形态可卸载；已停止与设置页两处同步渲染
  dkUninstallable = !!r.uninstallable;
  dkUninstallRender();
  if (!r.installed) {
    dkReady = false;
    state.textContent = '未安装'; state.className = 'badge badge-soft-warning';
    document.getElementById('dkMissing').classList.remove('d-none');
    document.getElementById('dkStopped').classList.add('d-none');
    document.getElementById('dkSubWrap').classList.add('d-none');
    return;
  }
  dkInstalled = true;
  document.getElementById('dkMissing').classList.add('d-none');
  if (r.running === false) {
    // 已安装但守护进程停止：保留启动入口，不加载容器数据
    dkReady = false; dkQuickBtns();
    state.textContent = '已停止'; state.className = 'badge badge-soft-secondary';
    document.getElementById('dkStopped').classList.remove('d-none');
    document.getElementById('dkSubWrap').classList.add('d-none');
    dkStopOv();
    return;
  }
  dkReady = true; dkRunning = true; dkQuickBtns();
  document.getElementById('dkStopped').classList.add('d-none');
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
        ${run ? dkBtn('info', '终端', `dkTerm('${esc(c.ID)}', '${esc(c.Names)}')`, '进入容器终端', 'py-0') : ''}
        ${dkBtn('secondary', '日志', `dkLogs('${esc(c.ID)}', '${esc(c.Names)}')`, '查看容器日志', 'py-0')}
        ${dkBtn('info', '详情', `dkInspect('${esc(c.ID)}', '${esc(c.Names)}')`, '查看容器详情', 'py-0')}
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
        ${run ? '' : dkBtn('success', '启动', `dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'start')`, '启动容器')}
        ${run ? dkBtn('danger', '停止', `dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'stop')`, '停止容器') +
        dkBtn('warning', '重启', `dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'restart')`, '重启容器') +
        dkBtn('info', '终端', `dkTerm('${esc(c.ID)}', '${esc(c.Names)}')`, '进入容器终端') : ''}
        ${dkBtn('info', '详情', `dkInspect('${esc(c.ID)}', '${esc(c.Names)}')`, '查看容器详情')}
        ${dkBtn('secondary', '日志', `dkLogs('${esc(c.ID)}', '${esc(c.Names)}')`, '查看容器日志')}
        ${dkBtn('danger', '删除', `dkAction('${esc(c.ID)}', '${esc(c.Names)}', 'rm')`, '强制删除容器')}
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
/* 容器终端：独立弹窗打开，不占用服务器 SSH 终端标签；同一容器重复点击只聚焦已有窗口 */
const dkTermWins = {};
function dkTerm(cid, name) {
  const key = SID + '_' + cid;
  const old = dkTermWins[key];
  if (old && !old.closed) { old.focus(); return; }
  const url = `/server/${SID}/docker-term/${encodeURIComponent(cid)}?name=${encodeURIComponent(name)}`;
  // 居中于当前浏览器窗口（多显示器下也跟随主窗口所在屏幕）
  const w = 980, h = 640;
  const left = Math.max(0, (window.screenLeft ?? window.screenX ?? 0) + ((window.outerWidth || screen.width) - w) / 2);
  const top = Math.max(0, (window.screenTop ?? window.screenY ?? 0) + ((window.outerHeight || screen.height) - h) / 2);
  dkTermWins[key] = window.open(url, '_blank',
    `width=${w},height=${h},left=${Math.round(left)},top=${Math.round(top)},menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=no`);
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
/* --- 面板级 Loading：只遮罩 Docker 面板，左侧菜单可用；切走随面板隐藏、切回自动恢复 --- */
let dkLoadingTimer = null;
function dkLoadingShow(msg, sub) {
  document.getElementById('dkLoadingMsg').textContent = msg || '正在处理...';
  document.getElementById('dkLoadingSub').textContent = sub || '期间可切换左侧菜单使用其他功能，请勿关闭或刷新页面';
  const start = Date.now();
  const tick = () => { document.getElementById('dkLoadingTime').textContent = '已耗时 ' + Math.floor((Date.now() - start) / 1000) + ' 秒'; };
  tick(); clearInterval(dkLoadingTimer); dkLoadingTimer = setInterval(tick, 1000);
  document.getElementById('dkLoading').classList.remove('d-none');
}
function dkLoadingHide() { clearInterval(dkLoadingTimer); dkLoadingTimer = null; document.getElementById('dkLoading').classList.add('d-none'); }
async function dkInstall() {
  if (!confirm('检测到目标机未安装 Docker。\n自动安装 Docker 并启动服务？\n（官方脚本 + Aliyun 镜像，失败回退系统包源，可能耗时数分钟）')) return;
  const btn = document.getElementById('dkInstallBtn');
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>安装中，请稍候...';
  toast('开始安装 Docker，可能需要数分钟...');
  dkLoadingShow('正在安装 Docker', '官方脚本 + 镜像加速，可能需要数分钟，期间可切换左侧菜单使用其他功能');
  const r = await fetch(`/api/servers/${SID}/docker/install`, {method: 'POST'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  dkLoadingHide();
  btn.disabled = false;
  btn.innerHTML = '<i class="mdi mdi-download me-1"></i>自动安装 Docker';
  toast(r.ok ? 'Docker 安装完成' : ('安装失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { dkLoaded = false; loadDocker(); }
}
/* 卸载入口：仅发行版包 / WebSSH 安装形态可卸载，自定义安装隐藏按钮并显示灰色提示；
   已停止卡片与设置页两处同步渲染（purge 勾选框 id 各自独立） */
function dkUninstallRender() {
  const html = purgeId => dkUninstallable
    ? `<div class="d-flex align-items-center gap-2 flex-wrap">
         <div class="form-check mb-0"><input class="form-check-input" type="checkbox" id="${purgeId}"><label class="form-check-label font-size-12 text-muted" for="${purgeId}">同时删除数据与配置（/var/lib/docker、/etc/docker）</label></div>
         <button type="button" class="btn btn-sm btn-soft-danger waves-effect" title="卸载 Docker，仅限发行版包 / WebSSH 安装" onclick="dkUninstall('${purgeId}')">卸载 Docker</button>
       </div>`
    : '<div class="form-text text-muted mb-0">仅支持卸载发行版包 / WebSSH 安装的 Docker，当前为自定义安装，请手动卸载</div>';
  document.getElementById('dkUninstallBox').innerHTML = html('dkUninstallPurge');
  document.getElementById('dkStopUninstallBox').innerHTML = html('dkStopUninstallPurge');
}
async function dkUninstall(purgeId) {
  if (!dkInstalled) return;
  if (!dkUninstallable) { toast('仅支持卸载发行版包 / WebSSH 安装的 Docker', false); return; }
  const purge = document.getElementById(purgeId).checked;
  const msg = purge
    ? '卸载 Docker 并删除 /var/lib/docker（全部容器/镜像/存储卷数据）、/etc/docker？不可恢复！'
    : '卸载 Docker？所有容器将停止（默认保留 /var/lib/docker 数据目录）。';
  if (!confirm(msg)) return;
  dkLoadingShow('正在卸载 Docker', '停止服务并移除安装包，期间可切换左侧菜单使用其他功能');
  let r;
  try { r = await apiPost('docker/uninstall', {purge}); }
  catch (e) { r = {ok: false, msg: e.message}; }
  dkLoadingHide();
  toast(r.ok ? (r.msg || 'Docker 已卸载') : ('卸载失败: ' + (r.msg || '')), r.ok);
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
        ${dkBtn('primary', '创建容器', `dkOpenRun('${esc(ref)}')`, '以此镜像创建容器')}
        ${dkBtn('info', '导出', `dkImgSave('${esc(ref)}')`, '导出为 tar 并下载')}
        ${dkBtn('danger', '删除', `dkImgRm(['${esc(i.ID)}'])`, '删除镜像')}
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
      ${dkBtn('primary', '拉取', `dkPull('${esc(x.name)}')`, '拉取该镜像到本地')}
      ${dkBtn('primary', '创建容器', `dkOpenRun('${esc(x.name)}')`, '以此镜像创建容器')}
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
        ${run ? dkBtn('info', '终端', `dkTerm('${esc(c.ID)}', '${esc(c.Names)}')`, '进入容器终端') : ''}
        ${dkBtn('secondary', '日志', `dkLogs('${esc(c.ID)}', '${esc(c.Names)}')`, '查看容器日志')}
      </div></td></tr>`;
  }).join('') || '<tr><td colspan="4" class="text-center text-muted py-3">无容器</td></tr>';
  box.innerHTML = `
    <div class="d-flex align-items-center gap-2 flex-wrap mb-2">
      <h5 class="mb-0 font-size-15">${esc(name)}</h5>
      <span class="badge badge-soft-success">${esc(p.status || '')}</span>
      <span class="ws-mono font-size-11 text-muted text-truncate ms-auto" title="${esc(p.config || '')}">${esc(p.config || '')}</span>
    </div>
    <div class="d-flex gap-1 flex-wrap mb-3">
      ${dkBtn('warning', '重启', `dkCpAction('restart')`, '重启编排项目')}
      ${dkBtn('primary', '更新镜像', `dkCpAction('update')`, '更新镜像并拉起')}
      ${dkBtn('warning', '重建', `dkCpAction('rebuild')`, '强制重建容器')}
      ${dkBtn('info', '编辑配置', `dkOpenCpFile()`, '编辑 compose 配置文件')}
      ${dkBtn('secondary', '日志', `dkCpLogs('${esc(name)}')`, '查看编排日志')}
      ${dkBtn('danger', '停止', `dkCpAction('stop')`, '停止编排项目(down)')}
      ${dkBtn('danger', '删除', `dkCpAction('delete')`, '删除编排项目(down)')}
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
      <td>${builtin ? '' : dkBtn('danger', '删除', `dkNetRm('${esc(n.Name)}')`, '删除网络')}</td></tr>`;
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
    <td>${dkBtn('danger', '删除', `dkVolRm('${esc(v.Name)}')`, '删除存储卷，卷内数据将丢失')}</td></tr>`).join('')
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
      ? dkBtn('danger', '登出', `dkRegLogout('${esc(x.url)}')`, '登出该仓库')
      : dkBtn('primary', '登录', `dkOpenReg('${esc(x.url)}')`, '登录该仓库')}</td></tr>`).join('')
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
