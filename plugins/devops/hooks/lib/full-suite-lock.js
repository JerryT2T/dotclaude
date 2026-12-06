'use strict';
/**
 * @module full-suite-lock
 * @version 2.0.0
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

function read(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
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
  try {
    const file = o.file || lockFile(who.cwd);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { fs.writeFileSync(file, JSON.stringify(entry), { flag: 'wx' }); return { ok: true }; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const cur = read(file);
    const own = cur && cur.sessionId && cur.sessionId === entry.sessionId;
    if (cur && !own && !isPulseStale(cur.startedAt, now, LOCK_TTL_MS)) return { ok: false, holder: cur };
    fs.writeFileSync(file, JSON.stringify(entry));
    return { ok: true };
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

module.exports = { LOCK_TTL_MS, lockDir, lockFile, projectKey, acquire, release, blockMessage };
