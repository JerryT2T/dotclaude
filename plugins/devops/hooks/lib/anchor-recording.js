/**
 * @module anchor-recording
 * @version 0.2.0
 * @description The hook-side glue of the knowledge anchor (knowledge-anchor.js):
 *   which base the anchor tracks, who a fresh worktree inherits from, and the
 *   one entry point `ensureAnchor` that prompt.knowledge.anchor calls on user
 *   prompts.
 *
 *   Rules (concept: parallel ship without losses, d-knowledge / d-anchor):
 *     - first user prompt of a session -> anchor = origin/<base> tip (only when
 *       the worktree has none: an existing anchor is EARLIER-or-equal by
 *       construction, and a longer-lived anchor is the conservative one);
 *     - a fresh worktree / agent / side session INHERITS the earliest anchor of
 *       its chain: the nearest other worktree it was branched from (its HEAD is
 *       an ancestor of ours) that has an anchor — never its own start. A worktree
 *       whose HEAD already lies on origin/<base> is a parent only while ours stands
 *       on the same commit: every branch cut from the base later descends from it too,
 *       and a finished worktree left on disk would hand on its weeks-old anchor.
 *
 *   Interface (CommonJS):
 *     baseFor(cwd, branch?) -> string | null     deepest parent branch on the remote, else the default branch
 *     parentWorktree(cwd, base?) -> string | null       path of the worktree this one descends from, with an anchor
 *     ensureAnchor(cwd, { session?, now? }) -> { action: 'exists'|'inherited'|'recorded'|'none', anchor }
 *
 *   Never throws.
 */

'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const anchorLib = require('./knowledge-anchor.js');
const gitFs = require('./git-fs');

function git(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd, encoding: 'utf8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

// Both read the files of `.git` and ask git only for what those cannot tell (lib/git-fs.js).
function refExists(cwd, ref, tree) {
  const known = gitFs.hasRef(tree, ref);
  return known === null ? Boolean(git(['rev-parse', '--verify', '--quiet', ref], cwd)) : known;
}
function symbolicRef(cwd, name, tree) {
  const known = gitFs.symbolicRef(tree, name);
  return known ? known.name : git(['symbolic-ref', '--quiet', '--short', name], cwd);
}

function defaultBranch(cwd, tree = gitFs.certainTree(cwd)) {
  if (!tree && gitFs.outsideGit(cwd)) return null;
  const head = symbolicRef(cwd, 'refs/remotes/origin/HEAD', tree);
  const candidates = [];
  if (head && head.startsWith('origin/')) candidates.push(head.slice('origin/'.length));
  candidates.push('main', 'master');
  return candidates.find((c) => refExists(cwd, `refs/remotes/origin/${c}`, tree)) || null;
}

/** Base the branch integrates: the deepest path-segment parent that exists on the remote, else the default branch. */
function baseFor(cwd, branch) {
  const tree = gitFs.certainTree(cwd);
  if (!tree && gitFs.outsideGit(cwd)) return null;
  const br = branch || symbolicRef(cwd, 'HEAD', tree);
  const dflt = defaultBranch(cwd, tree);
  if (!br) return dflt;
  const parts = br.split('/');
  for (let i = parts.length - 1; i >= 1; i--) {
    const p = parts.slice(0, i).join('/');
    if (refExists(cwd, `refs/remotes/origin/${p}`, tree)) return p;
  }
  return dflt;
}

function worktrees(cwd) {
  const out = git(['worktree', 'list', '--porcelain'], cwd);
  if (!out) return [];
  const list = [];
  let cur = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) { cur = { path: line.slice(9).trim() }; list.push(cur); }
    else if (cur && line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
  }
  return list;
}

const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The nearest other worktree this one descends from that carries an anchor. */
function parentWorktree(cwd, base) {
  try {
    const top = git(['rev-parse', '--show-toplevel'], cwd) || cwd;
    const ourHead = git(['rev-parse', 'HEAD'], cwd);
    if (!ourHead) return null;
    let best = null;
    for (const wt of worktrees(cwd)) {
      if (!wt.head || same(wt.path, top) || !anchorLib.readAnchor(wt.path)) continue;
      if (git(['merge-base', '--is-ancestor', wt.head, ourHead], cwd) === null) continue;
      if (base && wt.head !== ourHead && git(['merge-base', '--is-ancestor', wt.head, `refs/remotes/origin/${base}`], cwd) !== null) continue;
      const distance = Number(git(['rev-list', '--count', `${wt.head}..${ourHead}`], cwd));
      if (!Number.isFinite(distance)) continue;
      if (!best || distance < best.distance) best = { path: wt.path, distance };
    }
    return best ? best.path : null;
  } catch {
    return null;
  }
}

/** Is the stored anchor this session's own (or of an unnamed one)? Then it stays, whatever the branch is. */
const isOwn = (anchor, session) => !(session && anchor.session && anchor.session !== session);

/** True when ensureAnchor() would change nothing, told without a git call (dispatch/idle.js). */
function settled(cwd, session) {
  if (!gitFs.certainTree(cwd)) return gitFs.outsideGit(cwd);
  const existing = anchorLib.readAnchor(cwd);
  return !!existing && isOwn(existing, session);
}

function ensureAnchor(cwd, { session, now } = {}) {
  try {
    const existing = anchorLib.readAnchor(cwd);
    if (existing && isOwn(existing, session)) return { action: 'exists', anchor: existing };
    const base = baseFor(cwd);
    if (existing) {
      // A worktree the Desktop app reuses for a NEW session: the user's knowledge
      // starts at this session's first prompt — unless the branch still carries
      // unshipped commits of an earlier session, whose intent predates this one
      // (earliest anchor stays, the conservative side).
      const stale = base
        && git(['rev-list', '--count', `refs/remotes/origin/${base}..HEAD`], cwd) === '0';
      if (!stale) return { action: 'exists', anchor: existing };
      try { require('fs').unlinkSync(anchorLib.anchorPath(cwd)); } catch { return { action: 'exists', anchor: existing }; }
    }
    if (!base) return { action: 'none', anchor: null };
    const parent = parentWorktree(cwd, base);
    if (parent) {
      const a = anchorLib.inheritFrom(cwd, parent, { base, now });
      if (a) return { action: 'inherited', anchor: a };
    }
    const a = anchorLib.recordFirstPrompt(cwd, { base, session, now });
    return a ? { action: 'recorded', anchor: a } : { action: 'none', anchor: null };
  } catch {
    return { action: 'none', anchor: null };
  }
}

module.exports = { baseFor, defaultBranch, parentWorktree, ensureAnchor, settled };
