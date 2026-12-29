/**
 * @module ship/lib/tag-workflow-step
 * @description A cloud ship of a ring repo brings the workflow that sets its own tag (#1437).
 *
 *   A cloud session cannot push a tag; `.github/workflows/tag-on-version.yml` can create it. A repo that lacks
 *   the file gets it in the ship itself, as one commit of its own after the preflight, so the merge already sets
 *   the tag. Preflight never writes (#1321), therefore ship_run owns the step. Everything here is best effort:
 *   a refusal is a reason for the card, never a stopped ship. Local ships and repos without ring tags: no-op.
 */
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitArgs, gitTry } from "./git.js";
import { isCloudSession } from "./tag-handoff.js";
import {
  detectTagPrefix, findExistingTagWorkflow, listTags, scaffoldPromoteWorkflow, scaffoldTagWorkflow, PROMOTE_PATH,
} from "./tag-workflow-scaffold.js";

const COMMIT_MESSAGE = "ci: set the release tag from the version on the default branch";

/**
 * Write and commit the workflow(s) on the ship's branch.
 * @param {{ cwd: string, base: string, mode?: string, intermediate?: boolean, bump?: string, tag?: string|null }} p
 * @returns {null | { added: true, sha: string, paths: string[], note?: string } | { added: false, reason: string }}
 *   null: nothing to do here (not a cloud ship, no ring repo, a workflow is there, no version to tag)
 */
export function addTagWorkflow({ cwd, base, mode, intermediate, bump, tag }, env = process.env) {
  if (!isCloudSession(env) || mode !== "git" || intermediate || !bump || bump === "none" || tag === null) return null;
  const written = [];
  try {
    if (findExistingTagWorkflow(cwd)) return null;
    // The base has one and this branch does not: it was removed on purpose.
    const onBase = gitTry(["ls-tree", "--name-only", `origin/${base}`, ".github/workflows/"], { cwd });
    if (/tag-on-version[^/\n]*\.ya?ml/i.test(onBase || "")) return null;
    const tags = listTags(cwd);
    if (tags && !detectTagPrefix(tags)) return null; // no ring tag yet: the prefix would be a guess
    const res = scaffoldTagWorkflow({ cwd, branch: base, ...(tags ? { tags } : {}) });
    if (!res.ok) return { added: false, reason: res.reason };
    written.push(res.path);
    // Beta and stable: the other half of the same setup. Refused → the tag workflow still lands.
    const promote = scaffoldPromoteWorkflow({ cwd, tags });
    if (promote.ok) written.push(promote.path);
    gitArgs(["add", "--", ...written], { cwd });
    gitArgs(["commit", "-m", COMMIT_MESSAGE, "--", ...written], { cwd });
    return {
      added: true, sha: gitArgs(["rev-parse", "HEAD"], { cwd }).trim(), paths: [...written],
      ...(!promote.ok && !promote.existing ? { note: `${PROMOTE_PATH} not added: ${promote.reason}` } : {}),
    };
  } catch (e) {
    // Leave the tree as it was: a stray file would stop the next preflight.
    if (written.length) gitTry(["reset", "-q", "--", ...written], { cwd });
    for (const p of written) if (existsSync(join(cwd, p))) rmSync(join(cwd, p), { force: true });
    return { added: false, reason: `the workflow could not be committed (${String(e.stderr || e.message || e).trim().split("\n")[0].slice(0, 200)})` };
  }
}

/**
 * Take the workflow commit out of the branch again: GitHub refused the push for the token's `workflow` scope, and
 * it refuses every push whose new commits touch a workflow, so a revert on top would not help. Nothing after the
 * commit was pushed (that push was refused), so no published history changes. A later merge that needed a resolution
 * cannot be replayed: then everything after the commit becomes one commit, with the base as its second parent.
 * @returns {boolean} false: the branch is as it was
 */
export function dropTagWorkflow(cwd, sha, base) {
  if (!sha || gitTry(["merge-base", "--is-ancestor", sha, "HEAD"], { cwd }) === null) return false;
  try {
    gitArgs(["rebase", "--rebase-merges", "--onto", `${sha}^`, sha], { cwd });
    return true;
  } catch {
    gitTry(["rebase", "--abort"], { cwd });
    return squashWithout(cwd, sha, base);
  }
}

function squashWithout(cwd, sha, base) {
  const paths = (gitTry(["diff-tree", "--no-commit-id", "--name-only", "-r", sha], { cwd }) || "").split("\n").filter(Boolean);
  const own = paths.map((p) => `:(top,literal)${p}`);
  if (!own.length) return false;
  try {
    const tip = base && gitTry(["merge-base", "HEAD", `origin/${base}`], { cwd });
    gitArgs(["rm", "-q", "--ignore-unmatch", "--", ...own], { cwd });
    const tree = gitArgs(["write-tree"], { cwd }).trim();
    const parents = ["-p", `${sha}^`, ...(tip ? ["-p", tip.trim()] : [])];
    const next = gitArgs(["commit-tree", tree, ...parents, "-m", "chore: take in the base without the tag workflow"], { cwd }).trim();
    gitArgs(["reset", "-q", "--soft", next], { cwd });
    return true;
  } catch {
    gitTry(["reset", "-q", "HEAD", "--", ...own], { cwd });
    gitTry(["checkout", "-q", "--", ...own], { cwd });
    return false;
  }
}
