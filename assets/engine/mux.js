/**
 * 音视频本地合成（ffmpeg.wasm，纯前端）
 *
 * 实现说明（2026-11-05 实测踩坑）：
 * - 不用 @ffmpeg/ffmpeg 官方类：它的 Worker 以 {type:'module'} 从 blob URL 启动，
 *   ESM 相对 import 在 blob 基址下无法解析，在 WKWebView 等环境静默挂起（load 永不返回）
 * - 改为自建经典 Worker（无 import，字符串内联），importScripts(core) + createFFmpegCore
 *   直驱 @ffmpeg/core（该路径已在 WKWebView 实测走通：importScripts→factory→core-ready）
 * - 合成用 -c copy（只封装不转码），秒级完成；引擎 ~31MB 从公共 CDN 懒加载，HTTP 缓存后无感
 */
import { downloadToBufferChunked } from './download.js?v=1798162871';

// 引擎文件随包分发（CWS 政策：扩展禁止远程托管代码）——本地路径，网页/扩展双模式通用
const LOAD_TIMEOUT_MS = 150000;

/** 给视频流挑容器匹配的音轨（YT 总是同时提供 m4a+opus，正常都能配对） */
export function pickAudioForVideo(videoFmt, audioFormats) {
  if (!audioFormats?.length) return null;
  const want = videoFmt.ext === 'mp4' ? 'm4a' : 'webm';
  return audioFormats.find((f) => f.ext === want) || audioFormats[0];
}

/** 输出容器：同容器配对直接 copy；跨容器（罕见）统一进 mp4 */
export function combinedExtFor(videoFmt, audioFmt) {
  if (videoFmt.ext === 'webm' && audioFmt.ext === 'webm') return 'webm';
  return 'mp4';
}

class FFClient {
  constructor(workerUrl) {
    this.seq = 0;
    this.pending = new Map();
    // 真实文件 Worker（CSP 'self' 合规；blob worker 在扩展页会被 CSP 拦截）
    this.worker = new Worker(workerUrl, { type: 'classic' });
    this.dead = new Promise((_, reject) => {
      this.worker.onerror = (e) => reject(new Error('worker 启动失败: ' + (e.message || 'unknown')));
    });
    this.worker.onmessage = ({ data }) => {
      const p = this.pending.get(data.id);
      if (!p) return;
      this.pending.delete(data.id);
      if (data.error) p.reject(new Error(String(data.error)));
      else p.resolve(data.data);
    };
  }
  call(type, data, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, data }, transfer);
    });
  }
  /** @param {string} coreURL @param {string} wasmURL（均为 blob:） */
  load(coreURL, wasmURL) { return this.call('LOAD', { coreURL, wasmURL }); }
  writeFile(path, u8) { return this.call('WRITE_FILE', { path, data: u8 }, [u8.buffer]); }
  readFile(path) { return this.call('READ_FILE', { path }); }
  deleteFile(path) { return this.call('DELETE_FILE', { path }); }
  /** @returns {Promise<number>} ffmpeg 退出码，0 = 成功 */
  exec(args) { return this.call('EXEC', { args }); }
  terminate() {
    try { this.worker.terminate(); } catch { /* noop */ }
    for (const { reject } of this.pending.values()) reject(new Error('terminated'));
    this.pending.clear();
  }
}

let ffClient = null;
let ffLoading = null;
let muxQueue = Promise.resolve(); // 单实例串行执行

/** 懒加载引擎：双 CDN 容灾 + 超时守卫（绝不无限挂起） */
export async function loadFFmpeg() {
  if (ffClient) return ffClient;
  if (ffLoading) return ffLoading;
  ffLoading = (async () => {
    try {
      // 全部为包内同源真实文件（CSP 合规 + 商店"无远程代码"合规）
      const coreURL = new URL('../ffmpeg/ffmpeg-core.js', import.meta.url).href;
      const wasmURL = new URL('../ffmpeg/ffmpeg-core.wasm', import.meta.url).href;
      const workerURL = new URL('ff-worker.js', import.meta.url).href;
      const client = new FFClient(workerURL);
      await Promise.race([
        client.load(coreURL, wasmURL),
        client.dead,
        new Promise((_, rej) => setTimeout(() => rej(new Error('引擎加载超时')), LOAD_TIMEOUT_MS)),
      ]);
      ffClient = client;
      return client;
    } catch (e) {
      ffLoading = null;
      throw new Error(`合成引擎加载失败：${e?.message || e}`);
    }
  })();
  return ffLoading;
}

/**
 * 下载视频+音频两条流 → 本地合成 → 返回输出文件的 Uint8Array
 * @param {{video:{url,size,ext}, audio:{url,size,ext}, signal?:AbortSignal,
 *          onPhase?:(label:string)=>void,
 *          onProgress?:(p:{got:number,total:number,bps:number})=>void}} o
 * @returns {Promise<{data:Uint8Array, ext:string}>}
 */
export async function muxVideoAudio(o) {
  const { video, audio, signal, onPhase, onProgress } = o;
  const outExt = combinedExtFor(video, audio);

  onPhase?.('下载音视频流（分片并行）…');
  const t0 = Date.now();
  let vg = 0, ag = 0;
  const totalHint = (video.size || 0) + (audio.size || 0);
  const prog = () => onProgress?.({
    got: vg + ag, total: totalHint || vg + ag,
    bps: (vg + ag) / Math.max(0.001, (Date.now() - t0) / 1000),
  });
  // movana 同款：双流并行 + 内部分片并发（chunk 8MB × 4 路）
  const [vRes, aRes] = await Promise.all([
    downloadToBufferChunked(video.url, { total: video.size, signal, onProgress: (p) => { vg = p.got; prog(); } }),
    downloadToBufferChunked(audio.url, { total: audio.size, signal, onProgress: (p) => { ag = p.got; prog(); } }),
  ]);

  onPhase?.('加载合成引擎…');
  const ffmpeg = await loadFFmpeg();

  onPhase?.('本地合成中…');
  const id = Math.random().toString(36).slice(2, 8);
  const vn = `v_${id}.${video.ext}`;
  const an = `a_${id}.${audio.ext}`;
  const on = `out_${id}.${outExt}`;
  const run = (async () => {
    await ffmpeg.writeFile(vn, vRes.buf);
    await ffmpeg.writeFile(an, aRes.buf);
    const args = ['-i', vn, '-i', an, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy'];
    if (outExt === 'mp4') args.push('-movflags', '+faststart');
    args.push(on);
    const code = await ffmpeg.exec(args);
    if (code !== 0) throw new Error(`ffmpeg 退出码 ${code}`);
    const data = new Uint8Array(await ffmpeg.readFile(on));
    for (const f of [vn, an, on]) await ffmpeg.deleteFile(f);
    return { data, ext: outExt };
  })();
  // 串行队列：ffmpeg 单实例不能并发 exec
  muxQueue = muxQueue.then(() => run, () => run);
  return muxQueue;
}


/** 通用转封装：任意容器字节 → MP4（-c copy，秒级）。TS→MP4 等场景用 */
export async function remuxToMp4(bytes, inputExt = 'ts') {
  const ffmpeg = await loadFFmpeg();
  const id = Math.random().toString(36).slice(2, 8);
  const inName = `in_${id}.${inputExt}`;
  const outName = `out_${id}.mp4`;
  const run = (async () => {
    await ffmpeg.writeFile(inName, bytes);
    const code = await ffmpeg.exec(['-i', inName, '-c', 'copy', '-movflags', '+faststart', outName]);
    if (code !== 0) throw new Error(`ffmpeg 退出码 ${code}`);
    const data = new Uint8Array(await ffmpeg.readFile(outName));
    for (const f of [inName, outName]) await ffmpeg.deleteFile(f);
    return data;
  })();
  muxQueue = muxQueue.then(() => run, () => run);
  return muxQueue;
}
/** 中断合成（用户取消时调用；下次使用会自动重新加载） */
export function terminateFFmpeg() {
  try { ffClient?.terminate(); } catch { /* noop */ }
  ffClient = null;
  ffLoading = null;
}
