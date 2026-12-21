'use strict';
/**
 * @module concept-csp
 * @plugin devops
 * @description A concept page may carry the project's own CSP `<meta>`
 *   (head.html). The engine shows a picked image from its local copy, a
 *   `blob:` URL (`attachSrc`), and runs its heartbeat timer in a `blob:`
 *   worker. A policy with `img-src 'self' data:` blocks the first without a
 *   word: every attachment thumbnail was a broken-image icon although the
 *   file itself had arrived (2026-12-21). So the build admits what the engine
 *   needs instead of trusting every project head to know it.
 */

const META_RE = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?Content-Security-Policy["'\s>][^>]*>/gi;
const CONTENT_RE = /(\bcontent\s*=\s*)(["'])([\s\S]*?)\2/i;

// Directive the engine needs `blob:` in -> where the browser looks when it is absent.
const NEEDS_BLOB = {
  'img-src': ['default-src'],
  'worker-src': ['child-src', 'script-src', 'default-src'],
};

/** One policy string with `blob:` admitted for images and workers; nothing else is widened. */
function admitEngineSources(policy) {
  const list = String(policy).split(';').map(s => s.trim()).filter(Boolean)
    .map(s => { const [name, ...sources] = s.split(/\s+/); return { name, sources }; });
  const find = name => list.find(d => d.name.toLowerCase() === name);
  let changed = false;
  for (const [name, fallbacks] of Object.entries(NEEDS_BLOB)) {
    const own = find(name);
    const from = own || fallbacks.map(find).find(Boolean);
    if (!from) continue;                                   // unrestricted already
    if (from.sources.some(s => s.toLowerCase() === 'blob:')) continue;
    const sources = [...from.sources.filter(s => s.toLowerCase() !== "'none'"), 'blob:'];
    if (own) own.sources = sources; else list.push({ name, sources });
    changed = true;
  }
  return changed ? list.map(d => [d.name, ...d.sources].join(' ')).join('; ') + ';' : String(policy);
}

/** Every CSP meta in the head part of `html` (all of it when there is no `</head>`). */
function patchCsp(html) {
  const src = String(html);
  const end = src.search(/<\/head\s*>/i);
  const head = end < 0 ? src : src.slice(0, end);
  const patched = head.replace(META_RE, meta =>
    meta.replace(CONTENT_RE, (_, pre, q, policy) => `${pre}${q}${admitEngineSources(policy)}${q}`));
  return end < 0 ? patched : patched + src.slice(end);
}

module.exports = { admitEngineSources, patchCsp };
