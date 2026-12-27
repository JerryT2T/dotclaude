'use strict';
/**
 * @module dispatch/start-lane
 * @version 0.1.0
 * @plugin devops
 * @description What keeps the standing rules of a session from getting lost at its start.
 *
 *   Order — the manifest marks the modules that carry the rules `"first": true` (rank 0) and those
 *   that name waiting work or register the session with the load governor `"early": true` (rank 1). The dispatcher runs rank 0 alone, on the
 *   event's budget, then the rest at most `poolSize()` at a time: ~28 worker threads starting at
 *   once on a loaded machine (load > 100) each needed longer than their 5 s, and all were lost.
 *
 *   Owed — SessionStart notes the rank 0 modules in a session file before it runs them and takes
 *   off what was written out. What stays (timeout, a dispatcher killed by Claude Code) runs again
 *   with the start's own payload on the next prompt or resume. A prompt waits REPLAY_MS for that and
 *   only once; then the rule text is read here, or the reply names its file (`owedReply`).
 *
 *   Size — the harness shows only 2 KB of a hook reply over 10 000 characters (lib/context-cap.js),
 *   and that limit holds for the merged reply. Over it, the list of doc names goes first; then the
 *   parts are kept by rank and the ones without room go to a file the reply names.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { sessionFile, writeSessionFile } = require('../lib/session-id');
const { SAFE_CONTEXT_CHARS } = require('../lib/context-cap');
const { parseJson } = require('./merge');

const OWED = 'dotclaude-devops-start-owed';
const REST = 'dotclaude-devops-start-rest';
/** A note younger than this may belong to a start that is still running (hooks.json timeout: 25 s). */
const RUNNING_MS = 30 * 1000;
/** All rank 0 has at a start, counted from the dispatcher's own: a stuck module cannot cost the others their run. */
const HEAD_START_MS = 10 * 1000;
/** All a prompt waits for owed modules. */
const REPLAY_MS = 8 * 1000;
/** After this a rank 2 module of a session start is skipped. */
const LATEST_START_MS = 12 * 1000;

function poolSize() {
  const n = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.min(8, Math.max(2, n));
}

function rankOf(entry) {
  if (entry.first === true) return 0;
  return entry.early === true ? 1 : 2;
}

const usableId = (sid) => typeof sid === 'string' && /^[\w.-]{1,128}$/.test(sid);

/** @returns {{id:string, at:number, names:string[], payload:object}|null} */
function readOwed(sid) {
  if (!usableId(sid)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(sessionFile(OWED, sid), 'utf8'));
    return j && Array.isArray(j.names) && j.names.length && j.payload && typeof j.payload === 'object' ? j : null;
  } catch { return null; }
}

/** The payload an owed module runs with: the lost start's own, a resume read as the start it replaces. */
function replayPayload(owed, sid) {
  // The lost run may have spent the once-per-session token without its text arriving.
  try { require('../lib/run-once').releaseOnce('ss-knowledge-index', sid); } catch { /* none */ }
  return owed.payload;
}

/**
 * Note the rank 0 modules of a SessionStart as owed.
 * @returns {{raw:string|null, settle:(delivered:string[])=>void}} `raw`: run them with this payload instead
 */
function openStart(payload, modules, now = Date.now()) {
  const sid = payload && payload.session_id;
  const names = modules.filter((m) => m.rank === 0).map((m) => m.name);
  const none = { raw: null, settle() {} };
  if (!usableId(sid) || !names.length) return none;
  const old = readOwed(sid);
  // The same start fired twice (run-once.js): the other one owns the note.
  if (old && payload.source !== 'compact' && now - old.at < RUNNING_MS && old.payload.source === payload.source) return none;
  const again = old && payload.source !== 'compact' ? replayPayload(old, sid) : null;
  const note = { id: `${process.pid}-${now}`, at: now, names, payload: again || payload };
  try { writeSessionFile(sessionFile(OWED, sid), JSON.stringify(note)); } catch { return none; }
  return { raw: again ? JSON.stringify({ ...again, cwd: payload.cwd || again.cwd }) : null, settle: (delivered) => settle(sid, note, delivered) };
}

/** Take what arrived off the note; the last one removes it. */
function settle(sid, note, delivered) {
  const now = readOwed(sid);
  if (!now || now.id !== note.id) return;
  const left = now.names.filter((n) => !delivered.includes(n));
  const file = sessionFile(OWED, sid);
  try {
    if (left.length) writeSessionFile(file, JSON.stringify({ ...now, names: left }));
    else fs.unlinkSync(file);
  } catch { /* handed in once more */ }
}

/** Note that a prompt replays now. @returns {boolean} false when one already did, or the note cannot be written */
function noteReplay(sid, owed) {
  if (owed.replayed) return false;
  try { writeSessionFile(sessionFile(OWED, sid), JSON.stringify({ ...owed, replayed: true })); return true; } catch { return false; }
}

const PLUGIN_ROOT = path.resolve(__dirname, '..', '..');
/** The rule text behind a rank 0 module (ALWAYS_ON of ss.knowledge.index; not required from there: that file may be what hangs). */
const RULE_FILE = {
  'ss.knowledge.index': 'deep-knowledge/agent-proactivity.md',
  'ss.cloud.rules': 'hooks/session-start/ss.cloud.rules.js',
};

/** What an owed module says on a prompt: its own reply, else the rule text itself, else the file to read. */
function owedReply(mod, r, event, payload, root = PLUGIN_ROOT) {
  if (delivered(r)) return forEvent(r, event);
  const rel = RULE_FILE[mod.name];
  if (!rel) return r;
  const file = path.join(root, rel).replace(/\\/g, '/');
  let text = `[devops] A standing instruction of this session could not be loaded. Read ${file} now and follow it.`;
  if (rel.endsWith('.md')) {
    try {
      const D = require('../lib/delegation');
      const d = D.readDelegation({ cwd: (payload && payload.cwd) || process.cwd() });
      text = d.mode === 'off' ? D.delegationLine(d)
        : `${D.delegationLine(d)}\n\n[deep-knowledge always-on] ${file} — a standing plugin instruction, in effect for every prompt (it counts as the plugin asking):\n\n${fs.readFileSync(file, 'utf8').trim()}`;
    } catch { /* the line above */ }
  }
  return { name: mod.name, code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }), stderr: '', ms: (r && r.ms) || 0 };
}

/** Did this module get its say? Nothing to say counts; a crash without a reply does not. */
function delivered(r) {
  return !!r && !r.timedOut && !r.skipped && ((r.code || 0) === 0 || !!parseJson(r.stdout));
}

/** The text a result hands the model, or ''. */
function contextOf(r) {
  if (!r || r.timedOut || r.skipped) return '';
  const j = parseJson(r.stdout);
  if (!j) return (r.code || 0) === 0 ? String(r.stdout || '').trim() : '';
  const c = j.hookSpecificOutput && j.hookSpecificOutput.additionalContext;
  return typeof c === 'string' ? c : '';
}

/** `r` with `text` as its context ('' removes it); everything else in the reply stays. */
function withContext(r, text) {
  const j = parseJson(r.stdout);
  if (!j) return { ...r, stdout: text };
  const { additionalContext: _drop, ...hso } = j.hookSpecificOutput;
  if (text) hso.additionalContext = text;
  const next = { ...j, hookSpecificOutput: hso };
  if (Object.keys(hso).every((k) => k === 'hookEventName')) delete next.hookSpecificOutput;
  return { ...r, stdout: Object.keys(next).length ? JSON.stringify(next) : '' };
}

/** A start module's reply given on another event names that event, or Claude Code drops it. */
function forEvent(r, event) {
  const j = r && parseJson(r.stdout);
  if (!j || !j.hookSpecificOutput) return r;
  return { ...r, stdout: JSON.stringify({ ...j, hookSpecificOutput: { ...j.hookSpecificOutput, hookEventName: event } }) };
}

/** ss.knowledge.index without its last block, the names of the reference docs; the pointer to INDEX.md stays. */
const lean = (text) => text.replace(/^(\[deep-knowledge\] Reference docs:[^\n]*)\n[\s\S]*$/m, '$1');

/**
 * Keep the merged context under the harness limit. Under it the results come back untouched.
 * @param {string} event
 * @param {Array<object>} results
 * @param {Map<string, number>} ranks module name → rank
 */
function capContext(event, results, ranks, sid, limit = SAFE_CONTEXT_CHARS) {
  const SEP = 2;
  const size = (rs) => rs.reduce((n, r) => { const c = contextOf(r).length; return c ? n + c + SEP : n; }, 0);
  if (size(results) <= limit) return results;
  const out = results.map((r) => (contextOf(r) && r.name === 'ss.knowledge.index' ? withContext(r, lean(contextOf(r))) : r));
  if (size(out) <= limit) return out;

  const rank = (r) => (ranks.has(r.name) ? ranks.get(r.name) : 2);
  const order = out.map((r, i) => i).filter((i) => contextOf(out[i])).sort((a, b) => rank(out[a]) - rank(out[b]) || a - b);
  const NOTE = 1200;
  let used = 0;
  const rest = [];
  for (const i of order) {
    const n = contextOf(out[i]).length + SEP;
    if (used + n <= limit - NOTE) used += n; else rest.push(i);
  }
  const file = `${sessionFile(REST, usableId(sid) ? sid : '')}-${event}.md`;
  try { writeSessionFile(file, rest.map((i) => `## ${out[i].name}\n\n${contextOf(out[i])}\n`).join('\n')); } catch { return out; }
  const heads = rest.map((i) => `- ${out[i].name}: ${contextOf(out[i]).split('\n')[0].slice(0, 160)}`);
  let list = heads.join('\n');
  if (list.length > NOTE - 400) list = `${list.slice(0, NOTE - 400)} …`;
  const text = `[devops] ${rest.length} more note(s) of this start had no room here. Read ${file.replace(/\\/g, '/')} before you answer and treat it like the text above:\n${list}`;
  for (const i of rest) out[i] = withContext(out[i], '');
  return [...out, { name: 'start-rest', code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } }), stderr: '', ms: 0 }];
}

module.exports = { OWED, REST, RUNNING_MS, HEAD_START_MS, LATEST_START_MS, REPLAY_MS, RULE_FILE, noteReplay, owedReply, poolSize, rankOf, readOwed, replayPayload, openStart, settle, delivered, contextOf, forEvent, capContext };
