/**
 * @module ship/lib/default-branch
 * @description What a ship tool answers when detectDefaultBranch (git.js) knows no default branch
 *   although the repo has a remote.
 */

export const DEFAULT_UNKNOWN =
  "Default branch unknown: this clone has no origin/HEAD and the remote did not name one. " +
  "Restore the connection or run `git remote set-head origin <default branch>`, then retry.";
