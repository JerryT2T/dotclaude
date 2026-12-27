#!/usr/bin/env node
/**
 * autonomous-lockout.js — AFK lockout sentinel shared by autonomous-class
 * orchestrators (backlog-runner today; any future unsupervised runner).
 *
 * When an unsupervised run enters its Post-Confirmation Lockout it `arm`s this
 * sentinel. Sub-skills invoked DURING the lockout — above all /do-ship —
 * `check` it and, when active, switch every would-be `AskUserQuestion` to a
 * deterministic non-interactive decision (park/block) instead of hanging on a
 * modal that no one is present to answer. The whole point: a night run must
 * never wedge on an interactive prompt buried inside a composed sub-skill.
 *
 * The sentinel is a single well-known file in the work-tree root, so ANY caller
 * and ANY sub-skill agree on it without threading state through prompts:
 *   <project>/AUTONOMOUS-LOCKOUT.flag   → { owner, since, session, home? }
 * A call from a subfolder finds it. A run that armed in the main checkout and
 * then works in a worktree of the same repo is still locked there, and its
 * `clear` removes both; another session's lockout never crosses worktrees.
 *
 * Orphans: a lockout whose session crashed or was closed is stale before its TTL.
 * All of it must hold: the session armed it itself (`home` is set), Claude Code
 * keeps live session records here and none names it, and neither the lockout nor
 * the session's transcript was touched for GONE_QUIET_MS.
 *
 * Staleness (TTL): a run that crashes or compacts between `arm` and `clear`
 * would otherwise leave the sentinel behind forever — the trigger router stays
 * muted (prompt.skill.enforce) and every later /do-ship silently takes its
 * non-interactive defaults. So a lockout older than its owner's TTL is STALE:
 * `readLockout` ignores it and removes it (best effort), `check` reports it as
 * `{ active:false, stale:true }`. TTLs (`ttlFor`):
 *   - `do-run` — one composed ship (do-run Step 7): 6 h, the same horizon as
 *     do-ship's `.claude/.ship-queue` stale rule;
 *   - everything else (`backlog-runner`, `autonomous`, unknown/corrupt) — a
 *     whole AFK run: 24 h, the ceiling `autonomous-watchdog.js register`
 *     enforces on an unattended run. A long runner may re-`arm` to refresh
 *     `since`.
 * `since` falls back to the file's mtime when it is missing, unparseable or in
 * the future (clock set back); further ahead than the TTL it is stale.
 *
 * Subcommands (stdout: JSON):
 *   arm [owner] [--session=<id>]
 *                 Create/refresh the sentinel; self-registers it in
 *                 .git/info/exclude so it never surfaces as an untracked change.
 *                 `session` defaults to $CLAUDE_SESSION_ID / $CLAUDE_CODE_SESSION_ID.
 *                 → { ok, active:true, path, owner, since, session }
 *   check [--ship]
 *                 Report whether a lockout is active in the cwd; a stale one is
 *                 removed and reported.
 *                 → { ok, active, owner?, since?, session?, stale?, removed? }  (exit 0 always)
 *                 `--ship` (do-ship Pre-Step A) also syncs the per-ship marker
 *                 `.claude/.ship-lockout` (hooks/lib/ship-lockout-marker.js):
 *                 written when active, deleted otherwise, so a marker stranded
 *                 by an earlier blocked/aborted ship never reaches a new one.
 *                 Adds `marker: "written" | "failed" | "cleared" | "absent"`.
 *   ship-marker   Gate re-derivation: is the per-ship marker live? A marker
 *                 older than its 6 h TTL is removed and reported inactive.
 *                 → { ok, active, stale?, removed?, owner?, written? }  (exit 0 always)
 *   clear         Remove the sentinel. → { ok, cleared }
 *
 * Cross-platform; no Windows dependency.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { projectRoot, gitCommonDir, samePath } = require('../hooks/lib/project-root');
const shipMarker = require('../hooks/lib/ship-lockout-marker');

const LOCKOUT_FILE = 'AUTONOMOUS-LOCKOUT.flag';

const HOUR_MS = 60 * 60 * 1000;
/** One composed ship under the do-run lockout (see header). */
const SHIP_TTL_MS = 6 * HOUR_MS;
/** A whole AFK run — the autonomous-watchdog's 24 h ceiling. */
const RUN_TTL_MS = 24 * HOUR_MS;
const OWNER_TTL_MS = Object.freeze({ 'do-run': SHIP_TTL_MS });

/** TTL of a lockout armed by `owner`. */
function ttlFor(owner) {
  return Object.prototype.hasOwnProperty.call(OWNER_TTL_MS, owner) ? OWNER_TTL_MS[owner] : RUN_TTL_MS;
}

function lockoutPathFor(dir) {
  return path.join(dir, LOCKOUT_FILE);
}

function currentSession(env = process.env) {
  return env.CLAUDE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || null;
}

/** Every work-tree root of the repo `root` belongs to, `root` itself left out. Pure fs. */
function siblingRoots(root) {
  try {
    const common = gitCommonDir(root);
    if (!common) return [];
    const roots = path.basename(common) === '.git' ? [path.dirname(common)] : [];
    const admin = path.join(common, 'worktrees');
    for (const n of fs.existsSync(admin) ? fs.readdirSync(admin) : []) {
      try { roots.push(path.dirname(fs.readFileSync(path.join(admin, n, 'gitdir'), 'utf8').trim())); } catch { /* being removed */ }
    }
    return roots.filter((r) => !samePath(r, root));
  } catch {
    return [];
  }
}

/** The sentinel files that hold for `dir`: here, at the work-tree root, and this session's own in a sibling work tree. */
function lockoutFilesFor(dir, session = currentSession()) {
  const root = projectRoot(dir);
  const files = [...new Set([dir, root].map((d) => lockoutPathFor(path.resolve(d))))].filter((f) => fs.existsSync(f));
  if (!session) return files;
  for (const r of siblingRoots(root)) {
    const f = lockoutPathFor(r);
    try { if (JSON.parse(fs.readFileSync(f, 'utf8')).session === session) files.push(f); } catch { /* none, or not readable as ours */ }
  }
  return files;
}

/** A run without a live record is only gone once it was also silent this long: a record can be missing. */
const GONE_QUIET_MS = HOUR_MS;

/**
 * Is the session that armed this lockout provably gone? Unknown reads as no: losing the lockout of a
 * live run costs a night at a question, keeping a dead one only until its TTL.
 */
function sessionGone(data, armedMs, now) {
  if (typeof data.session !== 'string' || !data.session || data.home !== os.homedir()) return false;
  if (data.session === currentSession()) return false;
  try {
    if (!(now - armedMs >= GONE_QUIET_MS)) return false;
    const { readRecords, indexTranscripts, transcriptOf } = require('./sessions-active.js');
    const home = path.join(os.homedir(), '.claude');
    const live = readRecords(path.join(home, 'sessions'), { bootMs: Date.now() - os.uptime() * 1000 });
    if (!live.length || live.some((x) => x.sessionId === data.session || x.hostSessionId === data.session)) return false;
    const { life } = transcriptOf(indexTranscripts(path.join(home, 'projects')).get(data.session));
    return life > 0 && now - life >= GONE_QUIET_MS;
  } catch {
    return false;
  }
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

/**
 * Inspect the sentinel without acting on it.
 * @param {string} dir project dir
 * @param {number} [now] epoch ms (tests)
 * @returns {null|{owner:string, since:string|null, session:string|null, ageMs:number|null, stale:boolean}}
 *   null when absent. A present but unparseable sentinel resolves to owner
 *   "unknown" — under an AFK run we fail toward non-interactive, never toward
 *   a modal — and ages by the file's mtime.
 */
function inspectLockout(dir, now = Date.now()) {
  const found = lockoutFilesFor(dir).map((f) => inspectFile(f, now)).filter(Boolean);
  return found.find((x) => !x.stale) || found[0] || null;
}

function inspectFile(p, now) {
  let text;
  let mtimeMs = null;
  try {
    text = fs.readFileSync(p, 'utf8');
    mtimeMs = fs.statSync(p).mtimeMs;
  } catch {
    return null;
  }
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (!data || typeof data !== 'object') data = {};
  const owner = typeof data.owner === 'string' && data.owner ? data.owner : 'unknown';
  const since = typeof data.since === 'string' ? data.since : null;
  const session = typeof data.session === 'string' && data.session ? data.session : null;
  let t = since ? Date.parse(since) : NaN;
  // A time ahead of the clock was written before the clock was set back.
  if (!Number.isFinite(t) || (t > now && mtimeMs < t)) t = mtimeMs;
  const ageMs = Number.isFinite(t) ? Math.max(0, now - t) : null;
  const stale = t - now > ttlFor(owner) || (ageMs !== null && ageMs > ttlFor(owner)) || sessionGone(data, t, now);
  return { owner, since, session, ageMs, stale };
}

/** Delete the sentinels that hold for `dir`, with `staleAt` only those stale then; true when a file was removed. Never throws. */
function removeLockout(dir, staleAt) {
  let removed = false;
  for (const f of lockoutFilesFor(dir)) {
    if (staleAt !== undefined && !(inspectFile(f, staleAt) || {}).stale) continue;
    try { fs.unlinkSync(f); removed = true; } catch { /* already gone */ }
  }
  return removed;
}

/**
 * Read the ACTIVE lockout for a project dir. A stale sentinel (older than its
 * owner's TTL) is ignored and removed, so a crashed run cannot mute the router
 * or force non-interactive ships forever.
 * @param {string} dir
 * @param {number} [now] epoch ms (tests)
 * @returns {null|{owner:string, since:string|null, session:string|null}}
 */
function readLockout(dir, now = Date.now()) {
  const info = inspectLockout(dir, now);
  if (!info) return null;
  if (info.stale) {
    removeLockout(dir, now);
    return null;
  }
  return { owner: info.owner, since: info.since, session: info.session };
}

/**
 * Keep the sentinel invisible to git like the AUTONOMOUS-* and BACKLOG-* artifact
 * family. Best-effort — an exotic git layout must never block arming.
 */
function registerExclude(dir) {
  try {
    const gitDir = execFileSync(
      'git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { windowsHide: true, cwd: dir, encoding: 'utf8' },
    ).trim();
    if (!gitDir) return;
    const excl = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excl), { recursive: true });
    const entry = '/' + LOCKOUT_FILE;
    const cur = fs.existsSync(excl) ? fs.readFileSync(excl, 'utf8') : '';
    if (!cur.split(/\r?\n/).includes(entry)) {
      const sep = cur === '' || cur.endsWith('\n') ? '' : '\n';
      fs.appendFileSync(excl, sep + entry + '\n');
    }
  } catch {
    /* hygiene only — ignore */
  }
}

/** `arm` arguments: `[owner] [--session=<id>]`. */
function parseArmArgs(args, env = process.env) {
  let owner = null;
  let session = null;
  for (const a of args || []) {
    const m = /^--session=(.+)$/.exec(String(a));
    if (m) session = m[1];
    else if (!owner && a) owner = String(a);
  }
  if (!session) session = currentSession(env);
  return { owner: owner || 'autonomous', session };
}

function runArm(args) {
  const dir = projectRoot(process.cwd());
  const { owner, session } = parseArmArgs(args);
  const since = new Date().toISOString();
  fs.writeFileSync(lockoutPathFor(dir), JSON.stringify({ owner, since, session, ...(session && session === currentSession() ? { home: os.homedir() } : {}) }, null, 2));
  registerExclude(dir);
  out({ ok: true, active: true, path: lockoutPathFor(dir), owner, since, session });
}

/**
 * `check --ship`: mirror the lockout into the per-ship marker. Never throws.
 * @returns {"written"|"failed"|"cleared"|"absent"}
 */
function syncShipMarker(dir, active) {
  if (active) return shipMarker.writeMarker(dir, active) ? 'written' : 'failed';
  return shipMarker.clearMarker(dir) ? 'cleared' : 'absent';
}

function runCheck(args = []) {
  const dir = process.cwd();
  const ship = args.includes('--ship');
  const withMarker = (res, active) => (ship ? { ...res, marker: syncShipMarker(dir, active) } : res);
  const info = inspectLockout(dir);
  if (!info) {
    out(withMarker({ ok: true, active: false }, null));
    return;
  }
  if (info.stale) {
    const removed = removeLockout(dir, Date.now());
    out(withMarker({ ok: true, active: false, stale: true, removed, owner: info.owner, since: info.since, session: info.session }, null));
    return;
  }
  out(withMarker({ ok: true, active: true, owner: info.owner, since: info.since, session: info.session }, info));
}

function runShipMarker() {
  out({ ok: true, ...shipMarker.readMarker(process.cwd()) });
}

function runClear() {
  out({ ok: true, cleared: removeLockout(process.cwd()) });
}

module.exports = {
  lockoutPathFor,
  readLockout,
  inspectLockout,
  removeLockout,
  parseArmArgs,
  ttlFor,
  LOCKOUT_FILE,
  SHIP_TTL_MS,
  RUN_TTL_MS,
};

if (require.main === module) {
  const [, , subcmd, ...args] = process.argv;
  if (subcmd === 'arm') runArm(args);
  else if (subcmd === 'check') runCheck(args);
  else if (subcmd === 'ship-marker') runShipMarker();
  else if (subcmd === 'clear') runClear();
  else {
    out({ ok: false, error: `Unknown subcommand: ${subcmd || '(empty)'}. Use: arm | check [--ship] | ship-marker | clear` });
    process.exit(1);
  }
}
