'use strict';
/**
 * @module full-suite-lock
 * @version 1.1.0
 * @description Machine-wide lock: only ONE full test-suite run at a time per
 *   machine. Several Claude sessions starting `npm test` in parallel froze the
 *   PC (hundreds of short-lived git processes, 2026-11-22); the load governor
 *   only reacts once the storm runs. The second run is blocked by
 *   pre.test.fullguard (with holder + age), the first releases it in
 *   post.test.release.
 *
 *   State: `<governor home>/full-suite.lock` = {sessionId, toolUseId, cwd,
 *   startedAt, pid}. Plain fs, no process spawn. A hook runs as a short-lived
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
const { isPulseStale } = require('./pulse-ttl');

const LOCK_TTL_MS = 30 * 60_000;

function lockFile() {
  const { paths } = require('../../scripts/governor/config');
  return path.join(paths().home, 'full-suite.lock');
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
 * Try to take the lock.
 * @param {{sessionId?:string, toolUseId?:string, cwd?:string}} who
 * @param {{file?:string, now?:number}} [o]
 * @returns {{ok:true}|{ok:false, holder:object}}
 */
function acquire(who, o = {}) {
  const file = o.file || lockFile();
  const now = o.now || Date.now();
  const entry = { sessionId: who.sessionId || '', toolUseId: who.toolUseId || '', cwd: who.cwd || '', startedAt: now, pid: process.ppid };
  const body = JSON.stringify(entry);
  try {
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

/** Release the lock when this tool call holds it. */
function release(who, o = {}) {
  const file = o.file || lockFile();
  try {
    const cur = read(file);
    if (!cur) return false;
    if (cur.sessionId !== (who.sessionId || '') || cur.toolUseId !== (who.toolUseId || '')) return false;
    fs.unlinkSync(file);
    return true;
  } catch { return false; }
}

/** Human message for a blocked run. */
function blockMessage(holder, now = Date.now()) {
  const mins = Math.max(0, Math.round((now - holder.startedAt) / 60_000));
  const left = Math.max(1, Math.round((LOCK_TTL_MS - (now - holder.startedAt)) / 60_000));
  return `Another full test-suite run holds the machine lock: session ${holder.sessionId || '?'} in ${holder.cwd || '?'}, ` +
    `running for ~${mins} min (the lock expires in at most ~${left} min). Only one full run at a time per machine ` +
    '(parallel suites froze the PC). Wait and retry later, or run the tests of the files you touched: `npx vitest run <paths>`.';
}

module.exports = { LOCK_TTL_MS, PARTIAL_GRACE_MS, lockFile, acquire, release, blockMessage, _takeOver: takeOver };
