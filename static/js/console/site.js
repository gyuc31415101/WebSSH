/* ==========================================================================
   WebSSH 控制台 · 网址管理（PHP/Java/Node/Go/Python/Net/反向代理/HTML/其他项目）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

/* ---------------- 网址管理 ---------------- */
let stLoaded = false, stEnv = null, stSub = 'php', stSites = [];
let stEditId = null, stLogId = null;
const ST_SUBS = ['php', 'java', 'node', 'go', 'python', 'net', 'proxy', 'html', 'other'];
const ST_LABELS = {php: 'PHP项目', java: 'Java项目', node: 'Node项目', go: 'Go项目',
  python: 'Python项目', net: 'Net项目', proxy: '反向代理', html: 'HTML项目', other: '其他项目'};
const ST_NGINX_TYPES = ['php', 'proxy', 'html'];
const ST_TYPE_ENVS = {php: ['nginx', 'php'], html: ['nginx'], proxy: ['nginx'],
  java: ['java'], node: ['node'], go: ['go'], python: ['python'], net: ['dotnet'], other: []};

function stModal(id) { return bootstrap.Modal.getOrCreateInstance(document.getElementById(id)); }
function stEnter() { if (!stLoaded) loadStEnv(); else stSwitch(stSub); }
function stRefresh() { loadStEnv(true); }
const stGet = path => fetch(`/api/servers/${SID}/sites/${path}`)
  .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
/* 操作按钮：语义配色纯文字不带图标（与 Docker/服务管理同风格） */
function stBtn(color, label, onclick, tip) {
  return `<button class="btn btn-sm btn-soft-${color} waves-effect" title="${tip || label}" onclick="${onclick}">${label}</button>`;
}
const stIsNginx = t => ST_NGINX_TYPES.includes(t);

/* --- 环境检测 / 自动安装 --- */
async function loadStEnv(manual) {
  if (manual) toast('正在检测运行环境...');
  stLoaded = true;
  const badge = document.getElementById('stNginxState');
  badge.textContent = '检测中'; badge.className = 'badge badge-soft-secondary';
  const r = await stGet('env');
  if (!r.ok) {
    stLoaded = false; stEnv = null;
    badge.textContent = '检测失败'; badge.className = 'badge badge-soft-danger';
    document.getElementById('stWrap').classList.add('d-none');
    document.getElementById('stMissing').classList.add('d-none');
    toast('环境检测失败: ' + (r.msg || ''), false);
    return;
  }
  stEnv = r;
  stNginxBadge();
  stSwitch(stSub);
}

/* Nginx 状态徽标：点击可安装/切换版本 */
function stNginxBadge() {
  const badge = document.getElementById('stNginxState');
  if (!stEnv) return;
  const ng = stEnv.envs.nginx;
  if (ng.installed) {
    badge.textContent = (ng.version || 'Nginx').replace(/^nginx version:\s*/i, '') +
      (stEnv.nginx_running ? '' : '（未运行）');
    badge.className = 'badge badge-soft-' + (stEnv.nginx_running ? 'success' : 'warning');
  } else {
    badge.textContent = 'Nginx 未安装'; badge.className = 'badge badge-soft-warning';
  }
  badge.style.cursor = 'pointer';
  badge.title = '点击安装 / 切换 Nginx 版本';
  badge.onclick = () => stVerOpen('nginx');
}

function stMissingEnvs() {
  if (!stEnv) return [];
  return ST_TYPE_ENVS[stSub].filter(n => !stEnv.envs[n].installed);
}

function stSwitch(sub) {
  if (!ST_SUBS.includes(sub)) sub = 'php';
  stSub = sub;
  // 子页同步到 URL 哈希（replace 避免产生大量历史记录）
  if (document.getElementById('pane-site').classList.contains('active'))
    history.replaceState({tab: 'site'}, '', '#site/' + sub);
  document.querySelectorAll('#stSubNav [data-stsub]').forEach(b => b.classList.toggle('active', b.dataset.stsub === sub));
  const missing = stMissingEnvs();
  const miss = document.getElementById('stMissing'), wrap = document.getElementById('stWrap');
  if (!stEnv) { miss.classList.add('d-none'); wrap.classList.add('d-none'); return; }
  if (missing.length) {
    document.getElementById('stMissingTitle').textContent =
      '未安装 ' + missing.map(n => stEnv.envs[n].label).join('、');
    document.getElementById('stMissingBtns').innerHTML = missing.map(n =>
      `<button type="button" class="btn btn-sm btn-primary waves-effect waves-light" id="stInstall-${n}" onclick="stVerOpen('${n}')"><i class="mdi mdi-download me-1"></i>安装 ${esc(stEnv.envs[n].label)}（选择版本）</button>`).join('');
    miss.classList.remove('d-none');
    wrap.classList.add('d-none');
    return;
  }
  miss.classList.add('d-none');
  wrap.classList.remove('d-none');
  document.getElementById('stAddBtn').innerHTML =
    `<i class="mdi mdi-plus me-1"></i>${sub === 'proxy' ? '添加反代' : '添加项目'}`;
  // 环境版本徽标：nginx 类显示 PHP 版本，运行类显示对应运行时版本；点击可切换版本
  const envName = {php: 'php', java: 'java', node: 'node', go: 'go', python: 'python', net: 'dotnet'}[sub] || 'nginx';
  const envBadge = document.getElementById('stEnvBadge');
  envBadge.textContent = stEnv.envs[envName].version || stEnv.envs[envName].label;
  envBadge.style.cursor = 'pointer';
  envBadge.title = '点击安装 / 切换版本';
  envBadge.onclick = () => stVerOpen(envName);
  loadSites();
}

/* --- 环境版本安装 / 切换（稳定/开发各 10 个大版本，多版本并存） --- */
let stVerEnv = null, stVerBusy = false;
async function stVerOpen(env) {
  if (!stEnv || !stEnv.envs[env]) return;
  stVerEnv = env;
  const info = stEnv.envs[env];
  document.getElementById('stVerTitle').textContent =
    `${info.label} ${info.installed ? '版本切换' : '安装'}`;
  document.getElementById('stVerCurrent').innerHTML = info.installed
    ? `当前版本：<span class="badge badge-soft-success">${esc(info.version || '未知')}</span>`
    : '<span class="badge badge-soft-warning">未安装</span> 请选择要安装的版本';
  const sel = document.getElementById('stVerSelect');
  sel.disabled = true;
  sel.innerHTML = '<option>版本列表加载中...</option>';
  document.getElementById('stVerMsg').classList.add('d-none');
  const btn = document.getElementById('stVerSubmit');
  btn.disabled = true;
  btn.textContent = info.installed ? '切换 / 安装' : '安装';
  stModal('stVerModal').show();
  const r = await stGet(`env/versions?env=${env}`);
  if (stVerEnv !== env) return;  // 弹窗已切到其它环境
  const opt = v => {
    const note = (r.ok && v === r.current ? '（当前）' : '') +
      ((r.eol || []).includes(v) ? '（已停止支持）' : '');
    return `<option value="${esc(v)}"${r.ok && v === r.current ? ' disabled' : ''}>${esc(v)}${note}</option>`;
  };
  const groups = [];
  if (r.ok) {
    if ((r.installed || []).length)
      groups.push(`<optgroup label="已安装版本">${r.installed.map(opt).join('')}</optgroup>`);
    if ((r.stable || []).length)
      groups.push(`<optgroup label="稳定版本（最新 10 个）">${r.stable.map(opt).join('')}</optgroup>`);
    if ((r.dev || []).length)
      groups.push(`<optgroup label="开发版本（最新 10 个）">${r.dev.map(opt).join('')}</optgroup>`);
  }
  groups.push('<option value="">默认版本（系统软件源）</option>');
  sel.innerHTML = groups.join('');
  sel.disabled = false;
  btn.disabled = false;
  if (r.ok && (r.stable || []).length) sel.value = r.stable[0];
  if (!r.ok) {
    const m = document.getElementById('stVerMsg');
    m.textContent = '版本列表获取失败: ' + (r.msg || '') + '，仍可选择软件源默认版本安装';
    m.classList.remove('d-none');
  }
}

async function stVerSubmit() {
  if (!stVerEnv || stVerBusy) return;
  const env = stVerEnv, info = stEnv.envs[env];
  const version = document.getElementById('stVerSelect').value;
  const act = info.installed ? '切换' : '安装';
  const tip = version
    ? `${act} ${info.label} ${version}？指定版本从官方源下载${['nginx', 'php', 'python'].includes(env) ? '并源码编译，可能需要 10 分钟以上' : '，可能需要几分钟'}，期间请保持页面打开。`
    : `在服务器上自动安装 ${info.label}？将使用系统包管理器安装，可能需要几分钟。`;
  if (!confirm(tip)) return;
  stVerBusy = true;
  const btn = document.getElementById('stVerSubmit');
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = `<i class="mdi mdi-loading mdi-spin me-1"></i>正在${act}...`;
  document.getElementById('stVerSelect').disabled = true;
  toast(`正在${act} ${info.label}${version ? ' ' + version : ''}，请稍候...`);
  const r = await apiPost('sites/env/install', {env, version});
  stVerBusy = false;
  btn.disabled = false; btn.innerHTML = old;
  document.getElementById('stVerSelect').disabled = false;
  toast(r.ok ? (r.msg + (r.version ? '：' + r.version : '')) : (act + '失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    stEnv = {...stEnv, envs: r.envs, nginx_running: r.nginx_running};
    stModal('stVerModal').hide();
    stNginxBadge();
    stSwitch(stSub);
  }
}

/* --- 站点列表 --- */
async function loadSites() {
  const isNg = stIsNginx(stSub);
  document.querySelector('#tblSites thead').innerHTML = isNg
    ? '<tr><th>网站名 / 域名</th><th style="width:90px">状态</th><th>根目录 / 代理目标</th><th style="width:70px">端口</th><th>备注</th><th style="width:250px">操作</th></tr>'
    : '<tr><th>项目名称</th><th style="width:90px">状态</th><th style="width:70px">端口</th><th>项目路径</th><th>启动命令</th><th>备注</th><th style="width:270px">操作</th></tr>';
  document.querySelector('#tblSites tbody').innerHTML = WS_SKELETON(isNg ? 6 : 7);
  const data = await fetch(`/api/servers/${SID}/sites?type=${stSub}`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!data.ok) {
    document.querySelector('#tblSites tbody').innerHTML =
      `<tr><td colspan="7" class="text-center text-danger py-4">${esc(data.msg || '加载失败')}</td></tr>`;
    return;
  }
  stSites = data.sites || [];
  renderSites();
}

function renderSites() {
  const q = (document.getElementById('stSearch').value || '').trim().toLowerCase();
  const list = stSites.filter(s => !q || (s.name || '').toLowerCase().includes(q) ||
    (s.domains || '').toLowerCase().includes(q) || (s.remark || '').toLowerCase().includes(q));
  const isNg = stIsNginx(stSub);
  const stateBadge = s => {
    const m = {running: ['success', '运行中'], stopped: ['secondary', '已停止'], missing: ['warning', '配置缺失']};
    const [c, t] = m[s.status] || m.missing;
    return `<span class="badge badge-soft-${c}">${t}</span>`;
  };
  document.querySelector('#tblSites tbody').innerHTML = list.map(s => {
    const run = s.status === 'running';
    const domains = (s.domains || '').split('\n').filter(Boolean);
    const dmHtml = domains.map(d => `<div class="ws-mono font-size-11 text-muted">${esc(d)}</div>`).join('');
    const ops = `<div class="d-flex gap-1 flex-wrap">
      ${run ? stBtn('danger', '停止', `stAction(${s.id}, 'stop')`, '停止站点') +
              stBtn('warning', '重启', `stAction(${s.id}, 'restart')`, isNg ? '重载 Nginx 配置' : '重启项目进程')
            : stBtn('success', '启动', `stAction(${s.id}, 'start')`, '启动站点')}
      ${stBtn('info', '编辑', `stOpenEdit(${s.id})`, '修改站点配置')}
      ${stBtn('secondary', '日志', `stLogs(${s.id})`, '查看站点日志')}
      ${stBtn('info', '配置', `stConf(${s.id})`, '查看远端生效配置')}
      ${stBtn('danger', '删除', `stDel(${s.id})`, '删除站点（保留项目文件）')}
    </div>`;
    if (isNg) {
      return `<tr>
        <td><b>${esc(s.name)}</b>${dmHtml}</td>
        <td>${stateBadge(s)}</td>
        <td class="ws-mono font-size-12 text-truncate" style="max-width:260px" title="${esc(s.root || s.target)}">${esc(s.root || s.target || '-')}</td>
        <td class="ws-mono font-size-12">${s.port || '-'}</td>
        <td class="font-size-12 text-muted">${esc(s.remark || '-')}</td>
        <td>${ops}</td></tr>`;
    }
    return `<tr>
      <td><b>${esc(s.name)}</b>${dmHtml}</td>
      <td>${stateBadge(s)}</td>
      <td class="ws-mono font-size-12">${s.port || '-'}</td>
      <td class="ws-mono font-size-12 text-truncate" style="max-width:200px" title="${esc(s.root)}">${esc(s.root)}</td>
      <td class="ws-mono font-size-11 text-muted text-truncate" style="max-width:220px" title="${esc(s.cmd)}">${esc(s.cmd)}</td>
      <td class="font-size-12 text-muted">${esc(s.remark || '-')}</td>
      <td>${ops}</td></tr>`;
  }).join('') || `<tr><td colspan="${isNg ? 6 : 7}" class="text-center text-muted py-4">您的列表为空，您可以<a href="javascript:void(0)" onclick="stOpenEdit()">添加一个项目</a></td></tr>`;
}

/* --- 添加 / 编辑 --- */
function stShowFields(ids) {
  document.querySelectorAll('#stEditModal .st-f').forEach(el => el.classList.add('d-none'));
  ids.forEach(id => document.getElementById(id).classList.remove('d-none'));
}

function stOpenEdit(id) {
  const s = id ? stSites.find(x => x.id === id) : null;
  stEditId = s ? s.id : null;
  const t = stSub, isNg = stIsNginx(t);
  document.getElementById('stEditTitle').textContent =
    (s ? '编辑' : '添加') + (t === 'proxy' ? '反向代理' : ST_LABELS[t]);
  // 字段显隐：nginx 类（域名/根目录/监听端口），proxy（目标/Host），运行类（名称/命令/用户/环境变量/自启）
  const groups = ['stGRemark', 'stGDomains', 'stGPort', 'stGChecks'];
  if (isNg) groups.push('stGRoot');
  if (t === 'proxy') { groups.push('stGTarget', 'stGHost'); groups.splice(groups.indexOf('stGRoot'), 1); }
  if (!isNg) groups.push('stGName', 'stGRoot', 'stGCmd', 'stGUser', 'stGEnv', 'stGAutostart');
  stShowFields([...new Set(groups)]);
  document.getElementById('stDomainsLabel').textContent = isNg ? '域名' : '绑定域名（可选）';
  document.getElementById('stDomainsReq').classList.toggle('d-none', !isNg);
  document.getElementById('stDomainsHint').classList.toggle('d-none', isNg);
  document.getElementById('stRootLabel').textContent = isNg ? '根目录' : '项目路径';
  document.getElementById('stPortLabel').textContent = isNg ? '监听端口' : '项目端口';
  document.getElementById('stFPort').placeholder = isNg ? '80' : '如 8080';
  // 填值
  document.getElementById('stFName').value = s ? s.name : '';
  document.getElementById('stFRemark').value = s ? s.remark : '';
  document.getElementById('stFDomains').value = s ? s.domains : '';
  document.getElementById('stFRoot').value = s ? s.root : (isNg && t !== 'proxy' ? '/www/wwwroot' : '');
  document.getElementById('stFPort').value = s ? (s.port || '') : (isNg ? 80 : '');
  document.getElementById('stFTarget').value = s ? s.target : '';
  document.getElementById('stFHost').value = s ? s.host_header : '$http_host';
  document.getElementById('stFCmd').value = s ? s.cmd : '';
  document.getElementById('stFUser').value = s ? s.run_user : 'root';
  document.getElementById('stFEnv').value = s ? s.env_vars : '';
  document.getElementById('stFAutostart').checked = s ? !!s.autostart : true;
  document.getElementById('stFOpenPort').checked = true;
  stModal('stEditModal').show();
}

async function stSave() {
  const body = {
    type: stSub,
    name: document.getElementById('stFName').value.trim(),
    remark: document.getElementById('stFRemark').value.trim(),
    domains: document.getElementById('stFDomains').value.trim(),
    root: document.getElementById('stFRoot').value.trim(),
    port: parseInt(document.getElementById('stFPort').value) || 0,
    target: document.getElementById('stFTarget').value.trim(),
    host_header: document.getElementById('stFHost').value.trim(),
    cmd: document.getElementById('stFCmd').value.trim(),
    run_user: document.getElementById('stFUser').value.trim() || 'root',
    env_vars: document.getElementById('stFEnv').value.trim(),
    autostart: document.getElementById('stFAutostart').checked,
    open_port: document.getElementById('stFOpenPort').checked
  };
  const btn = document.getElementById('stEditSubmit');
  btn.disabled = true;
  toast(stEditId ? '正在保存站点...' : '正在创建站点...');
  const r = stEditId
    ? await fetch(`/api/servers/${SID}/sites/${stEditId}`, {method: 'PUT',
        headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)}).then(x => x.json()).catch(e => ({ok: false, msg: e.message}))
    : await apiPost('sites', body);
  btn.disabled = false;
  toast(r.ok ? (r.msg || '已保存') : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { stModal('stEditModal').hide(); loadSites(); }
}

/* --- 操作 / 删除 --- */
async function stAction(id, action) {
  const s = stSites.find(x => x.id === id);
  if (action === 'stop' && !confirm(`停止站点「${s ? s.name : id}」？停止后将无法访问。`)) return;
  toast(`正在执行 ${action}...`);
  const r = await apiPost(`sites/${id}/action`, {action});
  toast(r.ok ? (r.msg || '操作完成') : ('操作失败: ' + (r.msg || '')), r.ok);
  loadSites();
}

async function stDel(id) {
  const s = stSites.find(x => x.id === id);
  if (!confirm(`删除站点「${s ? s.name : id}」？将移除远端 Nginx 配置 / systemd 单元，项目文件保留。`)) return;
  const r = await fetch(`/api/servers/${SID}/sites/${id}`, {method: 'DELETE'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? (r.msg || '已删除') : ('删除失败: ' + (r.msg || '')), r.ok);
  loadSites();
}

/* --- 日志 / 配置 --- */
function stLogs(id) {
  const s = stSites.find(x => x.id === id);
  stLogId = id;
  document.getElementById('stLogTitle').textContent = `站点日志 · ${s ? s.name : id}`;
  document.getElementById('stLogKind').classList.toggle('d-none', !stIsNginx(stSub));
  document.getElementById('stLogView').textContent = '加载中...';
  stModal('stLogModal').show();
  stLogRefresh();
}
async function stLogRefresh() {
  if (!stLogId) return;
  const kind = document.getElementById('stLogKind').value;
  const r = await stGet(`${stLogId}/logs?lines=300&kind=${kind}`);
  const view = document.getElementById('stLogView');
  view.textContent = r.ok ? (r.content || '（暂无日志）') : ('读取失败: ' + (r.msg || ''));
  view.scrollTop = view.scrollHeight;
}

async function stConf(id) {
  const s = stSites.find(x => x.id === id);
  document.getElementById('stConfTitle').textContent = `生效配置 · ${s ? s.name : id}`;
  document.getElementById('stConfBody').innerHTML = '<div class="text-muted text-center py-4">加载中...</div>';
  stModal('stConfModal').show();
  const r = await stGet(`${id}/conf`);
  if (!r.ok) {
    document.getElementById('stConfBody').innerHTML = `<div class="text-danger text-center py-4">${esc(r.msg || '读取失败')}</div>`;
    return;
  }
  const conf = r.conf || {};
  const block = (title, item) => item ? `<div class="mb-3">
    <div class="d-flex align-items-center gap-2 mb-1"><b class="font-size-13">${title}</b>
    <span class="ws-mono font-size-11 text-muted">${esc(item.path)}</span></div>
    <pre class="ws-logview mb-0" style="max-height:300px">${esc(item.content)}</pre></div>` : '';
  document.getElementById('stConfBody').innerHTML =
    block('Nginx 配置', conf.nginx) + block('systemd 单元', conf.unit) ||
    '<div class="text-muted text-center py-4">远端未找到生效配置</div>';
}