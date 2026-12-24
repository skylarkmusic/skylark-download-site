/**
 * 平台路由表 —— 输入 → 引擎
 * 状态（2026-11-05 探针实测）：live=可解析可下载 / limited=平台风控或需登录（诚实标注）
 */
import { getVideoId, getPlaylistId, resolveVideo, resolvePlaylist } from './yt.js?v=1798085256';
import { resolveSoundCloud, searchSoundCloud } from './soundcloud.js?v=1798085256';
import { getTweetId, resolveTweet } from './twitter.js?v=1798085256';
import { resolveGeneric } from './generic.js?v=1798085256';
import { resolveTikTok } from './tiktok.js?v=1798085256';
import { resolveDailymotion, searchDailymotion } from './dailymotion.js?v=1798085256';
import { resolveInstagram } from './instagram.js?v=1798085256';
import { IS_EXT } from '../config.js?v=1798085256';

export const PLATFORMS = [
  { id: 'youtube', name: 'YouTube', status: 'live', search: true, example: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', exampleTitle: 'Me at the zoo' },
  { id: 'soundcloud', name: 'SoundCloud', status: 'live', search: true, example: 'https://soundcloud.com/forss/flickermood', exampleTitle: 'Flickermood' },
  { id: 'dailymotion', name: 'Dailymotion', status: IS_EXT ? 'live' : 'limited', search: IS_EXT, example: 'https://www.dailymotion.com/video/x8l2csk' },
  { id: 'x', name: 'X', status: 'live', search: false, example: 'https://x.com/SpaceX/status/2104560708969259344' },
  { id: 'tiktok', name: 'TikTok', status: IS_EXT ? 'live' : 'limited', search: false, note: '媒体需浏览器 cookie——安装扩展后即可下载', example: 'https://www.tiktok.com/@tiktok/video/7700680369246358815' },
  { id: 'instagram', name: 'Instagram', status: IS_EXT ? 'live' : 'limited', search: false, note: '需登录态——安装扩展并用你的登录状态下载', example: 'https://www.instagram.com/reel/CxAbCdEfGhI/' },
  { id: 'facebook', name: 'Facebook', status: 'limited', search: false, note: '需登录态，暂不支持（扩展版支持在路线图）', noteKey: 'note.fb' },
  { id: 'generic', name: '其他站点直链', nameKey: 'plat.generic', status: 'live', search: false, example: 'https://example.com/video.mp4' },
];

const DIRECT_MEDIA_RE = /\.(mp3|m4a|aac|mp4|m4v|webm|ogg|oga|opus|wav|flac|jpg|jpeg|png)(\?|#|$)/i;
const HOST = (s) => { try { return new URL(/^https?:\/\//.test(s) ? s : `https://${s}`).hostname.replace(/^www\./, ''); } catch { return ''; } };

export function detectPlatform(input) {
  const s = String(input || '').trim();
  if (!s) return { platform: null, message: '' };
  if (DIRECT_MEDIA_RE.test(s) && /^https?:\/\//.test(s)) return { platform: 'direct', message: '' };
  if (getPlaylistId(s)) return { platform: 'playlist', message: '' };
  if (getVideoId(s)) return { platform: 'youtube', message: '' };

  if (/^https?:\/\//.test(s)) {
    const h = HOST(s);
    if (/(^|\.)soundcloud\.com$|^on\.soundcloud\.com$|^snd\.sc$/.test(h)) return { platform: 'soundcloud', message: '' };
    if (/(^|\.)dailymotion\.com$|^dai\.ly$/.test(h)) return { platform: 'dailymotion', message: '' };
    if (/(^|\.)x\.com$|(^|\.)twitter\.com$/.test(h)) return { platform: 'x', message: '' };
    if (/(^|\.)tiktok\.com$|^vm\.tiktok\.com$/.test(h)) { const p = PLATFORMS.find((x) => x.id === 'tiktok'); return { platform: 'tiktok', message: p.note, messageKey: p.noteKey }; }
    if (/(^|\.)instagram\.com$/.test(h)) { const p = PLATFORMS.find((x) => x.id === 'instagram'); return { platform: 'instagram', message: p.note, messageKey: p.noteKey }; }
    if (/(^|\.)facebook\.com$|(^|\.)fb\.watch$|(^|\.)fb\.com$|(^|\.)facebook\.net$/.test(h)) { const p = PLATFORMS.find((x) => x.id === 'facebook'); return { platform: 'facebook', message: p.note, messageKey: p.noteKey }; }
    // 任意其他 URL → 通用抽取
    return { platform: 'generic', message: '' };
  }
  return { platform: 'search', message: '' };
}

/** 解析任意输入 → {kind:'video'|'playlist'|'direct'|'sc_playlist', ...} 或抛错(friendly) */
export async function resolveInput(input, signal) {
  const d = detectPlatform(input);
  const friendlyThrow = (msg, code) => { const e = new Error(msg); e.friendly = msg; e.code = code; throw e; };

  switch (d.platform) {
    case 'youtube': {
      const info = await resolveVideo(getVideoId(input), signal);
      return { kind: 'video', info };
    }
    case 'playlist': {
      const playlist = await resolvePlaylist(getPlaylistId(input), signal);
      return { kind: 'playlist', playlist };
    }
    case 'soundcloud': {
      const res = await resolveSoundCloud(input, signal);
      return res.kind === 'playlist' ? { kind: 'playlist', playlist: res } : { kind: 'video', info: res.info };
    }
    case 'x': {
      const info = await resolveTweet(input, signal);
      return { kind: 'video', info };
    }
    case 'tiktok': {
      const info = await resolveTikTok(input, signal);
      return { kind: 'video', info };
    }
    case 'dailymotion': {
      const info = await resolveDailymotion(input, signal);
      return { kind: 'video', info };
    }
    case 'instagram': {
      const info = await resolveInstagram(input, signal);
      return { kind: 'video', info };
    }
    case 'direct': {
      const u = new URL(input.trim());
      const name = decodeURIComponent(u.pathname.split('/').pop() || 'download');
      return { kind: 'direct', url: input.trim(), filename: name };
    }
    case 'generic': {
      const info = await resolveGeneric(input, signal);
      return { kind: 'video', info };
    }
    case 'facebook':
      friendlyThrow(d.message, 'PLATFORM_LIMITED');
    default:
      friendlyThrow('无法识别的输入，试试粘贴链接或直接搜索', 'UNRECOGNIZED');
  }
}

/** 搜索：platform='youtube'|'soundcloud' */
export async function searchPlatform(platform, query, signal) {
  if (platform === 'soundcloud') return searchSoundCloud(query, signal);
  if (platform === 'dailymotion') return searchDailymotion(query, signal);
  const { searchYouTube } = await import('./yt.js');
  return searchYouTube(query, signal);
}
