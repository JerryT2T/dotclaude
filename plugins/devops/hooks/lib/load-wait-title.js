/**
 * @module load-wait-title
 * @version 0.1.0
 * @description The 🧘 head of the session (or project thread) title while a
 *   command of this session waits for the load governor (title-scheme 3.1,
 *   user pick 2026-12-19). ⏳ said "Claude works" while the session only
 *   waited for a game to free the PC; 👉 would say "your move" or
 *   "stopped". 🧘 says: Claude watches the load and carries on by itself once
 *   resources are free.
 *
 *   pre.governor.gate appends `waitText` to its refusal: the exact rename that
 *   swaps the ⏳ status for 🧘, activity kept. post.governor.clear hands Claude
 *   `restoreText` once the session has no deferred command left in the
 *   governor's queue (the `wait` that admitted it dropped the entry, or the
 *   entry expired): the 🧘 head goes back to ⏳. A background `wait` launched
 *   meanwhile keeps its entry, so its own PostToolUse never restores.
 *
 *   A flag file per session (`<governor home>/load-wait/<session>`, written
 *   with the 🧘 instruction) keeps post.governor.clear cheap: without it, no
 *   transcript is read on a Bash call.
 *
 *   Main thread only (a subagent cannot rename the session). Unknown title
 *   (no Desktop app, no transcript) → nothing. Fail-open: '' on any error.
 */

const S = require('./title-scheme');

const MARKER = '[load-wait]';
const SET_TOOL = 'mcp__ccd_session_mgmt__set_session_title';

function setCall(title) {
  return `${SET_TOOL} {session_id:"self", title:${JSON.stringify(title)}}`;
}

/** The 🧘 Solo head (`🧘 ➜ 🤖 `) — what a thread whose title the hook cannot see gets. */
function soloLoadHead() {
  return (S.loadWaitTitle(S.WORK_PREFIX + 'x') || '').replace(/x$/, '');
}

function flagFile(sessionId, home) {
  const path = require('path');
  const sid = String(sessionId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!sid) return null;
  const base = home || require('../../scripts/governor/config').paths().home;
  return path.join(base, 'load-wait', sid);
}

function setFlag(sessionId, home) {
  const fs = require('fs');
  const f = flagFile(sessionId, home);
  if (!f) return;
  try { fs.mkdirSync(require('path').dirname(f), { recursive: true }); fs.writeFileSync(f, String(Date.now())); } catch { /* fail open */ }
}

function hasFlag(sessionId, home) {
  const f = flagFile(sessionId, home);
  return !!f && require('fs').existsSync(f);
}

function clearFlag(sessionId, home) {
  const f = flagFile(sessionId, home);
  if (f) try { require('fs').unlinkSync(f); } catch { /* gone */ }
}

/** `{ thread: true, current }` for a project thread with the feature, `{ thread: false, current }` else. */
function view(hook) {
  const T = require('./project-thread');
  if (T.threadMode(hook) === 'on') return { thread: true, deaf: T.titleDeaf(hook.transcript_path), current: T.lastThreadTitle(hook.transcript_path) };
  const { readCurrentTitle } = require('./session-title');
  return { thread: false, current: readCurrentTitle(hook.transcript_path) };
}

function instruction(lead, call, thread) {
  if (!thread && require('./environment').isCloud()) return ''; // no sidebar, no session tools
  const where = thread
    ? `${call} — on the thread's title (only deferred → ToolSearch "select:${require('./project-thread').RENAME_TOOL}" first)`
    : `Desktop app only: ${call} (only deferred → ToolSearch "select:${SET_TOOL}" first)`;
  return `${MARKER} ${lead} Title: ${where}, in the SAME message as your next tool call (parallel, no message of its own). `
    + 'The turn ends with a completion card instead → skip it, the card sets the title. Fails or unavailable: skip silently. Do not mention this to the user.';
}

/**
 * The rename that puts 🧘 on the title while the deferred command waits, or ''
 * — a subagent, an unknown title, or a title that takes no 🧘 (already 🧘, an
 * outcome, a question, a batch).
 *
 * @param {object} hook PreToolUse input
 * @param {{ home?: string }} [deps] governor home (tests)
 * @returns {string}
 */
function waitText(hook, deps = {}) {
  try {
    if (!hook || hook.agent_id) return '';
    setFlag(hook.session_id, deps.home);
    const { thread, current, deaf } = view(hook);
    if (deaf) return '';
    const lead = 'The sidebar still shows ⏳ although this session now only waits for the load to drop: 🧘 says Claude watches and carries on by itself.';
    if (thread && current === null) {
      const T = require('./project-thread');
      return instruction(lead, T.renameCallUnknown(soloLoadHead()), true);
    }
    const next = S.loadWaitTitle(current);
    if (!next) return '';
    const call = thread ? require('./project-thread').renameCall(next) : setCall(next);
    return instruction(lead, call, thread);
  } catch {
    return '';
  }
}

/** True when the governor queue still holds an open (unexpired) deferral of `sessionId`. */
function hasOpenDeferral(sessionId, { queueDir, now = Date.now(), cfg } = {}) {
  const Q = require('../../scripts/governor/queue');
  const { paths, loadConfig } = require('../../scripts/governor/config');
  const p = queueDir ? null : paths();
  const dir = queueDir || p.queue;
  const c = cfg || loadConfig(p || paths());
  const sid = String(sessionId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!sid) return false;
  return Q.list(dir).some((e) => e.sessionId === sid && !Q.isExpired(e, now, c));
}

/**
 * The rename that puts ⏳ back once the session has no deferred command left,
 * or '' — a subagent, a title that no longer says 🧘, a deferral still open.
 *
 * @param {object} hook PostToolUse input
 * @param {{ open?: (sessionId: string) => boolean, home?: string }} [deps]
 * @returns {string}
 */
function restoreText(hook, deps = {}) {
  try {
    if (!hook || hook.agent_id || !hasFlag(hook.session_id, deps.home)) return '';
    const open = deps.open || ((sid) => hasOpenDeferral(sid));
    if (open(hook.session_id)) return '';
    clearFlag(hook.session_id, deps.home);
    const { thread, current, deaf } = view(hook);
    if (deaf || S.classify(current) !== 'load-wait') return '';
    const next = S.loadWaitRestoredTitle(current);
    if (!next) return '';
    const call = thread ? require('./project-thread').renameCall(next) : setCall(next);
    return instruction('The deferred command got its slot — Claude works again.', call, thread);
  } catch {
    return '';
  }
}

module.exports = { MARKER, waitText, restoreText, hasOpenDeferral, soloLoadHead };
