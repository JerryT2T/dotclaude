'use strict';
/**
 * @module git-fs
 * @version 0.3.0
 * @plugin devops
 * @description Answers the git questions SessionStart modules ask on every
 *   start from the files in `.git`, without a process. A `git` spawn costs about
 *   a second on a Windows machine with a few sessions running (measured: even
 *   `git --version` 0.7–1.5 s), and ss.git.check alone made 13 of them.
 *
 *   Every answer is either certain or `null` ("ask git"): a reftable repo
 *   (HEAD names `refs/heads/.invalid`), a config with an `[include]` and an
 *   unborn-looking HEAD fall back to the caller's git call. Never throws.
 */

const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { findRepoRoot, gitCommonDir, isLinkedWorktree } = require('./project-root');

function read(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** The work tree's own git dir: `.git`, or the admin dir its `.git` file names. */
function ownGitDir(root) {
  const dotGit = path.join(root, '.git');
  try {
    if (fs.statSync(dotGit).isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    return m ? path.resolve(root, m[1]) : null;
  } catch { return null; }
}

/**
 * What `git rev-parse --is-inside-work-tree` plus `symbolic-ref HEAD` would say.
 * @returns {{root:string, gitDir:string, commonDir:string, linked:boolean, ref:string|null, branch:string|null}|null}
 *   null outside a work tree (also inside a `.git` directory, and for a `.git`
 *   without a readable HEAD). `ref` null = detached HEAD. `branch` is null on a
 *   detached HEAD and when HEAD cannot tell (reftable): compare `ref`.
 */
function workTree(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  if (path.resolve(cwd).split(path.sep).includes('.git')) return null;
  const root = findRepoRoot(cwd);
  if (!root) return null;
  const gitDir = ownGitDir(root);
  const commonDir = gitCommonDir(root);
  if (!gitDir || !commonDir) return null;
  const head = read(path.join(gitDir, 'HEAD'));
  if (head === null) return null;
  const m = /^ref:\s*(\S+)/.exec(head);
  const ref = m ? m[1] : null;
  const branch = ref && ref.startsWith('refs/heads/') && ref !== 'refs/heads/.invalid' ? ref.slice('refs/heads/'.length) : null;
  return { root, gitDir, commonDir, linked: isLinkedWorktree(root), ref, branch };
}

/** @returns {true|null} true when HEAD resolves to a commit; null = ask git. */
function hasCommit(tree) {
  if (!tree) return null;
  if (!tree.ref) return true; // a detached HEAD holds a commit id
  if (read(path.join(tree.gitDir, tree.ref)) !== null) return true;
  if (read(path.join(tree.commonDir, tree.ref)) !== null) return true;
  const packed = read(path.join(tree.commonDir, 'packed-refs'));
  return packed !== null && packed.split(/\r?\n/).some((l) => l.endsWith(` ${tree.ref}`)) ? true : null;
}

/** @returns {boolean|null} is a remote configured? null = ask git (an include may add one). */
function hasRemote(tree) {
  if (!tree) return null;
  const config = read(path.join(tree.commonDir, 'config'));
  if (config === null) return null;
  if (/^\s*\[remote\s+"/m.test(config)) return true;
  return /^\s*\[include/im.test(config) ? null : false;
}

/**
 * Is `origin` a checkout on this machine (a clone of a local work tree)? Its HEAD is
 * whatever branch was checked out there at clone time, no default branch.
 */
function originIsCheckout(tree) {
  const section = /^\s*\[remote "origin"\]([^[]*)/m.exec(read(path.join(tree.commonDir, 'config')) || '');
  const m = section && /^\s*url\s*=\s*"?([^"\r\n]+?)"?\s*$/m.exec(section[1]);
  if (!m) return false;
  let dir = m[1].replace(/\\\\/g, '\\');
  if (/^file:/i.test(dir)) { try { dir = fileURLToPath(dir); } catch { return false; } }
  else if (!/^(?:[\\/.]|[A-Za-z]:[\\/])/.test(dir)) return false; // https://, ssh://, git@host:path
  if (/^[\\/]{2}/.test(dir)) return false; // a network share: no lookup there
  dir = path.resolve(path.dirname(tree.commonDir), dir);
  return path.basename(dir) === '.git' || fs.existsSync(path.join(dir, '.git'));
}

/**
 * The default branch the clone knows for `origin` (refs/remotes/origin/HEAD), or
 * null when it knows none (no origin, HEAD never fetched, reftable, a clone of a
 * local checkout). No network.
 */
function originDefault(cwd) {
  const tree = workTree(cwd);
  if (!tree || originIsCheckout(tree)) return null;
  const head = read(path.join(tree.commonDir, 'refs', 'remotes', 'origin', 'HEAD'));
  const m = head ? /^ref:\s*refs\/remotes\/origin\/(\S+)/.exec(head) : null;
  return m ? m[1] : null;
}

/** Is `branch` one nobody works on directly in the repo at `cwd`: main, master or origin's default branch? */
function isProtectedBranch(cwd, branch) {
  if (!branch) return false;
  return branch === 'main' || branch === 'master' || branch === originDefault(cwd);
}

// These move the repository git finds away from the one the folder shows.
const GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES', 'GIT_NAMESPACE'];
const exists = (...p) => fs.existsSync(path.join(...p));

/** `cwd` with symlinks resolved, and whether `cwd` or a folder up to its repo root is itself a git dir (a bare repo). */
function lookUp(cwd) {
  if (typeof cwd !== 'string' || !cwd || GIT_ENV.some((k) => process.env[k])) return null;
  let real;
  try { real = fs.realpathSync.native(cwd); } catch { return null; }
  const root = findRepoRoot(real);
  for (let dir = real; ; dir = path.dirname(dir)) {
    if (exists(dir, 'HEAD') && exists(dir, 'objects')) return null;
    if (dir === root || dir === path.dirname(dir)) return { real, root };
  }
}

/** workTree(), but only when git would certainly find the same one; null = ask git. Its `root` has no symlinks. */
function certainTree(cwd) {
  const at = lookUp(cwd);
  const tree = at && at.root ? workTree(at.real) : null;
  if (!tree || !exists(tree.commonDir, 'objects') || !exists(tree.commonDir, 'refs')) return null;
  if (!tree.ref && !/^[0-9a-f]{40,64}\s*$/.test(read(path.join(tree.gitDir, 'HEAD')) || '')) return null; // a broken HEAD: no repo to git
  const config = `${read(path.join(tree.commonDir, 'config'))}\n${read(path.join(tree.gitDir, 'config.worktree')) || ''}`;
  return /^\s*(?:worktree\s*=|bare\s*(?!\s*=\s*false\s*$)|\[(?:include|core[ \t]*\][ \t]*\S))/im.test(config) ? null : tree;
}

/** Is `cwd` certainly in no repository at all? */
function outsideGit(cwd) {
  const at = lookUp(cwd);
  return !!at && !at.root;
}

/** Is `cwd` certainly on a branch that may be worked on? False = protected or unknown. */
function onFreeBranch(cwd) {
  const tree = certainTree(cwd);
  return !!tree && !!tree.branch && !isProtectedBranch(tree.root, tree.branch);
}

/** Does the full ref name `ref` exist? null = ask git (reftable, a symref, a name git also reads as a commit). */
function hasRef(tree, ref) {
  if (!tree || tree.ref === 'refs/heads/.invalid' || /-g[0-9a-f]{4,}$/i.test(ref)) return null;
  const loose = read(path.join(tree.commonDir, ref));
  if (loose !== null) return /^[0-9a-f]{40,64}\s*$/.test(loose) ? true : null;
  const packed = read(path.join(tree.commonDir, 'packed-refs'));
  return packed !== null && packed.split(/\r?\n/).some((l) => l.endsWith(` ${ref}`));
}

/** `git symbolic-ref --short` of a full name; null = ask git (another ref has the same short name). */
function shortRef(tree, full) {
  const m = /^refs\/(?:heads|remotes)\/(.+)$/.exec(full);
  if (!m) return null;
  const twins = [`refs/${m[1]}`, `refs/tags/${m[1]}`, `refs/heads/${m[1]}`, `refs/remotes/${m[1]}`, `refs/remotes/${m[1]}/HEAD`];
  if (exists(tree.gitDir, m[1]) || exists(tree.commonDir, m[1])) return null;
  return twins.every((r) => r === full || hasRef(tree, r) === false) ? m[1] : null;
}

/** `git symbolic-ref --quiet --short <HEAD | refs/remotes/origin/HEAD>`: {name} (null = none), or null = ask git. */
function symbolicRef(tree, name) {
  if (!tree || tree.ref === 'refs/heads/.invalid') return null;
  const text = read(path.join(name === 'HEAD' ? tree.gitDir : tree.commonDir, name));
  if (text === null || /^[0-9a-f]{40,64}\s*$/.test(text)) return { name: null };
  const m = /^ref:\s*(\S+)\s*$/.exec(text);
  const short = m ? shortRef(tree, m[1]) : null;
  return short ? { name: short } : null;
}

module.exports = {
  workTree, hasCommit, hasRemote, ownGitDir, originDefault, isProtectedBranch,
  certainTree, outsideGit, onFreeBranch, hasRef, symbolicRef,
};
