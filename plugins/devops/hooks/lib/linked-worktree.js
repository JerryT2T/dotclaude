'use strict';
/**
 * @module linked-worktree
 * @version 0.1.0
 * @plugin devops
 * @description The one "is cwd a LINKED git worktree?" check (git-dir differs
 *   from git-common-dir) for the hooks that spawn git for it —
 *   pre.worktree.split-guard, prompt.worktree.branch-guard and ss.git.check.
 *
 *   Each of them used to resolve `--git-dir` and `--git-common-dir` against
 *   cwd and compare the strings. In a subfolder of the MAIN checkout git
 *   prints `--git-dir` absolute with the on-disk case but `--git-common-dir`
 *   relative (`../../.git`), which inherits the case of cwd — so a cwd typed
 *   `P:\projects\…` for `P:\Projects\…` made the main checkout read as a
 *   linked worktree on win32 (a false "BLOCKING — You are in a worktree but
 *   on branch main"). Now git is asked for both paths absolute
 *   (`--path-format=absolute`, git >= 2.31) and they are compared with
 *   samePath, which ignores case on win32. An older git echoes the unknown
 *   flag or fails; then both paths are resolved against cwd as before, still
 *   compared with samePath.
 *
 *   linkedWorktree(cwd)   → {linked, gitDir, commonDir} | null (no repo, git
 *                           missing, error or timeout — callers fail open)
 *   isLinkedWorktree(cwd) → boolean, false whenever linkedWorktree is null
 */

const path = require('path');
const { gitOut } = require('./git-timeout');
const { samePath } = require('./project-root');

/** Two non-empty lines that are not an echoed option, else null. */
function twoPaths(out) {
  if (!out) return null;
  const lines = out.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.length !== 2 || lines.some(l => l.startsWith('--'))) return null;
  return lines;
}

/**
 * @param {string} cwd
 * @returns {{linked: boolean, gitDir: string, commonDir: string}|null}
 */
function linkedWorktree(cwd) {
  if (typeof cwd !== 'string' || !cwd) return null;
  let pair = twoPaths(gitOut(cwd, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']));
  if (!pair) {
    const legacy = twoPaths(gitOut(cwd, ['rev-parse', '--git-dir', '--git-common-dir']));
    if (!legacy) return null;
    pair = legacy;
  }
  const gitDir = path.resolve(cwd, pair[0]);
  const commonDir = path.resolve(cwd, pair[1]);
  return { linked: !samePath(gitDir, commonDir), gitDir, commonDir };
}

/** @param {string} cwd @returns {boolean} */
function isLinkedWorktree(cwd) {
  const r = linkedWorktree(cwd);
  return !!(r && r.linked);
}

module.exports = { linkedWorktree, isLinkedWorktree };
