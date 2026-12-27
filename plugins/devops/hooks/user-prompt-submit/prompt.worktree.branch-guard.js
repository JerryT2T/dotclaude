#!/usr/bin/env node
/**
 * @hook prompt.worktree.branch-guard
 * @version 0.4.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Prevents working without a dedicated branch inside a linked
 *   worktree. Only fires when the session is inside a git worktree (.git is a
 *   file, not a directory). Outputs a BLOCKING instruction telling Claude to
 *   create a new branch first when the worktree sits on:
 *     - main, master or origin's default branch (shared mainline), OR
 *     - a detached HEAD (no branch at all — `--abbrev-ref HEAD` returns "HEAD").
 *   Does nothing if not in a worktree — the user intentionally works on main.
 */

require('../lib/plugin-guard');

const { execSync } = require('child_process');
const path = require('path');
const { isLinkedWorktree } = require('../lib/linked-worktree');
const { workTree, isProtectedBranch } = require('../lib/git-fs');

const cwd = process.cwd();

function git(cmd) {
  try {
    return execSync(`git ${cmd}`, { windowsHide: true,
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * True when run() would say nothing (dispatch/idle.js), read from the files of
 * `.git` without a git call. Whatever they cannot tell (no repo found, an
 * unreadable HEAD) goes to git as before.
 */
function idle() {
  const tree = workTree(cwd);
  if (!tree) return false;
  return !tree.linked || (!!tree.branch && !isProtectedBranch(cwd, tree.branch));
}

function run() {
  // Only run in a git repo
  if (git('rev-parse --is-inside-work-tree') !== 'true') {
    process.exit(0);
  }

  // Check if this is a linked worktree (not the main working tree).
  // In a linked worktree, --git-dir and --git-common-dir resolve to
  // different paths (git-dir points into .git/worktrees/<name>).
  // Case-safe on win32 and absolute on both sides: see lib/linked-worktree.
  if (!isLinkedWorktree(cwd)) {
    // Not in a worktree — user intentionally works on main. Do nothing.
    process.exit(0);
  }

  const branch = git('rev-parse --abbrev-ref HEAD');
  if (!branch) process.exit(0);

  // "HEAD" from --abbrev-ref means a detached HEAD: the worktree is on a
  // commit/tag, not a branch — so commits would be unreachable once HEAD moves.
  const isDetached = branch === 'HEAD';
  const isMainline = isProtectedBranch(cwd, branch);

  if (isMainline || isDetached) {
    const worktreeName = path.basename(cwd);
    const where = isDetached
      ? 'in a detached HEAD (no branch)'
      : `on branch "${branch}"`;
    process.stdout.write(
      `BLOCKING — You are in a worktree but ${where}. ` +
      `Create a new branch BEFORE doing any work: ` +
      `git checkout -b claude/${worktreeName}`
    );
  }
}

if (require.main === module) run();

module.exports = { idle };
