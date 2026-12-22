/**
 * ffmpeg 经典 Worker（真实文件，CSP 'self' 合规）
 * core: importScripts 同源真实文件；wasm 经 mainScriptUrlOrBlob 参数注入
 */

let ffmpeg = null;
async function load({ coreURL, wasmURL }) {
  if (ffmpeg) return true;
  importScripts('../ffmpeg/ffmpeg-core.js');
  const workerURL = coreURL.replace(/\\.js$/g, '.worker.js');
  ffmpeg = await self.createFFmpegCore({
    mainScriptUrlOrBlob: coreURL + '#' + btoa(JSON.stringify({ wasmURL, workerURL })),
  });
  return true;
}
self.onmessage = async (e) => {
  const { id, type, data } = e.data;
  try {
    if (type !== 'LOAD' && !ffmpeg) throw new Error('ffmpeg not loaded');
    let ret;
    switch (type) {
      case 'LOAD': ret = await load(data); break;
      case 'WRITE_FILE': ffmpeg.FS.writeFile(data.path, data.data); ret = true; break;
      case 'READ_FILE': ret = ffmpeg.FS.readFile(data.path, { encoding: data.encoding }); break;
      case 'DELETE_FILE': try { ffmpeg.FS.unlink(data.path); } catch (err) {} ret = true; break;
      case 'EXEC': {
        if (typeof ffmpeg.setTimeout === 'function') ffmpeg.setTimeout(-1);
        ffmpeg.exec(...data.args);
        ret = ffmpeg.ret;
        ffmpeg.reset();
        break;
      }
      default: throw new Error('unknown message type: ' + type);
    }
    self.postMessage({ id, data: ret });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
