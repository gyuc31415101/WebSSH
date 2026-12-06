/* ==========================================================================
   WebSSH 控制台 · 网站管理（PHP/Java/Node/Go/Python/Net/反向代理/HTML/其他项目）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

/* ---------------- 网站管理 ---------------- */
let stLoaded = false, stEnv = null, stSub = 'overview', stSites = [];
let stEditId = null, stLogId = null;
const ST_SUBS = ['overview', 'php', 'java', 'node', 'go', 'python', 'net', 'proxy', 'html', 'other'];
const ST_LABELS = {overview: '总览', php: 'PHP项目', java: 'Java项目', node: 'Node项目', go: 'Go项目',
  python: 'Python项目', net: 'Net项目', proxy: '反向代理', html: 'HTML项目', other: '其他项目'};
const ST_NGINX_TYPES = ['php', 'proxy', 'html'];
const ST_TYPE_ENVS = {php: ['nginx', 'php'], html: ['nginx'], proxy: ['nginx'],
  java: ['java'], node: ['node'], go: ['go'], python: ['python'], net: ['dotnet'], other: []};
/* 启动命令按项目类型给出示例占位与提示：[placeholder, form-text] */
const ST_CMD_EG = {
  java: ['如 java -jar app.jar --server.port=8080',
    '命令在项目路径下执行，jar 包可用相对路径；监听端口需与项目端口一致'],
  node: ['如 node app.js 或 npm run start',
    '命令在项目路径下执行；使用 npm/yarn 启动前请先在项目中安装依赖'],
  go: ['如 ./myapp --port 8080',
    '填写编译后的二进制可执行文件，相对项目路径；请确保文件有执行权限'],
  python: ['如 python3 app.py 或 gunicorn -w 4 -b 0.0.0.0:8080 app:app',
    '虚拟环境请填完整解释器路径，如 ./venv/bin/python app.py；监听地址建议 0.0.0.0'],
  net: ['如 dotnet MyApp.dll --urls http://0.0.0.0:8080',
    '填写发布（dotnet publish）产物中的 dll，相对项目路径；--urls 指定监听地址端口，需与项目端口一致'],
  other: ['如 ./start.sh 或 /usr/bin/myapp --port 8080',
    '命令在项目路径下执行，请确保可执行文件有执行权限；前台运行勿后台化（不要加 & 或 nohup）']
};

function stModal(id) { return bootstrap.Modal.getOrCreateInstance(document.getElementById(id)); }

// 安装/切换弹窗可叠开在 Nginx 管理弹窗之上：Bootstrap 同级 modal 按 DOM 顺序叠放，
// stVerModal 在 stNgModal 之前会被遮盖；叠开时抬高弹窗及其 backdrop 至底层弹窗之上
const stVerEl = document.getElementById('stVerModal');
stVerEl.addEventListener('show.bs.modal', () => {
  stVerEl.style.zIndex = document.querySelector('.modal.show') ? '1065' : '';
});
stVerEl.addEventListener('shown.bs.modal', () => {
  if (!stVerEl.style.zIndex) return;
  const bds = document.querySelectorAll('.modal-backdrop.show');
  if (bds.length) bds[bds.length - 1].style.zIndex = '1060';
});
stVerEl.addEventListener('hidden.bs.modal', () => {
  stVerEl.style.zIndex = '';
  // 顶层弹窗关闭后底层弹窗仍在：恢复 body 滚动锁定
  if (document.querySelector('.modal.show')) {
    document.body.classList.add('modal-open');
    document.body.style.overflow = 'hidden';
  }
});
function stEnter() { if (!stLoaded) loadStEnv(); else stSwitch(stSub); }
function stRefresh() { loadStEnv(true); }
const stGet = path => fetch(`/api/servers/${SID}/sites/${path}`)
  .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
/* 操作按钮：语义配色纯文字不带图标（与 Docker/服务管理同风格） */
function stBtn(color, label, onclick, tip) {
  return `<button class="btn btn-sm btn-soft-${color} waves-effect" title="${tip || label}" onclick="${onclick}">${label}</button>`;
}
const stIsNginx = t => ST_NGINX_TYPES.includes(t);
function stStateBadge(s) {
  const m = {running: ['success', '运行中'], stopped: ['secondary', '已停止'], missing: ['warning', '配置缺失']};
  const [c, t] = m[s.status] || m.missing;
  return `<span class="badge badge-soft-${c}">${t}</span>`;
}

/* --- 环境检测 / 自动安装 --- */
async function loadStEnv(manual) {
  if (manual) toast('正在检测运行环境...');
  stLoaded = true;
  const badge = document.getElementById('stNginxState');
  badge.textContent = '检测中'; badge.className = 'badge badge-soft-secondary';
  ['stQStop', 'stQStart', 'stQRestart'].forEach(id => document.getElementById(id).disabled = true);
  const r = await stGet('env');
  if (!r.ok) {
    stLoaded = false; stEnv = null;
    badge.textContent = '检测失败'; badge.className = 'badge badge-soft-danger';
    stQuickBtns();
    document.getElementById('stWrap').classList.add('d-none');
    document.getElementById('stMissing').classList.add('d-none');
    document.getElementById('stOverview').classList.add('d-none');
    toast('环境检测失败: ' + (r.msg || ''), false);
    return;
  }
  stEnv = r;
  stNginxBadge();
  stSwitch(stSub);
}

/* Nginx 状态徽标：点击可安装/切换版本 */
function stNginxBadge() {
  stQuickBtns();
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
  badge.title = ng.installed ? '点击管理 Nginx' : '点击安装 Nginx';
  badge.onclick = () => ng.installed ? stNgOpen() : stVerOpen('nginx');
}

/* 状态栏快捷按钮：未安装全禁用；运行中可停止/重启，已停止仅可启动 */
function stQuickBtns() {
  const ng = stEnv && stEnv.envs.nginx;
  const ins = !!(ng && ng.installed), run = ins && !!stEnv.nginx_running;
  document.getElementById('stQStop').disabled = !run;
  document.getElementById('stQStart').disabled = !ins || run;
  document.getElementById('stQRestart').disabled = !run;
}
async function stQuick(action) {
  if (!stEnv || !stEnv.envs.nginx.installed) return;
  if (stVerBusy) { toast('已有安装 / 卸载任务正在进行，请等待完成', false); return; }
  if (action === 'stop' && !confirm('停止 Nginx？该服务器所有站点将无法访问。')) return;
  if (action === 'restart' && !confirm('重启 Nginx？连接将短暂中断。')) return;
  const label = {start: '启动', stop: '停止', restart: '重启'}[action];
  ['stQStop', 'stQStart', 'stQRestart'].forEach(id => document.getElementById(id).disabled = true);
  toast(`正在${label} Nginx...`);
  const r = await apiPost('sites/nginx', {action});
  toast(r.ok ? `Nginx ${label}完成` : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { stNgSyncRunning(r.running); if (stNgData) stNgRender(); }
  stQuickBtns();
}

function stMissingEnvs() {
  if (!stEnv || stSub === 'overview') return [];
  return ST_TYPE_ENVS[stSub].filter(n => !stEnv.envs[n].installed);
}

function stSwitch(sub) {
  if (!ST_SUBS.includes(sub)) sub = 'overview';
  stSub = sub;
  // 子页同步到 URL 哈希（replace 避免产生大量历史记录）
  if (document.getElementById('pane-site').classList.contains('active'))
    history.replaceState({tab: 'site'}, '', '#site/' + sub);
  document.querySelectorAll('#stSubNav [data-stsub]').forEach(b => b.classList.toggle('active', b.dataset.stsub === sub));
  const miss = document.getElementById('stMissing'), wrap = document.getElementById('stWrap'),
    ov = document.getElementById('stOverview');
  if (!stEnv) { miss.classList.add('d-none'); wrap.classList.add('d-none'); ov.classList.add('d-none'); return; }
  if (sub === 'overview') {
    miss.classList.add('d-none'); wrap.classList.add('d-none');
    ov.classList.remove('d-none');
    renderOvEnvs();
    return stLoadOverview();
  }
  ov.classList.add('d-none');
  const missing = stMissingEnvs();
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
  return loadSites();
}

/* --- 面板级 Loading：安装/卸载等长耗时任务只遮罩网站管理面板 ---
   遮罩位于 #pane-site 内部，切走时随面板一起隐藏、切回自动恢复显示；
   任务在后台继续执行，完成后调用 stLoadingHide 关闭，左侧菜单全程可用 */
let stLoadingTimer = null;
function stLoadingShow(msg, sub) {
  document.getElementById('stLoadingMsg').textContent = msg || '正在处理...';
  document.getElementById('stLoadingSub').textContent = sub || '期间可切换左侧菜单使用其他功能，请勿关闭或刷新页面';
  const start = Date.now();
  const tick = () => {
    document.getElementById('stLoadingTime').textContent =
      '已耗时 ' + Math.floor((Date.now() - start) / 1000) + ' 秒';
  };
  tick();
  clearInterval(stLoadingTimer);
  stLoadingTimer = setInterval(tick, 1000);
  document.getElementById('stLoading').classList.remove('d-none');
}
function stLoadingHide() {
  clearInterval(stLoadingTimer);
  stLoadingTimer = null;
  document.getElementById('stLoading').classList.add('d-none');
}
/* 长任务开始前关闭网站管理弹窗，避免模态 backdrop 挡住左侧菜单 */
function stTaskCloseModals() {
  ['stVerModal', 'stNgModal'].forEach(id => {
    if (document.getElementById(id).classList.contains('show')) stModal(id).hide();
  });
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
  document.getElementById('stVerUninstallRow').classList.add('d-none');
  document.getElementById('stVerUninstallHint').classList.add('d-none');
  const btn = document.getElementById('stVerSubmit');
  btn.disabled = true;
  btn.textContent = info.installed ? '切换 / 安装' : '安装';
  stModal('stVerModal').show();
  const r = await stGet(`env/versions?env=${env}`);
  if (stVerEnv !== env) return;  // 弹窗已切到其它环境
  // 卸载入口：仅发行版包 / WebSSH 安装形态可卸载；Python 为运行环境禁止卸载；nginx 走管理弹窗
  if (info.installed && env === 'python') {
    const h = document.getElementById('stVerUninstallHint');
    h.textContent = 'Python 为 WebSSH 自身运行环境，不支持卸载';
    h.classList.remove('d-none');
  } else if (info.installed && env !== 'nginx' && r.ok) {
    if (r.uninstallable) {
      document.getElementById('stVerUninstallBtn').textContent = `卸载 ${info.label}`;
      document.getElementById('stVerUninstallRow').classList.remove('d-none');
    } else {
      const h = document.getElementById('stVerUninstallHint');
      h.textContent = '仅支持卸载发行版包 / WebSSH 安装的版本，当前为自定义安装，请手动卸载';
      h.classList.remove('d-none');
    }
  }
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
  if (!stVerEnv) return;
  if (stVerBusy) { toast('已有安装 / 切换任务正在进行，请等待完成', false); return; }
  const env = stVerEnv, info = stEnv.envs[env];
  const version = document.getElementById('stVerSelect').value;
  const act = info.installed ? '切换' : '安装';
  const tip = version
    ? `${act} ${info.label} ${version}？指定版本从官方源下载${['nginx', 'php', 'python'].includes(env) ? '并源码编译，可能需要 10 分钟以上' : '，可能需要几分钟'}，期间可切换左侧菜单使用其他功能。`
    : `在服务器上自动安装 ${info.label}？将使用系统包管理器安装，可能需要几分钟。`;
  if (!confirm(tip)) return;
  stVerBusy = true;
  stTaskCloseModals();
  toast(`正在${act} ${info.label}${version ? ' ' + version : ''}，请稍候...`);
  stLoadingShow(`正在${act} ${info.label}${version ? ' ' + version : ''}`,
    (version && ['nginx', 'php', 'python'].includes(env)
      ? '官方源源码编译安装，可能需要 10 分钟以上'
      : '可能需要几分钟') + '，期间可切换左侧菜单使用其他功能');
  let r;
  try { r = await apiPost('sites/env/install', {env, version}); }
  catch (e) { r = {ok: false, msg: e.message}; }
  stLoadingHide();
  stVerBusy = false;
  toast(r.ok ? (r.msg + (r.version ? '：' + r.version : '')) : (act + '失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    stEnv = {...stEnv, envs: r.envs, nginx_running: r.nginx_running};
    stNginxBadge();
    stSwitch(stSub);
  }
}

/* 卸载环境（php/java/node/go/dotnet）：后端仅限发行版包 / WebSSH 安装形态，
   Python 为 WebSSH 自身运行环境禁止卸载 */
async function stVerUninstall() {
  if (stVerBusy) { toast('已有安装 / 卸载任务正在进行，请等待完成', false); return; }
  const env = stVerEnv, info = stEnv.envs[env];
  if (!confirm(`卸载 ${info.label}？依赖该环境的站点 / 项目将无法运行。`)) return;
  stVerBusy = true;
  stTaskCloseModals();
  stLoadingShow(`正在卸载 ${info.label}`, '停止相关服务并移除安装文件，期间可切换左侧菜单使用其他功能');
  let r;
  try { r = await apiPost('sites/env/uninstall', {env}); }
  catch (e) { r = {ok: false, msg: e.message}; }
  stLoadingHide();
  stVerBusy = false;
  toast(r.ok ? (r.msg || `${info.label} 已卸载`) : ('卸载失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    stEnv = {...stEnv, envs: r.envs, nginx_running: r.nginx_running};
    stNginxBadge();
    stSwitch(stSub);
  }
}

/* --- 总览：环境状态 + 站点统计 + 全部站点 --- */
let stAllSites = [];
const ST_OV_ENVS = ['nginx', 'php', 'java', 'node', 'go', 'python', 'dotnet'];
function renderOvEnvs() {
  if (!stEnv) return;
  document.getElementById('stOvEnvs').innerHTML = ST_OV_ENVS.map(n => {
    const e = stEnv.envs[n];
    const ver = e.installed ? (e.version || '已安装').replace(/^nginx version:\s*/i, '') : '未安装';
    const norun = n === 'nginx' && e.installed && !stEnv.nginx_running ? '（未运行）' : '';
    const color = e.installed && !norun ? 'success' : 'warning';
    const click = n === 'nginx' && e.installed ? 'stNgOpen()' : `stVerOpen('${n}')`;
    return `<button type="button" class="btn btn-sm btn-soft-${color} waves-effect" title="${n === 'nginx' && e.installed ? '点击管理 Nginx' : '点击安装 / 切换 ' + esc(e.label) + ' 版本'}" onclick="${click}">${esc(e.label)} · ${esc(ver)}${norun}</button>`;
  }).join('');
}

async function stLoadOverview() {
  document.querySelector('#tblOvSites thead').innerHTML =
    '<tr><th style="width:90px">类型</th><th>网站名 / 域名</th><th style="width:90px">状态</th><th style="width:70px">端口</th><th>根目录 / 代理目标</th><th>备注</th><th style="width:250px">操作</th></tr>';
  document.querySelector('#tblOvSites tbody').innerHTML = WS_SKELETON(7);
  const data = await fetch(`/api/servers/${SID}/sites`).then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  if (!data.ok) {
    document.querySelector('#tblOvSites tbody').innerHTML =
      `<tr><td colspan="7" class="text-center text-danger py-4">${esc(data.msg || '加载失败')}</td></tr>`;
    return;
  }
  stAllSites = data.sites || [];
  stRenderOverview();
}

function stRenderOverview() {
  const cnt = st => stAllSites.filter(x => x.status === st).length;
  document.getElementById('stOvTotal').textContent = stAllSites.length;
  document.getElementById('stOvRunning').textContent = cnt('running');
  document.getElementById('stOvStopped').textContent = cnt('stopped');
  document.getElementById('stOvMissing').textContent = cnt('missing');
  document.getElementById('stOvCount').textContent = stAllSites.length + ' 个';
  const q = (document.getElementById('stOvSearch').value || '').trim().toLowerCase();
  const list = stAllSites.filter(s => !q || (s.name || '').toLowerCase().includes(q) ||
    (s.domains || '').toLowerCase().includes(q) || (s.remark || '').toLowerCase().includes(q));
  document.querySelector('#tblOvSites tbody').innerHTML = list.map(s => {
    const run = s.status === 'running';
    const domains = (s.domains || '').split('\n').filter(Boolean);
    const dmHtml = domains.map(d => `<div class="ws-mono font-size-11 text-muted">${esc(d)}</div>`).join('');
    const ops = `<div class="d-flex gap-1 flex-wrap">
      ${run ? stBtn('danger', '停止', `stAction(${s.id}, 'stop')`, '停止站点') +
              stBtn('warning', '重启', `stAction(${s.id}, 'restart')`)
            : stBtn('success', '启动', `stAction(${s.id}, 'start')`, '启动站点')}
      ${stBtn('info', '编辑', `stGotoEdit(${s.id})`, '跳转对应类型编辑')}
      ${stBtn('secondary', '日志', `stLogs(${s.id})`, '查看站点日志')}
      ${stBtn('danger', '删除', `stDel(${s.id})`, '删除站点（保留项目文件）')}
    </div>`;
    return `<tr>
      <td><span class="badge badge-soft-primary">${esc(ST_LABELS[s.type] || s.type)}</span></td>
      <td><b>${esc(s.name)}</b>${dmHtml}</td>
      <td>${stStateBadge(s)}</td>
      <td class="ws-mono font-size-12">${s.port || '-'}</td>
      <td class="ws-mono font-size-12 text-truncate" style="max-width:240px" title="${esc(s.root || s.target)}">${esc(s.root || s.target || '-')}</td>
      <td class="font-size-12 text-muted">${esc(s.remark || '-')}</td>
      <td>${ops}</td></tr>`;
  }).join('') || '<tr><td colspan="7" class="text-center text-muted py-4">暂无站点，请切换到对应项目类型添加</td></tr>';
}

/* 总览跳转子页编辑：先切换类型加载列表，再打开编辑弹窗 */
async function stGotoEdit(id) {
  const s = stAllSites.find(x => x.id === id);
  if (!s) return;
  await stSwitch(s.type);
  stOpenEdit(id);
}

/* --- Nginx 管理（服务/配置/版本/性能/日志） --- */
let stNgData = null;
const ST_NG_PERF = [
  ['worker_processes', 'text', '处理进程数，auto 表示自动，数字表示进程数'],
  ['worker_connections', 'number', '最大并发链接数'],
  ['keepalive_timeout', 'number', '连接超时时间（秒）'],
  ['gzip', 'select', '是否开启压缩传输'],
  ['gzip_min_length', 'number', 'KB，最小压缩文件'],
  ['gzip_comp_level', 'number', '压缩率 1-9'],
  ['client_max_body_size', 'number', 'MB，最大上传文件'],
  ['server_names_hash_bucket_size', 'number', '服务器名字的 hash 表大小'],
  ['client_header_buffer_size', 'number', 'KB，客户端请求头 buffer 大小'],
  ['client_body_buffer_size', 'number', 'KB，请求主体缓冲区'],
];

async function stNgOpen() {
  stModal('stNgModal').show();
  stNgTab('service');
  await stNgLoad();
}

async function stNgLoad() {
  document.getElementById('stNgState').textContent = '加载中';
  document.getElementById('stNgSvcBtns').innerHTML = '';
  const r = await stGet('nginx');
  if (!r.ok) { toast('Nginx 信息加载失败: ' + (r.msg || ''), false); return; }
  stNgData = r;
  stNgRender();
}

function stNgRender() {
  const d = stNgData;
  document.getElementById('stNgVer').textContent = (d.version || '').replace(/^nginx version:\s*/i, '');
  const badge = document.getElementById('stNgState');
  if (!d.installed) { badge.textContent = '未安装'; badge.className = 'badge badge-soft-warning'; }
  else {
    badge.textContent = d.running ? '运行中' : '已停止';
    badge.className = 'badge badge-soft-' + (d.running ? 'success' : 'secondary');
  }
  document.getElementById('stNgSvcBtns').innerHTML = !d.installed
    ? `<button type="button" class="btn btn-sm btn-primary waves-effect waves-light" onclick="stVerOpen('nginx')"><i class="mdi mdi-download me-1"></i>安装 Nginx</button>
       <button type="button" class="btn btn-sm btn-soft-info waves-effect" onclick="stNgTakeJump()">接管已有 Nginx</button>`
    : (d.running
      ? stBtn('danger', '停止', `stNgSvc('stop')`, '停止 Nginx') +
        stBtn('warning', '重启', `stNgSvc('restart')`, '重启 Nginx') +
        stBtn('primary', '重载配置', `stNgSvc('reload')`, 'nginx -t 校验后重载')
      : stBtn('success', '启动', `stNgSvc('start')`, '启动 Nginx'));
  const g = document.getElementById('stNgGuardian');
  g.checked = !!d.guardian;
  g.disabled = !d.installed;
  document.getElementById('stNgUninstallRow').classList.toggle('d-none', !d.installed);
  const un = !!d.uninstallable;
  document.getElementById('stNgUninstallBtn').classList.toggle('d-none', !un);
  document.getElementById('stNgUninstallPurgeWrap').classList.toggle('d-none', !un);
  document.getElementById('stNgUninstallHint').classList.toggle('d-none', un);
  document.getElementById('stNgConfPath').textContent = d.conf_path || '';
  document.getElementById('stNgConf').value = d.conf || '';
  stNgTakeRender();
  stNgPerfRender();
}

function stNgTab(tab) {
  document.querySelectorAll('#stNgNav [data-ngtab]').forEach(b => b.classList.toggle('active', b.dataset.ngtab === tab));
  ['service', 'conf', 'version', 'perf', 'logs'].forEach(t =>
    document.getElementById('stNgTab-' + t).classList.toggle('d-none', t !== tab));
  if (!stNgData) return;
  if (tab === 'version') stNgVerLoad();
  if (tab === 'logs') stNgLogs();
}

/* 服务操作后同步总览/徽标的运行状态 */
function stNgSyncRunning(running) {
  if (stNgData) stNgData.running = running;
  if (stEnv) {
    stEnv.nginx_running = running;
    stNginxBadge();
    if (stSub === 'overview') renderOvEnvs();
  }
}

async function stNgSvc(action) {
  if (action === 'stop' && !confirm('停止 Nginx？该服务器所有站点将无法访问。')) return;
  if (action === 'restart' && !confirm('重启 Nginx？连接将短暂中断。')) return;
  toast(`正在执行 ${action}...`);
  const r = await apiPost('sites/nginx', {action});
  toast(r.ok ? '操作完成' : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { stNgSyncRunning(r.running); stNgRender(); }
}

async function stNgUninstall() {
  if (stVerBusy) { toast('已有安装 / 卸载任务正在进行，请等待完成', false); return; }
  if (!stNgData || !stNgData.uninstallable) {
    toast('仅支持卸载发行版包 / WebSSH 源码安装的 Nginx', false);
    return;
  }
  const purge = document.getElementById('stNgUninstallPurge').checked;
  const msg = purge
    ? '卸载 Nginx 并删除 /etc/nginx（含全部站点配置与备份）、/var/log/nginx？不可恢复！'
    : '卸载 Nginx？该服务器所有站点将无法访问（默认保留配置文件）。';
  if (!confirm(msg)) return;
  stVerBusy = true;
  stTaskCloseModals();
  stLoadingShow('正在卸载 Nginx', '停止服务并移除安装文件，期间可切换左侧菜单使用其他功能');
  let r;
  try { r = await apiPost('sites/nginx/uninstall', {purge}); }
  catch (e) { r = {ok: false, msg: e.message}; }
  stLoadingHide();
  stVerBusy = false;
  toast(r.ok ? (r.msg || 'Nginx 已卸载') : ('卸载失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    document.getElementById('stNgUninstallPurge').checked = false;
    await stNgLoad();
    loadStEnv();
  }
}

async function stNgGuardianSet(on) {
  const r = await apiPost('sites/nginx', {action: on ? 'guardian_on' : 'guardian_off'});
  toast(r.ok ? (on ? '进程守护已开启' : '进程守护已关闭') : ('设置失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    stNgData.guardian = on;
    if (on) stNgSyncRunning(true);
    stNgRender();
  } else document.getElementById('stNgGuardian').checked = !on;
}

/* --- 配置接管：手工路径 / 扫描候选，路径持久化后免再次查找 --- */
function stNgTakeRender() {
  const d = stNgData || {};
  const taken = !!d.taken_over;
  document.getElementById('stNgTakeBadge').classList.toggle('d-none', !taken);
  document.getElementById('stNgReleaseBtn').classList.toggle('d-none', !taken);
  if (taken) document.getElementById('stNgTakePath').value = d.conf_path || '';
}

/* 未安装时从服务页跳转：切到配置文件页并自动扫描 */
function stNgTakeJump() {
  stNgTab('conf');
  document.getElementById('stNgTakePath').focus();
  stNgScan();
}

async function stNgScan() {
  const btn = document.getElementById('stNgScanBtn');
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>扫描中...';
  const box = document.getElementById('stNgScanList');
  box.innerHTML = '<div class="text-muted font-size-12">正在扫描服务器上的 Nginx 配置...</div>';
  const r = await stGet('nginx/scan');
  btn.disabled = false; btn.innerHTML = old;
  if (!r.ok) {
    box.innerHTML = `<div class="text-danger font-size-12">${esc(r.msg || '扫描失败')}</div>`;
    return;
  }
  const binHint = r.bin ? `<div class="font-size-11 text-muted mb-1">检测到可执行文件：<span class="ws-mono">${esc(r.bin)}</span></div>` : '';
  box.innerHTML = binHint + ((r.candidates || []).map(c =>
    `<div class="d-flex align-items-center gap-2 border rounded px-2 py-1 mb-1 flex-wrap">
      <span class="ws-mono font-size-12">${esc(c.path)}</span>
      ${c.active ? '<span class="badge badge-soft-success">生效中</span>' : ''}
      ${c.managed ? '<span class="badge badge-soft-primary">当前接管</span>' : ''}
      <span class="font-size-11 text-muted">${fmtSize(c.size)}</span>
      ${c.managed ? '' : `<button type="button" class="btn btn-sm btn-soft-primary waves-effect ms-auto py-0" onclick="stNgTakeover('${esc(c.path)}')">接管</button>`}
    </div>`).join('') ||
    '<div class="text-muted font-size-12">未扫描到 nginx.conf，可手工填写完整路径后接管</div>');
}

/* --- 接管文件选择：浏览远端目录选取主配置，叠开在 Nginx 管理弹窗之上 --- */
const stNgPickEl = document.getElementById('stNgPickModal');
stNgPickEl.addEventListener('show.bs.modal', () => {
  stNgPickEl.style.zIndex = document.querySelector('.modal.show') ? '1065' : '';
});
stNgPickEl.addEventListener('shown.bs.modal', () => {
  if (!stNgPickEl.style.zIndex) return;
  const bds = document.querySelectorAll('.modal-backdrop.show');
  if (bds.length) bds[bds.length - 1].style.zIndex = '1060';
});
stNgPickEl.addEventListener('hidden.bs.modal', () => {
  stNgPickEl.style.zIndex = '';
  // 顶层弹窗关闭后底层弹窗仍在：恢复 body 滚动锁定
  if (document.querySelector('.modal.show')) {
    document.body.classList.add('modal-open');
    document.body.style.overflow = 'hidden';
  }
});
let stNgPickCur = '/', stNgPickSelPath = '', stNgPickMode = 'file';
const ST_NG_PICK_QUICK = ['/etc/nginx', '/usr/local/nginx/conf', '/usr/local/openresty/nginx/conf',
  '/www/server/nginx/conf', '/opt/nginx/conf'];
const ST_ROOT_PICK_QUICK = ['/www/wwwroot', '/www', '/opt', '/home', '/srv'];

function stNgPickOpen() {
  stNgPickMode = 'file';
  document.getElementById('stNgPickTitle').textContent = '选择 Nginx 配置文件';
  document.getElementById('stNgPickHint').textContent = '单击目录进入，单击文件选中，双击文件直接确认';
  document.getElementById('stNgPickOk').textContent = '选择此文件';
  const cur = document.getElementById('stNgTakePath').value.trim();
  stNgPickSelPath = '';
  document.getElementById('stNgPickSel').textContent = '';
  document.getElementById('stNgPickOk').disabled = true;
  document.getElementById('stNgPickQuick').innerHTML = ST_NG_PICK_QUICK.map(p =>
    `<button type="button" class="btn btn-sm btn-light waves-effect py-0 font-size-12 ws-mono" onclick="stNgPickLoad('${p}')">${p}</button>`).join('');
  stModal('stNgPickModal').show();
  // 默认从已填路径的所在目录开始，未填则从 /etc/nginx 开始
  stNgPickLoad(cur ? (cur.replace(/\/[^/]*$/, '') || '/') : '/etc/nginx');
}

/* 项目路径/根目录选择：复用同一浏览器，目录模式确认选中当前所在目录 */
async function stRootPickOpen() {
  stNgPickMode = 'dir';
  stNgPickSelPath = '';
  document.getElementById('stNgPickTitle').textContent =
    stIsNginx(stSub) ? '选择根目录' : '选择项目目录';
  document.getElementById('stNgPickHint').textContent = '单击目录进入，确定将选中当前所在目录';
  const okBtn = document.getElementById('stNgPickOk');
  okBtn.textContent = '选择此目录';
  okBtn.disabled = true;
  document.getElementById('stNgPickSel').textContent = '';
  document.getElementById('stNgPickQuick').innerHTML = ST_ROOT_PICK_QUICK.map(p =>
    `<button type="button" class="btn btn-sm btn-light waves-effect py-0 font-size-12 ws-mono" onclick="stNgPickLoad('${p}')">${p}</button>`).join('');
  stModal('stNgPickModal').show();
  // 从已填路径开始，未填则从根目录开始；目录不存在时回退到根目录
  const cur = document.getElementById('stFRoot').value.trim();
  const ok = await stNgPickLoad(cur || '/');
  if (!ok) stNgPickLoad('/');
}

async function stNgPickLoad(path) {
  const tbody = document.getElementById('stNgPickList');
  tbody.innerHTML = '<tr><td colspan="4" class="text-center text-muted py-4">加载中...</td></tr>';
  const r = await apiGet('files', {path: path || '/'});
  if (!r.ok) {
    tbody.innerHTML = `<tr><td colspan="4" class="text-center text-danger py-4">${esc(r.msg || '目录读取失败')}</td></tr>`;
    return false;
  }
  stNgPickCur = r.path;
  document.getElementById('stNgPickPath').value = r.path;
  // 目录模式：当前所在目录即候选，随导航实时更新
  if (stNgPickMode === 'dir') {
    document.getElementById('stNgPickSel').textContent = r.path;
    document.getElementById('stNgPickOk').disabled = false;
  }
  const entries = (r.entries || []).slice().sort((a, b) => (b.is_dir - a.is_dir) || a.name.localeCompare(b.name));
  // 行样式与文件管理一致：名称/大小/修改时间/权限，目录单击进入、文件单击选中双击确认
  tbody.innerHTML = entries.map(e => {
    const [ic, cls] = fileIcon(e);
    const nameCls = e.is_dir ? 'ws-fname text-primary fw-medium' : 'ws-fname';
    const act = e.is_dir
      ? `onclick="stNgPickLoad('${esc(e.path)}')"`
      : (stNgPickMode === 'dir' ? ''
        : `data-path="${esc(e.path)}" onclick="stNgPickSel(this)" ondblclick="stNgPickSel(this);stNgPickConfirm()"`);
    return `<tr${e.is_dir || stNgPickMode === 'file' ? ' role="button"' : ''} ${act}>
      <td><span class="${nameCls}"><i class="mdi ${ic} ${cls} me-2"></i>${esc(e.name)}</span></td>
      <td class="text-muted">${e.is_dir ? '-' : fmtSize(e.size)}</td>
      <td class="text-muted font-size-13">${e.mtime || ''}</td>
      <td class="ws-mono text-muted font-size-12">${e.permissions || ''}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="text-center text-muted py-4">空目录</td></tr>';
  return true;
}

function stNgPickSel(tr) {
  stNgPickSelPath = tr.dataset.path;
  document.querySelectorAll('#stNgPickList tr').forEach(x => x.classList.remove('table-active'));
  tr.classList.add('table-active');
  document.getElementById('stNgPickSel').textContent = stNgPickSelPath;
  document.getElementById('stNgPickOk').disabled = false;
}

function stNgPickUp() {
  const p = stNgPickCur.replace(/\/+$/, '');
  stNgPickLoad(p.slice(0, p.lastIndexOf('/')) || '/');
}

function stNgPickConfirm() {
  if (stNgPickMode === 'dir') {
    document.getElementById('stFRoot').value = stNgPickCur;
    stModal('stNgPickModal').hide();
    return;
  }
  if (!stNgPickSelPath) return;
  document.getElementById('stNgTakePath').value = stNgPickSelPath;
  stModal('stNgPickModal').hide();
}

async function stNgTakeover(path) {
  const p = (path || document.getElementById('stNgTakePath').value).trim();
  if (!p) { toast('请填写 Nginx 配置文件完整路径', false); return; }
  if (!confirm(`接管 Nginx 配置 ${p}？接管后配置编辑 / 性能调整 / 错误日志均针对该文件，路径将保存以便下次直接使用。`)) return;
  const btn = document.getElementById('stNgTakeBtn');
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>接管中...';
  const r = await apiPost('sites/nginx/takeover', {path: p});
  btn.disabled = false; btn.innerHTML = old;
  toast(r.ok ? (r.msg || '已接管') : ('接管失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    document.getElementById('stNgTakePath').value = p;
    await stNgLoad();   // 重读接管后的配置内容 / 性能参数
    loadStEnv();        // 环境徽标可能由未安装变为已安装
    stNgScan();         // 刷新候选列表的接管标记
  }
}

async function stNgRelease() {
  if (!confirm('取消接管？将恢复默认 /etc/nginx/nginx.conf 管理，已保存的配置路径将被删除。')) return;
  const r = await apiPost('sites/nginx/release', {});
  toast(r.ok ? (r.msg || '已取消接管') : ('操作失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    document.getElementById('stNgTakePath').value = '';
    document.getElementById('stNgScanList').innerHTML = '';
    await stNgLoad();
    loadStEnv();
  }
}

async function stNgConfSave() {
  const btn = document.getElementById('stNgConfSave');
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>保存中...';
  const content = document.getElementById('stNgConf').value;
  const r = await apiPost('sites/nginx/conf', {content});
  btn.disabled = false; btn.innerHTML = old;
  toast(r.ok ? (r.msg || '已保存') : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok) stNgData.conf = content;
}

async function stNgBackups() {
  const box = document.getElementById('stNgBackupList');
  box.innerHTML = '<div class="text-muted font-size-12">历史文件加载中...</div>';
  const r = await stGet('nginx/backups');
  if (!r.ok) { box.innerHTML = `<div class="text-danger font-size-12">${esc(r.msg || '加载失败')}</div>`; return; }
  box.innerHTML = (r.backups || []).map(n =>
    `<div class="d-flex align-items-center gap-2 border rounded px-2 py-1 mb-1">
      <span class="ws-mono font-size-12">${esc(n)}</span>
      <button type="button" class="btn btn-sm btn-soft-info waves-effect ms-auto py-0" onclick="stNgRestore('${esc(n)}')">还原</button>
    </div>`).join('') ||
    '<div class="text-muted font-size-12">暂无历史备份（保存配置时自动备份）</div>';
}

async function stNgRestore(name) {
  if (!confirm(`还原配置备份 ${name}？当前配置会先自动备份。`)) return;
  const r = await apiPost('sites/nginx/restore', {name});
  toast(r.ok ? (r.msg || '已还原') : ('还原失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    stNgData.conf = r.conf;
    document.getElementById('stNgConf').value = r.conf;
    stNgBackups();
  }
}

async function stNgVerLoad() {
  const sel = document.getElementById('stNgVerSel');
  sel.innerHTML = '<option>版本列表加载中...</option>';
  const r = await stGet('env/versions?env=nginx');
  if (!r.ok) {
    sel.innerHTML = '<option value="">版本列表获取失败</option>';
    toast('版本列表获取失败: ' + (r.msg || ''), false);
    return;
  }
  const opt = v => `<option value="${esc(v)}"${v === r.current ? ' disabled' : ''}>${esc(v)}${v === r.current ? '（当前）' : ''}</option>`;
  const groups = [];
  if ((r.installed || []).length) groups.push(`<optgroup label="已安装版本">${r.installed.map(opt).join('')}</optgroup>`);
  if ((r.stable || []).length) groups.push(`<optgroup label="稳定版本">${r.stable.map(opt).join('')}</optgroup>`);
  if ((r.dev || []).length) groups.push(`<optgroup label="开发版本">${r.dev.map(opt).join('')}</optgroup>`);
  sel.innerHTML = groups.join('');
  if ((r.stable || []).length) sel.value = r.stable[0];
}

async function stNgVerSwitch() {
  if (stVerBusy) { toast('已有安装 / 切换任务正在进行，请等待完成', false); return; }
  const version = document.getElementById('stNgVerSel').value;
  if (!version) { toast('请选择要切换的版本', false); return; }
  if (!confirm(`切换 Nginx 到 ${version}？源码编译可能需要 10 分钟以上，期间可切换左侧菜单使用其他功能。`)) return;
  stVerBusy = true;
  stTaskCloseModals();
  stLoadingShow(`正在切换 Nginx 到 ${version}`, '官方源源码编译安装，可能需要 10 分钟以上，期间可切换左侧菜单使用其他功能');
  let r;
  try { r = await apiPost('sites/env/install', {env: 'nginx', version}); }
  catch (e) { r = {ok: false, msg: e.message}; }
  stLoadingHide();
  stVerBusy = false;
  toast(r.ok ? (r.msg + (r.version ? '：' + r.version : '')) : ('切换失败: ' + (r.msg || '')), r.ok);
  if (r.ok) {
    stEnv = {...stEnv, envs: r.envs, nginx_running: r.nginx_running};
    stNginxBadge();
    if (stSub === 'overview') renderOvEnvs();
    const info = await stGet('nginx');
    if (info.ok) { stNgData = info; stNgRender(); stNgVerLoad(); }
  }
}

function stNgPerfRender() {
  const p = (stNgData && stNgData.perf) || {};
  document.getElementById('stNgPerfForm').innerHTML = ST_NG_PERF.map(([name, type, hint]) => {
    const val = p[name] !== undefined ? p[name] : '';
    const input = type === 'select'
      ? `<select class="form-select form-select-sm" id="stNgP-${name}" style="width:110px"><option value="on"${val === 'on' ? ' selected' : ''}>开启</option><option value="off"${val !== 'on' ? ' selected' : ''}>关闭</option></select>`
      : `<input type="${type}" class="form-control form-control-sm ws-mono" id="stNgP-${name}" style="width:110px" value="${esc(String(val))}">`;
    return `<div class="d-flex align-items-center gap-2 mb-2 flex-wrap">
      <label class="form-label mb-0 ws-mono font-size-12 text-end" style="width:230px" for="stNgP-${name}">${name}</label>
      ${input}<span class="font-size-12 text-muted">${hint}</span></div>`;
  }).join('');
}

async function stNgPerfSave() {
  const body = {};
  ST_NG_PERF.forEach(([name, type]) => {
    const el = document.getElementById('stNgP-' + name);
    body[name] = type === 'number' ? (parseInt(el.value) || 0) : el.value.trim();
  });
  const btn = document.getElementById('stNgPerfSave');
  const old = btn.innerHTML;
  btn.disabled = true;
  btn.innerHTML = '<i class="mdi mdi-loading mdi-spin me-1"></i>保存中...';
  const r = await apiPost('sites/nginx/perf', body);
  btn.disabled = false; btn.innerHTML = old;
  toast(r.ok ? (r.msg || '已保存') : ('保存失败: ' + (r.msg || '')), r.ok);
  if (r.ok) { stNgData.perf = r.perf; stNgPerfRender(); }
}

async function stNgLogs() {
  const view = document.getElementById('stNgLogView');
  view.textContent = '加载中...';
  const r = await stGet('nginx/logs?lines=300');
  document.getElementById('stNgLogPath').textContent = r.ok ? (r.path || '') : '';
  view.textContent = r.ok ? (r.content || '（暂无日志）') : ('读取失败: ' + (r.msg || ''));
  view.scrollTop = view.scrollHeight;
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
        <td>${stStateBadge(s)}</td>
        <td class="ws-mono font-size-12 text-truncate" style="max-width:260px" title="${esc(s.root || s.target)}">${esc(s.root || s.target || '-')}</td>
        <td class="ws-mono font-size-12">${s.port || '-'}</td>
        <td class="font-size-12 text-muted">${esc(s.remark || '-')}</td>
        <td>${ops}</td></tr>`;
    }
    return `<tr>
      <td><b>${esc(s.name)}</b>${dmHtml}</td>
      <td>${stStateBadge(s)}</td>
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
  // 启动命令示例与提示随项目类型切换
  const eg = ST_CMD_EG[t];
  document.getElementById('stFCmd').placeholder = eg ? eg[0] : '';
  const cmdHint = document.getElementById('stCmdHint');
  cmdHint.textContent = eg ? eg[1] : '';
  cmdHint.classList.toggle('d-none', !eg);
  // 填值
  document.getElementById('stFName').value = s ? s.name : '';
  document.getElementById('stFRemark').value = s ? s.remark : '';
  document.getElementById('stFDomains').value = s ? s.domains : '';
  document.getElementById('stFRoot').value = s ? s.root : (isNg && t !== 'proxy' ? '/' : '');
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
  const s = stSites.find(x => x.id === id) || stAllSites.find(x => x.id === id);
  if (action === 'stop' && !confirm(`停止站点「${s ? s.name : id}」？停止后将无法访问。`)) return;
  toast(`正在执行 ${action}...`);
  const r = await apiPost(`sites/${id}/action`, {action});
  toast(r.ok ? (r.msg || '操作完成') : ('操作失败: ' + (r.msg || '')), r.ok);
  stSub === 'overview' ? stLoadOverview() : loadSites();
}

async function stDel(id) {
  const s = stSites.find(x => x.id === id) || stAllSites.find(x => x.id === id);
  if (!confirm(`删除站点「${s ? s.name : id}」？将移除远端 Nginx 配置 / systemd 单元，项目文件保留。`)) return;
  const r = await fetch(`/api/servers/${SID}/sites/${id}`, {method: 'DELETE'})
    .then(x => x.json()).catch(e => ({ok: false, msg: e.message}));
  toast(r.ok ? (r.msg || '已删除') : ('删除失败: ' + (r.msg || '')), r.ok);
  stSub === 'overview' ? stLoadOverview() : loadSites();
}

/* --- 日志 / 配置 --- */
function stLogs(id) {
  const s = stSites.find(x => x.id === id) || stAllSites.find(x => x.id === id);
  stLogId = id;
  document.getElementById('stLogTitle').textContent = `站点日志 · ${s ? s.name : id}`;
  document.getElementById('stLogKind').classList.toggle('d-none', !stIsNginx(s ? s.type : stSub));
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