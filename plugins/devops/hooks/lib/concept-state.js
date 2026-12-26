/**
 * @module concept-state
 * @description The state files of the open concept pages: the ONE reader and
 *   writer every hook, script and the MCP server goes through.
 *
 *   Each concept has its own file, `.claude/concept-active.<page>.json`. One
 *   shared `concept-active.json` held only the newest concept, so with two open
 *   pages `verify` and `close` acted on the wrong one and the older one was
 *   never resumed after a restart. The files sit directly in `.claude/`: the
 *   project root is the state file's grandparent for every watcher.
 *
 *   `.claude/concept-active.json` stays as a copy of the newest concept, for a
 *   session that still runs an older plugin copy and for readers that only ask
 *   "is a concept open?" (the devops mod). It is read as well: an older copy
 *   writes nothing else.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LEGACY = 'concept-active.json';
const NAME_RE = /^concept-active(?:\.[A-Za-z0-9_-]{1,80})?\.json$/i;

const normHtml = (p) => String(p || '').replace(/\\/g, '/').replace(/^(?:\.?\/)+/, '');
const htmlOf = (s) => (s && typeof s.html_path === 'string' ? normHtml(s.html_path) : '');
const dirOf = (root) => path.join(root || process.cwd(), '.claude');
const legacyPath = (root) => path.join(dirOf(root), LEGACY);
/** `<root>/.claude/concept-active*.json` → root. */
const rootOf = (statePath) => path.dirname(path.dirname(statePath));
const isLegacy = (p) => path.basename(p).toLowerCase() === LEGACY;
/** Is `p` a concept state file (either kind)? Accepts both slash styles. */
const isStateFile = (p) => NAME_RE.test(String(p || '').split(/[\\/]/).pop());

/**
 * File-name key of a page: readable ASCII, plus a hash once anything had to be changed.
 * A page in a folder below docs/concepts/ is named with it: `a/index.html` and `b/index.html` are two concepts.
 */
function keyFor(html) {
  const nested = /(?:^|\/)docs\/concepts\/(.+\/[^/]+)$/i.exec(normHtml(html));
  const base = (nested ? nested[1] : path.posix.basename(normHtml(html))).replace(/\.html$/i, '');
  const safe = base.replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 60);
  return safe && safe === base ? safe : `${safe || 'page'}-${crypto.createHash('sha1').update(base).digest('hex').slice(0, 8)}`;
}

/**
 * Folder name of a page's durable store and artifact record below `.claude/concepts/`.
 * `_store_name` in scripts/concept-server.py is the same rule: change both. A page directly in
 * docs/concepts/ keeps its plain file name (every store written so far), one in a folder below has its key.
 */
function storeName(html) {
  const p = normHtml(html);
  return /(?:^|\/)docs\/concepts\/.+\/[^/]+$/i.test(p) ? keyFor(p) : path.posix.basename(p).replace(/\.html$/i, '');
}

const storeDir = (root, html) => path.join(dirOf(root), 'concepts', storeName(html));

const pathFor = (root, html) => path.join(dirOf(root), `concept-active.${keyFor(html)}.json`);

/** One state file as an object, or null while it is missing, half-written or not an object. */
function read(p) {
  try {
    const o = JSON.parse(fs.readFileSync(p, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch { return null; }
}

const sameConcept = (a, b) => !!a && !!b && (htmlOf(a) || htmlOf(b) ? htmlOf(a) === htmlOf(b) : a.port === b.port);
const sameRun = (a, b) => a.port === b.port && (a.owner || '') === (b.owner || '');

/** The Claude process this code runs under, or 0. */
function claudePid(env = process.env) {
  return parseInt(env.CLAUDE_PID, 10) || process.ppid || 0;
}

/** The waker's beat file of a port (scripts/concept-watch.js), or null. */
function readBeat(root, port) { return read(path.join(dirOf(root), `concept-waker-${port}.json`)); }

/**
 * Every open concept of `root`, this session's own first, then the newest first.
 * A page named by both its own file and the shared one counts once: the file
 * written last wins, so a run an older plugin copy started (or paused) is seen.
 * "Own" = its waker was started by the Claude process `pid`.
 * @param {string} root
 * @param {{pid?:number}} [opts]
 * @returns {{path:string, state:object, mtimeMs:number, own:boolean}[]}
 */
function list(root, { pid = claudePid() } = {}) {
  let names = [];
  try { names = fs.readdirSync(dirOf(root)).filter((n) => NAME_RE.test(n)); } catch { return []; }
  // Per-concept files first: the shared copy is merged into them.
  names.sort((a, b) => Number(isLegacy(a)) - Number(isLegacy(b)));
  const out = [];
  for (const n of names) {
    const p = path.join(dirOf(root), n);
    const state = read(p);
    if (!state) continue;
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(p).mtimeMs; } catch { /* just removed */ }
    const twin = out.find((e) => sameConcept(e.state, state));
    if (!twin) { out.push({ path: p, state, mtimeMs }); continue; }
    if (mtimeMs < twin.mtimeMs) continue;
    if (!sameRun(twin.state, state)) twin.path = p; // another run of the page: its own file no longer describes it
    twin.state = state;
    twin.mtimeMs = mtimeMs;
  }
  for (const e of out) {
    const b = pid ? readBeat(root, e.state.port) : null;
    e.own = Boolean(b && b.owner_pid === pid);
  }
  const at = (e) => Date.parse(e.state.started_at) || e.mtimeMs;
  return out.sort((a, b) => Number(b.own) - Number(a.own) || at(b) - at(a) || b.mtimeMs - a.mtimeMs);
}

/** Does any state file exist for `root`, readable or not? */
function any(root) {
  try { return fs.readdirSync(dirOf(root)).some((n) => NAME_RE.test(n)); } catch { return false; }
}

/**
 * The file that holds the caller's concept. A watcher started with the shared
 * path (an older plugin copy) keeps being serviced once a second concept took
 * that file over: its own file is found by port and owner.
 * @param {string} statePath the path the caller was given
 * @param {{port?:number, owner?:string}} [who]
 */
function resolve(statePath, { port, owner } = {}) {
  if (!isStateFile(statePath) || (!port && !owner)) return statePath;
  const mine = (s) => (!port || s.port === port) && (!owner || !s.owner || s.owner === owner);
  const given = read(statePath);
  if (given && mine(given)) return statePath;
  // A half-written file is no reason to look elsewhere.
  if (!given && fs.existsSync(statePath)) return statePath;
  // A page's own file stays the truth about that page, also when it moved to another port.
  if (given && !isLegacy(statePath)) return statePath;
  const hit = list(rootOf(statePath), { pid: 0 }).find((e) => mine(e.state));
  return hit ? hit.path : statePath;
}

/** Atomic; a direct write is the fallback for Windows' EPERM on a rename over an open file. */
function put(p, state) {
  const data = `${JSON.stringify(state, null, 2)}\n`;
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, p);
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never existed */ }
    fs.writeFileSync(p, data);
  }
}

/**
 * Rewrite an existing concept's state and keep its copy in step. Throws when
 * the file itself cannot be written; a copy that fails is retried by the next write.
 */
function write(statePath, state) {
  put(statePath, state);
  const root = rootOf(statePath);
  if (!isStateFile(statePath) || !htmlOf(state)) return;
  const twin = isLegacy(statePath) ? pathFor(root, state.html_path) : legacyPath(root);
  const there = read(twin);
  if (!there || !sameConcept(there, state) || !sameRun(there, state)) return;
  try { put(twin, state); } catch { /* next write */ }
}

/** Open a concept: its own file, and the shared copy now names it. Returns its state path. */
function open(root, state) {
  fs.mkdirSync(dirOf(root), { recursive: true });
  const shared = read(legacyPath(root));
  // A concept only the shared file knows (an older plugin copy opened it) gets its own file before it is replaced.
  if (shared && htmlOf(shared) && !sameConcept(shared, state) && !fs.existsSync(pathFor(root, shared.html_path))) {
    put(pathFor(root, shared.html_path), shared);
  }
  const p = pathFor(root, state.html_path);
  put(p, state);
  put(legacyPath(root), state);
  return p;
}

/**
 * Forget a concept: its own file, the shared copy when it names the same run,
 * and its waker beat. The shared copy then names the newest concept left.
 * With `owner`, only that session's concept is touched (#417).
 * @returns {{removed:boolean, reason?:string}}
 */
function remove(statePath, { owner, port } = {}) {
  const root = rootOf(statePath);
  const p = resolve(statePath, { owner, port });
  const state = read(p);
  if (!state) {
    if (!fs.existsSync(p)) return { removed: false, reason: 'gone' };
    if (owner) return { removed: false, reason: 'unreadable' };
  } else if (owner && state.owner && state.owner !== owner) {
    return { removed: false, reason: `belongs to ${state.owner}` };
  }
  try { fs.unlinkSync(p); } catch { /* already gone */ }
  if (state) {
    for (const twin of htmlOf(state) ? [legacyPath(root), pathFor(root, state.html_path)] : []) {
      const t = twin === p ? null : read(twin);
      // An own file of an older run of the page goes with it: one page, one concept.
      if (t && sameConcept(t, state) && (sameRun(t, state) || isLegacy(p))) try { fs.unlinkSync(twin); } catch { /* gone */ }
    }
    if (Number.isInteger(state.port)) try { fs.unlinkSync(path.join(dirOf(root), `concept-waker-${state.port}.json`)); } catch { /* none */ }
  }
  if (!fs.existsSync(legacyPath(root))) {
    const left = list(root, { pid: 0 })[0];
    if (left) try { put(legacyPath(root), left.state); } catch { /* the own files are the truth */ }
  }
  return { removed: true };
}

/** Mark a concept paused (#555). Same owner rule as `remove`. */
function pause(statePath, { owner, port, now = Date.now() } = {}) {
  const p = resolve(statePath, { owner, port });
  const state = read(p);
  if (!state) return { paused: false, reason: 'gone' };
  if (owner && state.owner && state.owner !== owner) return { paused: false, reason: `belongs to ${state.owner}` };
  write(p, { ...state, paused_at: new Date(now).toISOString() });
  return { paused: true };
}

module.exports = {
  LEGACY, NAME_RE, isStateFile, isLegacy, legacyPath, pathFor, keyFor, storeName, storeDir, rootOf, claudePid,
  read, readBeat, list, any, resolve, open, write, remove, pause,
};
