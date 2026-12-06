'use strict';
/**
 * @module try-it-check
 * @version 0.1.0
 * @plugin devops
 * @description #1287: a final report's "▶ Selbst ausprobieren" (`.fr-try`)
 *   that points at a local dev server is session-bound like the bridge: the
 *   agent that started the server ends with the session, and the next day the
 *   button leads to a browser error page. Finds the local try-it targets of a
 *   built concept page and checks whether anything answers there. Used by the
 *   build gate (concept-build.js, a warning) and the resume hook
 *   (ss.concept.resume, an instruction before the page is opened).
 *
 *   Any HTTP answer counts (a 302 to a login or a 404 still means a server is
 *   up); only no answer at all — connection refused, timeout — is dead.
 *   Never throws.
 */

const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const PROBE_TIMEOUT_MS = 2000;

/** True for an http(s) URL on this machine (localhost / 127.0.0.1 / ::1). */
function isLocalUrl(href) {
  try {
    const u = new URL(href);
    return (u.protocol === 'http:' || u.protocol === 'https:') && LOCAL_HOSTS.has(u.hostname.toLowerCase());
  } catch { return false; }
}

const decodeAttr = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

/**
 * The distinct local `.fr-try` hrefs of `html`, in page order.
 * @param {string} html
 * @returns {string[]}
 */
function localTryItTargets(html) {
  const out = [];
  if (typeof html !== 'string' || !html.includes('fr-try')) return out;
  const re = /<a\b([^>]*)>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const attrs = m[1];
    const cls = /\bclass\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    if (!cls || !cls[2].split(/\s+/).includes('fr-try')) continue;
    const href = /\bhref\s*=\s*(["'])([^"']*)\1/i.exec(attrs);
    if (!href) continue;
    const url = decodeAttr(href[2]).trim();
    if (isLocalUrl(url) && !out.includes(url)) out.push(url);
  }
  return out;
}

/** Resolves true when anything answers `url` over HTTP within `timeoutMs`. */
function probeUrl(url, timeoutMs = PROBE_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const lib = url.startsWith('https:') ? https : http;
      const req = lib.get(url, { timeout: timeoutMs, rejectUnauthorized: false }, (res) => { res.resume(); finish(true); });
      req.on('timeout', () => { req.destroy(); finish(false); });
      req.on('error', () => finish(false));
    } catch { finish(false); }
  });
}

/** probeUrl for synchronous callers (concept-build): a short-lived child. */
function probeUrlSync(url, timeoutMs = PROBE_TIMEOUT_MS) {
  try {
    const r = spawnSync(process.execPath, [__filename, '--probe', url, String(timeoutMs)], {
      timeout: timeoutMs + 3000, windowsHide: true, stdio: 'ignore',
    });
    return r.status === 0;
  } catch { return false; }
}

/** The local try-it targets of `html` that do not answer (sync). */
function deadTryItTargetsSync(html, probe = probeUrlSync) {
  return localTryItTargets(html).filter((u) => !probe(u));
}

/** The local try-it targets of `html` that do not answer. */
async function deadTryItTargets(html, probe = probeUrl) {
  const urls = localTryItTargets(html);
  const alive = await Promise.all(urls.map((u) => probe(u).catch(() => false)));
  return urls.filter((_, i) => !alive[i]);
}

module.exports = { isLocalUrl, localTryItTargets, probeUrl, probeUrlSync, deadTryItTargets, deadTryItTargetsSync, PROBE_TIMEOUT_MS };

if (require.main === module && process.argv[2] === '--probe') {
  probeUrl(process.argv[3], Number(process.argv[4]) || PROBE_TIMEOUT_MS).then((ok) => process.exit(ok ? 0 : 1));
}
