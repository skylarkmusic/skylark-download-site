/**
 * 前端流式下载管线（多平台）
 * - 直连优先（direct:true 的格式：SC 分段 / X CDN / 通用直链），失败自动回落中转
 * - HLS 分段下载（SoundCloud）：init + 分段顺序拼接 = fMP4/m4a，无需转封装
 * - 桌面 Chrome/Edge: File System Access API 流式写盘；其他 blob 合并
 * - 恒带 Range 头（YT CDN 对无 Range 降速）；慢速自动重连；403 → URL_EXPIRED（上层重解析）
 */
import { relayFetch } from './relay.js?v=1798162871';

export function parseClen(url) {
  try { return Number(new URL(url).searchParams.get('clen')) || 0; } catch { return 0; }
}

export function sanitizeFilename(name, ext) {
  const base = String(name || 'download')
    .replace(/[\\/:*?"<>|\n\r\t]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return ext ? `${base}.${ext}` : base;
}

const SLOW_BPS = 80 * 1024;
const SLOW_WINDOW_MS = 8000;
const MAX_RETRIES = 2;

/** 直连优先、中转兜底的取流（direct 格式专用） */
async function smartFetch(url, { signal, direct, range }) {
  const headers = range ? { range } : {};
  if (direct) {
    try {
      return await fetch(url, { headers, signal, credentials: 'include', cache: 'no-store' });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // 直连失败（CORS/网络）→ 回落中转
    }
  }
  return relayFetch(url, { headers, signal });
}

/**
 * 流式下载（浏览器）。fileHandle 由调用方在用户手势内获得。
 * @param {{url:string, fileHandle?:FileSystemFileHandle, filename?:string, direct?:boolean,
 *          onProgress?:(p:{got:number,total:number,bps:number})=>void, signal?:AbortSignal}} o
 */
export async function downloadMedia(o) {
  const { url, fileHandle, filename = 'download', onProgress, signal, direct } = o;
  return withRetry(async () => {
    const writable = fileHandle ? await fileHandle.createWritable() : null;
    try {
      const result = await streamInto(url, {
        direct,
        onChunk: async (value) => { if (writable) await writable.write(value); },
        onFinish: async () => { if (writable) await writable.close(); },
        onProgress, signal,
      });
      return { ...result, savedVia: writable ? 'fsa' : 'blob-needed' };
    } catch (error) {
      await writable?.abort().catch(() => {});
      throw error;
    }
  });
}

/** blob 兜底（无 FSA API 环境） */
export async function downloadMediaToBlob(o) {
  const { url, filename = 'download', onProgress, signal, direct } = o;
  return withRetry(async () => {
    const chunks = [];
    return streamInto(url, {
      direct,
      onChunk: (value) => { chunks.push(value); },
      onFinish: async () => {
        const blob = new Blob(chunks);
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      },
      onProgress, signal,
    });
  });
}

/** 测试/无浏览器环境 */
export async function downloadToBuffer(url, { onProgress, signal, maxBytes = Infinity, direct } = {}) {
  return withRetry(async () => {
    const chunks = [];
    return streamInto(url, {
      direct,
      onChunk: (value) => { chunks.push(value); },
      onFinish: async () => ({ buf: concatU8(chunks) }),
      onProgress, signal, maxBytes,
    });
  });
}

/**
 * HLS 分段下载（SoundCloud）：init + segments 直连拉取 → 顺序拼接 → 落盘
 * @param {{fmt:{initUrl:?string, segmentUrls:string[], direct?:boolean},
 *          fileHandle?:FileSystemFileHandle, filename?:string,
 *          onProgress?:(p:{got:number,total:number,bps:number,seg:number,segs:number})=>void,
 *          signal?:AbortSignal}} o
 * @returns {Promise<{got:number,total:number,ms:number,segs:number}>}
 */
export async function downloadHls(o) {
  const { fmt, fileHandle, filename = 'download', onProgress, signal } = o;
  const urls = [...(fmt.initUrl ? [fmt.initUrl] : []), ...fmt.segmentUrls];
  const t0 = Date.now();
  const parts = [];
  let got = 0;
  let writable = null;
  try {
    if (fileHandle) writable = await fileHandle.createWritable();
    for (let i = 0; i < urls.length; i++) {
      const r = await smartFetch(urls[i], { signal, direct: fmt.direct !== false });
      if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status} @seg${i}`);
      const ab = await r.arrayBuffer();
      const u8 = new Uint8Array(ab);
      if (writable) await writable.write(u8);
      else parts.push(u8);
      got += u8.length;
      onProgress?.({ got, total: 0, bps: got / Math.max(0.001, (Date.now() - t0) / 1000), seg: i + 1, segs: urls.length });
    }
    if (writable) await writable.close();
    else {
      const blob = new Blob(parts);
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    }
    return { got, total: got, ms: Date.now() - t0, segs: urls.length };
  } catch (e) {
    if (writable) { try { await writable.abort(); } catch { /* noop */ } }
    throw e;
  }
}

/** 测试环境：HLS 拼接进内存 */
export async function downloadHlsToBuffer(fmt, { onProgress, signal } = {}) {
  const urls = [...(fmt.initUrl ? [fmt.initUrl] : []), ...fmt.segmentUrls];
  const t0 = Date.now();
  const chunks = [];
  let got = 0;
  for (let i = 0; i < urls.length; i++) {
    const r = await smartFetch(urls[i], { signal, direct: fmt.direct !== false });
    if (!r.ok && r.status !== 206) throw new Error(`HTTP ${r.status} @seg${i}`);
    const u8 = new Uint8Array(await r.arrayBuffer());
    chunks.push(u8);
    got += u8.length;
    onProgress?.({ got, total: 0, bps: 0, seg: i + 1, segs: urls.length });
  }
  return { buf: concatU8(chunks), got, ms: Date.now() - t0, segs: urls.length };
}

async function withRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await fn();
    } catch (e) {
      // 403 = URL 签名过期：重试无意义，直接抛给上层触发重解析
      if (e.name === 'AbortError' || e.__fatal) throw e;
      lastErr = e;
      if (attempt < MAX_RETRIES) await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/**
 * 分片并行下载（movana 同款思路：Range 切片 + 并发 worker + 顺序拼接）
 * 适用：已知大小的大文件（合成用的视频/音频流）。小文件自动退化为单流。
 * @param {{url:string, total?:number, chunkSize?:number, concurrency?:number,
 *          onProgress?:(p:{got:number,total:number,bps:number})=>void, signal?:AbortSignal}} o
 */
export async function downloadToBufferChunked(url, o = {}) {
  const { total: totalHint, chunkSize = 8 * 1048576, concurrency = 4, onProgress, signal } = o;

  // 总长度：优先调用方给（formats 自带 size/clen），否则 0-0 探测
  let total = totalHint || parseClen(url) || 0;
  if (!total) {
    const r0 = await relayFetch(url, { headers: { range: 'bytes=0-0' }, signal });
    const cr = r0.headers.get('content-range') || '';
    total = Number(cr.split('/')[1]) || 0;
    try { await r0.body?.cancel(); } catch { /* noop */ }
  }
  if (!total || total < chunkSize * 2) {
    return downloadToBuffer(url, { onProgress, signal });
  }

  const ranges = [];
  for (let s = 0; s < total; s += chunkSize) ranges.push([s, Math.min(s + chunkSize, total) - 1]);
  const parts = new Array(ranges.length);
  const t0 = Date.now();
  let got = 0;
  let idx = 0;
  const emit = () => onProgress?.({ got, total, bps: got / Math.max(0.001, (Date.now() - t0) / 1000) });

  async function worker() {
    while (idx < ranges.length) {
      const i = idx++;
      const [a, b] = ranges[i];
      await withRetry(async () => {
        const r = await relayFetch(url, { headers: { range: `bytes=${a}-${b}` }, signal });
        if (r.status !== 206 && r.status !== 200) {
          try { await r.body?.cancel(); } catch { /* noop */ }
          throw new Error(`HTTP ${r.status} @chunk${i}`);
        }
        const u8 = new Uint8Array(await r.arrayBuffer());
        parts[i] = u8;
        got += u8.length;
        emit();
      });
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, ranges.length) }, worker));
  if (parts.some((p) => !p)) throw new Error('分片缺失');
  return { buf: concatU8(parts), got, total, ms: Date.now() - t0 };
}

/** 核心取流：恒带 Range（YT 降速规避）；403 → URL_EXPIRED（不重试）；慢速检测 */
async function streamInto(url, { direct, onChunk, onFinish, onProgress, signal, maxBytes = Infinity }) {
  const r = await smartFetch(url, { signal, direct, range: 'bytes=0-' });
  if (r.status === 403 || r.status === 410) {
    try { await r.body?.cancel(); } catch { /* noop */ }
    throw mkFatal('下载链接已过期（403）', 'URL_EXPIRED');
  }
  if (!r.ok && r.status !== 206) {
    try { await r.body?.cancel(); } catch { /* noop */ }
    throw new Error(`HTTP ${r.status}`);
  }
  const total = parseClen(url) || Number(r.headers.get('content-length') || 0);
  const reader = r.body.getReader();
  const t0 = Date.now();
  let got = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      got += value.length;
      await onChunk(value);
      if (onProgress) onProgress({ got, total, bps: got / Math.max(0.001, (Date.now() - t0) / 1000) });
      if (got > maxBytes) { await reader.cancel(); break; }
      const el = Date.now() - t0;
      if (el > SLOW_WINDOW_MS && got / (el / 1000) < SLOW_BPS && (!total || got < total * 0.25)) {
        throw new Error('__SLOW_CONNECTION__');
      }
    }
    const extra = (await onFinish()) || {};
    return { got, total, ms: Date.now() - t0, ...extra };
  } catch (e) {
    try { await reader.cancel(); } catch { /* noop */ }
    if (e.name === 'AbortError') throw e;
    if (e.message === '__SLOW_CONNECTION__') throw e;
    throw e;
  }
}

function mkFatal(message, code) {
  const e = new Error(message);
  e.__fatal = true;
  e.code = code;
  return e;
}

function concatU8(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}
