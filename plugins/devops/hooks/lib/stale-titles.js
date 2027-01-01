/**
 * @module stale-titles
 * @version 0.9.0
 * @description Finds sessions whose sidebar title still says ⏳ although no
 *   Claude process works on them any more — left behind when the Desktop app
 *   or Claude Code crashed or was quit mid-turn, so no Stop hook (F5) could
 *   swap the hourglass for `👉 ➜ ⚡ `.
 *
 *   Source: the Desktop app keeps each session's current title in the sidecar
 *   `~/.claude/projects/<slug>/<sessionId>/custom-title.json`
 *   (`{"customTitle": …}`) — a few bytes, no transcript tail to read. A
 *   session id can sit under several slugs (it moved into a worktree); the
 *   newest sidecar wins. A candidate needs a ⏳ title (or a 👉 approval head:
 *   a crash mid-approval leaves the finger with nobody left to approve), a transcript idle for
 *   `idleMs`, and no live Claude process in the governor's session file. The
 *   caller's own session is never one. The hook only pre-filters: Claude
 *   still checks `isRunning:false` in list_sessions before renaming.
 *
 *   0.3.0 — concept offline: a concept title (`👉 ➜ 🧭` waiting,
 *   `⏳ ➜ 🧭` working) whose bridge server is gone becomes
 *   `🔴 ➜ 🧭` — the page cannot reach Claude until the session is
 *   resumed (ss.concept.resume relaunches the bridge). The bridge counts as
 *   alive only when a registry entry (`~/.claude/concept-bridges/<port>.json`)
 *   for the session's worktree names a live pid that started after the last
 *   boot — Windows reuses pids, and after a reboot every entry is stale.
 *
 *   0.4.0 — limit stop: a ⏳ title whose transcript ends on Claude Code's
 *   "limit hit" record (lib/burn-state limitEvidence) becomes
 *   `👉 ➜ 🔋`, not Interrupted. Until then only the paused card set
 *   that title, so a session the limit cut mid-turn kept its ⏳ for good.
 *
 *   0.5.0 — stillStale (#1299): the scan's list is re-checked when it is
 *   delivered; a session that ran since the scan or whose bridge is back
 *   keeps its title.
 *
 *   0.6.0 (#1375): a session that finished in a headless resume has a kept
 *   title (lib/title-pending): the one its card demanded and nobody could set.
 *   While the sidebar still shows the title it was meant to replace, that kept
 *   title is the right-hand side instead of Interrupted.
 *
 *   0.7.0: a 🧘 title (a command waited for the load governor) is left alone
 *   while the governor queue still holds that session's deferral — the
 *   watcher resumes an ended session once its command can run. With no
 *   deferral left nothing watches any more: Interrupted, like a ⏳ title.
 *
 *   0.8.0 (#1472): a session whose transcript ended before the last boot was
 *   killed by the reboot: `👉 ➜ 💻`, not Interrupted, so the title says why.
 *
 *   0.9.0 (#1473): a session that waits for its own background work is working,
 *   however long that takes. Alive also by Claude Code's own session record
 *   (`~/.claude/sessions/<pid>.json`), so a missing governor record no longer
 *   makes it look dead. An open shell task holds the title as long as the process
 *   lives (its end always reaches the transcript); an agent or a workflow while
 *   one of its transcripts still moves.
 */

const fs = require('fs');
const os = require('os');
const conceptState = require('./concept-state');
const path = require('path');
const {
  STATUS, INTERRUPTED_PREFIX, LIMIT_PREFIX, CONCEPT_PREFIX, CONCEPT_WORKING_PREFIX, CONCEPT_OFFLINE_PREFIX, REBOOT_PREFIX,
  stripPrefixes, classify, startsWithPrefix, SUB_MARK,
} = require('./title-scheme');

const { OPEN_WORK_PULSE_TTL_MS, isPulseStale } = require('./pulse-ttl');

const IDLE_MS = 2 * 60_000;
/** A live session idle this long with no open background work is treated as idle too (#964). */
const LIVE_IDLE_MS = 60 * 60_000;
const MAX_AGE_MS = 7 * 24 * 3_600_000;
/** How much of the transcript tail is read for the session's cwd. */
const CWD_TAIL_BYTES = 64 * 1024;

function mtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** True when the governor still tracks a live Claude process for `id`. */
function governorAlive(id, governorDir) {
  if (!governorDir) return false;
  try {
    const s = JSON.parse(fs.readFileSync(path.join(governorDir, `${id}.json`), 'utf8'));
    return pidAlive(Number(s.claudePid));
  } catch { return false; }
}

/**
 * The sessions Claude Code itself lists as open: ids of its records whose pid
 * lives. A record from before the last boot, or with no start time, is dead: its pid may be reused.
 */
function claudeSessions(dir, bootMs) {
  const ids = new Set();
  let names;
  try { names = fs.readdirSync(dir); } catch { return ids; }
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (Number(r.startedAt) >= bootMs && pidAlive(Number(r.pid))) ids.add(r.sessionId);
    } catch { /* half-written or gone */ }
  }
  return ids;
}

/** Newest write of the session's agent and workflow transcripts (`<session>/subagents/**`), 0 without one. */
function agentPulse(transcript) {
  let newest = 0;
  const walk = (dir, depth) => {
    let list;
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (depth) walk(p, depth - 1); } else newest = Math.max(newest, mtime(p) || 0);
    }
  };
  walk(path.join(transcript.replace(/\.jsonl$/, ''), 'subagents'), 2);
  return newest;
}

/**
 * True while background work the (living) session started still runs; dev servers do not count.
 * A shell task: open in the transcript is enough. An agent or workflow whose end got lost
 * would hold the title for good, so it also needs a pulse (pulse-ttl).
 */
function holdsOpenWork(transcript, tm, now) {
  const pulses = () => !isPulseStale(Math.max(tm, agentPulse(transcript)), now, OPEN_WORK_PULSE_TTL_MS);
  try {
    const open = require('./pending-tasks').scanOpenTasksInFile(transcript);
    return open.some((t) => t.kind === 'task') || (open.length > 0 && pulses());
  } catch { return pulses(); }
}

/** The title `title` becomes: Interrupted in front of its bare text, or null. */
function interruptedFor(title) {
  if (typeof title !== 'string') return null;
  // 🔥 is ⏳ inside a burn (title-scheme 3.2): the same stale work.
  if (!title.startsWith(STATUS.work) && !title.startsWith(STATUS.burn) && classify(title) !== 'approval') return null;
  const rest = stripPrefixes(title).trim();
  return rest ? INTERRUPTED_PREFIX + rest : null;
}

/**
 * The title a 🧘 session becomes once nothing watches the load for it: Interrupted
 * in front of its bare text (a sub marker kept), or null — no 🧘 head, or the
 * governor still holds one of its deferrals (`deferralOpen`).
 */
function loadWaitFor(title, deferralOpen) {
  if (typeof title !== 'string' || classify(title) !== 'load-wait' || deferralOpen()) return null;
  const sub = title.startsWith(SUB_MARK);
  const rest = stripPrefixes(title).trim();
  return rest ? (sub ? SUB_MARK + ' ' : '') + INTERRUPTED_PREFIX + rest : null;
}

/**
 * The title a session becomes whose turn a usage limit cut: `👉 ➜ 🔋`
 * in front of its bare text (a sub marker kept), or null. Entry rule as
 * interruptedFor — a limit stop runs no model turn, so no card could set this
 * title itself.
 */
function limitFor(title) {
  if (typeof title !== 'string') return null;
  // A linked side session carries `🔗 ` in front of its head; the limit cuts it like any other.
  const core = title.startsWith(SUB_MARK) ? title.slice(SUB_MARK.length).trimStart() : title;
  if (!core.startsWith(STATUS.work) && !core.startsWith(STATUS.burn) && classify(core) !== 'approval') return null;
  const rest = stripPrefixes(core).trim();
  if (!rest) return null;
  return (core === title ? '' : SUB_MARK + ' ') + LIMIT_PREFIX + rest;
}

/** An Interrupted title as the Reboot one (a sub marker kept); any other title unchanged. */
function rebootFor(next) {
  return typeof next === 'string' ? next.replace(INTERRUPTED_PREFIX, REBOOT_PREFIX) : next;
}

/** True when the transcript's newest answer is Claude Code's own "limit hit" record. */
function limitStopped(jsonl) {
  try { return require('./burn-state').limitEvidence(jsonl).limited === true; } catch { return false; }
}

/** True for a concept head that promises a live page (waiting or working). */
function isConceptTitle(title) {
  return typeof title === 'string'
    && (startsWithPrefix(title, CONCEPT_PREFIX) || startsWithPrefix(title, CONCEPT_WORKING_PREFIX));
}

/** The title a concept session with a dead bridge becomes, or null. */
function offlineFor(title) {
  if (!isConceptTitle(title)) return null;
  const rest = stripPrefixes(title).trim();
  return rest ? CONCEPT_OFFLINE_PREFIX + rest : null;
}

/** The last `cwd` a transcript recorded, or null. Reads only the tail. */
function transcriptCwd(jsonl) {
  let fd;
  try {
    fd = fs.openSync(jsonl, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, CWD_TAIL_BYTES);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const text = buf.toString('utf8');
    const re = /"cwd":("(?:[^"\\]|\\.)*")/g;
    let last = null;
    for (let m = re.exec(text); m; m = re.exec(text)) last = m[1];
    return last ? JSON.parse(last) : null;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * The roots a session's concept bridge can serve from: its cwd, and the
 * other checkout its concept watcher was launched for (#1090 — the pointer
 * post.concept.title leaves in the temp dir).
 *
 * @param {string} sessionId
 * @param {string} jsonl
 * @param {string} [tmpDir]
 * @returns {string[]}
 */
function conceptRoots(sessionId, jsonl, tmpDir = os.tmpdir()) {
  const roots = [];
  const cwd = transcriptCwd(jsonl);
  if (cwd) roots.push(cwd);
  const state = launchedState(sessionId, tmpDir);
  if (state) roots.push(path.win32.dirname(path.win32.dirname(state))); // reads both separators
  return roots;
}

/** The state path the session launched its concept watcher for, or ''. */
function launchedState(sessionId, tmpDir = os.tmpdir()) {
  try { return fs.readFileSync(path.join(tmpDir, `dotclaude-devops-concept-state-${sessionId}`), 'utf8').trim(); } catch { return ''; }
}

/**
 * Is this session's concept bridge alive? Several concepts may share a
 * directory: the session's own state file names the port, so another page's
 * living bridge does not pass for this one.
 */
function conceptAlive(sessionId, jsonl, bridge) {
  const launched = launchedState(sessionId, bridge.tmpDir);
  const own = launched && !conceptState.isLegacy(launched) ? conceptState.read(launched) : null;
  return bridgeAlive(conceptRoots(sessionId, jsonl, bridge.tmpDir), own ? { ...bridge, port: own.port } : bridge);
}

/**
 * True when a concept bridge for one of `roots` is alive: a registry entry
 * for that worktree with a live pid that started after the last boot. No
 * root known → true (no evidence, keep the title).
 *
 * @param {string[]} roots
 * @param {{ registryDir?: string, bootMs?: number, port?: number, isAlive?: (pid: number) => boolean }} [o]
 */
function bridgeAlive(roots, { registryDir, bootMs, port = 0, isAlive = pidAlive } = {}) {
  if (!roots.length) return true;
  const dir = registryDir || process.env.CONCEPT_BRIDGE_REGISTRY_DIR || path.join(os.homedir(), '.claude', 'concept-bridges');
  const boot = Number.isFinite(bootMs) ? bootMs : Date.now() - os.uptime() * 1000;
  let names;
  try { names = fs.readdirSync(dir); } catch { return false; }
  const want = new Set(roots.map(normPath));
  for (const n of names) {
    if (!/^\d+\.json$/.test(n) || (port && n !== `${port}.json`)) continue;
    let e;
    try { e = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')); } catch { continue; }
    if (!e || !want.has(normPath(e.worktree))) continue;
    const started = Date.parse(e.started_at);
    if (Number.isFinite(started) && started < boot) continue;
    if (isAlive(Number(e.pid))) return true;
  }
  return false;
}

/**
 * Stale ⏳ sessions under `root` (`~/.claude/projects`), and concept sessions
 * whose bridge is gone.
 *
 * @param {{ root?: string, sessionsDir?: string, governorDir?: string|null, selfId?: string,
 *   now?: number, idleMs?: number, bootMs?: number, seen?: Record<string, number>,
 *   bridge?: { registryDir?: string, bootMs?: number, tmpDir?: string,
 *     isAlive?: (pid: number) => boolean } }} [o]
 *   `sessionsDir` holds Claude Code's own session records.
 *   `bootMs` is the start of this boot (default: from the OS uptime).
 *   `seen` maps session id → transcript mtime already reported; an unchanged
 *   one is skipped so every session start does not repeat the sweep.
 *   `pending` maps session id → kept title (lib/title-pending); `dropPending`
 *   is called for an entry the sidebar title has overtaken.
 * @returns {{ sessionId: string, title: string, next: string, mtimeMs: number, jsonl: string }[]}
 */
function findStaleTitles({
  root = path.join(os.homedir(), '.claude', 'projects'),
  governorDir = path.join(os.homedir(), '.claude', 'governor', 'sessions'),
  selfId = '', now = Date.now(), idleMs = IDLE_MS, seen = {}, bridge = {},
  pending = {}, dropPending = () => {},
  bootMs = Number.isFinite(bridge.bootMs) ? bridge.bootMs : now - os.uptime() * 1000,
  sessionsDir = path.join(path.dirname(root), 'sessions'),
  queueDir = governorDir ? path.join(path.dirname(governorDir), 'queue') : null,
} = {}) {
  const newest = new Map();
  let live = null;
  let slugs;
  try { slugs = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue;
    let ids;
    try { ids = fs.readdirSync(path.join(root, slug.name), { withFileTypes: true }); } catch { continue; }
    for (const id of ids) {
      if (!id.isDirectory() || !/^[\w-]+$/.test(id.name) || id.name === selfId) continue;
      const sidecar = path.join(root, slug.name, id.name, 'custom-title.json');
      const sm = mtime(sidecar);
      if (sm === null || now - sm > MAX_AGE_MS) continue;
      const jsonl = path.join(root, slug.name, `${id.name}.jsonl`);
      const tm = mtime(jsonl) ?? sm;
      const prev = newest.get(id.name);
      if (!prev || sm > prev.sm) newest.set(id.name, { sidecar, sm, jsonl, tm: Math.max(tm, prev ? prev.tm : 0) });
      else prev.tm = Math.max(prev.tm, tm);
    }
  }
  const out = [];
  for (const [sessionId, { sidecar, tm, jsonl }] of newest) {
    const kept = Object.hasOwn(pending, sessionId) ? pending[sessionId] : null;
    if (!kept && (now - tm < idleMs || seen[sessionId] === tm)) continue;
    let title;
    try { title = JSON.parse(fs.readFileSync(sidecar, 'utf8')).customTitle; } catch { continue; }
    if (kept && title !== kept.from) dropPending(sessionId);
    if (now - tm < idleMs || seen[sessionId] === tm) continue;
    // The turn ended properly, only its title could not be set: no governor or
    // limit check. A kept concept title still needs its page to be reachable.
    if (kept && title === kept.from && !kept.prompted) {
      const red = offlineFor(kept.title);
      const next = red && !conceptAlive(sessionId, jsonl, bridge) ? red : kept.title;
      out.push({ sessionId, title, next, mtimeMs: tm, jsonl });
      continue;
    }
    // A concept page whose bridge is gone cannot reach Claude: say so in red,
    // whether the page waited (👉) or Claude was working on it (⏳).
    const offline = offlineFor(title);
    if (offline && !conceptAlive(sessionId, jsonl, bridge)) {
      out.push({ sessionId, title, next: offline, mtimeMs: tm, jsonl });
      continue;
    }
    const next = interruptedFor(title) || loadWaitFor(title, () => {
      if (!queueDir) return true;
      try { return require('./load-wait-title').hasOpenDeferral(sessionId, { queueDir, now }); } catch { return true; }
    });
    // A usage limit ended the turn: the process is still there and waits, and
    // "Interrupted" would hide why. Say Limit, whether or not the process lives.
    const limit = limitFor(title);
    if (limit && limitStopped(jsonl)) {
      out.push({ sessionId, title, next: limit, mtimeMs: tm, jsonl });
      continue;
    }
    if (!next) continue;
    // A live process normally keeps the title; only a long idle session whose
    // transcript holds no open work (a dev server does not count) is handed on.
    const alive = governorAlive(sessionId, governorDir) || (live ??= claudeSessions(sessionsDir, bootMs)).has(sessionId);
    if (alive && (now - tm < LIVE_IDLE_MS || holdsOpenWork(jsonl, tm, now))) continue;
    // Its last sign of life is older than this boot: the reboot ended it, and the title says so.
    out.push({ sessionId, title, next: tm < bootMs ? rebootFor(next) : next, mtimeMs: tm, jsonl });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/**
 * #1299: the entries of a scan that still hold when its list is delivered —
 * possibly much later (lib/deferred-results). An entry is dropped when its
 * transcript changed since the scan (the session ran a turn; its own title is
 * authoritative, and a concept session returns to the same `👉 ➜ 🧭` head
 * after every turn, so title equality proves nothing), when the transcript is
 * gone, and a `🔴` entry when its bridge is alive again.
 *
 * @param {{ sessionId: string, title: string, next: string, mtimeMs: number, jsonl?: string }[]} stale
 * @param {{ bridge?: { registryDir?: string, bootMs?: number, tmpDir?: string, isAlive?: (pid: number) => boolean } }} [o]
 */
function stillStale(stale, { bridge = {} } = {}) {
  if (!Array.isArray(stale)) return [];
  return stale.filter((s) => {
    if (!s || typeof s.jsonl !== 'string' || !Number.isFinite(s.mtimeMs)) return false;
    const cur = mtime(s.jsonl);
    if (cur === null || cur > s.mtimeMs) return false;
    if (startsWithPrefix(String(s.next), CONCEPT_OFFLINE_PREFIX)
      && conceptAlive(s.sessionId, s.jsonl, bridge)) return false;
    return true;
  });
}

module.exports = { findStaleTitles, stillStale, interruptedFor, loadWaitFor, limitFor, offlineFor, rebootFor, bridgeAlive, conceptRoots, transcriptCwd, IDLE_MS, LIVE_IDLE_MS };
