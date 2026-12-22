/**
 * 从 HTML/JS 源码中提取内嵌大 JSON（ytInitialData / ytInitialPlayerResponse 等）
 * 大括号配平 + 字符串/转义感知，不依赖正则贪婪匹配。
 */

/** @param {string} src @param {number} startIdx 第一个 '{' 的下标 @returns {string} */
export function extractBalanced(src, startIdx) {
  if (src[startIdx] !== '{') throw new Error('extractBalanced: not at {');
  let depth = 0, inStr = null, esc = false;
  for (let i = startIdx; i < src.length; i++) {
    const c = src[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (c === '\\') esc = true;
      else if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(startIdx, i + 1); }
  }
  throw new Error('extractBalanced: unbalanced');
}

/**
 * 提取 `var xx = {...};` 形态的内嵌 JSON 并解析
 * @param {string} html
 * @param {RegExp} assignRe 赋值语句匹配（如 var ytInitialData 的赋值前缀）
 * @returns {object|null}
 */
export function extractEmbeddedJson(html, assignRe) {
  const m = html.match(assignRe);
  if (!m) return null;
  const start = m.index + m[0].length;
  if (html[start] !== '{') return null;
  try {
    return JSON.parse(extractBalanced(html, start));
  } catch {
    return null;
  }
}

/** 递归收集树中所有指定 key 的节点（YouTube InnerTube 数据遍历用） */
export function collectDeep(node, key, fn, seen = new Set()) {
  if (!node || typeof node !== 'object') return;
  if (seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const n of node) collectDeep(n, key, fn, seen);
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === key && v && typeof v === 'object') fn(v);
    collectDeep(v, key, fn, seen);
  }
}
