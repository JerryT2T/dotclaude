/**
 * @module integration-check
 * @version 0.3.0
 * @description Integration proof for multi-agent runs: which sub-branches /
 *   agent worktrees are NOT yet in the integration ref, and which agent
 *   worktrees hold uncommitted work. Landing detection reuses hygiene.js
 *   (ancestor, PR heads, tree equality) with baseRef = integrationRef, plus a
 *   merge-tree "merging adds nothing" test. Read-only except removeIntegrated().
 *
 *   checkIntegration({cwd, integrationRef, subRefs}) -> Promise<{parts, unlanded, dirty}>
 *   subRefs: branch names or {branch, path}. discoverParts() derives them
 *   from `git worktree list` (agent-* worktrees, branches containing a slug).
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const { isAgentLeftover } = require('../../scripts/lib/cleanup-rule');

const GIT_TIMEOUT = 15000;

function git(args, cwd, timeout = GIT_TIMEOUT) {
  try {
    return execFileSync('git', args, { windowsHide: true, cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch { return null; }
}
const gitOk = (args, cwd) => git(args, cwd) !== null;
const norm = (p) => path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

let hygienePromise = null;
function loadHygiene() {
  if (!hygienePromise) {
    hygienePromise = import(pathToFileURL(path.join(__dirname, '..', '..', 'mcp-server', 'ship', 'lib', 'hygiene.js')).href)
      .catch(() => null);
  }
  return hygienePromise;
}

/** Worktree entries: [{path, branch|null, head, locked, lockReason|null}] */
function listWorktrees(cwd) {
  const out = git(['worktree', 'list', '--porcelain'], cwd);
  if (!out) return [];
  return out.split(/\r?\n\r?\n/).map((blk) => {
    const e = { path: null, branch: null, head: null, locked: false, lockReason: null };
    for (const line of blk.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) e.path = line.slice(9).trim();
      else if (line.startsWith('HEAD ')) e.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) e.branch = line.slice(7).trim().replace(/^refs\/heads\//, '');
      else if (line === 'locked' || line.startsWith('locked ')) {
        e.locked = true;
        e.lockReason = line.slice(6).trim() || null;
      }
    }
    return e;
  }).filter((e) => e.path);
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}

/**
 * A lock that still holds the worktree: no pid in its reason (cannot tell who
 * holds it) or a live pid. A lock naming a dead pid is stale -> false.
 */
function lockHeld(lockReason) {
  const m = /\bpid[\s=:]*(\d+)/i.exec(lockReason || '');
  return !m || pidAlive(Number(m[1]));
}

/** Uncommitted paths worth keeping: porcelain entries minus untracked tooling state. */
function dirtyPaths(wtPath, timeout = GIT_TIMEOUT) {
  let out;
  try {
    out = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      { windowsHide: true, cwd: wtPath, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { return []; }
  const parts = out.split('\0').filter(Boolean);
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const p = parts[i].slice(3);
    // a rename/copy source follows: it is part of the change set too (else a staged `git mv` resurrects the old path)
    if (code[0] === 'R' || code[0] === 'C') { i++; if (code[0] === 'R' && parts[i]) paths.push(parts[i]); }
    if (code === '??' && (/^\.claude\//.test(p) || /(^|\/)node_modules\//.test(p))) continue;
    paths.push(p);
  }
  return paths;
}

/** The commit sha of a ref, or null. */
const revParse = (ref, cwd) => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd);

/** Merging `sha` into `ref` would add nothing (merge-tree result tree == ref tree). */
function mergeAddsNothing(sha, ref, cwd) {
  const tree = git(['merge-tree', '--write-tree', ref, sha], cwd);
  if (!tree) return false;
  return tree.split(/\r?\n/)[0] === git(['rev-parse', `${ref}^{tree}`], cwd);
}

async function landing(sha, branch, integrationRef, cwd, merged) {
  if (gitOk(['merge-base', '--is-ancestor', sha, integrationRef], cwd)) return 'ancestor';
  const mod = await loadHygiene();
  if (mod) {
    const ctx = { cwd, baseRef: integrationRef, merged: merged || null };
    try {
      if (typeof mod.landingState === 'function') {
        const st = mod.landingState(sha, branch, ctx);
        const s = st && typeof st === 'object' ? (st.state || st.via) : st;
        if (s === 'landed' || s === 'ancestor' || s === 'pr' || s === 'tree') return s;
        if (s) return null; // partial or unlanded
      } else {
        const via = mod.landedVia(sha, branch, ctx);
        if (via) return via;
      }
    } catch { /* fall through */ }
  }
  return mergeAddsNothing(sha, integrationRef, cwd) ? 'merge-tree' : null;
}

/**
 * @param {{cwd:string, integrationRef:string, subRefs:Array<string|{branch?:string,path?:string}>, merged?:object}} o
 */
async function checkIntegration({ cwd, integrationRef, subRefs, merged }) {
  const wts = listWorktrees(cwd);
  const parts = [];
  for (const raw of subRefs || []) {
    const ref = typeof raw === 'string' ? { branch: raw } : raw;
    const wt = ref.path ? wts.find((w) => norm(w.path) === norm(ref.path))
      : wts.find((w) => w.branch && w.branch === ref.branch);
    const wtPath = (wt && wt.path) || ref.path || null;
    const branch = ref.branch || (wt && wt.branch) || null;
    const sha = (branch && revParse(branch, cwd)) || (wt && wt.head) || null;
    const dirty = wtPath ? dirtyPaths(wtPath) : [];
    const landedVia = sha ? await landing(sha, branch, integrationRef, cwd, merged) : null;
    parts.push({
      branch, path: wtPath, sha, removable: Boolean(ref.removable),
      locked: Boolean(wt && wt.locked), lockReason: (wt && wt.lockReason) || null,
      landed: Boolean(landedVia), landedVia,
      dirty: dirty.length > 0, dirtyPaths: dirty.slice(0, 20),
    });
  }
  return {
    integrationRef,
    parts,
    unlanded: parts.filter((p) => !p.landed || p.dirty),
    dirty: parts.filter((p) => p.dirty),
  };
}

/** `slug` is a whole token of `branch` (not a short-slug substring match). */
function carriesSlug(branch, slug) {
  if (!branch || !slug || String(slug).length < 6) return false;
  const esc = String(slug).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9])${esc}($|[^A-Za-z0-9])`).test(branch);
}

/**
 * The run's parts from `git worktree list`, for REPORTING: agent-* worktrees
 * and branches carrying the run slug; main checkout, `cwd` and the integration
 * branch excluded. `removable` marks the parts --remove may touch: only a
 * branch carrying the whole slug (explicit --sub refs are marked by the CLI).
 */
function discoverParts(cwd, { slug, integrationRef } = {}) {
  const wts = listWorktrees(cwd);
  const main = wts[0] && norm(wts[0].path);
  const self = norm(git(['rev-parse', '--show-toplevel'], cwd) || cwd);
  const integ = String(integrationRef || '').replace(/^refs\/heads\//, '');
  const parts = [];
  const seen = new Set();
  for (const w of wts) {
    if (norm(w.path) === main || norm(w.path) === self) continue;
    if (!fs.existsSync(w.path)) continue; // registration without a folder (locked leftovers)
    if (w.branch && w.branch === integ) continue;
    const isAgent = /\/worktrees\/agent-[^/]+$/.test(w.path.replace(/\\/g, '/'));
    const owned = carriesSlug(w.branch, slug);
    if (isAgent || owned) {
      parts.push({ branch: w.branch, path: w.path, removable: owned });
      if (w.branch) seen.add(w.branch);
    }
  }
  if (slug) {
    const refs = git(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], cwd) || '';
    for (const b of refs.split(/\r?\n/).filter(Boolean)) {
      if (carriesSlug(b, slug) && b !== integ && !seen.has(b)) parts.push({ branch: b, path: null, removable: true });
    }
  }
  return parts;
}

/**
 * Line for the `open:` field — "ungelandet: N Teile (…)", plus
 * "gesperrt: N Teile (…)" for landed parts a live or unreadable lock keeps
 * (`kept` from removeIntegrated) — or null.
 */
function summarize(result, kept = []) {
  const lines = [];
  const u = result.unlanded;
  if (u.length) {
    const names = u.map((p) => `${p.path || p.branch}${p.dirty ? ' [uncommitted]' : ''}`);
    lines.push(`ungelandet: ${u.length} Teile (${names.join('; ')})`);
  }
  const locked = kept.filter((k) => k.reason === 'locked');
  if (locked.length) lines.push(`gesperrt: ${locked.length} Teile (${locked.map((k) => k.part).join('; ')})`);
  return lines.length ? lines.join(' · ') : null;
}

const IDLE_MIN_MS = 30 * 60 * 1000;
const PROTECTED_BRANCH = /^(main|master|develop|trunk|release\/.+)$/;

/** Commits the branch made on its own; 0 = tip is where it was created; null = unknown. */
function ownCommitCount(branch, cwd) {
  const log = git(['reflog', 'show', '--format=%H', `refs/heads/${branch}`], cwd);
  if (!log) return null;
  const shas = log.split(/\r?\n/).filter(Boolean);
  const tip = shas[0];
  const born = shas[shas.length - 1];
  if (!tip) return null;
  if (tip === born) return 0;
  const n = git(['rev-list', '--count', `${born}..${tip}`], cwd);
  return n === null ? null : Number(n);
}

/** Ignored or untracked content that `worktree remove` would destroy, or null. */
async function contentReason(wt, hyg) {
  let out;
  try {
    out = execFileSync('git', ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching'],
      { windowsHide: true, cwd: wt, encoding: 'utf8', timeout: GIT_TIMEOUT, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch { return 'status-unreadable'; }
  const entries = out.split('\0').filter(Boolean);
  if (entries.some((e) => !e.startsWith('!! '))) return 'uncommitted';
  const kept = [];
  for (const e of entries.map((x) => x.slice(3).replace(/\\/g, '/'))) {
    try { if (fs.lstatSync(path.join(wt, e.replace(/\/+$/, ''))).isSymbolicLink()) return `holds a link: ${e}`; } catch { /* gone */ }
    if (hyg && (hyg.isRegenerable(e) || hyg.isToolingState(e))) continue;
    kept.push(e);
  }
  return kept.length ? `holds ignored files: ${kept.slice(0, 3).join(', ')}` : null;
}

/** Why a part must NOT be removed right now, or null when it is safe. */
async function keepReason(part, { cwd, explicit, idleMs = IDLE_MIN_MS }) {
  if (!part.landed) return 'unlanded';
  if (part.dirty) return 'uncommitted';
  if (!explicit && !part.removable) return 'not-owned-by-run';
  if (!part.branch) return 'detached-head'; // no branch -> own commits cannot be proven
  if (part.branch) {
    const own = ownCommitCount(part.branch, cwd);
    if (own === 0) return 'no-own-commits';
    if (own === null) return 'no-reflog';
  }
  if (part.path) {
    if (part.locked && lockHeld(part.lockReason)) return 'locked';
    const hyg = await loadHygiene();
    if (hyg && hyg.hasLiveSession(part.path, hyg.defaultProjectsDir())) return 'live-session';
    const idx = git(['rev-parse', '--git-path', 'index'], part.path);
    const times = [];
    try { if (idx) times.push(fs.statSync(path.resolve(part.path, idx)).mtimeMs); } catch { /* none */ }
    const ct = git(['log', '-1', '--format=%ct'], part.path);
    if (ct) times.push(Number(ct) * 1000);
    if (times.length && Date.now() - Math.max(...times) < idleMs) return 'recently-active';
    const why = await contentReason(part.path, hyg);
    if (why) return why;
  }
  return null;
}

/**
 * Remove parts that are landed AND clean AND owned by the run (carry the
 * whole run slug, or named via --sub: `explicit`). Each part is re-checked
 * right before deleting; never forced; never a part without own commits, with
 * a live/recent session, ignored files or a link inside. A lock naming a dead
 * pid is lifted (`git worktree unlock`, never forced) right before removing;
 * a live or pid-less lock keeps the part (reason `locked`).
 * @param {{kept?: Array<{part:string, reason:string}>, due?: (part:object) => Promise<string|null>}} o -
 *   `kept` collects why parts stayed; `due` (see ageCountReason) holds back parts the age/count rule keeps
 * @returns {Promise<string[]>} removed paths/branches
 */
async function removeIntegrated({ cwd, integrationRef, result, explicit = false, idleMs, kept = [], due = null }) {
  const removed = [];
  const keep = (p, reason) => { kept.push({ part: p.path || p.branch, reason }); };
  for (const p of result.parts) {
    const why = await keepReason(p, { cwd, explicit, idleMs });
    if (why) { keep(p, why); continue; }
    // the shared age/count rule: not yet due → handed to ship_hygiene, which removes it later
    const wait = due ? await due(p) : null;
    if (wait) { keep(p, wait); continue; }
    const fresh = await checkIntegration({ cwd, integrationRef, subRefs: [{ branch: p.branch, path: p.path }] });
    const f = { ...fresh.parts[0], removable: p.removable };
    const whyFresh = f.sha ? await keepReason(f, { cwd, explicit, idleMs }) : 'no-sha';
    if (whyFresh) { keep(p, whyFresh); continue; }
    if (f.path && f.locked && !gitOk(['worktree', 'unlock', f.path], cwd)) { keep(p, 'unlock-failed'); continue; }
    if (f.path && !gitOk(['worktree', 'remove', f.path], cwd)) { keep(p, 'remove-failed'); continue; }
    if (f.branch && !PROTECTED_BRANCH.test(f.branch) && f.branch !== integrationRef) git(['branch', '-D', f.branch], cwd);
    removed.push(f.path || f.branch);
  }
  return removed;
}

/**
 * The age/count rule for auto-agents' post-merge worktrees: a part is removed only when
 * ship_hygiene's own plan (landed in the DEFAULT branch, pushed, older than autoCleanMinAgeDays
 * or beyond autoCleanKeepNewest) would remove it. Anything else stays for inspection and is
 * handed to the next ship_hygiene run — reason `kept-for-inspection`. Fails closed. Parts that are
 * not isolated sub-agent leftovers are not held back here.
 * @param {string} cwd
 * @returns {Promise<(part:{path?:string, branch?:string}) => Promise<string|null>>}
 */
async function ageCountReason(cwd) {
  let plan = null;
  let hyg = null;
  try {
    hyg = await loadHygiene();
    const scan = hyg && hyg.scanRepo(cwd);
    const settings = require('./devops-config').load(cwd).values.cleanup;
    if (scan) plan = hyg.planAutoClean(scan, settings, { cwd, projectsDir: hyg.defaultProjectsDir(), removableOnly: true });
  } catch { plan = null; }
  const due = new Set();
  if (plan) {
    for (const u of plan.remove) due.add(u.kind === 'worktree' ? `w:${hyg.normPath(u.path)}` : `b:${u.branch}`);
  }
  return async (part) => {
    // only isolated sub-agent leftovers (agent-* worktrees / worktree-agent-* branches) are held back
    if (!isAgentLeftover(part.path ? { kind: 'worktree', path: part.path } : { kind: 'branch', branch: part.branch })) return null;
    if (!plan) return 'kept-for-inspection (age/count rule unavailable)';
    const id = part.path ? `w:${hyg.normPath(part.path)}` : `b:${part.branch}`;
    return due.has(id) ? null : 'kept-for-inspection (age/count rule: ship_hygiene removes it later)';
  };
}

module.exports = {
  ageCountReason, checkIntegration, discoverParts, summarize, removeIntegrated,
  listWorktrees, dirtyPaths, mergeAddsNothing, loadHygiene, carriesSlug, keepReason, lockHeld,
};
