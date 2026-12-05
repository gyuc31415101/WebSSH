/* ==========================================================================
   WebSSH 控制台 · 设备总览（环形指标 / 图表 / TOP5 / SSH 登录动态）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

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
