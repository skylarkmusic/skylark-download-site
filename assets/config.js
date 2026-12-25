/** Browser media requests run only in the extension. Relay URLs are for the Node test harness. */
export const IS_EXT = typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id);
globalThis.DL_EXT_MODE = IS_EXT;

const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
export const RELAY_URLS = isNode
  ? (globalThis.DL_RELAY_URLS || (globalThis.DL_RELAY_URL ? [globalThis.DL_RELAY_URL] : []))
  : [];
export const RELAY_URL = RELAY_URLS[0] || '';

export const UPDATE_URL = 'https://skylark.guchaai.com/ext-version.json';
