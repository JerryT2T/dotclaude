/**
 * The merge an earlier call of this ship made, but died or lost GitHub's answer before it could say so.
 */
import { gitTry, NETWORK_TIMEOUT } from "./git.js";
import { landedIn } from "./remote-branch.js";
import { findMergedPR } from "./github.js";

/**
 * The PR that merged exactly this HEAD, or null. git says first whether the base holds it (cheap, no network),
 * GitHub then names the PR. `unknown`: the base holds it, GitHub did not answer.
 * `baseBefore` is the base as it was before that merge.
 */
export function landedEarlier({ branch, base, opts }) {
  const headSha = gitTry(["rev-parse", "HEAD"], opts)?.trim() || null;
  const baseRef = `origin/${base}`;
  if (!headSha || !landedIn(headSha, baseRef, opts)) return null;
  let pr;
  try { pr = findMergedPR({ base, head: branch, headSha }, opts); } catch (e) { return { unknown: String(e.stderr || e.message || e).trim().split("\n")[0].slice(0, 200) }; }
  // The merge commit must be in the base as fetched here, or everything after it would read a stale ref.
  if (!pr?.mergeSha || gitTry(["merge-base", "--is-ancestor", pr.mergeSha, baseRef], opts) === null) return null;
  return {
    number: pr.number, url: pr.url, headSha,
    baseBefore: gitTry(["rev-parse", "--verify", "--quiet", `${pr.mergeSha}^`], opts)?.trim() || null,
    merge: { sha: pr.mergeSha.slice(0, 8), fullSha: pr.mergeSha, verified: true },
  };
}

/** The same with a fetch before it. Without one nobody can tell, and going on could ship the work twice. */
export function fetchLandedEarlier(cwd, { branch, base }) {
  if (gitTry(["fetch", "origin", base], { cwd, timeout: NETWORK_TIMEOUT }) === null) return { unknown: `git fetch origin ${base} failed` };
  return landedEarlier({ branch, base, opts: { cwd } });
}
