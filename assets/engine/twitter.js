/**
 * X (Twitter) 引擎（浏览器侧）
 * 路线（2026-11-05 实测）：syndication tweet-result API（经中转，元数据小流量）
 * 媒体：video.twimg.com 回显 Origin → 浏览器直连下载
 */
import { relayFetch, relayJson, canonicalizeUrl } from './relay.js?v=1798085256';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** x.com/twitter.com/<user>/status/<id>（含 t.co 短链由 canonicalize 展开） */
export function getTweetId(input) {
  const s = String(input || '').trim();
  const m = s.match(/(?:^|https?:\/\/)(?:www\.|mobile\.)?(?:x|twitter)\.com\/[\w.]+\/status(?:es)?\/(\d{10,25})/i);
  return m ? m[1] : null;
}

export async function resolveTweet(input, signal) {
  const url = await canonicalizeUrl(input);
  const id = getTweetId(url) || getTweetId(input);
  if (!id) throw Object.assign(new Error('not a tweet url'), { code: 'X_URL', friendly: '不是有效的推文链接' });

  const j = await relayJson(`https://cdn.syndication.twimg.com/tweet-result?id=${id}&token=a&lang=en`, {
    headers: { 'x-relay-ua': UA },
    signal: signal ?? AbortSignal.timeout(20000),
  });
  if (!j || (!j.text && !j.mediaDetails)) {
    throw Object.assign(new Error('syndication empty'), { code: 'X_EMPTY', friendly: '推文不存在、受限或不含媒体' });
  }

  const photos = (j.mediaDetails || []).filter((m) => m.type === 'photo');
  const videos = (j.mediaDetails || []).filter((m) => m.type === 'video' || m.type === 'gif');
  const info = {
    platform: 'x',
    videoId: id,
    title: j.text?.slice(0, 120) || `推文 ${id}`,
    author: j.user?.name ? `${j.user.name} (@${j.user.screen_name})` : '',
    durationSec: 0,
    views: 0,
    thumb: photos[0]?.media_url_https || videos[0]?.media_url_https || '',
    refUrl: url,
    audioFormats: [],
    videoFormats: [],
    formatsCount: 0,
  };
  let itagSeq = 1;
  for (const v of videos) {
    const variants = (v.video_info?.variants || []).filter((x) => x.content_type === 'video/mp4');
    variants.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
    for (const x of variants.slice(0, 4)) {
      info.videoFormats.push({
        itag: 10000 + itagSeq++,
        kind: 'video',
        mime: 'video/mp4',
        ext: 'mp4',
        height: x.bitrate ? Math.round(Math.sqrt((x.bitrate * 16) / 9)) : 0, // 估算清晰度标签
        quality: `${Math.round((x.bitrate || 0) / 1000)}kbps`,
        kbps: Math.round((x.bitrate || 0) / 1000),
        size: 0, sizeText: '',
        url: x.url.replace(/\/itag\/\d+/, ''),
        direct: true, // video.twimg.com 回显 Origin
        hasAudio: true, // 推文 mp4 自带音轨
      });
    }
  }
  for (const p of photos.slice(0, 4)) {
    info.videoFormats.push({
      itag: 20000 + itagSeq++,
      kind: 'image',
      mime: 'image/jpeg',
      ext: 'jpg',
      quality: '图片',
      size: 0, sizeText: '',
      url: p.media_url_https,
      direct: true,
      hasAudio: false,
    });
  }
  if (!info.videoFormats.length) {
    throw Object.assign(new Error('no media'), { code: 'NO_FORMATS', friendly: '这条推文没有可下载的视频或图片' });
  }
  info.formatsCount = info.videoFormats.length;
  return info;
}
