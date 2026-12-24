/**
 * 取数管道客户端 —— 双模式
 * - Node 测试：多中转池 + 健康故障转移（坏源冷却 60s）
 * - 扩展模式（IS_EXT）：全直连——host_permissions 豁免 CORS，credentials:'include'
 *   自动携带用户在目标站点的 cookie（登录平台/风控 cookie 的业界标准做法）；
 *   x-relay-ua/cookie 头剥离（扩展 fetch 禁改 UA/Cookie，实测 VISIONOS 用原生 Chrome UA 可行）
 */
import { RELAY_URLS, IS_EXT } from '../config.js?v=1798085256';

export { IS_EXT }; // 供引擎模块统一从此处取模式标记

const COOLDOWN_MS = 60000;
const relays = RELAY_URLS.map((u) => ({ u: String(u).replace(/\/$/, ''), cooldownUntil: 0 }));

function candidates() {
  const now = Date.now();
  const healthy = relays.filter((r) => r.cooldownUntil < now);
  return healthy.length ? healthy : [relays[0]];
}

/** 直连模式：剥掉 x-relay-* 头（UA 不可改，实测原生 UA 可行）；x-relay-lang → accept-language；credentials 带上目标站点 cookie */
export function extDirect(url, { method = 'GET', headers = {}, body, signal }) {
  const h = {};
  for (const [k, v] of Object.entries(headers)) {
    if (k === 'x-relay-ua' || k === 'x-relay-cookie' || k === 'x-relay-no-cache') continue;
    if (k === 'x-relay-lang') { h['accept-language'] = v; continue; }
    h[k] = v;
  }
  return fetch(url, { method, headers: h, body, signal, credentials: 'include', redirect: 'follow', cache: 'no-store' });
}

/**
 * @param {string} url 目标 URL（https）
 * @param {{method?:string, headers?:Object<string,string>, body?:any, signal?:AbortSignal}} opts
 *  特殊头（中转模式提升为对应上游头；扩展模式忽略）：
 *   x-relay-ua / x-relay-lang / x-relay-cookie / x-relay-no-cache
 *  x-youtube-* / x-goog-* 两种模式都原样透传
 */
export async function relayFetch(url, opts = {}) {
  if (IS_EXT) {
    return extDirect(url, opts);
  }
  if (!relays.length) {
    throw Object.assign(new Error('web mode requires extension'), {
      code: 'EXT_REQUIRED',
      friendly: '本站需配合浏览器扩展使用：下载页面上的 extension.zip 并按提示加载后，从工具栏图标打开',
    });
  }
  const { method = 'GET', headers = {}, body, signal } = opts;
  let lastErr;
  for (const r of candidates()) {
    const target = `${r.u}/?url=${encodeURIComponent(url)}`;
    try {
      const resp = await fetch(target, { method, headers, body, signal });
      if (resp.status >= 500 && resp.status < 600) {
        r.cooldownUntil = Date.now() + COOLDOWN_MS;
        lastErr = new Error(`relay ${r.u} HTTP ${resp.status}`);
        continue;
      }
      return resp;
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      r.cooldownUntil = Date.now() + COOLDOWN_MS;
      lastErr = e;
    }
  }
  throw lastErr || new Error('no relay available');
}

export async function relayText(url, opts) {
  return (await relayFetch(url, opts)).text();
}

export async function relayJson(url, opts) {
  return (await relayFetch(url, opts)).json();
}

/** 短链展开：t.co / on.soundcloud.com / vm.tiktok.com 等 → 重定向终址（读 x-relay-final-url） */
const SHORTENERS = /(^|\.)(t\.co|on\.soundcloud\.com|soundcloud\.app\.goo\.gl|vm\.tiktok\.com|vt\.tiktok\.com|bit\.ly|tinyurl\.com)$/;
export async function canonicalizeUrl(url) {
  const s = String(url || '').trim();
  if (!/^https?:\/\//.test(s) || !SHORTENERS.test(new URL(s).hostname.replace(/^www\./, ''))) return s;
  try {
    const r = await relayFetch(s, { headers: { 'x-relay-ua': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' } });
    const final = IS_EXT ? r.url : r.headers.get('x-relay-final-url');
    await r.body?.cancel();
    return final || s;
  } catch {
    return s;
  }
}
