/**
 * @module ship/lib/remote-branch
 * @description What origin and the base really hold of a ship's branch. Every answer keeps
 *   "missing" apart from "could not be read": only a proven answer may drop or delete a ref.
 *
 *   remoteBranchTip(branch)   → { known, sha } — sha null with known:true = proven missing
 *   dropTracking(branch)      removes refs/remotes/origin/<branch>
 *   trackRemoteBranch(branch) refreshes the tracking ref, or drops it when origin has no such
 *                             branch. A narrow refspec (cloud clones) never prunes it, and a
 *                             lease pinned to a stale one is rejected as "stale info" forever.
 *   foreignTip(branch, base)  origin's tip when it holds commits this clone never had
 *   landedIn(tip, baseRef)    is all of `tip` in the base, merge, rebase or squash?
 */

import { gitArgs, gitTry, NETWORK_TIMEOUT } from "./git.js";

/** Commits of the base looked at for the squash of a branch, newest first. */
const SQUASH_SCAN = 200;

export function remoteBranchTip(branch, opts = {}) {
  const ref = `refs/heads/${branch}`;
  const out = gitTry(["ls-remote", "origin", ref], { ...opts, timeout: NETWORK_TIMEOUT });
  if (typeof out !== "string") return { known: false, sha: null };
  const hit = out.split("\n").map((l) => l.trim().split(/\s+/)).find((l) => l[1] === ref);
  return { known: true, sha: hit ? hit[0] : null };
}

export function dropTracking(branch, opts = {}) {
  return gitTry(["update-ref", "-d", `refs/remotes/origin/${branch}`], opts) !== null;
}

export function trackRemoteBranch(branch, opts = {}) {
  try {
    gitArgs(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { ...opts, timeout: NETWORK_TIMEOUT });
    return;
  } catch { /* not on origin, or origin did not answer */ }
  const tip = remoteBranchTip(branch, opts);
  if (tip.known && !tip.sha) dropTracking(branch, opts);
}

/**
 * After trackRemoteBranch the lease names origin's present tip, so it protects nothing that was
 * pushed before: a second session on the same branch lost its commits. Returns that tip when it is
 * not this branch's own earlier state (HEAD or the base holds its content, or the local reflog
 * knows it), else null.
 */
export function foreignTip(branch, baseRef, opts = {}) {
  const tip = gitTry(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], opts)?.trim();
  if (!tip || landedIn(tip, "HEAD", opts) || landedIn(tip, baseRef, opts)) return null;
  const own = gitTry(["reflog", "show", "--format=%H", `refs/heads/${branch}`], opts) || "";
  return own.split("\n").includes(tip) ? null : tip;
}

/**
 * True only with proof: `tip` is an ancestor of the base, every commit of it was replayed there
 * (rebase merge), or one base commit is exactly its squash — that commit's tree is `tip`'s own
 * tree or the merge of `tip` into the commit's parent. "Merging it now changes nothing" is not
 * enough: a commit made after the merge that takes part of the work back would pass.
 */
export function landedIn(tip, baseRef, opts = {}) {
  if (!tip) return false;
  if (gitTry(["merge-base", "--is-ancestor", tip, baseRef], opts) !== null) return true;

  const mergeBase = gitTry(["merge-base", tip, baseRef], opts);
  if (mergeBase && gitTry(["rev-list", "--merges", "--count", `${baseRef}..${tip}`], opts) === "0") {
    const cherry = gitTry(["cherry", baseRef, tip], opts);
    if (cherry && cherry.split("\n").every((l) => l.startsWith("- "))) return true;
  }

  const tree = gitTry(["rev-parse", "--verify", "--quiet", `${tip}^{tree}`], opts);
  const log = gitTry(["log", "--first-parent", `--max-count=${SQUASH_SCAN}`, "--format=%T %P", mergeBase ? `${mergeBase}..${baseRef}` : baseRef], opts);
  if (!tree || !log) return false;
  const commits = log.split("\n").map((l) => l.trim().split(" "));
  if (commits.some(([t]) => t === tree)) return true;
  return commits.some(([t, parent]) => {
    const merged = parent && gitTry(["merge-tree", "--write-tree", parent, tip], opts);
    return !!merged && merged.split("\n")[0] === t;
  });
}
