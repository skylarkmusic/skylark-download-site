/**
 * Skylark · 站点交互
 * 状态机: idle → searching | parsing → results | media → downloading
 * 网页提供安装入口，扩展提供搜索、解析和下载。
 */
import { PLATFORMS, detectPlatform, resolveInput, searchPlatform } from './engine/registry.js?v=1798162871';
import { expandHlsPlan } from './engine/soundcloud.js?v=1798162871';
import { IS_EXT, UPDATE_URL } from './config.js?v=1798162871';
import { watchForUpdate } from './updates.js?v=1798162871';
import { t, getLang, setLang, listLangs, applyI18n } from './i18n.js?v=1798162871';
import { mountPlayer } from './player.js?v=1798162871';
import { directPlaybackInfo } from './engine/playback.js?v=1798162871';
import { downloadMedia, downloadMediaToBlob, downloadHls, sanitizeFilename } from './engine/download.js?v=1798162871';
import { muxVideoAudio, pickAudioForVideo, combinedExtFor, remuxToMp4 } from './engine/mux.js?v=1798162871';

const PLATFORM_ICONS = {
  youtube: '<path d="M21.6 7.2a3 3 0 0 0-2.1-2.1C17.6 4.6 12 4.6 12 4.6s-5.6 0-7.5.5a3 3 0 0 0-2.1 2.1A31 31 0 0 0 2 12a31 31 0 0 0 .4 4.8 3 3 0 0 0 2.1 2.1c1.9.5 7.5.5 7.5.5s5.6 0 7.5-.5a3 3 0 0 0 2.1-2.1A31 31 0 0 0 22 12a31 31 0 0 0-.4-4.8ZM10 15.3V8.7l5.7 3.3Z"/>',
  soundcloud: '<path d="M19.5 10.5c-.5 0-.9.1-1.3.3a5.4 5.4 0 0 0-6.2-5v12h7.5a3.65 3.65 0 0 0 0-7.3ZM9.4 7.7h1v10.1h-1Zm-2.6 2.1h1v8h-1Zm-2.6.9h1v7.1h-1ZM1.6 12h1v4.4h-1Z"/>',
  dailymotion: '<path d="M17.4 3 13.8 4v5.2a5.2 5.2 0 0 0-8.5 4 5.3 5.3 0 0 0 8.5 4.2V19h3.6Zm-6 8a2.4 2.4 0 1 1 0 4.8 2.4 2.4 0 0 1 0-4.8Z"/>',
  x: '<path d="M18.9 2H22l-6.9 7.9L23.2 22h-6.4l-5-7.1L5.6 22H2.4l7.9-9L2.4 2h6.5l4.5 6.4Zm-1.1 18h1.7L8 3.9H6.2Z"/>',
  tiktok: '<path d="M16 2c.3 2.6 1.7 4.2 4.1 4.4v3.2a7.6 7.6 0 0 1-4.1-1.3v6.6a6.4 6.4 0 1 1-6.4-6.4h1v3.3h-1a3.1 3.1 0 1 0 3.1 3.1V2Z"/>',
  instagram: '<rect x="3" y="3" width="18" height="18" rx="5" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="12" cy="12" r="4" fill="none" stroke="currentColor" stroke-width="1.8"/><circle cx="17.5" cy="6.9" r="1.1"/>',
  generic: '<path d="M12 4v11m-4-4 4 4 4-4M5 16v4h14v-4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>',
};

function platformName(platform) {
  const entry = PLATFORMS.find((p) => p.id === platform);
  return entry?.nameKey ? t(entry.nameKey) : entry?.name || platform;
}

// 图片加载失败统一兜底（CSP 合规：无内联 onerror）
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.fb && img.dataset.fb !== 'hide' && img.src !== img.dataset.fb) {
    img.src = img.dataset.fb;
  } else if (img.dataset.fb === 'hide' || !img.dataset.fb) {
    img.style.visibility = 'hidden';
  }
}, true);

const $ = (id) => document.getElementById(id);
const el = {
  q: $('q'), go: $('go'), chips: $('chips'), banner: $('banner'),
  resultsSection: $('resultsSection'), resultCount: $('resultCount'), grid: $('grid'),
  searchView: $('searchView'), searchViewBtn: $('searchViewBtn'), recordsView: $('recordsView'), recordsViewBtn: $('recordsViewBtn'),
  mediaCard: $('mediaCard'), mediaScroll: $('mediaScroll'), detailHead: $('detailHead'), closeDetail: $('closeDetail'),
  downloadsTab: $('downloadsTab'), recentTab: $('recentTab'), downloadsPanel: $('downloadsPanel'), recentPanel: $('recentPanel'),
  tasks: $('tasks'), clearDownloads: $('clearDownloads'), noDownloads: $('noDownloads'), activityCount: $('activityCount'),
  recentItems: $('recentItems'), clearRecent: $('clearRecent'), noRecent: $('noRecent'),
  homeActionsTitle: $('homeActionsTitle'), homeLinks: $('homeLinks'),
  toast: $('toast'),
};

/* ---------- 工具 ---------- */
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtBytes(n) {
  if (!n) return '';
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}
function fmtBps(n) {
  if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MB/s`;
  return `${Math.round(n / 1024)} KB/s`;
}
function fmtDuration(sec) {
  if (!sec) return '';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

let toastTimer;
function toast(msg, isErr = false) {
  el.toast.textContent = msg;
  el.toast.classList.toggle('toast-err', isErr);
  el.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.add('hidden'), 3200);
}

function showBanner(msg) {
  el.banner.textContent = msg;
  el.banner.classList.remove('hidden');
  el.banner.scrollIntoView({ block: 'nearest' });
}
function hideBanner() { el.banner.classList.add('hidden'); }

/* ---------- 可用平台与搜索范围 ---------- */
function renderChips() {
  const list = IS_EXT ? el.chips : $('landingChips');
  list.innerHTML = PLATFORMS.filter((p) => p.id !== 'facebook' && !(IS_EXT && p.search)).map((p) => `
    <li class="chip" data-pid="${p.id}">
      <svg viewBox="0 0 24 24" aria-hidden="true">${PLATFORM_ICONS[p.id]}</svg>
      <span>${esc(platformName(p.id))}</span>
    </li>`).join('');
}

let searchScope = 'youtube';
function setSearchScopes() {
  const scope = $('scopeToggle');
  for (const p of PLATFORMS.filter((platform) => platform.search)) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'scope-btn';
    button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${PLATFORM_ICONS[p.id]}</svg>${esc(p.name)}`;
    button.dataset.scope = p.id;
    button.addEventListener('click', () => {
      if (searchScope === p.id) return;
      searchScope = p.id;
      syncScopes();
      syncSubmitLabel();
      const input = el.q.value.trim();
      if (input && routeInput(input).platform === 'search') doSearch(input);
    });
    scope.appendChild(button);
  }
  function syncScopes() {
    for (const button of scope.children) {
      const selected = button.dataset.scope === searchScope;
      button.classList.toggle('active', selected);
      button.setAttribute('aria-pressed', selected);
    }
  }
  syncScopes();
}

/* ---------- 记录 ---------- */
const tasks = [];
const taskEls = new Map();
const recent = [];
const ICON_LINK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 14 4-4m-6 6-1 1a3 3 0 1 1-4-4l4-4a3 3 0 0 1 4 0m2 1 1-1a3 3 0 1 1 4 4l-4 4a3 3 0 0 1-4 0"/></svg>';
const ICON_REMOVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';

function selectWorkView(view) {
  const showingRecords = view === 'records';
  if (showingRecords) mediaPlayer?.pause();
  el.searchView.hidden = showingRecords;
  el.recordsView.hidden = !showingRecords;
  el.searchViewBtn.setAttribute('aria-pressed', !showingRecords);
  el.recordsViewBtn.setAttribute('aria-pressed', showingRecords);
}

function selectRecordTab(tab) {
  const showingRecent = tab === 'recent';
  el.recentPanel.hidden = !showingRecent;
  el.downloadsPanel.hidden = showingRecent;
  el.clearRecent.hidden = !showingRecent;
  el.clearDownloads.hidden = showingRecent;
  el.downloadsTab.setAttribute('aria-pressed', !showingRecent);
  el.recentTab.setAttribute('aria-pressed', showingRecent);
}

function rememberLink(input, title, platform) {
  const duplicate = recent.findIndex((item) => item.input === input);
  if (duplicate >= 0) recent.splice(duplicate, 1);
  recent.unshift({ input, title, platform, openedAt: Date.now() });
  if (recent.length > 30) recent.pop();
  renderRecent();
}

function renderHomeLinks() {
  const showingRecent = recent.length > 0;
  const links = showingRecent
    ? recent.slice(0, 3)
    : PLATFORMS.filter((platform) => platform.exampleTitle)
      .map((platform) => ({ input: platform.example, title: platform.exampleTitle, platform: platform.id }));
  const titleKey = showingRecent ? 'records.recent' : 'home.samples';
  el.homeActionsTitle.dataset.i18n = titleKey;
  el.homeActionsTitle.textContent = t(titleKey);
  el.homeLinks.replaceChildren(...links.map((item) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'home-link';
    button.dataset.pid = item.platform;
    const icon = PLATFORM_ICONS[item.platform] || PLATFORM_ICONS.generic;
    const source = platformName(item.platform) || t('direct.file');
    button.innerHTML = `
      <span class="home-link-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg></span>
      <span class="home-link-text">
        <strong dir="auto">${esc(item.title)}</strong>
        <span>${esc(source)}</span>
      </span>
      <svg class="back-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>`;
    button.addEventListener('click', () => {
      el.q.value = item.input;
      syncSubmitLabel();
      startParse(item.input, { focusDetail: true });
    });
    return button;
  }));
}

function renderRecent() {
  renderHomeLinks();
  el.noRecent.hidden = recent.length > 0;
  el.clearRecent.disabled = !recent.length;
  el.recentItems.replaceChildren();
  for (const item of recent) {
    const row = document.createElement('div');
    row.className = 'record-row';
    const time = new Intl.DateTimeFormat(getLang(), { hour: 'numeric', minute: '2-digit' }).format(item.openedAt);
    row.innerHTML = `
      <button type="button" class="recent-open">
        <span class="record-symbol">${ICON_LINK}</span>
        <span class="record-text">
          <strong dir="auto">${esc(item.title)}</strong>
          <span>${esc(platformName(item.platform) || t('direct.file'))} · ${esc(time)}</span>
        </span>
      </button>
      <button type="button" class="record-action record-remove" aria-label="${esc(t('records.remove'))} — ${esc(item.title)}">${ICON_REMOVE}</button>`;
    row.querySelector('.recent-open').addEventListener('click', () => {
      selectWorkView('search');
      startParse(item.input, { keepResults: true, result: null, fromRecords: true });
    });
    row.querySelector('.record-remove').addEventListener('click', () => {
      const position = recent.indexOf(item);
      recent.splice(position, 1);
      renderRecent();
      (el.recentItems.children[position]?.querySelector('.record-remove') || el.recentTab).focus();
    });
    el.recentItems.appendChild(row);
  }
}

function taskStatText(task) {
  if (task.status === 'done') return [t('stat.done'), fmtBytes(task.got)].filter(Boolean).join(' · ');
  if (task.status === 'failed') return `${t('err.dlfail')} ${task.error}`;
  if (task.status === 'canceled') return t('stat.cancel');
  const pct = task.total ? Math.min(100, (task.got / task.total) * 100) : 0;
  const amounts = task.total ? `${fmtBytes(task.got)} / ${fmtBytes(task.total)} · ${pct.toFixed(0)}%` : fmtBytes(task.got);
  return [task.phaseLabel, amounts, task.bps ? fmtBps(task.bps) : ''].filter(Boolean).join(' · ') || t('task.prep');
}

function buildTaskEl(task) {
  const row = document.createElement('div');
  row.className = 'record-row task';
  row.innerHTML = `
    <span class="record-symbol">${ICON_DL}</span>
    <div class="record-text">
      <strong class="task-name" dir="auto"></strong>
      <span class="task-stat"></span>
      <div class="progress" aria-hidden="true"><div class="progress-bar"></div></div>
    </div>
    <button type="button" class="record-action task-action">${ICON_REMOVE}</button>`;
  row.querySelector('.task-action').addEventListener('click', () => {
    if (task.status === 'downloading') {
      task.ac.abort();
      return;
    }
    const next = row.nextElementSibling || row.previousElementSibling;
    tasks.splice(tasks.indexOf(task), 1);
    renderTasks();
    (next?.querySelector('.task-action') || el.downloadsTab).focus();
  });
  return row;
}

function updateTaskEl(task, row) {
  const running = task.status === 'downloading';
  const pct = task.muxing ? 100 : (task.total ? Math.min(100, (task.got / task.total) * 100) : 0);
  row.dataset.status = task.status;
  row.classList.toggle('done', task.status === 'done');
  row.querySelector('.task-name').textContent = task.name;
  row.querySelector('.task-stat').textContent = taskStatText(task);
  row.querySelector('.progress').hidden = !running;
  const bar = row.querySelector('.progress-bar');
  bar.style.width = `${pct}%`;
  bar.classList.toggle('muxing', !!task.muxing);
  const label = `${t(running ? 'task.cancel' : 'records.remove')} — ${task.name}`;
  const action = row.querySelector('.task-action');
  action.title = label;
  action.setAttribute('aria-label', label);
}

function renderTasks() {
  const active = tasks.filter((task) => task.status === 'downloading').length;
  el.activityCount.textContent = String(active);
  el.activityCount.hidden = !active;
  el.clearDownloads.disabled = tasks.length === active;
  el.noDownloads.hidden = Boolean(tasks.length);
  for (const [task, row] of taskEls) {
    if (!tasks.includes(task)) {
      row.remove();
      taskEls.delete(task);
    }
  }
  for (const task of tasks) {
    let row = taskEls.get(task);
    if (!row) {
      row = buildTaskEl(task);
      taskEls.set(task, row);
      el.tasks.prepend(row);
    }
    updateTaskEl(task, row);
  }
}

function queueTask(task) {
  tasks.unshift(task);
  renderTasks();
  toast(t('records.started'));
}

function setupRecords() {
  renderHomeLinks();
  el.searchViewBtn.addEventListener('click', () => selectWorkView('search'));
  el.recordsViewBtn.addEventListener('click', () => {
    if (tasks.some((task) => task.status === 'downloading')) selectRecordTab('downloads');
    selectWorkView('records');
  });
  el.downloadsTab.addEventListener('click', () => selectRecordTab('downloads'));
  el.recentTab.addEventListener('click', () => selectRecordTab('recent'));
  el.clearDownloads.addEventListener('click', () => {
    for (let i = tasks.length - 1; i >= 0; i--) {
      if (tasks[i].status !== 'downloading') tasks.splice(i, 1);
    }
    renderTasks();
    el.downloadsTab.focus();
  });
  el.clearRecent.addEventListener('click', () => {
    recent.length = 0;
    renderRecent();
    el.recentTab.focus();
  });
  document.addEventListener('langchange', () => {
    renderTasks();
    renderRecent();
  });
}

let progressTick = 0;
/**
 * 通用下载入口（音频/视频/图片/HLS 分段）。
 * - fmt 带 hlsApiUrl → 展开 m3u8 → 分段直连下载拼接
 * - 403 URL_EXPIRED 且有 refUrl → 自动重解析一次换新链路（应对中转缓存到期的边缘情况）
 */
async function startDownload({ name, ext, url, sizeHint, fileHandle: presetHandle, direct, fmt, refUrl }) {
  const task = {
    name: sanitizeFilename(name, ext),
    url, status: 'downloading', got: 0, total: sizeHint || 0, bps: 0,
    ac: new AbortController(), refUrl, fmt,
  };
  queueTask(task);

  for (let attempt = 0; ; attempt++) {
    try {
      // 批量下载传入的目录内文件句柄优先；否则弹保存框（手势内，仅首轮）
      let fileHandle = presetHandle || null;
      if (!fileHandle && attempt === 0 && window.showSaveFilePicker) {
        try {
          fileHandle = await window.showSaveFilePicker({ suggestedName: task.name });
        } catch {
          fileHandle = null; // 降级 blob
        }
      }
      const onProgress = (p) => {
        task.got = p.got; task.total = p.total || task.total; task.bps = p.bps || task.bps;
        if (p.segs) task.phaseLabel = `${t('task.segments')} ${p.seg}/${p.segs}`;
        const now = Date.now();
        if (now - progressTick > 120) { progressTick = now; renderTasks(); }
      };
      const common = { filename: task.name, signal: task.ac.signal, onProgress };
      let res;
      if (task.fmt?.hlsApiUrl) {
        const expanded = await expandHlsPlan(task.fmt, task.ac.signal);
        res = await downloadHls({ fmt: expanded, fileHandle, ...common });
      } else if (fileHandle) {
        res = await downloadMedia({ url: task.url, fileHandle, direct, ...common });
      } else {
        res = await downloadMediaToBlob({ url: task.url, direct, ...common });
      }
      task.status = 'done';
      task.got = res.got; task.total = res.total || task.total; task.phaseLabel = null;
      toast(`${t('stat.done')} ${task.name} · ${fmtBytes(res.got)}`);
      break;
    } catch (e) {
      if (e.code === 'URL_EXPIRED' && task.refUrl && attempt === 0) {
        // 链接过期：重解析一次换新 URL（同 itag）
        try {
          const r2 = await resolveInput(task.refUrl, task.ac.signal);
          const info2 = r2.info;
          if (info2) {
            const pool = [...(info2.audioFormats || []), ...(info2.videoFormats || [])];
            const f2 = pool.find((x) => x.itag === task.fmt?.itag) || (info2.audioFormats || [])[0] || pool[0];
            if (f2?.url || f2?.hlsApiUrl) {
              task.url = f2.url; task.fmt = f2.hlsApiUrl ? f2 : null; task.name = sanitizeFilename(info2.title, f2.ext);
              task.phaseLabel = t('task.reparse');
              renderTasks();
              continue;
            }
          }
        } catch { /* 重解析失败 → 走失败路径 */ }
      }
      if (e.name === 'AbortError') { task.status = 'canceled'; }
      else { task.status = 'failed'; task.error = e.message || t('err.dlfail'); toast(`${t('err.dlfail')} ${task.error}`, true); }
      break;
    }
  }
  delete task.url;
  delete task.refUrl;
  delete task.fmt;
  renderTasks();
  return task.status === 'done';
}

/** 含音轨合成下载：双流并行下载 → ffmpeg.wasm 本地合成 → 落盘（全程浏览器内完成） */
async function startCombinedDownload({ info, videoFmt }) {
  const audioFmt = pickAudioForVideo(videoFmt, info.audioFormats);
  if (!audioFmt) { toast(t('err.nopair'), true); return; }
  const outExt = combinedExtFor(videoFmt, audioFmt);
  const name = sanitizeFilename(info.title, outExt);
  const total = (videoFmt.size || 0) + (audioFmt.size || 0);
  if (total > 800 * 1048576) { toast(t('err.toobig'), true); return; }

  const task = {
    name, status: 'downloading', phaseLabel: t('task.prep'),
    got: 0, total, bps: 0, muxing: false, ac: new AbortController(),
  };
  queueTask(task);

  // 文件选择器必须在用户手势内立即触发（下载/合成耗时会耗尽 activation）。
  // 任何 picker 失败（SecurityError=无手势环境、AbortError=webview 拒绝）都降级 blob 下载，
  // 不取消任务；真实用户主动关掉保存框时，可再在下载坞取消。
  let fileHandle = null;
  if (window.showSaveFilePicker) {
    try {
      fileHandle = await window.showSaveFilePicker({ suggestedName: task.name });
    } catch {
      fileHandle = null;
    }
  }

  try {
    let bytes = null;
    const res = await muxVideoAudio({
      video: { url: videoFmt.url, size: videoFmt.size, ext: videoFmt.ext },
      audio: { url: audioFmt.url, size: audioFmt.size, ext: audioFmt.ext },
      signal: task.ac.signal,
      onPhase: (label) => { task.phaseLabel = label; task.muxing = label.includes('合成'); renderTasks(); },
      onProgress: (p) => {
        if (task.muxing) return;
        task.got = p.got; task.total = task.total || p.total; task.bps = p.bps;
        const now = Date.now();
        if (now - progressTick > 120) { progressTick = now; renderTasks(); }
      },
    });
    bytes = res.data;
    task.muxing = false; task.phaseLabel = t('task.saving'); task.got = task.total || task.got; renderTasks();

    if (fileHandle) {
      const w = await fileHandle.createWritable();
      await w.write(bytes);
      await w.close();
    } else {
      const blob = new Blob([bytes]);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = task.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
    task.status = 'done';
    task.got = bytes.length;
    toast(`${t('stat.done')} ${task.name} · ${fmtBytes(bytes.length)}`);
  } catch (e) {
    if (e.name === 'AbortError' || task.ac.signal.aborted) {
      task.status = 'canceled';
      task.error = (e.message || 'AbortError').slice(0, 80); // 记录取消原因便于诊断
    } else {
      task.status = 'failed'; task.error = e.message || t('err.muxfail');
      toast(`${t('err.muxfail')} ${task.error}`, true);
    }
  }
  renderTasks();
}

/* ---------- 搜索 ---------- */
function renderSkeletons(n = 8) {
  el.grid.innerHTML = '';
  for (let i = 0; i < n; i++) {
    el.grid.insertAdjacentHTML('beforeend',
      `<div class="skel" aria-hidden="true"><span class="skel-thumb"></span><span class="skel-line"></span></div>`);
  }
}

let currentRequest;
function newRequest() {
  currentRequest?.abort();
  currentRequest = new AbortController();
  return currentRequest.signal;
}

function imageMarkup(thumb, videoId) {
  if (!thumb && !videoId) return '';
  const fallback = videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/hqdefault.jpg` : '';
  return `<img src="${esc(thumb || fallback)}" alt="" loading="lazy" data-fb="${esc(fallback || 'hide')}">`;
}

async function doSearch(query) {
  const signal = newRequest();
  hideBanner();
  el.resultsSection.classList.remove('hidden');
  resetDetail();
  el.resultCount.textContent = '';
  renderSkeletons();
  el.grid.scrollTop = 0;
  try {
    const items = await searchPlatform(searchScope, query, signal);
    if (signal.aborted) return;
    el.grid.innerHTML = '';
    if (!items.length) { showBanner(t('err.noresult')); el.resultsSection.classList.add('hidden'); return; }
    el.resultCount.textContent = new Intl.NumberFormat(getLang()).format(items.length);
    for (const it of items) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'card';
      card.setAttribute('aria-pressed', 'false');
      const ref = it.refUrl || `https://www.youtube.com/watch?v=${it.videoId}`;
      card.innerHTML = `
        <span class="card-thumb">
          ${imageMarkup(it.thumb, !it.platform || it.platform === 'youtube' ? it.videoId : '')}
        </span>
        <span class="card-body">
          <span class="card-title" dir="auto">${esc(it.title)}</span>
          <span class="card-meta" dir="auto">${esc(it.author)}</span>
        </span>
        <span class="card-end">
          ${it.duration ? `<span class="card-dur">${esc(it.duration)}</span>` : ''}
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
        </span>`;
      card.addEventListener('click', (event) => {
        startParse(ref, { keepResults: true, result: card, fromRecords: false, focusDetail: event.detail === 0 });
      });
      el.grid.appendChild(card);
    }
  } catch (e) {
    if (signal.aborted) return;
    el.resultsSection.classList.add('hidden');
    el.grid.innerHTML = '';
    showBanner(friendlyError(e, t('err.search')));
  }
}

function friendlyError(error, fallback) {
  const codeMap = { LOGIN_REQUIRED: 'err.login', TT_BLOCKED: 'err.tt', TT_NEEDS_EXT: 'err.tt', IG_AUTH: 'err.ig', IG_NEEDS_EXT: 'err.ig', UNRECOGNIZED: 'err.unrecognized' };
  if (codeMap[error.code]) return t(codeMap[error.code]);
  if (error.friendly && getLang() === 'zh') return error.friendly;
  return fallback || error.message;
}

/* ---------- 解析面板 ---------- */
const narrowLayout = matchMedia('(max-width: 820px)');
let selectedResult;
let returnToRecords = false;
let savedResultScroll = 0;
let mediaPlayer;

function clearPlayer() {
  mediaPlayer?.destroy();
  mediaPlayer = undefined;
}

function resetDetail() {
  clearPlayer();
  selectedResult?.setAttribute('aria-pressed', 'false');
  selectedResult = null;
  returnToRecords = false;
  el.searchView.classList.remove('has-detail');
  el.detailHead.hidden = true;
  el.mediaScroll.hidden = true;
  el.mediaCard.replaceChildren();
}

function showDetail(result, fromRecords, focusDetail) {
  clearPlayer();
  if (!el.searchView.classList.contains('has-detail')) savedResultScroll = el.grid.scrollTop;
  if (result !== undefined) {
    selectedResult?.setAttribute('aria-pressed', 'false');
    selectedResult = result;
    selectedResult?.setAttribute('aria-pressed', 'true');
  }
  returnToRecords = fromRecords;
  el.searchView.classList.add('has-detail');
  el.detailHead.hidden = false;
  el.mediaScroll.hidden = false;
  el.mediaCard.innerHTML = `
    <div class="media-loading" role="status">
      <div class="skel-block"></div><div class="skel-block short"></div>
      <p>${esc(t('parse.loading'))}</p>
    </div>`;
  el.mediaScroll.scrollTop = 0;
  if (narrowLayout.matches || fromRecords || focusDetail) el.closeDetail.focus({ preventScroll: true });
}

function closeDetail() {
  currentRequest?.abort();
  const previousResult = selectedResult;
  const fromRecords = returnToRecords;
  resetDetail();
  if (narrowLayout.matches) el.grid.scrollTop = savedResultScroll;
  if (fromRecords) {
    selectWorkView('records');
    el.recentTab.focus();
  } else {
    (previousResult || el.q).focus({ preventScroll: true });
  }
}

const ICON_AUDIO = `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18"><path d="M9 18V6l10-2v11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><circle cx="6.5" cy="18" r="2.5" fill="currentColor"/><circle cx="16.5" cy="15" r="2.5" fill="currentColor"/></svg>`;
const ICON_VIDEO = `<svg viewBox="0 0 24 24" aria-hidden="true" width="18" height="18"><rect x="3" y="6" width="13" height="12" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><path d="m16 10 5-3v10l-5-3" fill="currentColor"/></svg>`;

function fmtRow(f, isBestAudio, info) {
  const isAudio = f.kind === 'audio';
  const isImage = f.kind === 'image';
  const tags = [];
  if (isBestAudio) tags.push(`<span class="fmt-tag fmt-badge-best">${esc(t('tag.best'))}</span>`);
  if (!isAudio && !isImage && f.muted) tags.push(`<span class="fmt-tag">${esc(t('tag.muted'))}</span>`);
  const nameLabel = isAudio ? f.codec || f.ext.toUpperCase()
    : isImage ? f.ext.toUpperCase() : f.quality || (f.height ? `${f.height}p` : t('group.video'));
  const subParts = [f.container === 'ts' ? 'MP4' : f.ext.toUpperCase(), f.sizeText, f.kbps ? `${f.kbps} kbps` : ''].filter(Boolean).filter((part) => part !== nameLabel);
  let actions;
  if (isAudio || isImage) {
    actions = `<button class="btn btn-primary btn-sm" data-itag="${esc(f.itag)}" data-mode="audio">
      ${ICON_DL} ${esc(t('btn.dl'))}</button>`;
  } else {
    // YouTube adaptive 视频无声 → 提供合成；X/通用视频自带音轨 → 直接下载
    const canMux = info?.platform === 'youtube' && f.muted;
    const pair = canMux ? pickAudioForVideo(f, info.audioFormats) : null;
    const outExt = pair ? combinedExtFor(f, pair).toUpperCase() : '';
    actions = `<div class="fmt-actions">
      <button class="btn btn-primary btn-sm" data-itag="${esc(f.itag)}" data-mode="${canMux ? 'combined' : 'video'}" ${canMux && !pair ? 'disabled' : ''}>
        ${ICON_DL} ${canMux ? `${esc(t('btn.combined'))} ${outExt}` : esc(t('btn.dl'))}</button>
      ${canMux ? `<button class="btn btn-ghost btn-sm" data-itag="${esc(f.itag)}" data-mode="video">${esc(t('btn.muteonly'))}</button>` : ''}
    </div>`;
  }
  return `
    <div class="fmt-row">
      <span class="fmt-icon">${isAudio ? ICON_AUDIO : ICON_VIDEO}</span>
      <div class="fmt-main">
        <div class="fmt-name">${esc(nameLabel)} ${tags.join(' ')}</div>
        <div class="fmt-sub">${subParts.map(esc).map((x) => `<span>${x}</span>`).join('')}</div>
      </div>
      ${actions}
    </div>`;
}

function renderMediaPanel(info) {
  const platLabel = platformName(info.platform);
  const audioRows = info.audioFormats.map((f, i) => fmtRow(f, i === 0, info)).join('');
  const videoRows = info.videoFormats.filter((f) => f.kind !== 'image').slice(0, 8).map((f) => fmtRow(f, false, info)).join('');
  const imageRows = info.videoFormats.filter((f) => f.kind === 'image').map((f) => fmtRow(f, false, info)).join('');
  const thumb = imageMarkup(info.thumb, info.platform === 'youtube' ? info.videoId : '');
  const durText = fmtDuration(info.durationSec);
  el.mediaCard.innerHTML = `
    <div class="media-top">
      ${thumb ? `<div class="media-thumb-wrap">${thumb}</div>` : ''}
      <div class="media-info">
        <span class="media-badge">${esc(platLabel)}</span>
        <h2 class="media-title" dir="auto">${esc(info.title)}</h2>
        <div class="media-meta">
          <span>${esc(info.author)}</span>
          ${durText ? `<span>${durText}</span>` : ''}
        </div>
      </div>
    </div>
    <div class="media-formats">
      ${audioRows ? `<h3 class="fmt-group-title">${esc(t('group.audio'))}</h3><div class="fmt-rows">${audioRows}</div>` : ''}
      ${videoRows ? `<h3 class="fmt-group-title">${esc(t('group.video'))}</h3><div class="fmt-rows">${videoRows}</div>` : ''}
      ${imageRows ? `<h3 class="fmt-group-title">${esc(t('group.images'))}</h3><div class="fmt-rows">${imageRows}</div>` : ''}
    </div>`;
  mediaPlayer = mountPlayer(el.mediaCard, info);
  el.mediaCard.querySelectorAll('button[data-itag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const itag = btn.dataset.itag; // 平台 itag 可能是数字(YT)或字符串(SC preset)
      const mode = btn.dataset.mode;
      const all = [...info.audioFormats, ...info.videoFormats];
      const f = all.find((x) => String(x.itag) === itag);
      if (!f) return;
      if (mode === 'combined') {
        startCombinedDownload({ info, videoFmt: f });
      } else if (f.container === 'ts' && IS_EXT) {
        startTsDownload({ info, fmt: f });
      } else {
        // audio/video/image 通用：HLS 格式先展开分段计划
        startDownload({
          name: info.title, ext: f.ext, url: f.url, sizeHint: f.size, direct: f.direct,
          fmt: f.hlsApiUrl ? f : null, refUrl: info.refUrl,
        });
      }
    });
  });
}

const ICON_DL = '<svg viewBox="0 0 24 24" aria-hidden="true" width="14" height="14"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 20h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
/** 单首快速下载（歌单行按钮）：平台泛化（YouTube watch 链接 / SoundCloud permalink） */
async function quickDownloadAudio(refUrl, btn) {
  if (btn) { btn.disabled = true; btn.textContent = '…'; }
  try {
    const r = await resolveInput(refUrl);
    const info = r.info;
    if (!info) throw new Error('非单条内容');
    const f = info.audioFormats.find((x) => x.itag === 140) || info.audioFormats[0];
    if (!f) throw new Error('无音频格式');
    await startDownload({ name: info.title, ext: f.ext, url: f.url, sizeHint: f.size, direct: f.direct, fmt: f.hlsApiUrl ? f : null, refUrl: info.refUrl || refUrl });
  } catch (e) {
    toast(friendlyError(e, t('err.parseone')), true);
  }
  if (btn) { btn.disabled = false; btn.innerHTML = ICON_DL; }
}

/** 歌单批量下载：一次目录授权 → 并发 2 逐首"解析+下载最佳音质"（平台泛化） */
async function downloadAllPlaylist(pl, btn) {
  btn.disabled = true;
  const orig = btn.innerHTML;
  btn.textContent = t('task.prep');
  let dirHandle = null;
  if (window.showDirectoryPicker) {
    try { dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' }); }
    catch { dirHandle = null; }
  }
  const queue = pl.items.map((it) => it.refUrl || `https://www.youtube.com/watch?v=${it.videoId}`);
  const total = queue.length;
  let ok = 0, failed = 0;
  btn.textContent = `0 / ${total}`;
  async function worker() {
    while (queue.length) {
      const ref = queue.shift();
      try {
        const r = await resolveInput(ref);
        const info = r.info;
        if (!info) throw new Error('skip');
        const f = info.audioFormats.find((x) => x.itag === 140) || info.audioFormats[0];
        if (!f) throw new Error('无音频');
        let fileHandle = null;
        if (dirHandle) {
          fileHandle = await dirHandle.getFileHandle(sanitizeFilename(info.title, f.ext), { create: true });
        }
        const saved = await startDownload({ name: info.title, ext: f.ext, url: f.url, sizeHint: f.size, direct: f.direct, fmt: f.hlsApiUrl ? f : null, refUrl: info.refUrl || ref, fileHandle });
        if (saved) ok++;
        else failed++;
      } catch { failed++; }
      btn.textContent = `${ok + failed} / ${total}`;
    }
  }
  await Promise.all([worker(), worker()]);
  btn.disabled = false;
  btn.innerHTML = orig;
  toast(`${t('pl.done')} ${ok} / ${total}${failed ? ` · ${t('pl.failed')} ${failed}` : ''}`);
}

function renderPlaylistPanel(pl) {
  const rows = pl.items.map((it, i) => {
    const ref = it.refUrl || `https://www.youtube.com/watch?v=${it.videoId}`;
    return `
    <div class="pl-row">
      <span class="pl-idx">${i + 1}</span>
      <button type="button" class="pl-main" data-ref="${esc(ref)}">
        <span class="pl-title" dir="auto">${esc(it.title)}</span>
        ${it.author ? `<span class="pl-sub" dir="auto">${esc(it.author)}</span>` : ''}
      </button>
      ${it.duration ? `<span class="pl-dur">${esc(it.duration)}</span>` : ''}
      <button type="button" class="btn btn-ghost btn-sm pl-dl" data-ref="${esc(ref)}" aria-label="${esc(t('btn.dl'))}: ${esc(it.title)}">${ICON_DL}</button>
    </div>`;
  }).join('');
  el.mediaCard.innerHTML = `
    <div class="media-top">
      <div class="media-info">
        <span class="media-badge">${esc(t('pl.playlist'))} · ${pl.items.length}</span>
        <h2 class="media-title" dir="auto">${esc(pl.title || t('pl.untitled'))}</h2>
        <button class="btn btn-primary" id="plAll">${ICON_DL} ${esc(t('pl.dlall'))}</button>
      </div>
    </div>
    <div class="media-formats">
      <h3 class="fmt-group-title">${esc(t('pl.tracks'))}</h3>
      <div>${rows}</div>
    </div>`;
  el.mediaCard.querySelectorAll('.pl-main').forEach((row) => {
    row.addEventListener('click', () => startParse(row.dataset.ref, { keepResults: true }));
  });
  el.mediaCard.querySelectorAll('.pl-dl').forEach((button) => {
    button.addEventListener('click', () => quickDownloadAudio(button.dataset.ref, button));
  });
  $('plAll')?.addEventListener('click', () => downloadAllPlaylist(pl, $('plAll')));
}

async function startParse(input, { keepResults = false, result, fromRecords = returnToRecords, focusDetail = false } = {}) {
  const signal = newRequest();
  hideBanner();
  if (!keepResults) {
    el.resultsSection.classList.add('hidden');
    resetDetail();
    fromRecords = false;
  }
  showDetail(result, fromRecords, focusDetail);
  try {
    const res = await resolveInput(input, signal);
    if (signal.aborted) return;
    if (res.kind === 'video') {
      renderMediaPanel(res.info);
      rememberLink(input, res.info.title, res.info.platform);
    } else if (res.kind === 'playlist') {
      renderPlaylistPanel(res.playlist);
      rememberLink(input, res.playlist.title || t('pl.untitled'), res.playlist.platform);
    } else if (res.kind === 'direct') {
      el.mediaCard.innerHTML = `
        <div class="media-top">
          <div class="media-info">
            <span class="media-badge">${esc(t("direct.file"))}</span>
            <h2 class="media-title" dir="auto">${esc(res.filename)}</h2>
            <button class="btn btn-primary" id="directDl">${ICON_DL} ${esc(t('direct.dl'))}</button>
          </div>
        </div>`;
      mediaPlayer = mountPlayer(el.mediaCard, directPlaybackInfo(res.filename, res.url));
      $('directDl').addEventListener('click', () =>
        startDownload({ name: res.filename, url: res.url, direct: true }));
      rememberLink(input, res.filename);
    }
  } catch (e) {
    if (signal.aborted) return;
    el.mediaCard.innerHTML = `<p class="detail-error" role="alert">${esc(friendlyError(e, t('err.parse')))}</p>`;
  }
}

/* ---------- 主入口 ---------- */
function routeInput(input) {
  const route = detectPlatform(input);
  // A plain term can look like a YouTube video ID. Honor the selected search platform.
  if (searchScope !== 'youtube' && route.platform === 'youtube' && /^[\w-]{11}$/.test(input)) {
    return { platform: 'search' };
  }
  return route;
}
function syncSubmitLabel() {
  const platform = routeInput(el.q.value.trim()).platform;
  el.go.textContent = t(platform && platform !== 'search' ? 'parse.action' : 'tab.search');
}
function onSubmit() {
  const input = el.q.value.trim();
  if (!input) return;
  const platform = routeInput(input);
  if (platform.platform === 'facebook') {
    newRequest();
    resetDetail();
    el.resultsSection.classList.add('hidden');
    showBanner(t(platform.messageKey));
  } else if (platform.platform === 'search') {
    doSearch(input);
  } else {
    startParse(input);
  }
}

function renderGuide() {
  $('guideSteps').innerHTML = [1, 2, 3, 4].map((number) => `
    <li class="gstep">
      <span class="gstep-num" aria-hidden="true">${String(number).padStart(2, '0')}</span>
      <h3>${esc(t(`guide.s${number}t`))}</h3>
      <p>${esc(t(`guide.s${number}d`)).replace(/((?:chrome|edge):\/\/extensions|extension\.zip)/g, '<code dir="ltr">$1</code>')}</p>
    </li>`).join('');
}

/* The ZIP is saved by the browser. Only a reload can change the installed version. */
function setupUpgrade() {
  const current = chrome.runtime.getManifest().version;
  const notice = $('updateBanner');
  const dialog = $('updateDialog');
  const link = $('updateLink');
  const manager = $('openManager');
  const error = $('updateError');
  const managerUrl = /Edg\//.test(navigator.userAgent) ? 'edge://extensions/' : 'chrome://extensions/';
  $('installedVersion').textContent = $('oldVersion').textContent = 'v' + current;
  $('installedVersion').hidden = false;
  let release = null;
  let pending = null;
  let requested = false;

  function render() {
    notice.hidden = !release;
    if (!release) {
      if (dialog.open) dialog.close();
      link.removeAttribute('href');
      return;
    }
    const title = t('update.title').replace('{version}', release.version);
    $('updateHeading').textContent = $('updateTitle').textContent = title;
    $('newVersion').textContent = 'v' + release.version;
    link.href = release.zip;
    const busy = Boolean(pending);
    link.textContent = t(busy ? 'update.busy' : requested ? 'update.again' : 'update.download');
    link.setAttribute('aria-disabled', String(busy));
    link.classList.toggle('btn-primary', !requested);
    link.classList.toggle('btn-ghost', requested);
    dialog.classList.toggle('requested', requested);
    manager.hidden = !requested;
    $('laterUpdate').hidden = requested;
  }

  function cancelRequest() {
    pending?.abort();
    pending = null;
    error.hidden = true;
  }
  dialog.addEventListener('close', () => {
    cancelRequest();
    render();
  });
  notice.addEventListener('click', () => dialog.showModal());
  for (const button of [$('dismissUpdate'), $('laterUpdate')]) {
    button.addEventListener('click', () => dialog.close());
  }
  manager.addEventListener('click', async () => {
    try {
      await chrome.tabs.create({ url: managerUrl });
    } catch {
      error.textContent = managerUrl;
      error.hidden = false;
    }
  });
  link.addEventListener('click', async (event) => {
    event.preventDefault();
    if (!release || pending) return;
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 120000);
    pending = request;
    error.hidden = true;
    render();
    try {
      const response = await fetch(release.zip, {
        credentials: 'omit', cache: 'no-store', redirect: 'error', signal: request.signal,
      });
      if (!response.ok) throw new Error('Package unavailable');
      const blob = await response.blob();
      // Our build produces unannotated ZIPs. Reject HTML error pages and truncated transfers.
      if (await blob.slice(0, 4).text() !== 'PK\x03\x04' || await blob.slice(-22, -18).text() !== 'PK\x05\x06') {
        throw new Error('Unexpected archive format');
      }
      if (request !== pending || !dialog.open) return;
      const save = document.createElement('a');
      save.href = URL.createObjectURL(blob);
      save.download = link.download;
      save.click();
      setTimeout(() => URL.revokeObjectURL(save.href), 60000);
      requested = true;
    } catch {
      if (request !== pending || !dialog.open) return;
      error.textContent = t('update.error');
      error.hidden = false;
    } finally {
      clearTimeout(timeout);
      if (request === pending) {
        pending = null;
        render();
        if (dialog.open && requested && error.hidden) manager.focus();
      }
    }
  });
  document.addEventListener('langchange', render);
  watchForUpdate(UPDATE_URL, current, (next) => {
    if (release?.zip === next?.zip) return;
    cancelRequest();
    release = next;
    requested = false;
    render();
  });
}

function setupLanguageMenu() {
  const trigger = $('langCur');
  const menu = $('langMenu');
  function toggle(open) {
    menu.hidden = !open;
    trigger.setAttribute('aria-expanded', open);
  }
  for (const lang of listLangs()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'lang-item';
    button.lang = lang.id;
    button.textContent = lang.name;
    button.dataset.lang = lang.id;
    button.addEventListener('click', () => {
      setLang(lang.id);
      toggle(false);
      trigger.focus();
    });
    menu.appendChild(button);
  }
  function sync() {
    $('langName').textContent = listLangs().find((lang) => lang.id === getLang()).name;
    for (const button of menu.children) button.setAttribute('aria-current', button.dataset.lang === getLang());
  }
  trigger.addEventListener('click', () => toggle(menu.hidden));
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.lang-wrap')) toggle(false);
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || menu.hidden) return;
    toggle(false);
    trigger.focus();
  });
  document.addEventListener('langchange', sync);
  sync();
}

/** Dailymotion 等 TS 流：分段拼接 → ffmpeg 转封装 MP4 → 保存 */
async function startTsDownload({ info, fmt }) {
  const tsk = {
    name: sanitizeFilename(info.title, 'mp4'), status: 'downloading',
    phaseLabel: t('task.prep'), got: 0, total: fmt.size || 0, bps: 0, muxing: false, ac: new AbortController(),
  };
  queueTask(tsk);
  let fileHandle = null;
  if (window.showSaveFilePicker) {
    try { fileHandle = await window.showSaveFilePicker({ suggestedName: tsk.name }); }
    catch { fileHandle = null; }
  }
  try {
    tsk.phaseLabel = t('task.manifest'); renderTasks();
    const variantText = await (await fetch(fmt.url, { signal: tsk.ac.signal, credentials: 'include', cache: 'no-store' })).text();
    const segUrls = [...variantText.matchAll(/^([^#\s][^\n]*)$/gm)].map((m) => m[1])
      .map((l) => { try { return new URL(l, fmt.url).href; } catch { return null; } }).filter(Boolean);
    const mapM = variantText.match(/#EXT-X-MAP:URI="([^"]+)"/);
    const urls = [...(mapM ? [new URL(mapM[1], fmt.url).href] : []), ...segUrls];
    if (!segUrls.length) throw new Error('分段为空');
    tsk.phaseLabel = t('task.segments'); renderTasks();
    const chunks = [];
    let got = 0;
    const t0 = Date.now();
    for (let i = 0; i < urls.length; i++) {
      const rr = await fetch(urls[i], { signal: tsk.ac.signal, credentials: 'include', cache: 'no-store' });
      if (!rr.ok && rr.status !== 206) throw new Error(`HTTP ${rr.status} @seg${i}`);
      const u8 = new Uint8Array(await rr.arrayBuffer());
      chunks.push(u8); got += u8.length;
      tsk.got = got; tsk.bps = got / Math.max(0.001, (Date.now() - t0) / 1000);
      const now = Date.now();
      if (now - progressTick > 120) { progressTick = now; renderTasks(); }
    }
    tsk.phaseLabel = t('task.mux'); tsk.muxing = true; renderTasks();
    const mp4 = await remuxToMp4(concatU8(chunks), 'ts');
    tsk.muxing = false; tsk.got = mp4.length; renderTasks();
    if (fileHandle) {
      const w = await fileHandle.createWritable();
      await w.write(mp4); await w.close();
    } else {
      const blob = new Blob([mp4]);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = tsk.name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
    tsk.status = 'done';
    toast(`${t('stat.done')} ${tsk.name} · ${fmtBytes(mp4.length)}`);
  } catch (e) {
    if (e.name === 'AbortError') tsk.status = 'canceled';
    else { tsk.status = 'failed'; tsk.error = e.message || t('err.dlfail'); toast(`${t('err.dlfail')} ${tsk.error}`, true); }
  }
  renderTasks();
}
function concatU8(chunks) {
  let n = 0; for (const c of chunks) n += c.length;
  const out = new Uint8Array(n); let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

try {
  localStorage.removeItem('dl_history_v2');
  localStorage.removeItem('dl_lang_v1');
} catch { /* Storage can be disabled by the browser. */ }

applyI18n();
renderChips();
setupLanguageMenu();
document.addEventListener('langchange', renderChips);

if (IS_EXT) {
  $('guideBtn').hidden = true;
  $('workNav').hidden = false;
  $('landing').hidden = true;
  $('workspace').hidden = false;
  document.body.classList.add('extension-mode');
  setSearchScopes();
  setupRecords();
  el.closeDetail.addEventListener('click', closeDetail);
  el.q.addEventListener('input', syncSubmitLabel);
  document.addEventListener('langchange', syncSubmitLabel);
  $('searchForm').addEventListener('submit', (event) => {
    event.preventDefault();
    onSubmit();
  });

  setupUpgrade();

  const url = new URL(location.href);
  const input = url.searchParams.get('url') || url.searchParams.get('q');
  if (url.searchParams.has('url') || url.searchParams.has('q')) {
    url.searchParams.delete('url');
    url.searchParams.delete('q');
    history.replaceState(null, '', url);
  }
  if (input) {
    el.q.value = input;
    syncSubmitLabel();
    onSubmit();
  }
} else {
  renderGuide();
  document.addEventListener('langchange', renderGuide);
}
