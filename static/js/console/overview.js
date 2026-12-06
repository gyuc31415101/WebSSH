/* ==========================================================================
   WebSSH 控制台 · 设备总览（环形指标 / 图表 / TOP5 / SSH 登录动态）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

/* ---------------- 设备总览 ---------------- */
let ovTimer = null, ovPrevNets = null, ovPrevT = 0, ovHist = [], OV = null;
let ovErrShown = false;
let ovChartMode = 'net';
let ovRangeMode = 'live', OV_HIST = [], lastHistFetch = 0;
function startOverview() {
  if (!OV && !ovErrShown) ovShowLoading();
  loadOverview(); ovTimer = setInterval(loadOverview, 5000);
}
function stopOverview() { if (ovTimer) { clearInterval(ovTimer); ovTimer = null; } }

/* --- 首次进入骨架屏：stats 首次采样返回前占位，避免页面空白 --- */
let ovLoading = false, ovSshLoading = false;
function ovShowLoading() {
  ovLoading = ovSshLoading = true;
  const skel = w => `<span class="ws-skel" style="width:${w}"></span>`;
  document.getElementById('ovRings').innerHTML = Array.from({length: 6}, () => `
    <div class="card"><div class="card-body ws-ring">
      <div class="flex-grow-1 overflow-hidden">
        <div class="ws-k">${skel('56px')}</div>
        <div class="ws-v">${skel('72px')}</div>
        <div class="ws-sub">${skel('90%')}</div>
      </div>
      <div class="ws-rg"><span class="ws-skel" style="width:74px;height:74px;border-radius:50%"></span></div>
    </div></div>`).join('');
  document.getElementById('ovChips').innerHTML = Array.from({length: 4}, () =>
    `<div class="col-6 col-xl-3"><div class="border rounded px-2 py-1">${skel('100%')}</div></div>`).join('');
  ovChartPlaceholder('数据加载中…');
  document.getElementById('ovSshList').innerHTML = Array.from({length: 8}, () =>
    `<div class="ws-ssh-row">${skel('96px')}${skel('40px')}<span class="ws-skel flex-grow-1"></span></div>`).join('');
  ['ovCores', 'ovDisks', 'ovSysinfo'].forEach(id => {
    document.getElementById(id).innerHTML = Array.from({length: 5}, () =>
      `<div class="mb-2">${skel('100%')}</div>`).join('');
  });
  document.querySelector('#ovTopCpu tbody').innerHTML = WS_SKELETON(6, 5);
  document.querySelector('#ovTopMem tbody').innerHTML = WS_SKELETON(6, 5);
}
// 图表区占位文字（加载中 / 失败），尺寸处理与 drawOvChart 一致
function ovChartPlaceholder(text) {
  const cv = document.getElementById('ovChart');
  if (!cv || !cv.clientWidth) return;
  const dpr = window.devicePixelRatio || 1;
  const w = cv.clientWidth, h = Math.max(110, cv.clientHeight || 150);
  cv.width = w * dpr; cv.height = h * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.fillStyle = themeColor('--bs-secondary-color', '#74788D');
  ctx.font = '13px sans-serif'; ctx.textAlign = 'center';
  ctx.fillText(text, w / 2, h / 2);
  ctx.textAlign = 'start';
}
// 首次采样失败时清除骨架屏，避免占位符永久闪烁
function ovClearLoading() {
  if (!ovLoading) return;
  ovLoading = false;
  if (ovSshLoading) {
    ovSshLoading = false;
    document.getElementById('ovSshList').innerHTML = '<div class="text-muted p-3 font-size-13">暂无数据</div>';
  }
  document.getElementById('ovChips').innerHTML = '';
  ['ovCores', 'ovDisks', 'ovSysinfo'].forEach(id => {
    document.getElementById(id).innerHTML = '<div class="text-muted font-size-13">暂无数据</div>';
  });
  const emptyRow = '<tr><td colspan="6" class="text-center text-muted py-3">暂无数据</td></tr>';
  document.querySelector('#ovTopCpu tbody').innerHTML = emptyRow;
  document.querySelector('#ovTopMem tbody').innerHTML = emptyRow;
  ovChartPlaceholder('暂无数据');
}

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
// 读取 Minia 主题变量，保证图表在深色模式下同样清晰
function themeColor(varName, fallback) {
  const v = getComputedStyle(document.body).getPropertyValue(varName).trim();
  return v || fallback;
}
// 一键明暗切换：立即按新主题变量重绘环形轨道与图表（平时由 5 秒轮询自动刷新）
window.addEventListener('ws:themechange', () => { if (OV) renderOverview(); });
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
  if (!document.getElementById('pane-overview').classList.contains('active')) return;
  if (!r.ok) { renderOvError(r.msg || '状态采集失败'); return; }
  ovErrShown = false;
  ovLoading = false;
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
// 采集失败时给出可见提示（域名无法解析 / SSH 断连等），避免页面静默空白
function renderOvError(msg) {
  if (ovErrShown) return;
  ovErrShown = true;
  ovClearLoading();
  document.getElementById('ovRings').innerHTML = `<div class="card" style="grid-column:1/-1"><div class="card-body">
    <div class="d-flex align-items-center gap-3 flex-wrap">
      <i class="mdi mdi-lan-disconnect text-danger font-size-24"></i>
      <div class="flex-grow-1">
        <div class="font-size-15">设备总览数据获取失败</div>
        <div class="text-muted font-size-13">${esc(msg)}</div>
      </div>
      <button class="btn btn-sm btn-soft-primary waves-effect flex-shrink-0" onclick="ovRetry()"><i class="mdi mdi-refresh me-1"></i>重试</button>
    </div></div></div>`;
}
function ovRetry() { ovErrShown = false; ovShowLoading(); loadOverview(); }
function ovRingSvg(pct, color) {
  const c = 2 * Math.PI * 35;
  const v = Math.max(0, Math.min(100, pct || 0));
  const col = color || '#2AB57D';
  const track = themeColor('--bs-border-color', '#eceef2');
  return `<svg width="74" height="74" viewBox="0 0 86 86">
    <circle cx="43" cy="43" r="35" fill="none" stroke="${track}" stroke-width="7"/>
    <circle cx="43" cy="43" r="35" fill="none" stroke="${col}" stroke-width="7" stroke-linecap="round"
      stroke-dasharray="${(c * v / 100).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 43 43)"/></svg>
    <span class="pct" style="color:${col}">${Math.round(v)}<i>%</i></span>`;
}
// 使用率统一语义色：<60 绿 / 60-80 黄 / >80 红（环形、进度条、分区百分比共用）
const ovCol = p => p < 60 ? '#2AB57D' : p <= 80 ? '#F1B44C' : '#FD625E';
function renderOverview() {
  const s = OV;
  const mem = s.mem || {percent: 0, used: 0, total: 0};
  const swap = s.swap || {percent: 0, used: 0, total: 0};
  const root = (s.disks || []).find(d => d.mount === '/') || (s.disks || [])[0] || {percent: 0, used: 0, total: 0};
  const ld = s.load || ['-', '-', '-'];
  const load1 = parseFloat(ld[0]) || 0;
  const loadPct = s.cpu_count ? Math.min(100, load1 * 100 / s.cpu_count) : 0;
  const loadTxt = loadPct < 50 ? '运行流畅' : loadPct < 80 ? '负载偏高' : '负载过高';
  // 统一卡片结构：图标+标签 / 主值 / 副标题 / 右侧固定尺寸环形，保证六卡对齐
  const hostSub = [s.hostname, s.os].filter(Boolean).join(' · ');
  const upCard = `<div class="card"><div class="card-body ws-ring">
    <div class="flex-grow-1 overflow-hidden">
      <div class="ws-k"><i class="mdi mdi-clock-outline"></i>运行时间</div>
      <div class="ws-v" title="${esc(s.uptime || '')}">${esc(s.uptime || '-')}</div>
      <div class="ws-sub" title="${esc(hostSub)}">${esc(hostSub) || '&nbsp;'}</div>
    </div><div class="ws-hosticon"><i class="mdi mdi-server-network"></i></div></div></div>`;
  document.getElementById('ovRings').innerHTML = upCard + [
    ['负载', 'mdi-speedometer', loadTxt, loadPct, `1m ${ld[0]} · 5m ${ld[1]} · 15m ${ld[2]}`],
    ['CPU', 'mdi-chip', `${s.cpu_count || 0} 核心`, s.cpu_percent, s.model || ''],
    ['内存', 'mdi-memory', `${fmtSize(mem.used)} / ${fmtSize(mem.total)}`, mem.percent,
      mem.avail != null ? `可用 ${fmtSize(mem.avail)}` : ''],
    ['Swap', 'mdi-swap-horizontal', swap.total ? `${fmtSize(swap.used)} / ${fmtSize(swap.total)}` : '未启用',
      swap.percent || 0, swap.total ? '交换分区' : '未配置交换分区'],
    ['磁盘', 'mdi-harddisk', `${fmtSize(root.used)} / ${fmtSize(root.total)}`, root.percent, `挂载 ${root.mount || '/'}`],
  ].map(([k, icon, v, p, sub]) => `<div class="card"><div class="card-body ws-ring">
    <div class="flex-grow-1 overflow-hidden">
      <div class="ws-k"><i class="mdi ${icon}"></i>${k}</div>
      <div class="ws-v" title="${esc(String(v))}">${esc(String(v))}</div>
      <div class="ws-sub" title="${esc(sub)}">${esc(sub) || '&nbsp;'}</div>
    </div><div class="ws-rg">${ovRingSvg(p, ovCol(p))}</div></div></div>`).join('');
  const sel = document.getElementById('ovIfSel');
  const cur = sel.value || 'all';
  sel.innerHTML = '<option value="all">全部</option>' + (s.nets || []).filter(n => n.iface !== 'lo')
    .map(n => `<option value="${esc(n.iface)}">${esc(n.iface)}</option>`).join('');
  sel.value = cur;
  // 百分比单元格：数值 + 迷你占比条（CPU% 可超 100，条宽截断到 100）
  const pctCell = v => `<div class="d-flex align-items-center gap-2">
    <span class="ws-mono font-size-12 flex-shrink-0">${esc(v)}</span>
    <div class="progress ws-progress ws-cellbar flex-grow-1">
      <div class="progress-bar" style="width:${Math.min(100, parseFloat(v) || 0)}%;background:${ovCol(parseFloat(v) || 0)}"></div>
    </div></div>`;
  const procRows = rows => (rows || []).map(p => `<tr>
    <td class="ws-mono">${esc(p.pid)}</td><td>${pctCell(p.cpu)}</td><td>${pctCell(p.mem)}</td><td>${esc(p.user)}</td>
    <td class="ws-cmd text-muted" title="${esc(p.cmd)}">${esc(p.cmd)}</td>
    <td><button class="btn btn-sm btn-soft-danger waves-effect" onclick="killProc(${parseInt(p.pid, 10)}, '${esc(p.cmd)}')">结束</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="text-center text-muted py-3">暂无数据</td></tr>';
  document.querySelector('#ovTopCpu tbody').innerHTML = procRows(s.top_cpu);
  document.querySelector('#ovTopMem tbody').innerHTML = procRows(s.top_mem);
  document.getElementById('ovLoadNow').innerHTML =
    `<span class="text-success">1m ${ld[0]}</span> · <span style="color:#F79F3F">5m ${ld[1]}</span> · <span class="text-primary">15m ${ld[2]}</span>`;
  renderOvInfo();
  renderChips(); drawOvChart();
}
/* --- 核心负载 / 磁盘分区 / 系统信息：复用同一次 stats 采样，无额外请求 --- */
function renderOvInfo() {
  const s = OV;
  const cores = s.percpu || [];
  document.getElementById('ovCoreInfo').textContent = cores.length ? `${cores.length} 核心` : '';
  document.getElementById('ovCores').innerHTML = cores.map((p, i) => `<div class="ws-core">
    <span class="ws-core-k">CPU${i}</span>
    <div class="progress ws-progress flex-grow-1"><div class="progress-bar" style="width:${Math.min(100, p)}%;background:${ovCol(p)}"></div></div>
    <span class="ws-core-v ws-mono">${p}%</span></div>`).join('')
    || '<div class="text-muted font-size-13">暂无核心采样数据</div>';
  const disks = s.disks || [];
  document.getElementById('ovDiskInfo').textContent = disks.length ? `${disks.length} 个分区` : '';
  document.getElementById('ovDisks').innerHTML = disks.map(d => `<div class="ws-disk">
    <div class="d-flex align-items-center gap-2 font-size-12">
      <span class="ws-mono text-truncate" title="${esc(d.dev || '')} ${esc(d.mount)}">${esc(d.mount)}</span>
      ${d.fstype ? `<span class="badge badge-soft-secondary flex-shrink-0">${esc(d.fstype)}</span>` : ''}
      <span class="ms-auto text-muted flex-shrink-0">${fmtSize(d.used)} / ${fmtSize(d.total)}</span>
      <b class="ws-mono flex-shrink-0" style="color:${ovCol(d.percent)}">${d.percent}%</b>
    </div>
    <div class="progress ws-progress mt-1"><div class="progress-bar" style="width:${d.percent}%;background:${ovCol(d.percent)}"></div></div>
  </div>`).join('') || '<div class="text-muted font-size-13">暂无分区数据</div>';
  const sock = s.sock || {};
  const tiles = [
    ['进程数', s.processes != null ? s.processes : '-'],
    ['TCP 连接', sock.tcp != null ? sock.tcp : '-'],
    ['UDP 套接字', sock.udp != null ? sock.udp : '-'],
    ['登录用户', s.users != null ? s.users : '-'],
  ];
  const infoRows = [['操作系统', s.os], ['内核版本', s.kernel], ['CPU 型号', s.model], ['主机名', s.hostname]];
  document.getElementById('ovSysinfo').innerHTML = `
    <div class="ws-tiles">${tiles.map(([k, v]) => `<div class="ws-tile"><b class="ws-mono">${v}</b><span>${k}</span></div>`).join('')}</div>
    <div class="ws-infolist">${infoRows.map(([k, v]) => `<div class="ws-info-row">
      <span>${k}</span><b class="text-truncate" title="${esc(v || '')}">${esc(v || '-')}</b></div>`).join('')}</div>`;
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
  if (!document.getElementById('pane-overview').classList.contains('active')) return;
  if (!r.ok) {
    if (ovSshLoading) {
      ovSshLoading = false;
      document.getElementById('ovSshList').innerHTML = '<div class="text-muted p-3 font-size-13">SSH 日志获取失败</div>';
    }
    return;
  }
  ovSshLoading = false;
  const L = r.log;
  const banned = new Set((br.bans || []).map(b => b.ip));
  const events = L.events.filter(e => !banned.has(e.ip));
  const st = L.stats;
  document.getElementById('ovSshStat').innerHTML =
    `<span class="text-success">成功 ${st.ok}</span>&nbsp; <span class="text-danger">失败 ${st.fail}</span>`;
  OV_SSH = events.slice().reverse();  // 时间倒序：最新在上
  renderOvSshPage();
}
// 登录日志分页：页大小随卡片可视高度自适应，列表不再出现滚动条
const ovSshPg = {page: 1, size: 15};
let OV_SSH = [];
const OV_SSH_META = {ok: ['成功', 'success'], fail: ['失败', 'danger'], invalid: ['非法', 'warning']};
function renderOvSshPage() {
  renderPaged(ovSshPg, OV_SSH, '#ovSshList', '#ovSshList', e => {
    const [label, cls] = OV_SSH_META[e.type] || ['未知', 'secondary'];
    const banBtn = e.type === 'ok' ? '' :
      `<button class="btn btn-sm btn-soft-danger waves-effect flex-shrink-0 py-0 ms-auto" title="永久屏蔽该 IP" onclick="banIp('${esc(e.ip)}', 'perm')"><i class="mdi mdi-shield-lock-outline"></i></button>`;
    return `<div class="ws-ssh-row"><span class="t">${esc(e.time)}</span>
      <span class="badge badge-soft-${cls} flex-shrink-0">${label}</span>
      <span class="who" title="${esc(e.user)}@${esc(e.ip)}"><b>${esc(e.user)}</b> @ ${esc(e.ip)}</span>${banBtn}</div>`;
  }, '<div class="text-muted p-3 font-size-13">无 SSH 认证记录</div>',
    {info: 'ovSshInfo', pg: 'ovSshPage', prev: 'ovSshPrev', next: 'ovSshNext'}, 31);
}
function ovSshGo(d) { ovSshPg.page += d; renderOvSshPage(); }

// 主题（明/暗、侧边栏配色）切换后重绘图表，保证配色跟随 Minia 主题
new MutationObserver(() => { if (OV) drawOvChart(); })
  .observe(document.body, {attributes: true, attributeFilter: ['data-bs-theme']});

// 窗口尺寸变化时重绘总览图表并重算登录日志分页
window.addEventListener('resize', () => { if (OV) drawOvChart(); renderOvSshPage(); });
