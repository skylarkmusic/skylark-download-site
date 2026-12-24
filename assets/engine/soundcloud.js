/**
 * SoundCloud 引擎（浏览器侧）
 * 路线（2026-11-05 探针实测）：
 * - 元数据：api-v2（经中转，页面→asset→client_id 三跳获取，24h 缓存）
 * - 媒体：progressive 已全面下线 → HLS(fMP4) 分段，CDN 开 ACAO:* → 浏览器直连，
 *   init(EXT-X-MAP) + 分段顺序拼接 = 合法 m4a，无需转封装
 * - 搜索：api-v2 search/tracks
 */
import { relayFetch, relayText, relayJson, canonicalizeUrl } from './relay.js?v=1798085256';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const API = 'https://api-v2.soundcloud.com';

let clientId = null;
let clientIdAt = 0;
const CLIENT_ID_TTL = 24 * 3600 * 1000;

async function getClientId(signal) {
  if (clientId && Date.now() - clientIdAt < CLIENT_ID_TTL) return clientId;
  const html = await relayText('https://soundcloud.com/', { headers: { 'x-relay-ua': UA }, signal: signal ?? AbortSignal.timeout(20000) });
  const assets = [...new Set([...html.matchAll(/https:\/\/a-v2\.sndcdn\.com\/assets\/[\w.-]+\.js/g)].map((m) => m[0]))];
  for (const a of assets) {
    const js = await relayText(a, { headers: { 'x-relay-ua': UA }, signal: signal ?? AbortSignal.timeout(20000) });
    const m = js.match(/client_id[^a-zA-Z0-9]{0,5}["']?([a-zA-Z0-9]{28,40})/);
    if (m) {
      clientId = m[1];
      clientIdAt = Date.now();
      return clientId;
    }
  }
  throw Object.assign(new Error('client_id not found'), { code: 'SC_CLIENT_ID', friendly: 'SoundCloud 接口密钥获取失败，请稍后重试' });
}

async function api(path, params, signal, noCache = false) {
  const cid = await getClientId(signal);
  const url = `${API}${path}?${new URLSearchParams({ ...params, client_id: cid })}`;
  const r = await relayFetch(url, {
    headers: { 'x-relay-ua': UA, ...(noCache ? { 'x-relay-no-cache': '1' } : {}) },
    signal: signal ?? AbortSignal.timeout(25000),
  });
  if (r.status === 401 || r.status === 403) {
    // client_id 失效 → 强制刷新一次
    clientId = null;
    if (!noCache) return api(path, params, signal, true);
  }
  if (!r.ok) throw Object.assign(new Error(`api ${r.status}`), { code: 'SC_API', friendly: 'SoundCloud 接口暂时不可用' });
  return r.json();
}

function artworkBigger(url) {
  return url ? url.replace(/-(large|t\d+x\d+)\./, '-t500x500.') : '';
}
function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, '0')}`;
}

/** 解析曲目/歌单 → {kind:'track'|'playlist', ...} */
export async function resolveSoundCloud(inputUrl, signal) {
  const url = await canonicalizeUrl(inputUrl); // on.soundcloud.com 短链 → 终址
  const data = await api('/resolve', { url }, signal);
  if (data.kind === 'playlist') {
    return {
      kind: 'playlist',
      platform: 'soundcloud',
      title: data.title || 'SoundCloud 歌单',
      items: (data.tracks || [])
        .filter((t) => t?.title && t.permalink_url)
        .map((t) => ({
          videoId: String(t.id),
          title: t.title,
          author: t.user?.username || '',
          duration: fmtDur(t.duration || 0),
          refUrl: t.permalink_url,
        })),
    };
  }
  if (data.kind !== 'track') {
    throw Object.assign(new Error('unsupported kind: ' + data.kind), { code: 'SC_KIND', friendly: '该链接不是曲目或歌单' });
  }
  const info = trackToInfo(data);
  if (!info.audioFormats.length) throw Object.assign(new Error('no formats'), { code: 'NO_FORMATS', friendly: '该曲目没有可下载的音频流' });
  return { kind: 'track', info };
}

function trackToInfo(t) {
  const info = {
    platform: 'soundcloud',
    videoId: String(t.id),
    title: t.title || '',
    author: t.user?.username || '',
    durationSec: Math.round((t.duration || 0) / 1000),
    views: t.playback_count || 0,
    thumb: artworkBigger(t.artwork_url || t.user?.avatar_url),
    refUrl: t.permalink_url,
    audioFormats: [],
    videoFormats: [],
    formatsCount: 0,
  };
  const trans = (t.media?.transcodings || []).filter((x) => x.format?.protocol === 'hls' && /mp4/.test(x.format.mime_type || ''));
  // preset: aac_160k > aac_96k，丢弃 abr_sq（master playlist）
  const rank = { aac_160k: 3, aac_128k: 2, aac_64k: 1, aac_96k: 1 };
  trans.sort((a, b) => (rank[b.preset] || 0) - (rank[a.preset] || 0));
  for (const tr of trans.slice(0, 2)) {
    info.audioFormats.push({
      itag: tr.preset,
      kind: 'audio',
      hlsApiUrl: tr.url, // 待 client_id 换 playlist
      mime: tr.format.mime_type,
      ext: 'm4a',
      codec: 'AAC',
      kbps: Number((tr.preset || '').match(/\d+/)?.[0]) || 0,
      size: 0, sizeText: '',
      segments: 0, // 填充后显示
      direct: true, // 分段 CDN 开 ACAO:*，浏览器直连
    });
  }
  return info;
}

export async function soundCloudPlaylistUrl(format, signal) {
  const clientId = await getClientId(signal);
  const api = new URL(format.hlsApiUrl);
  api.searchParams.set('client_id', clientId);
  const playlist = await relayJson(api.href, {
    headers: { 'x-relay-ua': UA },
    signal: signal ?? AbortSignal.timeout(20000),
  });
  return playlist.url;
}

/** 把 audioFormat 的 hlsApiUrl 展开成可执行下载计划 {initUrl, segmentUrls[]}（经中转取 playlist JSON 与 m3u8） */
export async function expandHlsPlan(fmt, signal) {
  if (fmt.initUrl) return fmt;
  const playlistUrl = await soundCloudPlaylistUrl(fmt, signal);
  const m3u8 = await relayText(playlistUrl, { headers: { 'x-relay-ua': UA }, signal: signal ?? AbortSignal.timeout(20000) });
  const lines = m3u8.split('\n').map((l) => l.trim()).filter(Boolean);
  const initUrl = (m3u8.match(/#EXT-X-MAP:URI="([^"]+)"/) || [])[1];
  const segs = lines.filter((l) => !l.startsWith('#') && l !== initUrl)
    .map((l) => (l.startsWith('http') ? l : new URL(l, playlistUrl).href));
  if (!segs.length) throw Object.assign(new Error('empty hls'), { code: 'SC_HLS', friendly: '音频流分段为空' });
  fmt.initUrl = initUrl ? (initUrl.startsWith('http') ? initUrl : new URL(initUrl, playlistUrl).href) : null;
  fmt.segmentUrls = segs;
  fmt.segments = segs.length;
  fmt.sizeText = `${segs.length} 段`;
  return fmt;
}

/** 搜索曲目 → 卡片数组（与 YouTube 卡片同构，refUrl 指向 permalink） */
export async function searchSoundCloud(query, signal) {
  const j = await api('/search/tracks', { q: query, limit: 20 }, signal);
  return (j.collection || []).map((t) => ({
    videoId: String(t.id),
    title: t.title,
    author: t.user?.username || '',
    duration: fmtDur(t.duration || 0),
    durationSec: Math.round((t.duration || 0) / 1000),
    views: t.playback_count ? `${(t.playback_count / 1000).toFixed(0)}K 播放` : '',
    thumb: artworkBigger(t.artwork_url || t.user?.avatar_url),
    refUrl: t.permalink_url,
    platform: 'soundcloud',
  }));
}
