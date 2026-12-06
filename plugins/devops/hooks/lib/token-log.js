'use strict';
/**
 * @module token-log
 * @version 0.2.0
 * @plugin devops
 * @description Where the plugin's tokens go, counted locally at zero model
 *   cost (#1002). Alpha only (`token-log` in features.json). The dispatcher
 *   calls recordEvent() once per hook event; it appends one JSONL line with
 *   the characters each module handed the model (additionalContext, a block
 *   reason, plain stdout of a context event) and, for PostToolUse, the tool
 *   and its result size. On Stop it adds the API usage of the main-thread
 *   assistant calls since the previous Stop of the session.
 *
 *   0.2.0 (2026-12-06): the Stop reads the transcript from the byte offset the
 *   previous Stop (or SessionStart) stopped at, not only its last 512 KB. The
 *   tail lost the older calls of every long turn: 2.7 days held 6.0 M of 14.5 M
 *   new-context tokens, so devops' share read 2.3x too high. A row from a
 *   subagent carries `agent: true`; SubagentStop adds the subagent's whole API
 *   usage as `subUsage`, so its hook text has a denominator too.
 *
 *   File: ~/.claude/devops-token-log.jsonl (env DEVOPS_TOKEN_LOG overrides,
 *   `off` disables). Capped at MAX_BYTES: the oldest half is dropped. The
 *   plugin audit (.claude/skills/plugin-audit, monthly) summarises the file
 *   and then truncates it.
 *
 *   Never throws, never prints, never changes a hook's result. Skipped under
 *   vitest unless the env path is set explicitly.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_BYTES = 2 * 1024 * 1024;
const TAIL_BYTES = 512 * 1024;
/** The most one Stop or SubagentStop reads; a larger unread span falls back to its newest part. */
const MAX_READ_BYTES = 32 * 1024 * 1024;
const PLAIN_IS_CONTEXT = new Set(['SessionStart', 'UserPromptSubmit']);

function filePath() {
  const env = process.env.DEVOPS_TOKEN_LOG;
  if (env && !/^(off|0|false)$/i.test(env)) return env;
  if (env) return null;
  if (process.env.VITEST) return null;
  return path.join(os.homedir(), '.claude', 'devops-token-log.jsonl');
}

function parseJson(s) {
  if (typeof s !== 'string' || !s.trim().startsWith('{')) return null;
  try { return JSON.parse(s); } catch { return null; }
}

/**
 * Characters one module result handed the model.
 * @param {string} event
 * @param {{code?:number, stdout?:string, stderr?:string}} r
 * @returns {number}
 */
function modelChars(event, r) {
  const stdout = typeof r.stdout === 'string' ? r.stdout : '';
  if ((r.code || 0) === 2) return (typeof r.stderr === 'string' ? r.stderr.trim().length : 0);
  const json = parseJson(stdout);
  if (!json) return (r.code || 0) === 0 && PLAIN_IS_CONTEXT.has(event) ? stdout.trim().length : 0;
  const hso = json.hookSpecificOutput && typeof json.hookSpecificOutput === 'object' ? json.hookSpecificOutput : {};
  let n = 0;
  if (typeof hso.additionalContext === 'string') n += hso.additionalContext.length;
  if (json.decision === 'block' && typeof json.reason === 'string') n += json.reason.length;
  if (typeof hso.permissionDecisionReason === 'string' && hso.permissionDecision === 'deny') n += hso.permissionDecisionReason.length;
  return n;
}

function sizeOf(v) {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  try { return JSON.stringify(v).length; } catch { return 0; }
}

/**
 * Sum of the main-thread assistant usage after the line with `after.uuid`.
 * When that line is no longer in the tail (a turn longer than TAIL_BYTES),
 * only lines newer than `after.ts` count, so no call is counted twice.
 * Returns the newest uuid and timestamp too.
 * @param {string} text JSONL tail (may start mid-line)
 * @param {{uuid?:string|null, ts?:string|null}|null} after
 * @param {{sidechain?:boolean}} [opts] sidechain: count subagent lines too (a subagent's own transcript)
 */
function usageSince(text, after, opts = {}) {
  const sum = { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  let last = null;
  let lastTs = null;
  const lines = String(text || '').split('\n');
  let start = 0;
  let minTs = null;
  if (after && after.uuid) {
    const at = lines.findIndex((l) => l.includes(`"uuid":"${after.uuid}"`));
    if (at >= 0) start = at + 1;
    else minTs = after.ts || null;
  }
  const seen = new Set();
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes('"assistant"') || !line.includes('"usage"')) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type !== 'assistant' || (o.isSidechain && !opts.sidechain)) continue;
    if (minTs && !(typeof o.timestamp === 'string' && o.timestamp > minTs)) continue;
    last = o.uuid || last;
    lastTs = o.timestamp || lastTs;
    // One API call can be split over several lines (one per content block)
    // that repeat the same usage: count each message id once.
    const id = o.message && o.message.id;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    const u = (o.message && o.message.usage) || {};
    sum.calls++;
    sum.input += u.input_tokens || 0;
    sum.cacheRead += u.cache_read_input_tokens || 0;
    sum.cacheWrite += u.cache_creation_input_tokens || 0;
    sum.output += u.output_tokens || 0;
  }
  return { sum, last, lastTs };
}

function readTail(file) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } catch { return ''; } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * The transcript from byte `offset` to its end, cut back to the last full line. `next` = the offset the
 * following read starts at. An unread span over MAX_READ_BYTES keeps only its newest part (`cut`).
 * @returns {{text:string, next:number, cut:boolean}|null} null when the file cannot be read or shrank
 */
function readFrom(file, offset) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    if (!(offset >= 0) || offset > size) return null;
    const start = Math.max(offset, size - MAX_READ_BYTES);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const end = buf.lastIndexOf(0x0a) + 1; // a line still being written waits for the next read
    return { text: buf.subarray(0, end).toString('utf8'), next: start + end, cut: start > offset };
  } catch { return null; } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/** The per-session read marker: `uuid \t ts \t offset` (0.1.0 wrote only the first two fields). */
function readMarker(markerFile) {
  try {
    const [uuid, ts, off] = fs.readFileSync(markerFile, 'utf8').replace(/\r?\n$/, '').split('\t');
    const offset = off === undefined || off === '' ? null : Number(off);
    return { uuid: uuid || null, ts: ts || null, offset: Number.isFinite(offset) ? offset : null };
  } catch { return null; }
}

function rotate(file) {
  const text = fs.readFileSync(file, 'utf8');
  const keep = text.slice(Math.floor(text.length / 2));
  const nl = keep.indexOf('\n');
  fs.writeFileSync(file, nl === -1 ? '' : keep.slice(nl + 1));
}

function append(file, rec) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try { if (fs.statSync(file).size > MAX_BYTES) rotate(file); } catch { /* absent: append creates it */ }
  fs.appendFileSync(file, `${JSON.stringify(rec)}\n`);
}

/** The Claude Project id a wake envelope names (`<project id="chan_…">`), or null. */
function chanOf(prompt) {
  return require('./project-thread').projectId(prompt) || null;
}

const CHAN_FLAG = 'dotclaude-token-log-chan';

/**
 * `{thread: true, claudeProject?}` when the session is a Claude Projects thread, else `{}` —
 * the field is absent for every other session. The `chan_…` id comes from the wake prompt
 * and is kept per session for the events that carry no prompt. Never throws.
 * @param {object} p parsed hook input
 */
function threadFields(p) {
  try {
    const pt = require('./project-thread');
    if (!pt.isThread(p)) return {};
    const out = { thread: true };
    const { sessionFile, readSessionFile, writeSessionFile } = require('./session-id');
    // the dispatcher unwraps `prompt` to the person's text; the envelope with the project id is `prompt_raw`
    let chan = chanOf(typeof p.prompt_raw === 'string' ? p.prompt_raw : p.prompt);
    if (chan) {
      try { writeSessionFile(sessionFile(CHAN_FLAG, p.session_id), chan); } catch { /* advisory */ }
    } else if (p.session_id) {
      const saved = readSessionFile(CHAN_FLAG, p.session_id, { exact: true });
      chan = saved ? String(saved.content || '').trim() : null;
    }
    if (chan) out.claudeProject = chan;
    return out;
  } catch {
    return {};
  }
}

function allowed(opts) {
  if (opts && typeof opts.allowed === 'boolean') return opts.allowed;
  try { return require('./features').featureAllowed('token-log'); } catch { return false; }
}

function markerFile(sid) {
  return require('./session-id').sessionFile('dotclaude-token-log-last', sid);
}

function writeMarker(sid, uuid, ts, offset) {
  try { require('./session-id').writeSessionFile(markerFile(sid), `${uuid || ''}\t${ts || ''}\t${offset}`); } catch { /* the next Stop falls back to the tail */ }
}

/** SessionStart: the transcript up to here is history, not this session's use; a marker that exists stays. */
function seedMarker(p) {
  if (readMarker(markerFile(p.session_id))) return;
  try { writeMarker(p.session_id, null, null, fs.statSync(p.transcript_path).size); } catch { /* no transcript yet: offset 0 */ writeMarker(p.session_id, null, null, 0); }
}

/** Stop: the main-thread usage since the previous read, from the marker's byte offset (else the 0.1.0 tail). */
function stopUsage(p, rec) {
  const marker = readMarker(markerFile(p.session_id));
  const slice = marker && marker.offset !== null ? readFrom(p.transcript_path, marker.offset) : null;
  let text;
  let after = null;
  let next = null;
  if (slice) {
    text = slice.text;
    next = slice.next;
    if (slice.cut && marker.uuid) after = { uuid: marker.uuid, ts: marker.ts };
  } else {
    text = readTail(p.transcript_path);
    if (marker && marker.uuid) after = { uuid: marker.uuid, ts: marker.ts };
    try { next = fs.statSync(p.transcript_path).size; } catch { next = null; }
  }
  const { sum, last, lastTs } = usageSince(text, after);
  if (sum.calls) rec.usage = sum;
  if (next !== null) writeMarker(p.session_id, last || (marker && marker.uuid), lastTs || (marker && marker.ts), next);
}

/**
 * Record one dispatched hook event. Never throws.
 * @param {string} event
 * @param {object|null} payload parsed hook input
 * @param {Array<{name:string, code?:number, stdout?:string, stderr?:string}>} results
 * @param {{allowed?:boolean, file?:string}} [opts]
 * @returns {object|null} the record written, or null
 */
function recordEvent(event, payload, results, opts = {}) {
  try {
    const file = opts.file || filePath();
    if (!file || !allowed(opts)) return null;
    const p = payload && typeof payload === 'object' ? payload : {};
    const hooks = {};
    let ctx = 0;
    for (const r of results || []) {
      const n = modelChars(event, r || {});
      if (n > 0) { hooks[r.name] = n; ctx += n; }
    }
    const rec = { v: 1, ts: new Date().toISOString(), sid: p.session_id || null, event, ctx, hooks };
    Object.assign(rec, threadFields(p));
    if (event === 'PostToolUse' || event === 'PreToolUse') rec.tool = p.tool_name || null;
    if (event === 'PostToolUse') rec.result = sizeOf(p.tool_response);
    if (p.agent_id) rec.agent = true;
    if (event === 'SessionStart' && p.transcript_path && p.session_id) seedMarker(p);
    if (event === 'Stop' && p.transcript_path && p.session_id) stopUsage(p, rec);
    if (event === 'SubagentStop' && p.agent_transcript_path) {
      const r = readFrom(p.agent_transcript_path, 0);
      const { sum } = usageSince(r ? r.text : '', null, { sidechain: true });
      if (sum.calls) rec.subUsage = sum;
    }
    if (!rec.ctx && !rec.usage && !rec.subUsage && !rec.result) return null;
    append(file, rec);
    return rec;
  } catch {
    return null;
  }
}

module.exports = { recordEvent, modelChars, usageSince, readFrom, readMarker, filePath, threadFields, chanOf, MAX_BYTES };
