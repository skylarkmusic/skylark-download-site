/**
 * TikTok 引擎 —— 能力随模式伸缩
 * - 元数据（两模式）：视频页 UNIVERSAL_DATA（实测可读）→ desc/playAddr/作者/封面
 * - 媒体：
 *   · 扩展模式：credentials:'include' 带浏览器 cookie 罐（访问过 TikTok 就有 ttwid；
 *     登录则可拿登录可见内容）→ 直连 CDN。业界扩展（Video DownloadHelper 等）同做法
 *   · 网页模式：媒体 CDN 需 challenge cookie（JS 求解，yt-dlp 用 Python 实现），无解 → 友好报错引导装扩展
 */
import { extDirect, canonicalizeUrl, IS_EXT } from './relay.js?v=1795926099';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

export function getTikTokVideoId(input) {
  const s = String(input || '').trim();
  let m = s.match(/tiktok\.com\/@[\w.\-]+\/video\/(\d{15,25})/i);
  if (m) return m[1];
  m = s.match(/tiktok\.com\/(?:v|embed)\/(\d{15,25})/i); // vm.tiktok.com 短链先 canonicalize
  return m ? m[1] : null;
}

function parseUniversalData(html) {
  const m = html.match(/<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function findItemData(ud) {
  let item = null;
  (function walk(n) {
    if (item || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const x of n) walk(x); return; }
    if (n.id && n.video?.playAddr) { item = n; return; }
    for (const v of Object.values(n)) walk(v);
  })(ud);
  return item;
}

export async function resolveTikTok(input, signal) {
  const url = await canonicalizeUrl(input); // vm.tiktok.com 短链 → 终址
  const vid = getTikTokVideoId(url) || getTikTokVideoId(input);
  if (!vid && !/tiktok\.com\/@/.test(url)) {
    throw Object.assign(new Error('not tiktok video'), { code: 'TT_URL', friendly: '不是有效的 TikTok 视频链接' });
  }
  const pageUrl = vid ? (url.match(/\/video\/\d+/) ? url : `https://www.tiktok.com/@tiktok/video/${vid}`) : url;
  // 扩展模式：直接 fetch（DNR 剥 Origin + 设 Referer 后，实测与 yt-dlp 等价：初始 HTML 即含数据）
  // 网页模式：无中转通道，引导装扩展
  let html;
  if (IS_EXT) {
    html = await extDirect(pageUrl, {
      headers: { 'accept': 'text/html', 'x-relay-lang': 'en-US,en;q=0.9' },
      signal: signal ?? AbortSignal.timeout(25000),
    }).then((r) => {
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { code: 'DM_META' });
      return r.text();
    });
  } else {
    throw Object.assign(new Error('dm needs extension'), {
      code: 'TT_NEEDS_EXT',
      friendly: 'TikTok 需在扩展版中使用（媒体令牌与浏览器会话绑定）',
    });
  }
  const ud0 = parseUniversalData(html);
  const item = ud0 && findItemData(ud0);
  if (!item) {
    throw Object.assign(new Error('universal data missing'), {
      code: 'TT_BLOCKED',
      friendly: 'TikTok 页面提取失败：请确认浏览器能正常刷 TikTok（必要时先登录），然后重试',
    });
  }
  const playAddr = (item.video?.playAddr || '').replaceAll('\\u002F', '/');
  const info = {
    platform: 'tiktok',
    videoId: String(item.id || vid || ''),
    title: (item.desc || 'TikTok 视频').slice(0, 120),
    author: item.author?.nickname || item.author?.uniqueId || '',
    durationSec: Math.round(item.video?.duration || 0),
    views: item.stats?.playCount || 0,
    thumb: item.video?.cover || item.video?.originCover || '',
    refUrl: pageUrl,
    audioFormats: [],
    videoFormats: [],
    formatsCount: 0,
  };
  const directMedia = IS_EXT && playAddr;
  if (directMedia) {
    info.videoFormats.push({
      itag: 41001,
      kind: 'video',
      mime: 'video/mp4',
      ext: 'mp4',
      quality: '原画（含音轨）',
      size: 0, sizeText: '',
      url: playAddr,
      direct: true,
      hasAudio: true,
    });
  }
  info.formatsCount = info.videoFormats.length;
  if (!info.videoFormats.length) {
    throw Object.assign(new Error('tiktok media needs cookies'), {
      code: 'TT_NEEDS_EXT',
      friendly: 'TikTok 媒体需要浏览器 cookie（防机器人）。安装官方扩展后即可用你的浏览器环境直接下载',
    });
  }
  return info;
}
