/**
 * 通用抽取器（T2 路线第一步）：任意网页 → og:video/og:audio/video[src]/source[src]/audio[src]
 * 过滤规则：仅接受"媒体直链"（扩展名判定），排除 player/embed 类 URL
 */
import { relayText, canonicalizeUrl } from './relay.js?v=1798085256';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const MEDIA_EXT = /\.(mp4|m4v|mov|webm|mkv|mp3|m4a|aac|ogg|oga|opus|wav|flac)(\?|#|$)/i;
const PLAYER_HOST_RE = /player\.|embed\.|\/embed\/|\/player\/|iframe/i;

/** 从 HTML 抽取候选媒体直链（导出供测试） */
export function extractMediaCandidates(html, baseUrl) {
  const out = [];
  const push = (raw, source) => {
    if (!raw) return;
    let u;
    try { u = new URL(raw.replace(/&amp;/g, '&'), baseUrl).href; } catch { return; }
    if (!/^https?:/.test(u)) return;
    if (PLAYER_HOST_RE.test(u)) return;
    if (!MEDIA_EXT.test(u)) return;
    if (!out.some((x) => x.url === u)) out.push({ url: u, source });
  };
  // og:video / og:audio meta
  for (const m of html.matchAll(/<meta[^>]+property=["'](?:og:video(?::secure_url|:url)?|og:audio(?::secure_url|:url)?)["'][^>]+content=["']([^"']+)["']/gi)) push(m[1], 'og');
  for (const m of html.matchAll(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["'](?:og:video|og:audio)/gi)) push(m[1], 'og');
  // <video src> / <video><source src>
  for (const m of html.matchAll(/<video[^>]+\bsrc=["']([^"']+)["']/gi)) push(m[1], 'video');
  for (const m of html.matchAll(/<(?:video|audio)[^>]*>[\s\S]*?<source[^>]+\bsrc=["']([^"']+)["']/gi)) push(m[1], 'source');
  // <audio src>
  for (const m of html.matchAll(/<audio[^>]+\bsrc=["']([^"']+)["']/gi)) push(m[1], 'audio');
  return out;
}

function extOf(url) {
  const m = url.match(MEDIA_EXT);
  return m ? m[1].toLowerCase() : 'bin';
}

export async function resolveGeneric(inputUrl, signal) {
  const url = await canonicalizeUrl(inputUrl);
  let html;
  try {
    html = await relayText(url, {
      headers: { 'x-relay-ua': UA, 'x-relay-lang': 'en-US,en;q=0.9' },
      signal: signal ?? AbortSignal.timeout(25000),
    });
  } catch {
    throw Object.assign(new Error('page fetch failed'), { code: 'GEN_FETCH', friendly: '目标页面无法访问' });
  }
  const cands = extractMediaCandidates(html, url);
  if (!cands.length) {
    throw Object.assign(new Error('no media found'), {
      code: 'NO_FORMATS',
      friendly: '该页面没有发现可直接下载的媒体（可能需要专用解析或登录），暂不支持',
    });
  }
  const ogTitle = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']{0,120})["']/i)?.[1]
    || html.match(/<title>([^<]{1,120})<\/title>/i)?.[1] || '媒体文件';
  const ogImage = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';
  const info = {
    platform: 'generic',
    videoId: '',
    title: ogTitle.trim(),
    author: new URL(url).hostname,
    durationSec: 0,
    views: 0,
    thumb: ogImage,
    refUrl: url,
    audioFormats: cands.filter((c) => /^(mp3|m4a|aac|ogg|oga|opus|wav|flac)$/.test(extOf(c.url))).map((c, i) => ({
      itag: 31000 + i, kind: 'audio', mime: `audio/${extOf(c.url)}`, ext: extOf(c.url),
      codec: '', kbps: 0, size: 0, sizeText: '', url: c.url, direct: true,
    })),
    videoFormats: cands.filter((c) => /^(mp4|m4v|mov|webm|mkv)$/.test(extOf(c.url))).map((c, i) => ({
      itag: 32000 + i, kind: 'video', mime: `video/${extOf(c.url)}`, ext: extOf(c.url),
      quality: c.source === 'og' ? '页面主视频' : '内嵌视频',
      size: 0, sizeText: '', url: c.url, direct: true, muted: false,
    })),
    formatsCount: cands.length,
  };
  if (!info.audioFormats.length && !info.videoFormats.length) {
    throw Object.assign(new Error('no formats'), { code: 'NO_FORMATS', friendly: '没有可下载的格式' });
  }
  return info;
}
