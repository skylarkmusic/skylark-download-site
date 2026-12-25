/**
 * Dailymotion 引擎 —— 仅扩展模式（EXT）
 * 链路（实测）：
 * - 搜索：api.dailymotion.com/videos?search=（公开，免登录）
 * - 解析：www.dailymotion.com/player/metadata/video/{id}（用户 IP + 用户 cookie，
 *         凭据/令牌与会话绑定——扩展直连天然满足；网页模式/跨 IP 均会 403）
 * - 媒体：qualities.auto[0].url = master m3u8 → variant m3u8 → **MPEG-TS 分段**
 *         → downloadHls 拼接 .ts → ffmpeg.wasm -c copy 转封装 .mp4
 * - 网页模式：不支持（中转已下线 + DM 域名在部分网络不可达），引导装扩展
 */
import { relayFetch, canonicalizeUrl, IS_EXT } from './relay.js?v=1798157445';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const API = 'https://api.dailymotion.com';
const PLAYER_META = 'https://www.dailymotion.com/player/metadata/video/';

const WEB_FIELDS = 'id,title,duration,thumbnail_360_url,owner.screenname,views_total';

export function getDmVideoId(input) {
  const s = String(input || '').trim();
  let m = s.match(/dailymotion\.com\/video\/([a-z0-9]{5,10})/i);
  if (m) return m[1];
  m = s.match(/dai\.ly\/([a-z0-9]{5,10})/i);
  return m ? m[1] : null;
}

function fmtDur(sec) {
  const m = Math.floor(sec / 60);
  return `${m}:${String(Math.round(sec % 60)).padStart(2, '0')}`;
}

/** 搜索（扩展模式可用；网页模式由 registry 引导装扩展） */
export async function searchDailymotion(query, signal) {
  const url = `${API}/videos?search=${encodeURIComponent(query)}&fields=${WEB_FIELDS}&limit=20&sort=relevance`;
  const r = await relayFetch(url, {
    headers: { 'x-relay-ua': UA, 'x-relay-lang': 'en-US,en;q=0.9' },
    signal: signal ?? AbortSignal.timeout(20000),
  });
  if (!r.ok) throw Object.assign(new Error(`dm search ${r.status}`), { code: 'DM_API', friendly: 'Dailymotion 搜索暂不可用' });
  const j = await r.json();
  return (j.list || []).map((v) => ({
    videoId: v.id,
    title: v.title,
    author: v.owner?.screenname || '',
    duration: fmtDur(v.duration || 0),
    durationSec: v.duration || 0,
    views: v.views_total ? `${v.views_total} views` : '',
    thumb: v.thumbnail_360_url || '',
    refUrl: `https://www.dailymotion.com/video/${v.id}`,
    platform: 'dailymotion',
  }));
}

/** 解析单视频 → {info}（扩展模式）。 qualities: {auto:[{type,url}], 1080:[...], 720:[...]} */
export async function resolveDailymotion(input, signal) {
  if (!IS_EXT) {
    throw Object.assign(new Error('dm needs extension'), {
      code: 'DM_NEEDS_EXT',
      friendly: 'Dailymotion 的流令牌与网络会话绑定——请在扩展版中使用（网页模式无法携带）',
    });
  }
  const url = await canonicalizeUrl(input);
  const vid = getDmVideoId(url) || getDmVideoId(input);
  if (!vid) throw Object.assign(new Error('not dm url'), { code: 'DM_URL', friendly: '不是有效的 Dailymotion 视频链接' });

  const metaUrl = `${PLAYER_META}${vid}`;
  const resp = await fetch(metaUrl, {
    headers: { 'accept': 'application/json', 'accept-language': 'en-US,en;q=0.9' },
    credentials: 'include', cache: 'no-store',
    signal: signal ?? AbortSignal.timeout(25000),
    redirect: 'follow',
  });
  if (resp.status === 403 || resp.status === 404) {
    throw Object.assign(new Error(`dm meta ${resp.status}`), {
      code: 'DM_META',
      friendly: '该视频不存在、地区受限或已被删除',
    });
  }
  const j = await resp.json().catch(() => null);
  if (!j || j.error) {
    throw Object.assign(new Error('dm meta error'), { code: 'DM_META', friendly: '该视频不可访问（地区限制或已删除）' });
  }
  const master = j.qualities?.auto?.[0]?.url;
  if (!master) throw Object.assign(new Error('no hls'), { code: 'NO_FORMATS', friendly: '该视频没有可下载的流' });

  // master m3u8 → 变体清单（各清晰度的媒体播放列表）
  const masterText = await (await fetch(master, { credentials: 'include', cache: 'no-store', signal: signal ?? AbortSignal.timeout(20000) })).text();
  const variants = [...masterText.matchAll(/#EXT-X-STREAM-INF:([^\n]*)\n([^\n#]+)/g)]
    .map((m) => {
      const res = m[1].match(/RESOLUTION=(\d+)x(\d+)/);
      return { w: +(res?.[1] || 0), h: +(res?.[2] || 0), url: new URL(m[2].trim(), master).href };
    })
    .sort((a, b) => b.h - a.h);
  if (!variants.length) throw Object.assign(new Error('no variants'), { code: 'DM_HLS', friendly: '未能解析出可用的清晰度' });

  const info = {
    platform: 'dailymotion',
    videoId: vid,
    title: j.title || `Dailymotion ${vid}`,
    author: j.owner?.screenname || '',
    durationSec: j.duration || 0,
    views: j.views_total || 0,
    thumb: j.thumbnails?.[Object.keys(j.thumbnails).pop()]?.url || j.thumbnail_1080_url || '',
    refUrl: url,
    audioFormats: [],
    videoFormats: [],
    formatsCount: 0,
  };
  let itag = 51000;
  // 只取前 3 档清晰度，分段清单在下载时展开
  for (const v of variants.slice(0, 3)) {
    info.videoFormats.push({
      itag: itag++,
      kind: 'video',
      mime: 'video/mp2t',
      ext: 'ts',
      quality: `${v.h}p`,
      height: v.h,
      size: 0, sizeText: '',
      url: v.url,
      direct: true,     // 分段 CDN 与用户网络直连
      hasAudio: true,
      container: 'ts',  // 下载后自动转封装 mp4
    });
  }
  info.formatsCount = info.videoFormats.length;
  if (!info.videoFormats.length) throw Object.assign(new Error('no formats'), { code: 'NO_FORMATS', friendly: '没有可下载的格式' });
  return info;
}
