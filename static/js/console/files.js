/* ==========================================================================
   WebSSH 控制台 · 文件管理（列表 / 批量 / 压缩 / 权限 / 预览 / 上传）
   依赖 base.html 的 esc()/toast() 与模板注入的 WS_SID/WS_ADDR；
   共享工具见 core.js，须最先加载。
   ========================================================================== */
'use strict';

/* ---------------- 文件管理 ---------------- */
let filesLoaded = false;
/* --- 文件类型图标 / 多选 / 视图 --- */
const FILE_TYPE_MAP = [
  [/\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i, 'mdi-file-image-outline', 'text-success'],
  [/\.(mp4|mkv|avi|mov|wmv|flv|webm)$/i, 'mdi-file-video-outline', 'text-danger'],
  [/\.(mp3|wav|flac|ogg|m4a|aac)$/i, 'mdi-file-music-outline', 'text-warning'],
  [/\.(zip|tar|gz|tgz|bz2|xz|7z|rar)$/i, 'mdi-folder-zip-outline', 'text-warning'],
  [/\.(sh|bash|zsh|py|js|ts|jsx|tsx|c|h|cpp|go|rs|java|php|rb|pl|lua|sql|html|css|scss|vue)$/i, 'mdi-file-code-outline', 'text-primary'],
  [/\.(json|ya?ml|toml|ini|conf|cfg|env|xml|properties)$/i, 'mdi-file-cog-outline', 'text-info'],
  [/\.(md|txt|docx?|pdf|xlsx?|pptx?|csv|log)$/i, 'mdi-file-document-outline', 'text-secondary'],
  [/\.(deb|rpm|apk|appimage|bin|exe|iso|img)$/i, 'mdi-package-variant', 'text-danger'],
];
const IMG_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i;
const ARC_RE = /(\.tar\.(gz|bz2|xz)|\.tgz|\.tar|\.zip)$/i;
function fileIcon(e) {
  if (e.is_dir) return ['mdi-folder-outline', 'text-primary'];
  const hit = FILE_TYPE_MAP.find(([re]) => re.test(e.name));
  return hit ? [hit[1], hit[2]] : ['mdi-file-document-outline', 'text-muted'];
}
let ENTRIES = [];
let selectedFiles = new Set();
let fileView = localStorage.getItem('ws_file_view') || 'list';

async function loadFiles() {
  const path = document.getElementById('curPath').value.trim() || '/';
  filesLoaded = true;
  document.getElementById('fileTbody').innerHTML = WS_SKELETON(6);
  const data = await apiGet('files', {path});
  if (!data.ok) {
    document.getElementById('fileTbody').innerHTML =
      '<tr><td colspan="6" class="text-center text-danger py-4">加载失败，请检查路径或权限</td></tr>';
    return;
  }
  renderEntries(data);
}
function entryOpen(e) {
  if (e.is_dir) return `cd('${esc(e.path)}')`;
  if (IMG_RE.test(e.name)) return `previewImage('${esc(e.path)}', '${esc(e.name)}')`;
  return `viewFile('${esc(e.path)}', '${esc(e.name)}')`;
}
function renderEntries(data) {
  document.getElementById('curPath').value = data.path;
  ENTRIES = data.entries || [];
  selectedFiles.clear();
  const tbody = document.getElementById('fileTbody');
  if (!ENTRIES.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">空目录</td></tr>';
  } else {
    tbody.innerHTML = ENTRIES.map(e => {
      const [ic, cls] = fileIcon(e);
      const nameCls = e.is_dir ? 'ws-fname text-primary fw-medium' : 'ws-fname';
      return `<tr>
        <td><input type="checkbox" class="form-check-input file-check" data-path="${esc(e.path)}" onchange="toggleFile(this.dataset.path, this.checked)"></td>
        <td><span class="${nameCls}" onclick="${entryOpen(e)}"><i class="mdi ${ic} ${cls} me-2"></i>${esc(e.name)}</span></td>
        <td class="text-muted">${e.is_dir ? '-' : fmtSize(e.size)}</td>
        <td class="text-muted font-size-13">${e.mtime}</td>
        <td class="ws-mono text-muted font-size-12">${e.permissions}</td>
        <td><div class="ws-ops">
          ${e.is_dir ? '' : `<button class="btn btn-sm btn-light waves-effect" title="下载" onclick="dl('${esc(e.path)}')"><i class="mdi mdi-download"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="编辑" onclick="viewFile('${esc(e.path)}', '${esc(e.name)}', true)"><i class="mdi mdi-pencil-outline"></i></button>`}
          ${ARC_RE.test(e.name) ? `<button class="btn btn-sm btn-light waves-effect" title="解压" onclick="extractOne('${esc(e.path)}')"><i class="mdi mdi-folder-open-outline"></i></button>` : ''}
          <button class="btn btn-sm btn-light waves-effect" title="压缩" onclick="openCompress(['${esc(e.path)}'])"><i class="mdi mdi-folder-zip-outline"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="权限/属主" onclick="openPerm('${esc(e.path)}', '${esc(e.permissions)}')"><i class="mdi mdi-key-outline"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="复制" onclick="copyDlg('${esc(e.path)}', '${esc(e.name)}', ${e.is_dir})"><i class="mdi mdi-content-copy"></i></button>
          <button class="btn btn-sm btn-light waves-effect" title="重命名" onclick="renameDlg('${esc(e.path)}', '${esc(e.name)}')"><i class="mdi mdi-swap-horizontal"></i></button>
          <button class="btn btn-sm btn-soft-danger waves-effect" title="删除" onclick="delPath('${esc(e.path)}', ${e.is_dir})"><i class="mdi mdi-delete-outline"></i></button>
        </div></td>
      </tr>`;
    }).join('');
  }
  renderFileGrid();
  syncChecks();
}
function renderFileGrid() {
  const el = document.getElementById('fileGridView');
  el.innerHTML = ENTRIES.map(e => {
    const [ic, cls] = fileIcon(e);
    return `<div class="ws-fcell border rounded p-2 text-center position-relative">
      <input type="checkbox" class="form-check-input file-check ws-fcell-check" data-path="${esc(e.path)}" onchange="toggleFile(this.dataset.path, this.checked)">
      <div role="button" onclick="${entryOpen(e)}">
        <i class="mdi ${ic} ${cls} font-size-32 d-block"></i>
        <div class="font-size-12 text-truncate mt-1" title="${esc(e.name)}">${esc(e.name)}</div>
        <div class="font-size-11 text-muted">${e.is_dir ? '目录' : fmtSize(e.size)}</div>
      </div></div>`;
  }).join('') || '<div class="text-muted text-center py-4 w-100">空目录</div>';
}
function setFileView(v) {
  fileView = v;
  localStorage.setItem('ws_file_view', v);
  document.getElementById('fileListView').classList.toggle('d-none', v !== 'list');
  document.getElementById('fileGridView').classList.toggle('d-none', v !== 'grid');
  [['viewListBtn', 'list'], ['viewGridBtn', 'grid']].forEach(([id, k]) => {
    const b = document.getElementById(id);
    b.classList.toggle('btn-primary', v === k);
    b.classList.toggle('btn-light', v !== k);
  });
}
function syncChecks() {
  document.querySelectorAll('.file-check').forEach(c => { c.checked = selectedFiles.has(c.dataset.path); });
  const all = document.getElementById('fileCheckAll');
  if (all) all.checked = ENTRIES.length > 0 && selectedFiles.size === ENTRIES.length;
  document.getElementById('bulkBar').classList.toggle('d-none', !selectedFiles.size);
  document.getElementById('bulkCount').textContent = selectedFiles.size;
}
function toggleFile(path, on) { on ? selectedFiles.add(path) : selectedFiles.delete(path); syncChecks(); }
function toggleAllFiles(on) { selectedFiles = on ? new Set(ENTRIES.map(e => e.path)) : new Set(); syncChecks(); }
function clearSelection() { selectedFiles.clear(); syncChecks(); }
function selEntries() { return ENTRIES.filter(e => selectedFiles.has(e.path)); }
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

/* --- 多选批量操作 --- */
async function bulkDelete() {
  const items = selEntries();
  if (!items.length) return;
  if (!confirm(`确定删除选中的 ${items.length} 项？此操作不可恢复。`)) return;
  let ok = 0, fail = 0;
  for (const e of items) {
    const r = await apiPost('delete', {path: e.path, is_dir: e.is_dir});
    r.ok ? ok++ : fail++;
  }
  toast(`删除完成：成功 ${ok}，失败 ${fail}`, !fail);
  loadFiles();
}
async function bulkDownload() {
  const items = selEntries();
  if (!items.length) return;
  toast('正在服务端打包...');
  const r = await apiPost('compress', {paths: items.map(e => e.path), name: 'webssh_dl_' + Date.now(), fmt: 'tar'});
  if (!r.ok) { toast(r.msg || '打包失败', false); return; }
  dl(r.dest);
  toast('已开始下载，服务端临时包将在 1 分钟后自动清理');
  setTimeout(() => apiPost('delete', {path: r.dest, is_dir: false}), 60000);
  loadFiles();
}
async function bulkCopyMove(isMove) {
  const items = selEntries();
  if (!items.length) return;
  const dir = prompt(isMove ? '移动选中项到目录：' : '复制选中项到目录：', document.getElementById('curPath').value);
  if (!dir) return;
  const target = dir.trim().replace(/\/+$/, '') || '/';
  let ok = 0, fail = 0;
  for (const e of items) {
    const to = target + '/' + e.name;
    const r = isMove ? await apiPost('rename', {from: e.path, to})
                     : await apiPost('copy', {from: e.path, to, is_dir: e.is_dir});
    r.ok ? ok++ : fail++;
  }
  toast(`${isMove ? '移动' : '复制'}完成：成功 ${ok}，失败 ${fail}`, !fail);
  loadFiles();
}
function bulkCopy() { bulkCopyMove(false); }
function bulkMove() { bulkCopyMove(true); }
function bulkCompress() {
  const items = selEntries();
  if (items.length) openCompress(items.map(e => e.path));
}

/* --- 压缩 / 解压 --- */
let compressPaths = [], cmModal = null;
function compressDlg() {
  cmModal = cmModal || new bootstrap.Modal(document.getElementById('compressModal'));
  return cmModal;
}
function openCompress(paths) {
  compressPaths = paths;
  document.getElementById('cmName').value = 'archive_' + new Date().toISOString().slice(0, 10).replace(/-/g, '');
  document.getElementById('cmInfo').textContent = `共 ${paths.length} 项，打包到所在目录`;
  compressDlg().show();
}
async function saveCompress() {
  const name = document.getElementById('cmName').value.trim();
  if (!name) { toast('请填写包名', false); return; }
  compressDlg().hide();
  toast('正在压缩，请稍候...');
  const r = await apiPost('compress', {paths: compressPaths, name, fmt: document.getElementById('cmFmt').value});
  toast(r.ok ? (r.msg || '压缩完成') : ('压缩失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadFiles();
}
async function extractOne(path) {
  toast('正在解压...');
  const r = await apiPost('extract', {path});
  toast(r.ok ? (r.msg || '解压完成') : ('解压失败: ' + (r.msg || '')), r.ok);
  if (r.ok) loadFiles();
}

/* --- 权限 / 属主 --- */
let permPath = null, pmModal = null;
function permDlg() {
  pmModal = pmModal || new bootstrap.Modal(document.getElementById('permModal'));
  return pmModal;
}
function permToOctal(p) {
  const s = String(p || '').slice(-9);
  if (s.length !== 9) return '';
  let out = '';
  for (let i = 0; i < 9; i += 3)
    out += (s[i] === 'r' ? 4 : 0) + (s[i + 1] === 'w' ? 2 : 0) + (/[xst]/i.test(s[i + 2]) ? 1 : 0);
  return out;
}
function openPerm(path, perms) {
  permPath = path;
  document.getElementById('pmPath').textContent = path;
  document.getElementById('pmCur').textContent = '当前：' + (perms || '-');
  document.getElementById('pmMode').value = permToOctal(perms);
  document.getElementById('pmUser').value = '';
  document.getElementById('pmGroup').value = '';
  permDlg().show();
}
async function savePerm() {
  const mode = document.getElementById('pmMode').value.trim();
  const user = document.getElementById('pmUser').value.trim();
  const group = document.getElementById('pmGroup').value.trim();
  if (!mode && !user) { toast('请填写权限或属主', false); return; }
  let ok = true, msg = [];
  if (mode) {
    const r = await apiPost('chmod', {path: permPath, mode});
    if (!r.ok) { ok = false; msg.push(r.msg || 'chmod 失败'); }
  }
  if (user) {
    const r = await apiPost('chown', {path: permPath, user, group});
    if (!r.ok) { ok = false; msg.push(r.msg || 'chown 失败'); }
  }
  toast(ok ? '已保存' : msg.join('；'), ok);
  if (ok) { permDlg().hide(); loadFiles(); }
}

/* --- 图片预览 --- */
let ipModal = null;
function previewImage(path, name) {
  document.getElementById('ipName').textContent = name;
  document.getElementById('ipImg').src = `/api/servers/${SID}/preview?path=${encodeURIComponent(path)}`;
  document.getElementById('ipDownload').onclick = () => dl(path);
  ipModal = ipModal || new bootstrap.Modal(document.getElementById('imgPreviewModal'));
  ipModal.show();
}

/* --- 文件搜索（find 深度 3） --- */
let srModal = null;
function searchDlg() {
  srModal = srModal || new bootstrap.Modal(document.getElementById('searchResultsModal'));
  return srModal;
}
async function searchFiles() {
  const q = document.getElementById('fileSearch').value.trim();
  if (!q) { toast('请输入搜索关键字', false); return; }
  const path = document.getElementById('curPath').value.trim() || '/';
  toast('搜索中（含子目录，深度 3，最多 200 条）...');
  const r = await apiGet('search', {path, q});
  if (!r.ok) return;
  document.getElementById('srTitle').textContent = `“${q}” 的搜索结果（${r.results.length} 条）`;
  document.getElementById('srList').innerHTML = r.results.map(x => {
    const isFile = /\.[a-z0-9]{1,8}$/i.test(x.name);
    const act = isFile ? `srOpenFile('${esc(x.path)}', '${esc(x.name)}')` : `srCd('${esc(x.path)}')`;
    return `<a href="javascript:void(0);" class="d-flex align-items-center gap-2 py-1 px-2 border-bottom font-size-13 text-body"
        onclick="${act}"><i class="mdi ${isFile ? 'mdi-file-document-outline text-muted' : 'mdi-folder-outline text-primary'}"></i>
      <span class="ws-mono text-break">${esc(x.path)}</span></a>`;
  }).join('') || '<div class="text-muted text-center py-3">无匹配结果</div>';
  searchDlg().show();
}
function srCd(path) { searchDlg().hide(); cd(path); }
function srOpenFile(path, name) {
  searchDlg().hide();
  if (IMG_RE.test(name)) previewImage(path, name); else viewFile(path, name);
}
setFileView(fileView);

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
  const list = document.getElementById('upList');
  const okNames = [];
  bar.classList.remove('d-none');
  list.classList.remove('d-none');
  list.innerHTML = files.map((f, i) => `
    <div class="d-flex align-items-center gap-2 font-size-12 py-1" id="up-row-${i}">
      <span class="text-truncate" style="max-width:220px" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="text-muted flex-shrink-0">${fmtSize(f.size)}</span>
      <div class="progress ws-progress flex-grow-1"><div class="progress-bar" role="progressbar" style="width:0"></div></div>
      <span class="ws-mono text-muted flex-shrink-0" style="width:44px" id="up-pct-${i}">0%</span>
      <span class="ws-mono text-muted flex-shrink-0" style="width:86px" id="up-spd-${i}"></span>
      <span class="flex-shrink-0" style="width:64px" id="up-st-${i}"><span class="text-muted">等待</span></span>
    </div>`).join('');
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const rowFill = document.querySelector(`#up-row-${i} .progress-bar`);
    const pctEl = document.getElementById('up-pct-' + i);
    const spdEl = document.getElementById('up-spd-' + i);
    const stEl = document.getElementById('up-st-' + i);
    stEl.innerHTML = '<span class="text-primary">上传中</span>';
    info.textContent = `上传中 (${i + 1}/${files.length}) ${f.name} (${fmtSize(f.size)})`;
    await new Promise(resolve => {
      const fd = new FormData();
      fd.append('file', f);
      fd.append('path', remoteDir);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/servers/${SID}/upload`);
      xhr.timeout = 600000;
      let lastLoaded = 0, lastT = Date.now();
      xhr.upload.onprogress = e => {
        if (e.lengthComputable) {
          const pct = Math.round(e.loaded * 100 / e.total);
          fill.style.width = pct + '%';
          rowFill.style.width = pct + '%';
          pctEl.textContent = pct + '%';
          const now = Date.now(), dt = (now - lastT) / 1000;
          if (dt >= 0.5) {
            spdEl.textContent = rateStr((e.loaded - lastLoaded) / dt);
            lastLoaded = e.loaded; lastT = now;
          }
          info.textContent = `上传中 (${i + 1}/${files.length}) ${f.name} ${pct}%`;
        }
      };
      const done = (ok, msg) => {
        rowFill.style.width = '100%';
        rowFill.classList.add(ok ? 'bg-success' : 'bg-danger');
        pctEl.textContent = '100%';
        spdEl.textContent = '';
        stEl.innerHTML = ok ? '<span class="text-success">✓ 完成</span>'
                            : `<span class="text-danger" title="${esc(msg || '')}">✕ 失败</span>`;
        resolve();
      };
      xhr.onload = () => {
        let d = {}; try { d = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status !== 200 || !d.ok) {
          const detail = d.msg || xhr.responseText.slice(0, 120) || xhr.statusText;
          toast(`❌ ${f.name}: [HTTP ${xhr.status}] ${detail}`, false);
          done(false, detail);
        } else if (typeof d.size === 'number' && d.size !== f.size) {
          toast(`❌ ${f.name}: 远端大小 ${d.size} 与本地 ${f.size} 不一致`, false);
          done(false, '大小不一致');
        } else {
          okNames.push(f.name);
          done(true);
        }
      };
      xhr.onerror = () => { toast(`${f.name} 上传失败：网络中断或服务不可达`, false); done(false, '网络中断'); };
      xhr.ontimeout = () => { toast(`${f.name} 上传超时`, false); done(false, '超时'); };
      xhr.send(fd);
    });
  }
  info.textContent = `上传完成：成功 ${okNames.length}/${files.length}，刷新列表核对...`;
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
