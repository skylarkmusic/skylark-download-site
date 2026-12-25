/**
 * Instagram 引擎 —— 能力随模式伸缩
 * - 解析：/p/<code>/ 或 /reel/<code>/ → api/v1/media/{code}/info（x-ig-app-id 用官方 web 值）
 * - 扩展模式：credentials:'include' 带用户登录态（公开帖无需登录，私密/受限帖需要）
 *   —— 业界扩展标准做法
 * - 网页模式：api 通常要求登录 → 友好报错引导装扩展
 */
import { relayFetch, relayText, canonicalizeUrl, IS_EXT } from './relay.js?v=1798162871';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const IG_APP_ID = '936619743392459'; // instagram.com web 官方 app id（公开常量）

export function getIgShortcode(input) {
  const s = String(input || '').trim();
  const m = s.match(/instagram\.com\/(?:[\w.]+\/)?(?:p|reel|reels|tv)\/([\w-]{9,15})/i);
  return m ? m[1] : null;
}

async function igApi(path, referer, signal) {
  const headers = {
    'x-ig-app-id': IG_APP_ID,
    'x-requested-with': 'XMLHttpRequest',
    accept: '*/*',
    referer,
    'x-relay-ua': UA,
  };
  const r = await relayFetch(`https://www.instagram.com${path}`, {
    headers, signal: signal ?? AbortSignal.timeout(25000),
  });
  if (r.status === 401 || r.status === 403) {
    throw Object.assign(new Error(`ig auth ${r.status}`), {
      code: 'IG_AUTH',
      friendly: IS_EXT
        ? '需要 Instagram 登录：请先在浏览器里登录 Instagram（扩展会自动使用你的登录状态），然后重试'
        : 'Instagram 接口需要登录态——网页模式无法携带，请安装浏览器扩展（用你自己的登录状态下载）',
    });
  }
  if (!r.ok) throw Object.assign(new Error(`ig api ${r.status}`), { code: 'IG_API', friendly: 'Instagram 接口暂时不可用' });
  return r.json();
}

export async function resolveInstagram(input, signal) {
  const url = await canonicalizeUrl(input);
  const code = getIgShortcode(url) || getIgShortcode(input);
  if (!code) throw Object.assign(new Error('not ig post'), { code: 'IG_URL', friendly: '不是有效的 Instagram 帖子/Reel 链接' });

  // 短码 → media id（先拿页面确认可达并提取 id；web 页 og 标签亦可用）
  const pageHtml = await relayText(`https://www.instagram.com/reel/${code}/`, {
    headers: { 'x-relay-ua': UA, 'x-relay-lang': 'en-US,en;q=0.9' },
    signal: signal ?? AbortSignal.timeout(25000),
  });
  const mediaId = pageHtml.match(/"media_id":"(\d+)"/)?.[1]
    || pageHtml.match(/instagram\.com\/api\/v1\/media\/(\d+)\/info/)?.[1];
  const ogTitle = pageHtml.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']{0,120})["']/i)?.[1] || '';
  const ogImage = pageHtml.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)?.[1] || '';

  // 无 mediaId 且页面不含帖子结构 → 多半被重定向到登录页（未登录环境）
  if (!mediaId && !/og:title|"shortcode"/.test(pageHtml)) {
    throw Object.assign(new Error('ig login wall'), {
      code: 'IG_AUTH',
      friendly: IS_EXT
        ? '需要 Instagram 登录：请先在浏览器里登录 Instagram（扩展会自动使用你的登录状态），然后重试'
        : 'Instagram 需要登录态——网页模式无法携带，请安装浏览器扩展（用你自己的登录状态下载）',
    });
  }

  if (!IS_EXT) {
    // 网页模式：先试 og:video 直链（部分公开帖可命中）；没有就引导扩展
    const ogVideo = pageHtml.match(/<meta[^>]+property=["']og:video["'][^>]+content=["']([^"']+)["']/i)?.[1];
    if (ogVideo) {
      return {
        platform: 'instagram',
        videoId: code,
        title: ogTitle || `Instagram ${code}`,
        author: '',
        durationSec: 0, views: 0,
        thumb: ogImage, refUrl: url,
        audioFormats: [],
        videoFormats: [{
          itag: 42001, kind: 'video', mime: 'video/mp4', ext: 'mp4',
          quality: '页面直链', size: 0, sizeText: '', url: ogVideo, direct: false, hasAudio: true,
        }],
        formatsCount: 1,
      };
    }
    throw Object.assign(new Error('ig needs cookies'), {
      code: 'IG_NEEDS_EXT',
      friendly: 'Instagram 需要登录态（网页模式无法携带 cookie）。安装浏览器扩展后，用你自己的登录状态即可下载',
    });
  }

  // 扩展模式：cookie 自动携带
  const j = mediaId
    ? await igApi(`/api/v1/media/${mediaId}/info/`, url, signal)
    : await (async () => {
      // media_id 缺失 → 用 web api 的短码查询端点
      const r = await relayFetch(`https://www.instagram.com/api/v1/media/info/?shortcode=${code}`, {
        headers: { 'x-ig-app-id': IG_APP_ID, 'x-requested-with': 'XMLHttpRequest', accept: '*/*', referer: url, 'x-relay-ua': UA },
        signal: signal ?? AbortSignal.timeout(25000),
      });
      if (r.status === 401 || r.status === 403) throw Object.assign(new Error('ig auth'), { code: 'IG_AUTH', friendly: '需要 Instagram 登录：先在浏览器登录 Instagram 再重试' });
      if (!r.ok) throw Object.assign(new Error(`ig api ${r.status}`), { code: 'IG_API', friendly: 'Instagram 接口暂时不可用' });
      return r.json();
    })();

  const item = j.items?.[0];
  if (!item) throw Object.assign(new Error('ig empty'), { code: 'IG_EMPTY', friendly: '帖子不存在或不可访问' });

  const info = {
    platform: 'instagram',
    videoId: code,
    title: (item.caption?.text || ogTitle || `Instagram ${code}`).slice(0, 120),
    author: item.user?.username || '',
    durationSec: Math.round(item.video_duration || 0),
    views: item.play_count || 0,
    thumb: ogImage || item.image_versions2?.candidates?.[0]?.url || '',
    refUrl: url,
    audioFormats: [],
    videoFormats: [],
    formatsCount: 0,
  };
  let itag = 41100;
  for (const v of (item.video_versions || []).slice(0, 3)) {
    info.videoFormats.push({
      itag: itag++,
      kind: 'video',
      mime: 'video/mp4',
      ext: 'mp4',
      quality: `${v.width || '?'}x${v.height || '?'}${itag === 41101 ? ' · 最高画质' : ''}`,
      size: 0, sizeText: '',
      url: v.url,
      direct: true,
      hasAudio: true,
    });
  }
  for (const c of (item.image_versions2?.candidates || []).slice(0, 2)) {
    info.videoFormats.push({
      itag: itag++, kind: 'image', mime: 'image/jpeg', ext: 'jpg',
      quality: '图片', size: 0, sizeText: '', url: c.url, direct: true,
    });
  }
  info.formatsCount = info.videoFormats.length;
  if (!info.videoFormats.length) {
    throw Object.assign(new Error('no ig media'), { code: 'NO_FORMATS', friendly: '这条帖子没有可下载的视频或图片' });
  }
  return info;
}
