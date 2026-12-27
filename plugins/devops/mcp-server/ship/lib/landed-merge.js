/**
 * The merge an earlier call of this ship made, but died or lost GitHub's answer before it could say so.
 */
import { gitTry, NETWORK_TIMEOUT } from "./git.js";
import { landedIn } from "./remote-branch.js";
import { findMergedPR } from "./github.js";
import { parseLsRemoteTagOutput } from "./remote-tags.js";

/**
 * The PR that merged exactly this HEAD, or null. git says first whether the base holds it (cheap, no network),
 * GitHub then names the PR. `unknown`: the base holds it, GitHub did not answer.
 * `baseBefore` is the base this HEAD was merged onto, also when a rebase merge added several commits.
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
    baseBefore: gitTry(["merge-base", headSha, `${pr.mergeSha}^`], opts)?.trim() || null,
    merge: { sha: pr.mergeSha.slice(0, 8), fullSha: pr.mergeSha, verified: true },
  };
}

/** The same with a fetch before it. Without one nobody can tell, and going on could ship the work twice. */
export function fetchLandedEarlier(cwd, { branch, base }) {
  if (gitTry(["fetch", "origin", base], { cwd, timeout: NETWORK_TIMEOUT }) === null) return { unknown: `git fetch origin ${base} failed` };
  return landedEarlier({ branch, base, opts: { cwd } });
}

/**
 * The released ship this branch went on after: `alpha/v<version>` names a commit of the base (as fetched) that
 * merged an earlier commit of HEAD. Null when there is none, or when nobody can tell (ship_release looks again).
 */
export function releasedEarlier(cwd, { branch, base, version }) {
  const opts = { cwd };
  const tag = `alpha/v${version}`;
  const out = gitTry(["ls-remote", "--tags", "origin", tag, `${tag}^{}`], { cwd, timeout: NETWORK_TIMEOUT });
  const at = out && parseLsRemoteTagOutput(out, tag);
  if (!at || gitTry(["merge-base", "--is-ancestor", at, `origin/${base}`], opts) === null) return null;
  // A merge commit brings the shipped commits themselves into the base: its second parent is that head. On the
  // first-parent line of HEAD it is this branch's; another ship's came in through a merge of the base.
  const merged = gitTry(["rev-parse", "--verify", "--quiet", `${at}^2`], opts);
  const line = merged ? gitTry(["rev-list", "--first-parent", "HEAD"], opts) || "" : "";
  const own = gitTry(["rev-list", "--max-count=50", "HEAD", `^origin/${base}`], opts) || "";
  const headSha = line.split("\n").includes(merged) ? merged : own.split("\n").find((c) => c && landedIn(c, at, opts));
  if (!headSha) return null;
  let pr = null;
  try { pr = findMergedPR({ base, head: branch, headSha }, opts); } catch { /* the tag is proof enough, the number stays unknown */ }
  return { pr: pr && { number: pr.number, url: pr.url }, merged: base, mergeSha: at.slice(0, 8), tag, tagVerified: true };
}
