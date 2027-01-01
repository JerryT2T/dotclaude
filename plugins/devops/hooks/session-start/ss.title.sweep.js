#!/usr/bin/env node
/**
 * @hook ss.title.sweep
 * @version 0.6.0
 * @event SessionStart
 * @plugin devops
 * @description Fixes sidebar titles a crash or an app quit left on ⏳. A turn
 *   that ends normally swaps the hourglass in its Stop hook (F5); a killed
 *   process runs no Stop hook, so after a restart every session that was
 *   working still reads "⏳ … working" until the user resumes it. Hooks cannot
 *   rename sessions — this one finds the candidates on disk (lib/stale-titles:
 *   ⏳ title sidecar, transcript idle ≥ 2 min, no live governor pid) and hands
 *   Claude the exact old → new titles; Claude renames those whose
 *   list_sessions row says `isRunning:false` to `👉 ➜ ⚡ <title>`.
 *   Reported sessions go into ~/.claude/title-sweep-seen.json (session id →
 *   transcript mtime) so the next session start does not repeat them.
 *   0.3.0: a concept title (👉 waiting or ⏳ working) whose bridge server is
 *   gone (reboot, crash) becomes `🔴 ➜ 🧭 <title>` instead —
 *   resuming that session relaunches the bridge (ss.concept.resume).
 *   The scan walks every project's sessions (1–5 s under session-start load, it
 *   hit its budget), so it runs detached (lib/deferred-results) and its rename
 *   list arrives with the next user prompt. Silent when nothing is stale. Never
 *   blocks: fail open.
 *   0.4.0 (#1299): that prompt can come much later. The worker stores the list
 *   as data and `finalize` re-checks every entry on delivery
 *   (lib/stale-titles stillStale): a session that ran since the scan, or a
 *   concept whose bridge is back, is left out — a concept session returns to
 *   the same `👉 ➜ 🧭` title after every turn, so the old title alone proved
 *   nothing and a live concept was renamed 🔴 offline.
 *   0.5.0 (#1375): a session that finished in a headless resume gets the title
 *   its card demanded (lib/title-pending), not Interrupted. A headless run
 *   itself never sweeps: it cannot rename, and would only mark the list as seen.
 *   0.6.0 (#1472): a session a reboot killed gets `👉 ➜ 💻`; what it lost, it says itself (ss.lost.work).
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_LISTED = 25;
const SEEN_TTL_MS = 14 * 24 * 3_600_000;

function seenPath() {
  return process.env.DEVOPS_TITLE_SWEEP_SEEN || path.join(os.homedir(), '.claude', 'title-sweep-seen.json');
}

function readSeen(file) {
  try { const o = JSON.parse(fs.readFileSync(file, 'utf8')); return o && typeof o === 'object' ? o : {}; } catch { return {}; }
}

/** Seen map with `stale` added and entries older than the TTL dropped. */
function nextSeen(seen, stale, now = Date.now()) {
  const out = {};
  for (const [id, t] of Object.entries(seen)) if (Number.isFinite(t) && now - t < SEEN_TTL_MS) out[id] = t;
  for (const s of stale) out[s.sessionId] = s.mtimeMs;
  return out;
}

/** The additionalContext for `stale`, or null. */
function buildContext(stale) {
  if (!stale.length || require('../lib/environment').isCloud()) return null;
  const rows = stale.slice(0, MAX_LISTED).map((s) => `  ${JSON.stringify(s.title)} → ${JSON.stringify(s.next)}`);
  return [
    '[ss.title.sweep] Desktop app only, once, silently, in this turn\'s first tool batch: these sessions still',
    'show ⏳ although their transcript has been idle — the app or Claude Code was closed or crashed mid-turn —',
    'a reboot killed them (👉 ➜ 💻), a usage limit cut their turn (👉 ➜ 🔋), they finished in a background run that could not rename them,',
    'or they show a concept page whose bridge server is gone (🔴: resuming the session reconnects it).',
    `Call mcp__ccd_session_mgmt__list_sessions {limit: 50}; for every row with isRunning:false whose title`,
    'equals a left-hand title below, call mcp__ccd_session_mgmt__set_session_title {session_id: <its sessionId>,',
    'title: <the right-hand title>}. Leave running rows, rows not listed and archived sessions alone.',
    'Tools only deferred → load them with ToolSearch first. Unavailable or failing: skip, no retry, no note.',
    'Do not mention this to the user.',
    ...rows,
  ].join('\n');
}

/** The scan: stale entries, recorded as seen. */
function scan(hook) {
  const selfId = String(hook.session_id || '');
  const file = seenPath();
  const seen = readSeen(file);
  const { findStaleTitles } = require('../lib/stale-titles');
  const { readAllPending, dropPending } = require('../lib/title-pending');
  const stale = findStaleTitles({ selfId, seen, pending: readAllPending(), dropPending });
  if (stale.length) try { fs.writeFileSync(file, JSON.stringify(nextSeen(seen, stale))); } catch { /* best effort */ }
  return stale;
}

function main(hook) {
  const ctx = buildContext(scan(hook));
  if (!ctx) return null;
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } };
}

/** The worker's stored result: the list as data, re-checked on delivery (#1299). Empty when nothing is stale. */
function deferredPayload(hook) {
  const stale = scan(hook);
  return stale.length ? JSON.stringify({ revalidate: true, stale }) : '';
}

/** lib/deferred-results calls this when the stored list reaches a prompt: the context for what still holds, or null. */
function finalize(data, o = {}) {
  const { stillStale } = require('../lib/stale-titles');
  return buildContext(stillStale(data && data.stale, o));
}

if (require.main === module) {
  try {
    const { hook } = require('../lib/hook-input').sessionCwd();
    if (!require('../lib/title-pending').isHeadless() && !require('../lib/deferred-results').deferOrRun({ name: 'title-sweep', script: __filename, input: hook ? JSON.stringify(hook) : '' })) {
      if (process.env.DEVOPS_DEFERRED_PHASE === 'bg') process.stdout.write(deferredPayload(hook || {}));
      else {
        const reply = main(hook || {});
        if (reply) process.stdout.write(reply.hookSpecificOutput.additionalContext);
      }
    }
  } catch { /* fail open */ }
}

module.exports = { main, buildContext, nextSeen, seenPath, finalize, deferredPayload };
