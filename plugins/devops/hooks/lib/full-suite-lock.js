'use strict';
/**
 * @module full-suite-lock
 * @version 2.1.0
 * @description Per-PROJECT lock: only ONE full test-suite run at a time per
 *   repo. Several Claude sessions starting `npm test` of the same repo in
 *   parallel froze the PC (hundreds of short-lived git processes, 2026-11-22),
 *   and each of those runs proves the same thing. The second run is blocked by
 *   pre.test.fullguard (with holder + age), the first releases it in
 *   post.test.release.
 *
 *   The lock was machine-wide until 2.0.0: a full run in one project then
 *   blocked every other project for up to 30 min, whether the machine had room
 *   or not. Across projects the load governor decides now (its admission gate
 *   sees every `npm test`): a second project's suite runs when CPU, disk and
 *   RAM allow it and waits only when they do not.
 *
 *   State: `<governor home>/full-suite/<name>-<key>.lock` = {sessionId,
 *   toolUseId, cwd, startedAt, pid}; the key is the repo's git common dir, so
 *   all worktrees of a clone share one lock. Outside a work tree the resolved
 *   cwd is the key. Plain fs, no process spawn. A hook runs as a short-lived
 *   child of the dispatcher, so `pid` is informational only; liveness is a
 *   lease: a holder older than LOCK_TTL_MS (crash, quit, never-released) is
 *   stale and taken over (isPulseStale). A run_in_background suite is not
 *   released by PostToolUse (the tool call returns at once); it keeps the lock
 *   until the lease expires.
 *   The same session may re-run (lock refreshed). Fails open on any fs error.
 *   Race safety: the lock appears with its full content at once (temp file +
 *   hard link), an unparseable lock younger than PARTIAL_GRACE_MS counts as
 *   held, and a stale lock is renamed aside before the exclusive re-create, so
 *   two waiters never both win.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { isPulseStale } = require('./pulse-ttl');

const LOCK_TTL_MS = 30 * 60_000;

function lockDir() {
  const { paths } = require('../../scripts/governor/config');
  return path.join(paths().home, 'full-suite');
}

/** What identifies the project of `cwd`: its git common dir, else the directory itself. */
function projectKey(cwd) {
  const start = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd());
  let key = start;
  let name = path.basename(start);
  try {
    const { gitCommonDir } = require('./project-root');
    const common = gitCommonDir(start);
    if (common) {
      key = path.resolve(common);
      // <repo>/.git → the repo's folder name; a bare or separate git dir keeps its own name.
      name = path.basename(key) === '.git' ? path.basename(path.dirname(key)) : path.basename(key);
    }
  } catch { /* not a work tree — the directory is the project */ }
  const norm = (process.platform === 'win32' ? key.toLowerCase() : key).replace(/\\/g, '/').replace(/\/+$/, '');
  return { name: (name || 'root').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40), hash: crypto.createHash('sha1').update(norm).digest('hex').slice(0, 12) };
}

/** The lock file of the project that `cwd` belongs to. */
function lockFile(cwd) {
  const k = projectKey(cwd);
  return path.join(lockDir(), `${k.name}-${k.hash}.lock`);
}

/** An unparseable lock younger than this is a write in flight, i.e. held. */
const PARTIAL_GRACE_MS = 5_000;

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readRaw(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function parse(raw) {
  try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

function uniq(file, tag) {
  return `${file}.${tag}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}`;
}

function unlinkQuiet(f) { try { fs.unlinkSync(f); } catch { /* gone */ } }

/**
 * Create the lock only when absent, with its full content visible at once:
 * write a temp file, then hard-link it to the lock name (atomic, EEXIST when
 * taken; NTFS supports it). Filesystems without hard links fall back to wx.
 * @returns {boolean} true when this call created the lock
 */
function createExclusive(file, body) {
  const tmp = uniq(file, 'new');
  try {
    fs.writeFileSync(tmp, body, { flag: 'wx' });
    try { fs.linkSync(tmp, file); return true; } catch (e) {
      if (e.code === 'EEXIST') return false;
      if (!['EPERM', 'ENOTSUP', 'ENOSYS', 'EXDEV', 'EOPNOTSUPP'].includes(e.code)) throw e;
    }
  } finally { unlinkQuiet(tmp); }
  try { fs.writeFileSync(file, body, { flag: 'wx' }); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
}

/** Replace the lock atomically (same-session refresh); readers never see a partial file. */
function replaceAtomic(file, body) {
  const tmp = uniq(file, 'upd');
  try { fs.writeFileSync(tmp, body, { flag: 'wx' }); fs.renameSync(tmp, file); } finally { unlinkQuiet(tmp); }
}

/** Holder record for a lock whose content is not (yet) readable. */
function partialHolder(file) {
  let startedAt = 0;
  try { startedAt = fs.statSync(file).mtimeMs; } catch { /* gone */ }
  return { sessionId: '', toolUseId: '', cwd: '', startedAt, pid: 0 };
}

function isMine(cur, entry) {
  return !!cur && cur.sessionId === entry.sessionId && cur.toolUseId === entry.toolUseId;
}

/** The lock is present: held (result) or stale (null, with the raw content judged). */
function judge(file, raw, entry, now) {
  const cur = parse(raw);
  if (!cur) {
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { return null; }
    if (now - mtime < PARTIAL_GRACE_MS) return { ok: false, holder: partialHolder(file) };
    return null;
  }
  const own = cur.sessionId && cur.sessionId === entry.sessionId;
  if (own) return 'own';
  if (!isPulseStale(cur.startedAt, now, LOCK_TTL_MS)) return { ok: false, holder: cur };
  return null;
}

/**
 * Take over a stale lock. Renaming the stale file aside is atomic: of several
 * waiters only one moves that file; a waiter that moved a fresh lock created
 * meanwhile puts it back and yields. The winner then creates exclusively.
 */
function takeOver(file, raw, body, entry) {
  const aside = uniq(file, 'stale');
  try { fs.renameSync(file, aside); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return createExclusive(file, body) ? readBack(file, entry) : held(file);
  }
  const moved = readRaw(aside);
  if (moved !== raw) {
    try { fs.linkSync(aside, file); } catch { /* someone else created one */ }
    unlinkQuiet(aside);
    const h = parse(moved);
    return h ? { ok: false, holder: h } : held(file);
  }
  unlinkQuiet(aside);
  return createExclusive(file, body) ? readBack(file, entry) : held(file);
}

function held(file) {
  const cur = read(file);
  return { ok: false, holder: cur || partialHolder(file) };
}

function readBack(file, entry) {
  const cur = read(file);
  return isMine(cur, entry) ? { ok: true } : { ok: false, holder: cur || partialHolder(file) };
}

/**
 * Try to take the project's lock.
 * @param {{sessionId?:string, toolUseId?:string, cwd?:string}} who
 * @param {{file?:string, now?:number}} [o]
 * @returns {{ok:true}|{ok:false, holder:object}}
 */
function acquire(who, o = {}) {
  const now = o.now || Date.now();
  const entry = { sessionId: who.sessionId || '', toolUseId: who.toolUseId || '', cwd: who.cwd || '', startedAt: now, pid: process.ppid };
  const body = JSON.stringify(entry);
  try {
    const file = o.file || lockFile(who.cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (createExclusive(file, body)) return { ok: true };
    const raw = readRaw(file);
    if (raw === null) return createExclusive(file, body) ? readBack(file, entry) : held(file);
    const verdict = judge(file, raw, entry, now);
    if (verdict === 'own') { replaceAtomic(file, body); return { ok: true }; }
    if (verdict) return verdict;
    return takeOver(file, raw, body, entry);
  } catch { return { ok: true }; }
}

/**
 * Release the lock this tool call holds. Without `o.file` every project lock is
 * looked at: the tool call that took it may have changed directory since
 * (`cd other-repo && npm test`), so the cwd at release time need not name the
 * same project.
 */
function release(who, o = {}) {
  const mine = (cur) => cur && cur.sessionId === (who.sessionId || '') && cur.toolUseId === (who.toolUseId || '');
  try {
    let files;
    if (o.file) {
      files = [o.file];
    } else {
      const dir = lockDir();
      files = fs.readdirSync(dir).filter((n) => n.endsWith('.lock')).map((n) => path.join(dir, n));
    }
    let done = false;
    for (const file of files) {
      if (!mine(read(file))) continue;
      try { fs.unlinkSync(file); done = true; } catch { /* raced */ }
    }
    return done;
  } catch { return false; }
}

/** Human message for a blocked run. */
function blockMessage(holder, now = Date.now()) {
  const mins = Math.max(0, Math.round((now - holder.startedAt) / 60_000));
  const left = Math.max(1, Math.round((LOCK_TTL_MS - (now - holder.startedAt)) / 60_000));
  return `Another full test-suite run of this project holds its lock: session ${holder.sessionId || '?'} in ${holder.cwd || '?'}, ` +
    `running for ~${mins} min (the lock expires in at most ~${left} min). Only one full run at a time per project ` +
    '(parallel suites of one repo froze the PC and prove the same thing; other projects are not held back by this lock). ' +
    'Wait and retry later, or run the tests of the files you touched: `npx vitest run <paths>`.';
}

module.exports = { LOCK_TTL_MS, PARTIAL_GRACE_MS, lockDir, lockFile, projectKey, acquire, release, blockMessage, _takeOver: takeOver };
