import { extDirect } from './relay.js?v=1798162871';
import { soundCloudPlaylistUrl } from './soundcloud.js?v=1798162871';

const HLS = 'application/vnd.apple.mpegurl';
const DASH = 'application/dash+xml';
const FILE_MIME = {
  aac: 'audio/aac', flac: 'audio/flac', m4a: 'audio/mp4', mp3: 'audio/mpeg',
  oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav',
  m4v: 'video/mp4', mkv: 'video/x-matroska', mov: 'video/quicktime', mp4: 'video/mp4', webm: 'video/webm',
};
const xml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[char]);

function mediaUrl(url) {
  try {
    const result = new URL(url);
    return result.protocol === 'https:' || result.protocol === 'http:' ? result.href : '';
  } catch {
    return '';
  }
}

export function directPlaybackInfo(filename, url) {
  const ext = filename.split('.').at(-1)?.toLowerCase();
  const mime = FILE_MIME[ext];
  if (!mime) return { audioFormats: [], videoFormats: [] };
  const format = { mime, ext, url };
  return mime.startsWith('audio/')
    ? { audioFormats: [format], videoFormats: [] }
    : { audioFormats: [], videoFormats: [format] };
}

export function playbackOptions({ audioFormats, videoFormats, durationSec }) {
  const media = document.createElement('video');
  const canStream = typeof MediaSource !== 'undefined';
  const source = (format, kind) => {
    const url = mediaUrl(format.url);
    if (canStream && durationSec && format.playback && url && (kind === 'audio' || format.muted)) {
      const type = `${format.mime}; codecs="${format.playback.codecs}"`;
      if (MediaSource.isTypeSupported(type)) return { format, url, kind, protocol: 'dash' };
    }
    if (canStream && mediaUrl(format.hlsApiUrl)) return { format, kind, protocol: 'soundcloud' };
    if (canStream && url && format.container === 'ts') return { format, url, kind, protocol: 'hls' };
    if (url && !format.muted && media.canPlayType(FILE_MIME[format.ext] || format.mime || '')) {
      return { format, url, kind, protocol: 'native' };
    }
    return null;
  };

  const audio = audioFormats.map((format) => source(format, 'audio')).filter(Boolean);
  const canPair = audio.some((item) => item.protocol === 'dash');
  const video = new Map();
  for (const format of videoFormats) {
    if (format.kind === 'image') continue;
    const item = source(format, 'video');
    if (!item || (item.protocol === 'dash' && !canPair)) continue;
    const group = format.quality || format.height || format.itag || format.url;
    const existing = video.get(group);
    if (!existing || (item.protocol === 'dash' && existing.protocol !== 'dash')) video.set(group, item);
  }
  return { audio, video: [...video.values()] };
}

function dashManifest(duration, items) {
  const sets = items.map(({ kind, url, format }) => {
    const { codecs, initialization, index, bandwidth, width } = format.playback;
    const dimensions = kind === 'video' && width && format.height
      ? ` width="${xml(width)}" height="${xml(format.height)}"`
      : '';
    return `<AdaptationSet mimeType="${xml(format.mime)}" contentType="${kind}">
      <Representation id="${kind}" codecs="${xml(codecs)}" bandwidth="${xml(bandwidth)}"${dimensions}>
        <BaseURL>${xml(url)}</BaseURL>
        <SegmentBase indexRange="${xml(index)}">
          <Initialization range="${xml(initialization)}"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>`;
  }).join('');
  const content = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"
    mediaPresentationDuration="PT${xml(duration)}S" minBufferTime="PT2S"
    profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period>${sets}</Period></MPD>`;
  return `data:${DASH},${encodeURIComponent(content)}`;
}

/** Use the extension's existing direct, no-store network path for stream segments. */
function registerDirectStreaming(shaka) {
  const engine = shaka.net.NetworkingEngine;
  const { Error: StreamingError, AbortableOperation } = shaka.util;
  function fetchSegment(uri, request, requestType, onProgress, onHeaders) {
    const controller = new AbortController();
    const started = performance.now();
    const { Code, Category, Severity } = StreamingError;
    const timeout = request.retryParameters.timeout || 15000;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeout);
    const operation = (async () => {
      try {
        const response = await extDirect(uri, {
          method: request.method,
          headers: request.headers,
          body: request.body || undefined,
          signal: controller.signal,
        });
        const headers = Object.fromEntries(response.headers.entries());
        onHeaders?.(headers);
        if (!response.ok) {
          await response.body?.cancel();
          throw new StreamingError(Severity.RECOVERABLE, Category.NETWORK, Code.BAD_HTTP_STATUS,
            uri, response.status, undefined, headers, requestType, response.url);
        }
        const data = await response.arrayBuffer();
        onProgress?.(performance.now() - started, data.byteLength, 0);
        return { uri: response.url || uri, originalUri: uri, data, headers, status: response.status };
      } catch (error) {
        if (error instanceof StreamingError) throw error;
        const code = timedOut ? Code.TIMEOUT : controller.signal.aborted ? Code.OPERATION_ABORTED : Code.HTTP_ERROR;
        throw new StreamingError(Severity.RECOVERABLE, Category.NETWORK, code, uri, error, requestType);
      } finally {
        clearTimeout(timer);
      }
    })();
    return new AbortableOperation(operation, async () => { controller.abort(); });
  }
  for (const protocol of ['http', 'https']) engine.registerScheme(protocol, fetchSegment, engine.PluginPriority.APPLICATION);
}

let library;
function loadStreamingLibrary() {
  if (!library) library = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = new URL('../vendor/shaka-player.js', import.meta.url).href;
    script.onload = () => {
      try {
        const shaka = globalThis.shaka;
        shaka.polyfill.installAll();
        if (!shaka.Player.isBrowserSupported()) throw new Error('Streaming not supported');
        registerDirectStreaming(shaka);
        resolve(shaka);
      } catch (error) {
        script.remove();
        reject(error);
      }
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('Streaming code failed to load'));
    };
    document.head.append(script);
  }).catch((error) => {
    library = undefined;
    throw error;
  });
  return library;
}

function loadNative(element, url, position, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const listeners = new AbortController();
    const timer = setTimeout(() => finish(new Error('Media took too long to load')), 20000);
    const finish = (error) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', aborted);
      listeners.abort();
      if (error) reject(error);
      else resolve();
    };
    const aborted = () => finish(signal.reason);
    signal.addEventListener('abort', aborted, { once: true });
    element.addEventListener('error', () => finish(element.error), { signal: listeners.signal });
    element.addEventListener('loadedmetadata', () => {
      if (position > 0 && Number.isFinite(element.duration)) element.currentTime = Math.min(position, Math.max(0, element.duration - 0.1));
      finish();
    }, { signal: listeners.signal });
    element.src = url;
  });
}

export async function attachPlayback(element, { video, audio, duration, position, signal, onError }) {
  const selected = video || audio;
  if (selected.protocol === 'native') return loadNative(element, selected.url, position, signal);

  const shaka = await loadStreamingLibrary();
  signal.throwIfAborted();
  const isDash = selected.protocol === 'dash';
  const url = isDash
    ? dashManifest(duration, [video, audio].filter(Boolean))
    : mediaUrl(selected.protocol === 'soundcloud'
      ? await soundCloudPlaylistUrl(selected.format, signal)
      : selected.url);
  signal.throwIfAborted();
  if (!url) throw new Error('Missing playlist');

  const player = new shaka.Player();
  const dispose = () => player.destroy().catch(() => {});
  signal.addEventListener('abort', dispose, { once: true });
  player.addEventListener('error', (event) => {
    if (event.detail.severity === shaka.util.Error.Severity.CRITICAL) onError();
  });
  try {
    player.configure({
      abr: { enabled: false },
      manifest: { retryParameters: { maxAttempts: 2, timeout: 12000 } },
      streaming: { bufferingGoal: 14, bufferBehind: 18, retryParameters: { maxAttempts: 2, timeout: 12000 } },
    });
    await player.attach(element);
    signal.throwIfAborted();
    await player.load(url, position, isDash ? DASH : HLS);
  } catch (error) {
    if (!signal.aborted) await dispose();
    signal.removeEventListener('abort', dispose);
    throw error;
  }
}
