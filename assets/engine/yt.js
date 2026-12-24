/**
 * YouTube 引擎（浏览器侧解析，用户 IP 语境）
 *
 * 路线（P0/探针实测定型）：
 * - 解析：Innertube player API（VISIONOS 客户端上下文，移植自 yt-dlp 2026.10.26）
 *          → 直链无 signatureCipher、无 nsig 限速（实测 852KB/s）
 * - 搜索：results 页 HTML → ytInitialData → videoRenderer 遍历
 * - 取数：全部经薄中转（relay.js）；媒体下载经中转流式透传
 *
 * 已知边界：个别视频（如 jNQXAC9IVRw）被针对性风控 LOGIN_REQUIRED —— 站点侧给出友好提示。
 */
import { relayFetch, relayText, relayJson } from './relay.js?v=1798085256';
import { extractEmbeddedJson, collectDeep } from './json-extract.js?v=1798085256';

const EP_PLAYER = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const EP_BROWSE = 'https://www.youtube.com/youtubei/v1/browse?prettyPrint=false';
const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const WEB_CLIENT = { clientName: 'WEB', clientVersion: '2.20240726.00.00', hl: 'en', gl: 'US' };

// —— 移植自 yt-dlp _base.py 的 'visionos' 客户端（默认客户端链第二位，无 GVS POT 要求）——
const CLIENT = {
  clientName: 'VISIONOS',
  clientVersion: '1.02',
  deviceMake: 'Apple',
  deviceModel: 'RealityDevice17,1',
  osName: 'visionOS',
  osVersion: '26.5.23O471',
  hl: 'en',
  gl: 'US',
};
const CLIENT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15';

/** 从任意输入提取播放列表 ID（仅 /playlist 路径；watch 链接带 list= 的仍按单视频处理） */
export function getPlaylistId(input) {
  const s = String(input || '').trim();
  if (!s || !/^https?:\/\//.test(s)) return null;
  try {
    const u = new URL(s);
    const host = u.hostname.replace(/^www\./, '');
    if (host !== 'youtube.com' && host !== 'music.youtube.com' && host !== 'youtube-nocookie.com') return null;
    if (u.pathname !== '/playlist') return null;
    const list = u.searchParams.get('list') || '';
    // 官方歌单 ID 形态：PL/OL/RD/LL/FL + 前缀，长度 >= 12
    return /^[A-Za-z0-9_-]{12,64}$/.test(list) ? list : null;
  } catch { return null; }
}

/** innertube browse 调用（经中转） */
async function callBrowse(body, signal) {
  const r = await relayFetch(EP_BROWSE, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-relay-ua': DESKTOP_UA,
      'x-youtube-client-name': '1',
      'x-youtube-client-version': WEB_CLIENT.clientVersion,
    },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(25000),
  });
  if (!r.ok) throw Object.assign(new Error(`browse API HTTP ${r.status}`), { code: 'HTTP_ERROR' });
  return r.json().catch(() => null);
}

function textOfParts(lockupMeta) {
  // lockupViewModel 新结构：时长与作者散在 metadataRows.metadataParts[].text.content
  let author = '';
  let duration = '';
  const rows = lockupMeta?.metadata?.contentMetadataViewModel?.metadataRows || [];
  for (const row of rows) {
    for (const p of row.metadataParts || []) {
      const t = p.text?.content || '';
      if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(t)) duration = t;
      else if (!author) author = t;
    }
  }
  return { author, duration };
}

/**
 * 解析播放列表 → { playlistId, title, items:[{videoId,title,author,duration}] }
 * 双结构兼容：新 lockupViewModel（2026 起 www/music 歌单）+ 老 playlistVideoRenderer；
 * 支持续页（上限 6 页 / 500 条）。
 */
export async function resolvePlaylist(playlistId, signal) {
  const items = [];
  const seen = new Set();
  let title = '';
  let token = null;
  let pages = 0;

  do {
    const body = { context: { client: WEB_CLIENT }, browseId: `VL${playlistId}` };
    if (token) body.continuation = token;
    const j = await callBrowse(body, signal);
    if (!j) throw Object.assign(new Error('browse 返回非 JSON'), { code: 'BAD_RESPONSE' });

    if (pages === 0) {
      title = j?.metadata?.playlistMetadataRenderer?.title || j?.header?.pageHeaderRenderer?.pageTitle || '';
      const errAlert = (j.alerts || []).find((a) => a.alertRenderer?.type === 'ERROR');
      if (errAlert) {
        throw Object.assign(new Error(errAlert.alertRenderer.text?.simpleText || 'playlist error'), {
          code: 'PLAYLIST_ERROR', friendly: '歌单不存在或非公开',
        });
      }
    }

    // 新结构
    collectDeep(j, 'lockupViewModel', (lv) => {
      if (lv.contentType && !String(lv.contentType).includes('VIDEO')) return;
      const id = lv.contentId;
      if (!/^[\w-]{11}$/.test(id || '') || seen.has(id)) return;
      const meta = lv.metadata?.lockupMetadataViewModel;
      if (!meta?.title?.content) return;
      seen.add(id);
      const { author, duration } = textOfParts(meta);
      // 时长在缩略图 overlay 上（contentImage 内的 badge 文本）
      const durMatch = duration || JSON.stringify(lv.contentImage || {}).match(/"(\d{1,2}:\d{2}(?::\d{2})?)"/)?.[1] || '';
      items.push({ videoId: id, title: meta.title.content, author, duration: durMatch });
    });
    // 老结构（部分场景仍返回）
    collectDeep(j, 'playlistVideoRenderer', (vr) => {
      if (!vr.videoId || seen.has(vr.videoId)) return;
      seen.add(vr.videoId);
      items.push({
        videoId: vr.videoId,
        title: textOf(vr.title),
        author: textOf(vr.ownerText) || textOf(vr.longBylineText),
        duration: textOf(vr.lengthText),
      });
    });

    // 续页 token
    token = null;
    collectDeep(j, 'continuationCommand', (c) => { token = token || c.token; });
    pages++;
  } while (token && items.length < 500 && pages < 6);

  if (!items.length) {
    throw Object.assign(new Error('empty playlist'), { code: 'EMPTY_PLAYLIST', friendly: '歌单为空或全部条目不可用' });
  }
  return { playlistId, title, items };
}

/** 从任意输入提取 videoId（支持 watch / youtu.be / shorts / embed / music / 裸 ID） */
export function getVideoId(input) {
  const s = String(input || '').trim();
  if (!s) return null;
  if (/^[\w-]{11}$/.test(s) && /[-_]/.test(s) || /^[\w-]{11}$/.test(s)) return s;
  try {
    const u = new URL(/^https?:\/\//.test(s) ? s : `https://${s}`);
    const host = u.hostname.replace(/^www\./, '');
    const isYt = host === 'youtu.be' || host === 'music.youtube.com' ||
      host.endsWith('youtube.com') || host.endsWith('youtube-nocookie.com');
    if (!isYt) return null;
    if (host === 'youtu.be') {
      const id = u.pathname.split('/')[1] || '';
      return /^[\w-]{11}$/.test(id) ? id : null;
    }
    const v = u.searchParams.get('v');
    if (v && /^[\w-]{11}$/.test(v)) return v;
    const m = u.pathname.match(/\/(?:shorts|embed|live|v)\/([\w-]{11})/);
    if (m) return m[1];
  } catch { /* not a url */ }
  return null;
}

/** 调 Innertube player API（经中转；默认 25s 超时防挂起） */
async function callPlayer(videoId, signal, visitorData) {
  const client = visitorData ? { ...CLIENT, visitorData } : CLIENT;
  const r = await relayFetch(EP_PLAYER, {
    method: 'POST',
    signal: signal ?? AbortSignal.timeout(25000),
    headers: {
      'content-type': 'application/json',
      'x-relay-ua': CLIENT_UA,
      'x-youtube-client-name': '101',
      'x-youtube-client-version': CLIENT.clientVersion,
    },
    body: JSON.stringify({
      context: { client },
      videoId,
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  });
  if (!r.ok) throw Object.assign(new Error(`player API HTTP ${r.status}`), { code: 'HTTP_ERROR' });
  const j = await r.json().catch(() => null);
  if (!j) throw Object.assign(new Error('player API 返回非 JSON'), { code: 'BAD_RESPONSE' });
  return j;
}

/** watchpage 上下文：visitorData + 内嵌 playerResponse（降级链数据源） */
async function getWatchpageContext(videoId, signal) {
  const html = await relayText(`https://www.youtube.com/watch?v=${videoId}&hl=en`, {
    headers: {
      'x-relay-ua': DESKTOP_UA,
      'x-relay-lang': 'en-US,en;q=0.9',
      'x-relay-cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+678',
    },
    signal: signal ?? AbortSignal.timeout(30000),
  });
  return {
    visitorData: html.match(/"visitorData":"([^"]+)"/)?.[1] || null,
    playerResponse: extractEmbeddedJson(html, /ytInitialPlayerResponse\s*=\s*/),
  };
}

function fmtExt(mime) {
  if (!mime) return 'bin';
  if (mime.includes('audio/mp4') || mime.includes('video/mp4')) return mime.startsWith('audio') ? 'm4a' : 'mp4';
  if (mime.includes('webm')) return 'webm';
  const m = mime.match(/\/([\w]+)/);
  return m ? m[1] : 'bin';
}

function humanSize(n) {
  n = Number(n) || 0;
  if (!n) return '';
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function indexedPlayback(format) {
  const codecs = format.mimeType?.match(/codecs="([^"]+)"/)?.[1];
  const byteRange = (range) => {
    if (!range || !/^\d+$/.test(range.start) || !/^\d+$/.test(range.end)) return '';
    return Number(range.start) <= Number(range.end) ? `${range.start}-${range.end}` : '';
  };
  const initialization = byteRange(format.initRange);
  const index = byteRange(format.indexRange);
  return codecs && initialization && index
    ? { codecs, initialization, index, bandwidth: Number(format.bitrate) || 1, width: Number(format.width) || 0 }
    : undefined;
}

function normalize(j, videoId) {
  const vd = j.videoDetails || {};
  const st = j.streamingData || {};
  const progressiveItags = new Set((st.formats || []).map((f) => Number(f.itag)));
  // contentLength/itag 在 InnerTube JSON 里是字符串（尤其 watchpage 降级链来源），统一数字化
  const all = [...(st.formats || []), ...(st.adaptiveFormats || [])]
    .filter((f) => f.url && !f.signatureCipher && !f.cipher)
    .map((f) => ({ ...f, itag: Number(f.itag), contentLength: Number(f.contentLength) || 0 }));
  const seen = new Set();
  const dedup = (list) => list.filter((f) => (seen.has(f.itag) ? false : (seen.add(f.itag), true)));
  const audio = dedup(all
    .filter((f) => String(f.mimeType || '').startsWith('audio'))
    .sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0)))
    .map((f) => ({
      itag: f.itag,
      kind: 'audio',
      mime: String(f.mimeType).split(';')[0],
      ext: fmtExt(f.mimeType),
      codec: /opus/.test(f.mimeType || '') ? 'Opus' : /mp4a/.test(f.mimeType || '') ? 'AAC' : '',
      kbps: Math.round((f.bitrate || 0) / 1000),
      size: f.contentLength,
      sizeText: humanSize(f.contentLength),
      url: f.url,
      playback: indexedPlayback(f),
    }));
  const video = dedup(all
    .filter((f) => String(f.mimeType || '').startsWith('video'))
    .sort((a, b) => (b.height || 0) - (a.height || 0)))
    .map((f) => ({
      itag: f.itag,
      kind: 'video',
      mime: String(f.mimeType).split(';')[0],
      ext: fmtExt(f.mimeType),
      height: f.height || 0,
      quality: f.qualityLabel || (f.height ? `${f.height}p` : ''),
      kbps: Math.round((f.bitrate || 0) / 1000),
      size: f.contentLength,
      sizeText: humanSize(f.contentLength),
      url: f.url,
      playback: indexedPlayback(f),
      // 注意：adaptive 视频流不含音轨
      muted: !progressiveItags.has(f.itag),
    }));
  const thumbs = vd.thumbnail?.thumbnails || [];
  const thumb = thumbs.length
    ? thumbs.reduce((a, b) => (b.width > a.width ? b : a)).url
    : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
  return {
    platform: 'youtube',
    videoId,
    title: vd.title || '',
    refUrl: `https://www.youtube.com/watch?v=${videoId}`,
    author: vd.author || '',
    durationSec: Number(vd.lengthSeconds) || 0,
    views: Number(vd.viewCount) || 0,
    thumb,
    audioFormats: audio,
    videoFormats: video,
    formatsCount: all.length,
  };
}

/**
 * 解析单个视频 → {videoId,title,author,durationSec,thumb,audioFormats,videoFormats}
 * 降级链（实测）：
 *  1. 裸 VISIONOS（快路径，多数视频直接通过）
 *  2. watchpage 提取 visitorData → VISIONOS+visitorData（穿过 LOGIN_REQUIRED 风控，实测含最难视频）
 *  3. watchpage 内嵌 playerResponse 直接用（formats 无加密时可用）
 */
export async function resolveVideo(videoId, signal) {
  let walledErr = null;

  // 1) 快路径
  try {
    return finalize(await callPlayer(videoId, signal), videoId);
  } catch (e) {
    if (e.name === 'AbortError' || e.code === 'HTTP_ERROR' || e.code === 'BAD_RESPONSE') throw e;
    walledErr = e;
  }

  // 2) watchpage 上下文
  let ctx;
  try {
    ctx = await getWatchpageContext(videoId, signal);
  } catch {
    throw walledErr; // watchpage 都拿不到 → 维持原始错误
  }

  // 2a) VISIONOS + visitorData
  if (ctx.visitorData) {
    try {
      return finalize(await callPlayer(videoId, signal, ctx.visitorData), videoId);
    } catch { /* 落到 2b */ }
  }

  // 2b) watchpage 内嵌 PR 直接用
  const pr = ctx.playerResponse;
  if (pr?.playabilityStatus?.status === 'OK') {
    try {
      return finalize(pr, videoId);
    } catch { /* 无可用格式 → 抛风控错误 */ }
  }
  throw walledErr;
}

function finalize(j, videoId) {
  const st = j.playabilityStatus || {};
  if (st.status !== 'OK') {
    const friendly = {
      LOGIN_REQUIRED: '这条视频触发了平台验证，暂时无法解析，请换一条试试',
      UNPLAYABLE: '这条视频不可播放（地区/版权限制或已下架）',
      ERROR: '这条视频解析失败，请稍后重试',
    };
    throw Object.assign(new Error(st.reason || st.status || 'unplayable'), {
      code: st.status || 'UNKNOWN',
      friendly: friendly[st.status] || '这条视频无法解析，请换一条试试',
    });
  }
  if (isLiveResponse(j)) {
    throw Object.assign(new Error('live stream'), {
      code: 'LIVE_STREAM',
      friendly: '这是直播流，暂不支持下载（直播回放上线后可下载）',
    });
  }
  const info = normalize(j, videoId);
  if (!info.audioFormats.length && !info.videoFormats.length) {
    throw Object.assign(new Error('no downloadable formats'), { code: 'NO_FORMATS', friendly: '没有可下载的格式' });
  }
  return validateFormats(info);
}

/** 直播流识别：正在直播（无时长 + 全部格式无 clen）；注意曾经的直播回放是正常 VOD，可下载 */
function isLiveResponse(j) {
  const vd = j.videoDetails || {};
  const sec = Number(vd.lengthSeconds) || 0;
  if (vd.isLive && !sec) return true;
  if (vd.isLiveContent && !sec) return true;
  const fmts = [...(j.streamingData?.formats || []), ...(j.streamingData?.adaptiveFormats || [])];
  return !sec && fmts.length > 0 && fmts.every((f) => !f.contentLength);
}

/** 未知尺寸（clen 缺失）的格式做 256KB 探活，截断流不进列表 */
async function probeFormat(url, size) {
  if (size) return true; // VOD 带 clen，可信
  const N = 262144;
  try {
    const r = await relayFetch(url, { headers: { range: `bytes=0-${N - 1}` }, signal: AbortSignal.timeout(15000) });
    if (r.status !== 206 && r.status !== 200) return false;
    const reader = r.body.getReader();
    let got = 0;
    while (got < N) { const { done, value } = await reader.read(); if (done) break; got += value.length; }
    try { await reader.cancel(); } catch { /* noop */ }
    return got >= N * 0.95;
  } catch { return false; }
}

async function validateFormats(info) {
  // 音频：优先保证最佳两条可用
  const audio = [];
  for (const f of info.audioFormats.slice(0, 3)) {
    if (await probeFormat(f.url, f.size)) audio.push(f);
  }
  const restAudio = info.audioFormats.filter((f) => !audio.includes(f));
  if (!audio.length && !restAudio.length) {
    throw Object.assign(new Error('audio formats failed probe'), {
      code: 'FORMATS_UNRELIABLE',
      friendly: '下载源暂时不稳定，请稍后重试',
    });
  }
  info.audioFormats = [...audio, ...restAudio];
  // 视频：最佳一条探活，不过则整组隐藏（音频是主路径）
  if (info.videoFormats.length) {
    const ok = await probeFormat(info.videoFormats[0].url, info.videoFormats[0].size);
    if (!ok) info.videoFormats = info.videoFormats.filter((f) => f.size); // 只留带 clen 的
  }
  return info;
}

function textOf(node) {
  if (!node) return '';
  if (node.simpleText) return node.simpleText;
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || '').join('');
  return '';
}

function bestThumb(thumbs) {
  if (!Array.isArray(thumbs) || !thumbs.length) return '';
  return thumbs.reduce((a, b) => ((b.width || 0) > (a.width || 0) ? b : a)).url || '';
}

function parseDuration(text) {
  const m = String(text || '').match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return 0;
  return (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3];
}

/**
 * 搜索：innertube search API（首选，DC IP 友好、结构稳定）→ results 页 HTML 降级
 * 返回 [{videoId,title,author,duration,durationSec,views,thumb}]
 */
export async function searchYouTube(query, signal) {
  try {
    return await searchInnertube(query, signal);
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    return searchHtml(query, signal); // innertube 不可用时退回页面抓取
  }
}

async function searchInnertube(query, signal) {
  const r = await relayFetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-relay-ua': DESKTOP_UA,
      'x-youtube-client-name': '1',
      'x-youtube-client-version': WEB_CLIENT.clientVersion,
    },
    body: JSON.stringify({ context: { client: WEB_CLIENT }, query }),
    signal: signal ?? AbortSignal.timeout(25000),
  });
  if (!r.ok) throw Object.assign(new Error(`search API ${r.status}`), { code: 'SEARCH_API' });
  const j = await r.json();
  const items = [];
  collectDeep(j, 'videoRenderer', (vr) => {
    if (!vr.videoId || !/^[\w-]{11}$/.test(vr.videoId)) return;
    if (items.some((x) => x.videoId === vr.videoId)) return;
    const duration = textOf(vr.lengthText);
    items.push({
      videoId: vr.videoId,
      title: textOf(vr.title),
      author: textOf(vr.ownerText) || textOf(vr.longBylineText),
      duration,
      durationSec: parseDuration(duration),
      views: textOf(vr.shortViewCountText),
      thumb: bestThumb(vr.thumbnail?.thumbnails),
    });
  });
  if (!items.length) throw Object.assign(new Error('innertube search empty'), { code: 'SEARCH_EMPTY' });
  return items;
}

async function searchHtml(query, signal) {
  const q = encodeURIComponent(query);
  const target = `https://www.youtube.com/results?search_query=${q}&sp=EgIQAQ%3D%3D&hl=en&gl=US`;
  const html = await (
    await relayFetch(target, {
      headers: {
        'x-relay-ua': DESKTOP_UA,
        'x-relay-lang': 'en-US,en;q=0.9',
        'x-relay-cookie': 'CONSENT=YES+cb.20210328-17-p0.en+FX+678',
      },
      signal: signal ?? AbortSignal.timeout(30000),
    })
  ).text();
  const data = extractEmbeddedJson(html, /var ytInitialData\s*=\s*/);
  if (!data) throw Object.assign(new Error('搜索页解析失败'), { code: 'SEARCH_PARSE' });
  const items = [];
  collectDeep(data, 'videoRenderer', (vr) => {
    if (!vr.videoId || !/^[\w-]{11}$/.test(vr.videoId)) return;
    if (items.some((x) => x.videoId === vr.videoId)) return;
    const duration = textOf(vr.lengthText);
    items.push({
      videoId: vr.videoId,
      title: textOf(vr.title),
      author: textOf(vr.ownerText) || textOf(vr.longBylineText),
      duration,
      durationSec: parseDuration(duration),
      views: textOf(vr.shortViewCountText),
      thumb: bestThumb(vr.thumbnail?.thumbnails),
    });
  });
  return items;
}
