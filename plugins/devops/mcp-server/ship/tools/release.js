/**
 * @tool ship_release
 * @description Commit, push, create PR, merge, tag, and create GitHub release.
 */

import { z } from "zod";
import { execFileSync } from "node:child_process";
import { gitArgs, gitTry, currentBranch, headShort, dirtyState, isWorktree, isRebasedOnto, fileOverlap, syncLocalBranch, treeOf, detectDefaultBranch, NETWORK_TIMEOUT } from "../lib/git.js";
import { DEFAULT_UNKNOWN } from "../lib/default-branch.js";
import { foreignTip, trackRemoteBranch } from "../lib/remote-branch.js";
import { getRemoteTagRest, createPR, mergePR, findExistingPR, watchPRChecks, deleteRemoteBranch, markPRReady, editPRBody, workflowRunActive, DEFAULT_CHECKS_TIMEOUT_SEC } from "../lib/github.js";
import { acquireLandingLock, LANDING_LOCK_TTL_MS, LANDING_LOCK_HEARTBEAT_MS } from "../lib/landing-lock.js";
import { beatShipTurns } from "../lib/ship-turn.js";
import { channelFields } from "../lib/channel-state.js";
import { classifyFailedChecks } from "../lib/ci-account-limits.js";
import { restoreWorkflows, stillCovered, resumedLine } from "../lib/ci-workflow-guard.js";
import { quotaKey as accountQuotaKey, repoKey as originRepoKey, readDisabled, readRecord, recordBlock, setDecision, revokeDecision, clearRecord, mayEndBlock, describeRecord, DECISIONS, MINUTES_KIND } from "../lib/ci-quota.js";
import { detectRepoMode, probeTimeoutError } from "../lib/repo-mode.js";
import { remoteTagExists, parseLsRemoteTagOutput } from "../lib/remote-tags.js";
import { pruneMergedSubBranches } from "../lib/sub-branches.js";
import { retryUntil } from "../lib/retry.js";
import { isPermanentPushError, isCloudSession, tagHandoff } from "../lib/tag-handoff.js";
import { scanConflictMarkers, describeMarkers } from "../lib/conflict-markers.js";
import { clampText } from "../../lib/soft-limits.js";
import { readVersion } from "../lib/version.js";
import { versionFilesSchema } from "./version-bump.js";
import { localMerge, localTag, LocalMergeError } from "../lib/local-merge.js";
import { versionOnlyOverlap } from "../lib/version-rebase.js";
import { localProof, mergeText, withMark } from "../lib/local-ci.js";
import { mergeVersionFiles, survivalGate, gateDetail } from "../lib/merge-integrate.js";
import { baseVersionOf, semverAbove } from "../lib/base-version.js";
import { landedEarlier } from "../lib/landed-merge.js";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";

// Same reading of `validation` as the completion card and stop.flow.guard.
const { classify, readRepoOpen } = createRequire(import.meta.url)("../../../hooks/lib/validation-gaps.js");

/**
 * The bump of this ship: the param, else the checkpoint's ship_version_bump
 * step (recorded by the server/CLI after that tool ran). null when unknown.
 */
export function shipBump(params) {
  if (params.bump) return params.bump;
  try {
    const { openCheckpoint } = createRequire(import.meta.url)("../../../hooks/lib/ship-checkpoint.js");
    return openCheckpoint(params.cwd)?.steps?.bump?.bump || null;
  } catch { return null; }
}

/**
 * Where this ship's FULL suite runs: the param, else the checkpoint's
 * ship_build step (ship_build reports fullSuiteVia "ci" | "local"). null when unknown.
 */
export function shipFullSuiteVia(params) {
  if (params.fullSuiteVia) return params.fullSuiteVia;
  try {
    const { openCheckpoint } = createRequire(import.meta.url)("../../../hooks/lib/ship-checkpoint.js");
    return openCheckpoint(params.cwd)?.steps?.build?.fullSuiteVia || null;
  } catch { return null; }
}

/** The CI aggregator job that vouches for the full suite (.github/workflows/ci-suite.yml). */
export const CI_SUITE_CHECK = "suite";
const CI_SUITE_WORKFLOW = "ci-suite.yml";

function envMs(name, dflt) {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/** Did the PR's `suite` check run AND pass? Absent, skipped, neutral or pending all read false. */
export function ciSuitePassed(checks) {
  return (Array.isArray(checks) ? checks : []).some((c) => c && c.name === CI_SUITE_CHECK && c.bucket === "pass");
}

/** Interactive = the caller says so AND no AFK lockout marker is live for this checkout. */
export function isInteractiveShip(params) {
  if (params.interactive !== true) return false;
  try {
    const { readMarker } = createRequire(import.meta.url)("../../../hooks/lib/ship-lockout-marker.js");
    return !readMarker(params.cwd)?.active;
  } catch { return true; }
}

/** Soft budget for the PR title — over-long titles are clamped, never rejected. */
export const PR_TITLE_MAX = 70;

export const schema = z.object({
  base: z.string().optional().describe("Base branch for PR. Default: the repo's default branch (may be a feature branch for intermediate merges)"),
  title: z.string().describe("PR title (conventional commit format). Aim for ≤70 chars — a longer title is clamped on a word boundary, not rejected."),
  body: z.string().describe("PR body (must start with Closes #N if applicable)"),
  tag: z.string().nullable().optional().describe("Bare version tag (e.g. v0.18.0), published as alpha/<tag> (ring model). OMIT: defaults to v<version> from the version file (what ship_version_bump wrote). null: ship WITHOUT a ring tag; the result carries tagSkipped + tagWarning, never a silent gap (#372). Ignored for intermediate merges"),
  bump: z.enum(["patch", "minor", "major", "none"]).optional().describe("The bump ship_version_bump applied in this ship. \"none\" → no ring tag while the version equals the base version (tag already on an earlier commit); a version the branch raised itself is tagged; result carries tagSkipped + tagSkipReason. Omitted → read from this ship's checkpoint."),
  versionFiles: versionFilesSchema,
  releaseNotes: z.string().nullable().default(null).describe("CHANGELOG entry — NOT published at ship time (releases happen at promotion via ship_promote); recorded as releaseDeferred"),
  prerelease: z.boolean().default(false).describe("Deprecated — releases are created at promotion time; kept for caller compatibility"),
  commitMessage: z.string().nullable().default(null).describe("If set, stage all and commit with this message before pushing"),
  mergeStrategy: z.enum(["squash", "merge", "rebase"]).default("squash").describe("PR merge strategy. Use 'merge' for overlapping files to preserve ancestry chain."),
  skipChecks: z.boolean().default(false).describe("Skip the pre-merge CI checks gate. Use only for hot-fixes when CI is broken. Env DEVOPS_SHIP_SKIP_CHECKS=1 also forces skip."),
  quotaDecision: z.enum(["skip-checks", "wait", "revoke"]).optional().describe("The USER's explicit answer to a recorded CI-quota block (#752, kind actions-minutes): skip-checks = merge without checks while the quota is out, wait = do not merge until reset, revoke = forget the stored answer. Stored per GitHub account (owner) until the quota reset — every repo of the account, every session. Pass ONLY after the user answered, never on your own judgement; never applied to a real red check."),
  interactive: z.boolean().default(false).describe("true when the user is present to answer (interactive /do-ship). An Actions-minutes block with no stored answer then returns ciQuotaDecisionNeeded instead of the skipChecks fallback: ask the user, pass the answer as quotaDecision. Default false (autonomous runs keep the local-gate → skipChecks fallback); a live .claude/.ship-lockout marker always counts as autonomous."),
  checksTimeoutSec: z.number().int().min(30).max(3600).default(DEFAULT_CHECKS_TIMEOUT_SEC).describe("Upper bound in seconds of the wait for PR CI checks before merging. Default 30 min. The wait goes on while checks are pending and none is red, and ends at once when one fails; the time the CI suite needs to register does not count against it."),
  tagVerifyAttempts: z.number().int().min(1).max(20).default(4).describe("How often to re-query the remote before declaring the pushed channel tag unverified"),
  tagPollAttempts: z.number().int().min(1).max(30).default(6).describe("Cloud session with .github/workflows/tag-on-version.yml: how often to poll for the CI-created ring tag before handing it to the owner (#1212)"),
  tagPollDelayMs: z.number().int().min(0).max(60_000).default(10_000).describe("Delay between those tag polls"),
  tagRetryDelayMs: z.number().int().min(0).max(60_000).default(1_000).describe("Base delay for the tag-verify backoff (exponential, ×3 per attempt)"),
  cwd: z.string().describe("Working directory of the target repo (required — must be passed by the caller)"),
  validation: z.preprocess(
    v => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } },
    z.array(z.object({
      requirement: z.string(),
      status: z.enum(["met", "partial", "unmet"]).optional(),
      evidence: z.string().optional(),
      waitsOn: z.enum(["user", "deploy", "external", "pending"]).optional(),
    })).optional(),
  ).describe("The requirements this ship delivers (same items as the completion card). The merge is REFUSED while one is still your own work: no status, partial/unmet without waitsOn, or waitsOn pending. Close the gap and call again; waitsOn user/deploy/external may ship. delivered-but-only-user-verifiable is met (check goes in userTest), not partial. Omitted: the not-met items of the last card for this cwd (≤ 12 h) are checked; pass current items once gaps are closed."),
  landingLock: z.boolean().default(true).describe("Serialize the landing (final base check to merge+tag) with other ships of the SAME repo via a per-repo lock in the git common dir. Fail-open: after landingLockWaitSec the ship proceeds without the lock. false (or env DEVOPS_SHIP_LANDING_LOCK=0) disables it. Result: landingLock { waitedMs, outcome }."),
  landingLockWaitSec: z.number().int().min(0).max(1800).default(600).describe("Max seconds to wait for another ship of this repo to finish landing before proceeding without the lock."),
  fullSuiteVia: z.enum(["ci", "local"]).optional().describe("What ship_build reported as fullSuiteVia. \"ci\" → the merge needs the PR's `suite` check to have run and passed; absent/skipped/neutral (or a quota bypass) → only a green FULL local suite on exactly HEAD's tree lets it through, else reason \"full-suite-required\". Omitted → read from this ship's checkpoint."),
  acceptGaps: z.boolean().default(false).describe("Ship despite open own gaps. Only when the USER explicitly asked to ship as-is — never on your own judgement."),
  mergeDecisions: z.array(z.object({ hunk: z.string(), action: z.enum(["restored", "decided"]) })).nullable().default(null)
    .describe("Lost upstream hunks already restored or decided (ids from mergeDecisionsRequired.lost[].id). The survival gate right before the merge refuses while any other upstream change since the knowledge anchor is missing in HEAD."),
});

/**
 * The requirement gaps that block a merge: everything that is still Claude's
 * own work. `pending` counts too — shipping before the own review / QA pass
 * returned is exactly the "0/3 but shipped" pattern this gate exists for.
 */
// undefined stays undefined (default to the version file); null, "null",
// "undefined", "" and whitespace are the opt-out; anything else is trimmed.
export function normalizeTagParam(tag) {
  if (tag === undefined) return undefined;
  if (tag === null) return null;
  const t = String(tag).trim();
  return t === "" || /^(null|undefined)$/i.test(t) ? null : t;
}

export function shipValidationGaps(validation) {
  if (!Array.isArray(validation) || !validation.length) return [];
  const { gaps } = classify(validation, { openTasks: 0 });
  return gaps;
}

/**
 * The base moved ahead and only version files collide (both sides bumped and
 * added a CHANGELOG entry): merge origin/<base> in and bump again here instead
 * of sending the caller through a manual conflict round (lib/merge-integrate.js;
 * integration is by merge, never rebase). The merged tree holds the base's new
 * commits, so it is NOT merged into base now — the result keeps
 * `rebaseRequired: true` (the caller's existing path: test, retry) and adds
 * `autoRebased` (field name kept for callers; method "merge") + `retestRequired`.
 * Returns true when it integrated; false leaves the ordinary rebaseRequired answer.
 */
function autoRebase(result, base, overlap, cwd) {
  if (!versionOnlyOverlap(overlap.overlap)) return false;
  const auto = mergeVersionFiles({ upstream: `origin/${base}`, cwd });
  if (!auto.ok) {
    result.autoRebaseRefused = auto.files ? `${auto.reason}: ${auto.files.join(", ")}` : auto.reason;
    return false;
  }
  result.success = false;
  result.rebaseRequired = true;
  result.retestRequired = true;
  result.autoRebased = auto;
  result.overlapFiles = overlap.overlap;
  result.error =
    `Merged origin/${base} in automatically — only version files collided` +
    (auto.bump !== "none" ? `; bumped again to v${auto.to} (${auto.bump})` : "") +
    `. Nothing was pushed or merged. The branch now contains ${base}'s new commits: ` +
    `run ship_build (tests) on it, then call ship_release again.`;
  return true;
}

/** Does the repo carry the CI "suite" workflow (aggregator job `suite`)? */
export function hasCiSuite(cwd) {
  try {
    const root = gitTry(["rev-parse", "--show-toplevel"], { cwd }) || cwd;
    return existsSync(join(root, ".github", "workflows", "ci-suite.yml"));
  } catch { return false; }
}

/**
 * The green full local suite for the exact tree being merged, or null.
 * `findFullGreen` comes from lib/test-results.js (added by the test-scope
 * change); until that lands the export is missing and this reads "no green run".
 */
export async function localFullGreen(cwd) {
  try {
    const mod = await import("../lib/test-results.js");
    if (typeof mod.findFullGreen !== "function") return null;
    // HEAD's tree — the commit that gets merged, never a dirty working tree.
    const treeHash = treeOf("HEAD", { cwd });
    if (!treeHash) return null;
    return mod.findFullGreen(cwd, { treeHash, now: Date.now() }) || null;
  } catch { return null; }
}

/**
 * Re-enable this repo's recorded paused workflows (#949) when they are no longer
 * covered. Adds result.workflowsReenabled / a warning; never throws.
 */
function reenableRecordedWorkflows(cwd, result, { revoking = false } = {}) {
  try {
    const repo = originRepoKey(cwd);
    const rec = repo ? readDisabled(repo) : null;
    if (!rec || (!revoking && stillCovered(repo, rec))) return;
    const r = restoreWorkflows(repo, { cwd });
    if (r.enabled) {
      result.workflowsReenabled = { repo, count: r.enabled };
      (result.warnings ||= []).push(resumedLine(repo, r.enabled));
    }
    if (r.errors.length) {
      result.workflowsReenableFailed = r.errors;
      (result.warnings ||= []).push(`Workflows in ${repo} konnten nicht wieder aktiviert werden (${r.errors[0]}) - wird beim nächsten Ship erneut versucht`);
    }
  } catch (e) {
    (result.warnings ||= []).push(`CI-workflow guard: ${String(e.message || e).split("\n")[0]}`);
  }
}

/** `commit` is in the history of `ref`. An object a shallow clone does not have counts as contained: no proof, no refusal. */
function containsCommit(commit, ref, opts) {
  if (gitTry(["cat-file", "-e", `${commit}^{commit}`], opts) === null) {
    return gitTry(["rev-parse", "--is-shallow-repository"], opts)?.trim() === "true";
  }
  return gitTry(["merge-base", "--is-ancestor", commit, ref], opts) !== null;
}

/**
 * The tag's commit came in with this merge: the merge commit itself or, for a rebase merge, one
 * of the commits it added. Without either sha to compare the tag's existence has to do.
 */
export function tagsThisMerge(commit, mergeSha, baseBefore, opts) {
  if (!commit || !mergeSha || commit === mergeSha) return true;
  if (!baseBefore) return false;
  return gitTry(["merge-base", "--is-ancestor", commit, mergeSha], opts) !== null
    && gitTry(["merge-base", "--is-ancestor", commit, baseBefore], opts) === null;
}

/**
 * Everything after the irreversible step: merge facts, tree check, local base, remote head, ring tag.
 * Runs right after the merge, and for a merge an earlier call of this ship made but could not finish.
 */
async function finishMerged(ctx) {
  const {
    params, result, opts, cwd, base, branch, intermediate, tag, tagDefaulted, tagDefaultSkip, tagSkipReason, releaseNotes,
    tagVerifyAttempts, tagRetryDelayMs, merge, shippedTree, worktree, baseBeforeMerge, headSha,
  } = ctx;
  // The merge is the irreversible step. From here on the result MUST carry
  // merged + mergeSha whatever else fails (#398, #372 contract): a caller
  // reading a bare success:false after this line would retry (double-ship)
  // or hand-tag. mergePR only throws while the merge is provably NOT done.
  result.merged = base;
  result.mergeSha = merge.fullSha ? merge.fullSha.slice(0, 8) : merge.sha;
  if (merge.verified === false) result.mergeVerified = false;
  if (merge.warning) result.mergeWarning = merge.warning;
  // #1136 / #1155: a refused rebase merge landed as a merge commit (history kept) or, without merge
  // commits, as squash — the card names a lost per-commit history.
  if (merge.strategyFallback) { result.mergeStrategy = merge.strategyFallback.to; result.mergeStrategyFallback = merge.strategyFallback; }

  // If mergePR could not fetch origin/base, retry the fetch here with backoff
  // and recover mergeSha. Everything below (tree check, local sync, TAG) reads
  // origin/base — tagging a stale ref would publish alpha/<tag> on the wrong
  // commit, which is worse than no tag. `baseFetched` gates the tag step.
  let baseFetched = merge.sha !== null;
  if (!baseFetched) {
    const refetch = await retryUntil(
      () => {
        gitArgs(["fetch", "origin", base], { cwd, timeout: NETWORK_TIMEOUT });
        const sha = gitTry(["rev-parse", "--short", `origin/${base}`], opts);
        return sha ? sha.trim() : null;
      },
      { attempts: tagVerifyAttempts, delayMs: tagRetryDelayMs },
    );
    if (refetch.ok) {
      result.mergeSha = refetch.value;
      baseFetched = true;
    }
  }

  let mergeCommitUnknown = false;
  // GitHub did not name the merge commit: find it by the tree this ship merged. The tip of the base may
  // be another ship's commit by now, and a tag on it would name the wrong version.
  if (!merge.fullSha && baseFetched && shippedTree && treeOf(`origin/${base}`, opts) !== shippedTree) {
    const log = gitTry(["log", "--first-parent", "--reverse", "--format=%H %T", `${baseBeforeMerge}..origin/${base}`], opts) || "";
    const own = log.split("\n").map((l) => l.trim().split(" ")).find(([, tree]) => tree === shippedTree);
    if (own) { merge.fullSha = own[0]; result.mergeSha = own[0].slice(0, 8); }
    else { mergeCommitUnknown = true; result.mergeSha = null; }
  }

  // Post-merge tree verification. mergePR already fetched origin/base, so its
  // tree is current. With the pre-merge re-check holding, origin/base's tree
  // MUST equal the shipped HEAD tree — squash/merge/rebase are all ff-equivalent
  // here, so the merge result is byte-identical to the built+tested branch.
  //   match  → the pre-merge build/test IS the post-merge validation; nothing
  //            was dropped or overwritten.
  //   differ → either a parallel non-overlapping ship squeezed into the ~1s
  //            window between the re-check and gh's merge (GitHub 3-way merged
  //            it in — those changes are PRESERVED, not lost) OR an unexpected
  //            divergence. Non-fatal (the merge already landed) but surfaced so
  //            the skill flags "verify main is consistent". (#207)
  const baseTree = treeOf(`origin/${base}`, opts);
  result.postMergeTreeMatch = shippedTree !== null && baseTree !== null && shippedTree === baseTree;
  if (!result.postMergeTreeMatch) {
    result.postMergeWarning =
      `origin/${base} after merge does not match the shipped tree byte-for-byte. ` +
      `Most likely a concurrent ship landed in parallel and was three-way merged in ` +
      `(its changes are preserved). Verify main is logically consistent before relying on it.`;
  }

  // Sync the LOCAL base ref to the just-merged origin/base. After a remote-side
  // merge, origin/base advanced but the local base ref does NOT move on its own.
  // A bare `git fetch origin base` (the previous worktree-path behaviour) only
  // moves origin/base, leaving local base — and the main checkout used for local
  // testing — stale across ships (drifting further behind every release). This
  // worktree-safe sync fast-forwards local base wherever it is checked out, or
  // updates the bare ref directly when no worktree owns it. (#206)
  const baseSync = syncLocalBranch(base, opts);
  result.baseSync = baseSync.method;
  if (baseSync.warning) result.baseSyncWarning = baseSync.warning;

  // Worktree ships skipped `--delete-branch`, so the merged head is still on
  // origin. Delete it here — the merge is the moment it is provably obsolete
  // — and drop the stale remote-tracking ref, otherwise the next push from
  // this worktree pins its lease to a ref origin no longer has and is
  // rejected as "stale info" (the lease above reads refs/remotes/origin/<branch>).
  // Only the head goes: `base` (a parent feature branch in hierarchical
  // merges) is never touched. Failure is reported, never thrown (#442, #398).
  if (worktree) {
    const del = deleteRemoteBranch(branch, { ...opts, timeout: NETWORK_TIMEOUT, expectSha: headSha });
    result.remoteBranchDeleted = del.ok;
    if (del.ok) {
      try {
        gitArgs(["update-ref", "-d", `refs/remotes/origin/${branch}`], opts);
      } catch {
        /* the ref was never fetched — nothing to drop */
      }
    } else {
      result.remoteBranchWarning = del.moved
        ? `PR merged, but ${del.error}. Those commits are not in ${base}: ship them or delete the branch.`
        : `PR merged, but the remote branch origin/${branch} could not be deleted (${del.error}) — ` +
          `the cleanup page removes it (say "branch cleanup").`;
    }
  }

  // Final ship of an integration branch: sub-branches merged into it with plain
  // merge commits never had a ship of their own and would linger on origin (#876).
  // Only refs named <branch>-* whose tip is an ancestor of the shipped head go.
  if (!intermediate) {
    try {
      const swept = pruneMergedSubBranches(
        { branch, defaultBranch: base, head: gitTry(["rev-parse", "HEAD"], opts) }, opts,
      );
      if (swept.deleted.length) result.subBranchesDeleted = swept.deleted.map((d) => d.name);
    } catch {
      /* best effort — the cleanup page still lists what is left */
    }
  }

  // Alpha channel tag (only for final merges to main, skip for intermediate).
  // Every ship publishes to the EARLIEST channel autonomously — beta/stable
  // tags and GitHub Releases are created by ship_promote at promotion time
  // (ring model, spec §3.1). The tag is ANNOTATED so channel identity and
  // ship time live in the tag object (R4).
  if (!intermediate && tag && mergeCommitUnknown) {
    result.tag = `alpha/${tag}`;
    result.channel = "alpha";
    result.tagVerified = false;
    result.tagSkipped = true;
    result.tagWarning =
      `PR merged into ${base}, but its merge commit is unknown: GitHub did not name it and another ship landed next to it. alpha/${tag} was NOT created. ` +
      `Read the commit with gh pr view ${result.pr?.number ?? "<number>"} --json mergeCommit and set the annotated tag there.`;
  } else if (!intermediate && tag && !baseFetched) {
    // Merged, but origin/base never became readable — the tag target is
    // unknown, so do NOT guess. Say so loudly; the caller creates the ring tag
    // on the merge commit by hand (`git tag -a alpha/<tag> <mergeSha>`).
    result.tag = `alpha/${tag}`;
    result.channel = "alpha";
    result.tagVerified = false;
    result.tagSkipped = true;
    result.tagWarning =
      `PR merged into ${base}, but origin/${base} could not be fetched afterwards — ` +
      `alpha/${tag} was NOT created (it would point at a stale ref). Create it manually on the merge commit.`;
    result.tagHandoff = tagHandoff({
      channelTag: `alpha/${tag}`, channel: "alpha", version: tag.replace(/^v/, ""),
      sha: result.mergeSha || null, base, permanent: false,
    });
  } else if (!intermediate && tag) {
    const channelTag = `alpha/${tag}`;
    try {
      // Retry the existence read too: a single null here (transient network /
      // auth blip) used to read as "tag absent" and silently decide to create
      // one — the same fail-open the verification below was hardened against.
      const existing = await retryUntil(
        () => gitTry(["ls-remote", "--tags", "origin", channelTag, `${channelTag}^{}`], { ...opts, timeout: NETWORK_TIMEOUT }),
        { attempts: tagVerifyAttempts, delayMs: tagRetryDelayMs },
      );
      if (!existing.ok) {
        // Still unreadable. Creating + pushing is safe (git refuses a
        // conflicting remote tag), but say so rather than implying we looked.
        result.tagWarning = `Could not read remote tags to check for ${channelTag} — proceeding to create it.`;
      }
      const remoteTag = existing.ok ? existing.value : null;
      // The commit the ring tag must point at: the merge commit GitHub
      // reported for THIS PR, not the moving origin/<base> tip.
      const hasMergeCommit = !!merge.fullSha && gitTry(["cat-file", "-e", `${merge.fullSha}^{commit}`], opts) !== null;
      const tagTarget = hasMergeCommit ? merge.fullSha : `origin/${base}`;
      // Exact ref, not a substring: ls-remote tail-matches per path component,
      // so a query for `v1.0.0` also returns `refs/tags/alpha/v1.0.0` (#251).
      if (remoteTag !== null && remoteTagExists(remoteTag, channelTag)) {
        // An existing tag only counts as verified when it points at THIS
        // merge (bump "none" re-uses the previous version's tag name, which
        // sits on the previous ship's commit).
        const target = merge.fullSha || result.mergeSha;
        const tagCommit = parseLsRemoteTagOutput(remoteTag, channelTag);
        if (target && tagCommit && !tagCommit.startsWith(target.toLowerCase()) && !target.toLowerCase().startsWith(tagCommit)) {
          result.tagVerified = false;
          result.tagWarning =
            `Tag ${channelTag} already exists on remote but points at ${tagCommit.slice(0, 8)}, not this merge (${target.slice(0, 8)}) — ` +
            `it was NOT moved. This ship is untagged; bump the version or tag the merge commit by hand.`;
        } else {
          result.tagWarning = `Tag ${channelTag} already exists on remote — skipping creation.`;
          result.tagVerified = true;
        }
      } else {
        // Create tag on the merge commit (origin/base), not on the current HEAD. Origin is known not to
        // have it: a local one is the leftover of a ship that died before its push, on whatever commit.
        if (existing.ok) gitTry(["tag", "-d", channelTag], opts);
        execFileSync("git", [
          "tag", "-a", channelTag, tagTarget, "-m",
          JSON.stringify({ channel: "alpha", version: tag.replace(/^v/, "") }),
        ], { windowsHide: true, cwd, encoding: "utf8", timeout: 15_000, stdio: ["pipe", "pipe", "pipe"] });
        // The tag push is its own retried step with its own timeout — never
        // shared with, or capped by, the checks wait or the merge (#398). A
        // push whose client side timed out after the ref landed is harmless
        // to repeat: pushing an identical existing tag is a no-op success.
        // A refusal for permission reasons (#566) fails identically on every
        // attempt — it ends the loop at once and goes to the owner hand-off.
        let refused = null;
        const pushed = await retryUntil(
          () => {
            try {
              gitArgs(["push", "origin", channelTag], { ...opts, timeout: NETWORK_TIMEOUT });
              return true;
            } catch (e) {
              // tag-on-version.yml may have tagged this merge between our check and the push: take its tag.
              const now = gitTry(["ls-remote", "--tags", "origin", channelTag, `${channelTag}^{}`], { ...opts, timeout: NETWORK_TIMEOUT });
              const there = now ? parseLsRemoteTagOutput(now, channelTag) : null;
              if (there && there === gitTry(["rev-parse", `${channelTag}^{commit}`], opts)?.trim()) {
                gitTry(["fetch", "--force", "origin", `refs/tags/${channelTag}:refs/tags/${channelTag}`], { ...opts, timeout: NETWORK_TIMEOUT });
                return true;
              }
              if (!isPermanentPushError(e)) throw e;
              refused = e;
              return false;
            }
          },
          { attempts: tagVerifyAttempts, delayMs: tagRetryDelayMs },
        );
        // `pushed.ok` means "the loop settled", not "the push landed" — a
        // refusal settles it too, so check `refused` first.
        if (refused) {
          const err = new Error(`tag push refused (permission) — not retried: ${refused.message?.slice(0, 200) || "unknown error"}`);
          err.permanent = true;
          throw err;
        }
        if (!pushed.ok) throw new Error(`tag push failed after ${pushed.attempts} attempts: ${pushed.error?.message?.slice(0, 200) || "unknown error"}`);
        // Retry the verification: one negative read right after a push proves
        // nothing (replica lag), which is the #251 false-negative class.
        const verified = await retryUntil(
          () => {
            const out = gitTry(["ls-remote", "--tags", "origin", channelTag], { ...opts, timeout: NETWORK_TIMEOUT });
            return out !== null && remoteTagExists(out, channelTag) ? true : null;
          },
          { attempts: tagVerifyAttempts, delayMs: tagRetryDelayMs },
        );
        result.tagVerified = verified.ok;
      }
      result.tag = channelTag;
      result.channel = "alpha";
    } catch (e) {
      result.tag = channelTag;
      result.channel = "alpha";
      result.tagVerified = false;
      result.tagError = e.message?.slice(0, 200);
      // The merge landed; the owner can still create the tag (#566). Drop the
      // unpushed local tag so the hand-off's `git tag -a` also works in this checkout.
      if (e.permanent || /tag push failed/.test(e.message || "")) gitTry(["tag", "-d", channelTag], opts);
      // #1212: a cloud session cannot push the tag, the repo's CI can. With
      // tag-on-version.yml in the repo, wait for the workflow's tag instead
      // of handing the step to the owner; only a tag that never shows up
      // (or a repo without the workflow) falls back to the hand-off.
      const cloudRefused = !!e.permanent && isCloudSession();
      const hasTagWorkflow = cloudRefused && existsSync(join(cwd, ".github", "workflows", "tag-on-version.yml"));
      let polled = false;
      let foreign = null;
      if (hasTagWorkflow) {
        const attempts = params.tagPollAttempts ?? 6;
        const delayMs = params.tagPollDelayMs ?? 10_000;
        for (let i = 0; i < attempts && !polled && !foreign; i++) {
          try {
            const found = getRemoteTagRest(channelTag, opts, { commit: true });
            // The name alone proves nothing: another ship may own it (bump "none", a race).
            if (found.exists && tagsThisMerge(found.commit, merge.fullSha, baseBeforeMerge, opts)) polled = true;
            else if (found.exists) foreign = found.commit;
          } catch { /* read blip — next poll */ }
          if (!polled && !foreign && i < attempts - 1 && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      if (polled) {
        result.tagVerified = true;
        result.tagCreatedBy = "ci";
        result.tagWarning = `${channelTag} was created by .github/workflows/tag-on-version.yml (the cloud session cannot push tags).`;
        delete result.tagError;
      } else if (foreign) {
        result.tagWarning =
          `Tag ${channelTag} already exists on remote but points at ${foreign.slice(0, 8)}, not this merge (${String(result.mergeSha).slice(0, 8)}) — ` +
          `it was NOT moved. This ship is untagged; bump the version or tag the merge commit by hand.`;
      } else {
        result.tagHandoff = tagHandoff({
          channelTag, channel: "alpha", version: tag.replace(/^v/, ""),
          sha: result.mergeSha || null, base, permanent: !!e.permanent, error: e.message,
          workflowMissing: cloudRefused && !hasTagWorkflow, workflowWaited: hasTagWorkflow,
        });
      }
    }
    if (tagDefaulted) result.tagDefaulted = true;

    // No GitHub Release at ship time — promotion owns Releases. The notes
    // land in the stable Release when ship_promote fast-tracks/promotes.
    if (releaseNotes) {
      result.releaseDeferred = true;
    }
  } else if (intermediate && tag) {
    result.tag = null;
    result.tagSkipped = "intermediate merge — tag/release deferred to final ship to main";
  } else if (!intermediate) {
    // Final merge to main with NO ring tag — main is now ahead of every ring
    // and ship_promote has nothing to promote. Never silent: the caller's
    // completion card must show the gap instead of an all-green ship.
    result.tag = null;
    result.channel = null;
    result.tagSkipped = true;
    if (tagSkipReason) {
      result.tagSkipReason = tagSkipReason;
      result.tagWarning = `No ring tag created — ${tagSkipReason}.`;
    } else {
      result.tagWarning = tagDefaultSkip
        ? `No ring tag created — ${tagDefaultSkip}; main is ahead of every ring and ship_promote has nothing to promote. Pass tag explicitly.`
        : "No ring tag created (tag: null) — main is ahead of every ring and ship_promote has nothing to promote. Omit tag to default it from the version file.";
    }
  }

  // Ring state for the promotion-gap nudge (do-ship Step 6): one bounded
  // ls-remote here so the skill never runs one itself. Best effort.
  if (!intermediate) {
    try {
      const tags = gitTry(["ls-remote", "--tags", "origin"], { ...opts, timeout: NETWORK_TIMEOUT });
      if (tags) {
        Object.assign(result, channelFields(tags, {
          ageOf: (v) => {
            const t = Number(gitTry(["for-each-ref", "--format=%(creatordate:unix)", `refs/tags/alpha/v${v}`], opts));
            return t > 0 ? t * 1000 : null;
          },
        }));
      }
    } catch { /* the nudge falls back to its own query */ }
  }
}

export async function handler(params) {
  const { body, releaseNotes, commitMessage, mergeStrategy, skipChecks, checksTimeoutSec } = params;
  // Clamp rather than reject: by the time we get here preflight, build and the
  // version bump have already committed, so failing on title length would abort
  // the pipeline with the version raised and no PR to show for it.
  const titleClamp = clampText(params.title, PR_TITLE_MAX);
  const title = titleClamp.value;
  // Schema defaults apply in production; `??` keeps direct callers/tests working.
  const tagVerifyAttempts = params.tagVerifyAttempts ?? 4;
  const tagRetryDelayMs = params.tagRetryDelayMs ?? 1_000;
  const cwd = params.cwd;
  if (!cwd) throw new Error("cwd is required — MCP server runs in the plugin directory, not the target repo");
  const opts = { cwd };

  // Requirement gate: no merge over a gap Claude can still close itself.
  // Without an explicit `validation` the last card of this checkout speaks —
  // a caller that never passes it (backlog runner, a ship typed after the
  // card) must not skip the gate that way.
  const fromCard = params.validation === undefined ? readRepoOpen(cwd) : null;
  const validationSource = params.validation !== undefined ? "param" : fromCard ? "card" : "none";
  const gaps = params.acceptGaps ? [] : shipValidationGaps(params.validation ?? fromCard);
  if (gaps.length) {
    return {
      success: false,
      skipped: false,
      reason: "validation-gaps",
      delivered: "none",
      gaps,
      validationSource,
      error:
        (validationSource === "card" ? "The last completion card in this checkout reports open requirements. " : "") +
        `${gaps.length} requirement(s) are still your own work: ` +
        gaps.map(g => `${g.requirement} (${g.reason})`).join("; ") +
        ". Close them (implement, test, wait for your background result), then call ship_release again — " +
        "after any code change run ship_build first, so the merge stays the built and tested tree. " +
        (validationSource === "card"
          ? "If they are closed already, pass the current `validation` explicitly. "
          : "") +
        "Only the user can waive this (acceptGaps: true).",
    };
  }

  const repoMode = detectRepoMode(cwd)
  // A timed-out probe is NOT file-only: returning the skipped shape here made a
  // loaded machine report `success: true` for a ship that never ran (#411).
  if (repoMode === "unknown") {
    return { success: false, skipped: false, reason: "git-probe-timeout", delivered: "none", error: probeTimeoutError(cwd) }
  }
  if (repoMode === "none") {
    return { success: true, skipped: true, reason: "file-only-mode", delivered: "none" }
  }
  if (repoMode === "git-foreign-root") {
    return {
      success: false,
      skipped: true,
      reason: "foreign-repo-root",
      delivered: "none",
      error:
        `Repository root is not this directory (${cwd} sits inside a parent repo). ` +
        `Refusing to commit or push into a repository this project does not own.`,
    }
  }

  // NOT an early return: a no-remote repo CAN commit, it just cannot push.
  // Returning here used to skip the commit block below while still reporting
  // `success: true, delivered: "local-commit-only"` — so the version bump and
  // CHANGELOG edits made by earlier ship steps were silently abandoned in the
  // working tree while the pipeline claimed the work had landed. The commit
  // now happens; only push/PR/merge are skipped, further down.
  const noRemote = repoMode === "git-no-remote"

  const branch = currentBranch(opts);
  // Against the repo's real default branch, not the literal "main": a
  // master-based repo (common without a remote) is a final ship, not an
  // intermediate one that silently skips its tag.
  const detectedDefault = detectDefaultBranch(opts);
  if (!detectedDefault && !noRemote) return { success: false, error: DEFAULT_UNKNOWN };
  const base = params.base || detectedDefault || "main";
  const intermediate = base !== (detectedDefault || "main");
  // An earlier call of this ship merged this very HEAD. Uncommitted work with a message is a new ship: committed below.
  const pending = commitMessage && !noRemote ? dirtyState(opts) : null;
  const landedBefore = noRemote || pending?.dirty || pending?.error ? null : landedEarlier({ branch, base, opts });
  // Ring-tag resolution (#372). Three caller shapes, three meanings:
  //   omitted  → default to v<version> from the version file — by the time this
  //              runs ship_version_bump has written the new version, so the tag
  //              the skill used to thread through by hand is already on disk;
  //   null     → deliberate opt-out; still reported (tagSkipped) below, because
  //              main moving ahead of every ring with no trace in the result is
  //              exactly how an automated caller shipped v0.84.5 untagged;
  //   "vX.Y.Z" → as given.
  // Intermediate merges never tag, whatever the caller passed.
  // A JSON client can deliver the opt-out as the string "null", "", or
  // whitespace; those all mean null — never a literal alpha/null tag (#694).
  let tag = normalizeTagParam(params.tag);
  let tagDefaulted = false;
  let tagDefaultSkip = null;
  let tagSkipReason = null;
  // I1: bump "none" keeps the version, and its ring tag already marks the
  // previous ship's commit — tagging again would either fail or promote the
  // wrong commit. No tag, and the result says why (the card shows it).
  if (!intermediate && shipBump(params) === "none") {
    const v = readVersion(cwd, params.versionFiles || []);
    // "none" says this ship bumped nothing, not that the branch carries no new
    // version: one set by its own commits (v0.407.0, 2026-11-24) landed untagged.
    // Above the base's version it is a release, so the normal tag rule applies.
    const baseV = v.version ? baseVersionOf(cwd, base, v.file, landedBefore?.baseBefore || undefined) : null;
    if (!(baseV && semverAbove(v.version, baseV))) {
      tagSkipReason = `bump: none — version unchanged${v.version ? ` (v${v.version})` : ""}, so no new ring tag; nothing to promote for this ship`;
      tag = null;
      tagDefaultSkip = tagSkipReason;
    }
  }
  if (!intermediate && tag === undefined) {
    const v = readVersion(cwd, params.versionFiles || []);
    if (v.version) {
      tag = `v${v.version}`;
      tagDefaulted = true;
    } else {
      tag = null;
      tagDefaultSkip = "no version file (plugin.json / package.json / marketplace.json / custom_components manifest / versionFiles) to derive the tag from";
    }
  }
  const result = { branch, base, intermediate, mode: repoMode };
  const ship = { params, result, opts, cwd, base, branch, intermediate, tag, tagDefaulted, tagDefaultSkip, tagSkipReason, releaseNotes, tagVerifyAttempts, tagRetryDelayMs };
  let lock = null;

  try {
    // The ring tag becomes `alpha/<tag>`; the channel grammar (lib/channels.js)
    // only knows `vX.Y.Z`. Anything else ("0.18.0" without the v, a prerelease)
    // would be pushed as a tag no consumer or ship_promote can ever resolve.
    // Refuse before anything is committed, pushed or merged.
    if (!intermediate && tag && !/^v\d+\.\d+\.\d+$/.test(tag)) {
      result.success = false;
      result.error =
        `tag "${tag}" is not of the form vX.Y.Z — the alpha ring tag alpha/${tag} would not be a valid channel tag. ` +
        `Nothing was committed, pushed or merged. Pass tag "v<x.y.z>" (or null to ship untagged).`;
      return result;
    }

    // Unresolved conflict markers — the last gate before this content becomes a
    // commit. ship_preflight runs the same scan, but the ship's own rebase
    // (skill Step 1b) happens AFTER it: a marker introduced while resolving that
    // rebase is only caught here, and only if the check sits before the commit.
    // Blocks rather than warns — the branch is untouched at this point, so the
    // fix is "edit the file and retry", with nothing to unwind.
    const markerScan = scanConflictMarkers(cwd, { base });
    if (!markerScan.clean) {
      result.success = false;
      result.conflictMarkers = markerScan.offenders;
      result.error =
        `${describeMarkers(markerScan.offenders)}. Nothing was committed, pushed or merged. ` +
        `Resolve the marker(s) and retry ship_release.`;
      return result;
    }

    /** Finishes (or refuses to guess about) a merge an earlier call made; false when there is none. */
    const finishLanded = async (landed) => {
      if (!landed) return false;
      if (landed.unknown) {
        result.success = false;
        result.reason = "merge-unconfirmed";
        result.error = `origin/${base} already holds everything of ${branch}, but GitHub did not say which PR brought it in (${landed.unknown}). ` +
          `Nothing was pushed, merged or tagged by this call. Call ship_release again when GitHub answers.`;
        return true;
      }
      result.commit = headShort(opts);
      result.pr = { number: landed.number, url: landed.url, title };
      result.resumedAfterMerge = true;
      await finishMerged({
        ...ship, merge: landed.merge, shippedTree: treeOf("HEAD", opts), worktree: true, // the head on origin is still there
        baseBeforeMerge: landed.baseBefore, headSha: landed.headSha,
      });
      result.success = true;
      return true;
    };
    if (await finishLanded(landedBefore)) return result;

    // Optional: commit version-bumped files
    if (commitMessage && !dirtyState(opts).dirty && !dirtyState(opts).error) {
      // A retry after an automatic rebase (or any retry) finds the release
      // commit already made — `git commit` on a clean tree would throw.
      result.commit = headShort(opts);
      result.commitSkipped = "clean tree";
    } else if (commitMessage) {
      const state = dirtyState(opts);
      if (state.error) {
        throw new Error(`git status failed (${state.error}) — cannot tell which files to commit. Nothing was committed.`);
      }
      if (state.modified.length > 0) {
        // Stage every tracked modification across the repo in one call.
        // The `:/` pathspec anchors at the repo root, so this works whether
        // cwd is the repo root or a plugin subdirectory (dirtyState returns
        // repo-root-relative paths, which `git add` from cwd would otherwise
        // misresolve). gitArgs (no shell, THROWS on failure): a failed stage
        // must abort the ship — the previous git() swallowed the error as null
        // and committed anyway, dropping the modification silently. (F1)
        gitArgs(["add", "-u", ":/"], opts);
      }
      if (state.untracked.length > 0) {
        // Stage NEW files too, not just CHANGELOG. `git status --porcelain`
        // already excludes gitignored paths, so everything listed here is
        // intentional repo content. The previous behaviour silently skipped
        // every untracked file except CHANGELOG (recorded in `skippedFiles`),
        // which dropped new source files from the ship — a feature that added
        // files (e.g. a new hook + its lib module) landed half-merged on main,
        // leaving callers referencing modules that never got committed.
        //
        // Each path is staged via gitArgs (array form, no shell): a path with a
        // space or a cmd.exe metachar cannot word-split, and a failed `git add`
        // THROWS (aborting the ship) instead of being swallowed as null while
        // includedUntracked falsely reported it staged. Record only the files
        // actually staged — a throw aborts before includedUntracked is set. (F1)
        // Plugin runtime state (`.claude/.ship-cli-last.json`, written by the
        // offline CLI during this very ship) is never repo content — even when
        // the repo's .gitignore lacks the managed block. v0.281.1 committed it.
        const { isRuntimeState } = createRequire(import.meta.url)("../../../hooks/lib/runtime-ignores.js");
        const stagedUntracked = [];
        const skippedRuntime = [...(state.runtime || [])];
        for (const file of state.untracked) {
          if (isRuntimeState(file)) { skippedRuntime.push(file); continue; }
          // `:/${file}` resolves against repo root regardless of cwd.
          gitArgs(["add", "--", `:/${file}`], opts);
          stagedUntracked.push(file);
        }
        result.includedUntracked = stagedUntracked;
        if (skippedRuntime.length) result.skippedRuntimeState = skippedRuntime;
      }
      execFileSync("git", ["commit", "-m", commitMessage], { windowsHide: true,
        cwd,
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["pipe", "pipe", "pipe"],
      });
      result.commit = headShort(opts);
    } else {
      const state = dirtyState(opts);
      if (state.error) {
        throw new Error(`git status failed (${state.error}) — cannot prove the working tree is clean. Nothing was committed.`);
      }
      if (state.dirty) {
        throw new Error(
          `Uncommitted changes detected but no commitMessage provided. ` +
          `${state.modified.length} modified, ${state.untracked.length} untracked file(s) would be lost. ` +
          `Pass commitMessage to include them, or commit/stash before shipping.`
        );
      }
      result.commit = headShort(opts);
    }

    // No remote → land the commit locally: merge the branch into its local
    // base (main, or the parent of a sub-branch) and tag it, just as the PR
    // flow would on GitHub. Only push and PR are skipped. A base that moved
    // ahead asks for a rebase and writes nothing — the same gate as below.
    if (noRemote) {
      result.pushed = false;
      result.reason = "no-remote";
      try {
        const landed = localMerge({
          branch, base, strategy: mergeStrategy, cwd,
          message: `${title}\n\n${body}`.trim(),
        });
        result.success = true;
        result.merged = base;
        result.mergeSha = landed.mergeSha.slice(0, 8);
        result.mergeStrategy = landed.noop ? "none" : landed.strategy;
        result.localMerge = {
          via: landed.via,
          ...(landed.path && { path: landed.path }),
          ...(landed.noop && { noop: true }),
          ...(landed.branchSynced && { branchSynced: true }),
          ...(landed.branchSyncWarning && { branchSyncWarning: landed.branchSyncWarning }),
        };
        result.delivered = "local-merge";
        result.warnings = [
          branch === base
            ? `No origin remote — committed locally on '${base}'. Push and PR were skipped.`
            : `No origin remote — '${branch}' merged locally into '${base}'. Push and PR were skipped.`,
        ];
      } catch (e) {
        if (!(e instanceof LocalMergeError)) throw e;
        result.success = false;
        result.merged = null;
        result.delivered = result.commit ? "local-commit-only" : "nothing-to-commit";
        if (e.code === "rebase-required") result.rebaseRequired = true;
        result.error = `Committed on '${branch}', but not merged into '${base}': ${e.message}`;
        return result;
      }
      if (!intermediate && tag) {
        const channelTag = `alpha/${tag}`;
        try {
          const t = localTag({ tag: channelTag, sha: result.mergeSha, version: tag.replace(/^v/, ""), cwd });
          result.tag = channelTag;
          result.channel = "alpha";
          result.tagLocal = true;
          if (tagDefaulted) result.tagDefaulted = true;
          if (t.warning) result.tagWarning = t.warning;
        } catch (e) {
          result.tagError = `Local tag ${channelTag} failed: ${e.message.slice(0, 200)}`;
        }
      } else if (!intermediate) {
        result.tagSkipped = true;
        result.tagWarning = tagDefaultSkip || "tag: null — shipped without a ring tag";
        if (tagSkipReason) result.tagSkipReason = tagSkipReason;
      }
      return result;
    }

    // Landing lock (per repo, fail-open): ships of this repo queue here so the
    // one that lands first does not invalidate the CI run of the next. Held to
    // the end of this call (finally). The lock's own heartbeat (every
    // LANDING_LOCK_HEARTBEAT_MS) keeps it alive, and the explicit refreshes
    // around the blocking git/gh calls and the CI wait cover the stretches the
    // timer cannot fire in. A ship call that dies while the session's MCP
    // server lives on (its pid stays alive) frees the lock after
    // LANDING_LOCK_TTL_MS instead of the whole CI timeout.
    const checksMs = (checksTimeoutSec ?? DEFAULT_CHECKS_TIMEOUT_SEC) * 1000;
    lock = await acquireLandingLock(cwd, {
      branch, worktree: cwd, enabled: params.landingLock !== false,
      waitMs: (params.landingLockWaitSec ?? 600) * 1000,
      ttlMs: LANDING_LOCK_TTL_MS, heartbeatMs: LANDING_LOCK_HEARTBEAT_MS,
      maxHoldMs: Math.max(25 * 60_000, checksMs + 20 * 60_000), // check wait + suite registration + push/merge
    });
    result.landingLock = { waitedMs: lock.waitedMs, outcome: lock.outcome, ...(lock.reason && { reason: lock.reason }) };

    // Safety gate: verify branch is rebased onto latest base (prevents silent overwrites)
    gitArgs(["fetch", "origin", base], { cwd, timeout: NETWORK_TIMEOUT });
    // An earlier call of this ship merged, but died or lost GitHub's answer before it could say so. Without
    // this look the base (which holds that merge) is merged back in, bumped again and shipped a second time.
    if (await finishLanded(landedEarlier({ branch, base, opts }))) return result;
    if (!isRebasedOnto(`origin/${base}`, opts)) {
      // Check overlap to give actionable context
      const overlap = fileOverlap(`origin/${base}`, opts);
      if (autoRebase(result, base, overlap, cwd)) return result;
      result.success = false;
      result.rebaseRequired = true;
      result.overlapFiles = overlap.overlap;
      result.error =
        `Branch is not rebased onto origin/${base} (${base} has commits HEAD doesn't include). ` +
        `Run: git merge origin/${base} (resolve hunk by hunk, keep both intents) — then retry ship_release. ` +
        (overlap.overlap.length > 0
          ? `${overlap.overlap.length} overlapping file(s): ${overlap.overlap.slice(0, 10).join(", ")}`
          : "No file overlap detected — the merge should be clean.");
      return result;
    }
    result.rebased = true;

    // The base holds exactly this content already: somebody merged the PR by hand in the meantime.
    // `git diff --quiet` answers "" only for equal trees; a difference or a failed read is null.
    if (gitTry(["diff", "--quiet", `origin/${base}`, "HEAD"], opts) === "") {
      result.success = false;
      result.reason = "already-landed";
      result.error =
        `origin/${base} already has everything of ${branch}: its PR was merged outside this ship. No second PR was opened, nothing was merged or tagged here. ` +
        `Check the ring tag of that merge, then clean up the branch.`;
      return result;
    }

    // Push. The force-with-lease only ever targets the feature `branch` —
    // NEVER `base` — so it structurally cannot clobber base commits. Use an
    // EXPLICIT lease pinned to the last-known remote sha (not the bare
    // `--force-with-lease`): a bare lease trusts the remote-tracking ref, which
    // an implicit background fetch (the git-sync cron) can silently advance,
    // widening the lease so a concurrent push to the SAME branch would be
    // overwritten unseen. A brand-new branch has no remote-tracking ref → push
    // without a lease (nothing to overwrite). (#207)
    // Array form (no shell): a legal branch name containing cmd.exe metachars
    // (& ( ) | ; ^) or spaces must not break the command. `rev-parse --verify
    // --quiet` exits non-zero when the remote ref is absent (brand-new branch);
    // gitArgs surfaces that as a throw, which here means "no remote-tracking
    // ref yet" → push without a lease. (F2)
    let remoteBranchSha = null;
    // #1202: a narrow-refspec clone (cloud sessions fetch only +refs/heads/main)
    // never tracks origin/<branch>, so the lease would be stale or missing.
    // Fetch the branch ref explicitly first; a branch that is not on origin
    // (new, or deleted after an earlier merge) has no lease to pin.
    trackRemoteBranch(branch, { cwd });
    try {
      remoteBranchSha = gitArgs(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], opts) || null;
    } catch {
      remoteBranchSha = null;
    }
    const foreign = foreignTip(branch, `origin/${base}`, opts);
    if (foreign) {
      result.success = false;
      result.reason = "branch-moved";
      result.error =
        `origin/${branch} holds commits this checkout never had (${foreign.slice(0, 8)}): another session or a person works on the same branch. ` +
        `Nothing was pushed or merged. Take them in (git merge origin/${branch}), test, and ship again.`;
      return result;
    }
    const leaseArg = remoteBranchSha
      ? `--force-with-lease=${branch}:${remoteBranchSha}`
      : `--force-with-lease`;
    // #949: workflows paused during a skip-checks period come back BEFORE the PR
    // push when the period ended, the block cleared or the decision is revoked
    // now, so this ship's CI runs normally and gates the merge. A failed enable
    // keeps the record as pending-enable (retried by the next ship / sweep).
    reenableRecordedWorkflows(cwd, result, { revoking: params.quotaDecision === "revoke" });
    // A private repo whose test jobs were green here on exactly this state: GitHub leaves them out. It reads the
    // PR body the moment the push arrives, so an open PR gets the mark before it, a new one with its creation.
    const proof = localProof(cwd);
    const prBody = proof ? withMark(body, proof.prLine) : body;
    if (proof) {
      result.localCi = { jobs: proof.jobs, sha: proof.sha };
      const open = findExistingPR({ base, head: branch }, opts);
      try { if (open) editPRBody(open.number, (b) => withMark(b, proof.prLine), opts); } catch (e) {
        result.localCi.warning = "the PR could not be marked, so GitHub runs the jobs too";
        (result.warnings ||= []).push(`${result.localCi.warning}: ${String(e.message || e).split("\n")[0].slice(0, 200)}`);
      }
    }
    lock.refresh(); // fetch + rebase above blocked the heartbeat timer
    gitArgs(["push", "-u", "origin", branch, leaseArg], { cwd, timeout: 60_000 });
    lock.refresh();
    result.pushed = true;

    // Check for existing open PR before creating a new one
    const existingPR = findExistingPR({ base, head: branch }, opts);
    let pr;
    if (existingPR) {
      if (existingPR.mergeable === "CONFLICTING") {
        result.success = false;
        result.error = `Existing PR #${existingPR.number} is in CONFLICTING state — branch needs updating. Close the PR or rebase and force-push.`;
        return result;
      }
      pr = existingPR;
      result.prReused = true;
    } else {
      pr = createPR({ title, body: prBody, base, head: branch }, opts);
      if (pr.existing) result.prReused = true;
    }
    // A draft PR opened early by ship_preflight (earlyPush) goes ready now, with
    // the final title/body, before the CI wait.
    if (pr.isDraft) {
      const ready = markPRReady(pr.number, { title, body: prBody }, opts);
      result.draftPrReady = ready.ok;
      if (!ready.ok) (result.warnings ||= []).push(`gh pr ready #${pr.number} failed: ${ready.error}`);
      else if (ready.editError) (result.warnings ||= []).push(`PR #${pr.number} title/body not refreshed: ${ready.editError}`);
    }
    result.pr = { number: pr.number, url: pr.url, title };
    if (titleClamp.clamped) {
      result.titleClamped = { original: titleClamp.original, applied: title, max: PR_TITLE_MAX };
    }
    result.mergeStrategy = mergeStrategy;

    // Pre-Merge Checks Gate — wait for CI on the PR before merging.
    // Bypass via skipChecks param or DEVOPS_SHIP_SKIP_CHECKS=1 env.
    const checksBypassed = skipChecks || process.env.DEVOPS_SHIP_SKIP_CHECKS === "1";
    if (checksBypassed && params.quotaDecision) {
      result.quotaDecisionIgnored = "checks are bypassed for this ship — the CI-quota decision was not applied";
    }
    // Set when CI cannot vouch for the tree because of an account limit (M6).
    let quotaBypass = false;
    let ciChecks = [];
    const checksStartedAt = Date.now();
    if (!checksBypassed) {
      // #752: shared CI-quota memory. A record means some session already saw
      // the Actions minutes run out — probe briefly instead of waiting 10+ min.
      // The store is a hint: a failed read or write never fails the ship.
      const quotaStore = (fn, fallback = null) => {
        try { return fn(); } catch (e) {
          (result.warnings ||= []).push(`CI-quota store: ${e.message}`);
          return fallback;
        }
      };
      const quotaKey = accountQuotaKey(cwd);
      let quota = quotaStore(() => readRecord(quotaKey));
      if (params.quotaDecision === "revoke") {
        if (quotaStore(() => revokeDecision(quotaKey), false)) result.quotaDecisionRevoked = true;
        quota = quotaStore(() => readRecord(quotaKey));
      } else if (params.quotaDecision && DECISIONS.includes(params.quotaDecision)) {
        if (quotaStore(() => setDecision(quotaKey, params.quotaDecision))) quota = quotaStore(() => readRecord(quotaKey));
        else result.quotaDecisionIgnored = "no CI-quota block is recorded for this account — nothing to decide";
      }
      lock.refresh();
      // The wait polls; every round refreshes the landing lock, so a long CI run no longer
      // lets the lock's heartbeat lapse and a waiting ship take it over mid-run.
      const onTick = () => { lock.refresh(); beatShipTurns(); };
      let checkResult = watchPRChecks(pr.number, opts, quota
        ? { timeoutSec: Math.min(checksTimeoutSec, 60), noChecksGraceMs: 0, onTick }
        : { timeoutSec: checksTimeoutSec, onTick });
      if (quota && (checkResult.status === "timeout" || checkResult.status === "no-checks")) {
        // No verdict in the short probe: checks are running or queued after all
        // (a minutes block fails its jobs within seconds), or not registered yet
        // right after the push (the short probe has no #508 grace). Fall back to
        // the full wait — a quota record never merges past an unseen check.
        lock.refresh();
        checkResult = watchPRChecks(pr.number, opts, { timeoutSec: checksTimeoutSec, onTick });
      }
      lock.refresh();
      // The build left the full suite to CI: a verdict from the OTHER checks alone
      // is not one. Right after a draft goes ready (or a push) the `suite` check may
      // not be registered yet, so the list can read all-green without it. Wait for it
      // to appear (then watch it) instead of falling through to a local full run.
      if (hasCiSuite(cwd) && (shipFullSuiteVia(params) === "ci" || !shipFullSuiteVia(params))) {
        // 10 min: a release-only run sat 4 min in GitHub's queue before its gate job
        // started, `suite` appeared after a 3 min grace and the ship had already
        // fallen through to a local full run that took 30+ min on a busy machine.
        const graceMs = envMs("DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS", 600_000);
        const stepMs = Math.max(1, envMs("DEVOPS_SHIP_SUITE_REGISTER_INTERVAL_MS", 10_000));
        // The registration wait has its own budget (the grace above, counted from the moment
        // the other checks were through) and is not taken from the check wait: 12 of 60 ships
        // hit the shared 600 s limit while their suite sat in GitHub's queue, was green a
        // moment later and had to be shipped again. Check wait in total: checksTimeoutSec.
        const registerFrom = Date.now();
        const deadline = registerFrom + graceMs;
        const watchedMs = registerFrom - checksStartedAt;
        const suiteMissing = (r) => (r.status === "passed" || r.status === "no-checks") &&
          !(r.checks || []).some((c) => c && c.name === CI_SUITE_CHECK);
        // Past the grace a suite run GitHub still holds is waited for as long as any check: the release push
        // queued behind the running suite of the push before it for 11 min, the grace ended 23 s too early
        // and a local full run started beside the user's game (2026-12-29).
        const headSha = gitTry(["rev-parse", "HEAD"], opts)?.trim();
        const lastCall = Math.max(deadline, checksStartedAt + checksTimeoutSec * 1000);
        const suiteQueued = () => workflowRunActive(CI_SUITE_WORKFLOW, headSha, opts);
        let registerMs = 0;
        while (suiteMissing(checkResult) && (Date.now() < deadline || (Date.now() < lastCall && suiteQueued()))) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(stepMs, Math.max(1, lastCall - Date.now())));
          lock.refresh();
          registerMs = Date.now() - registerFrom;
          const left = Math.max(30, Math.ceil((checksTimeoutSec * 1000 - watchedMs) / 1000));
          checkResult = watchPRChecks(pr.number, opts, { timeoutSec: left, noChecksGraceMs: 0, onTick });
        }
        if (registerMs > 0) result.suiteRegistrationWaitMs = Date.now() - checksStartedAt;
        // Still queued at the very end: a timeout like any other check, never a reason to test locally.
        if (suiteMissing(checkResult) && suiteQueued()) {
          checkResult = {
            status: "timeout", checks: checkResult.checks || [], failed: [], pending: [{ name: CI_SUITE_CHECK }],
            error: `The "${CI_SUITE_CHECK}" run still waits in GitHub's queue after ${Math.round((Date.now() - checksStartedAt) / 1000)} s`,
          };
        }
      }
      // A red check caused by a GitHub account limit (Actions minutes,
      // artifact storage quota) says nothing about the code. ci-account-limits
      // (#768) is the single detector; #752 only persists what it reports.
      const limits = checkResult.status === "failed"
        ? classifyFailedChecks(checkResult.failed, opts)
        : { limited: false };
      // Every red check must be a minutes block: a mixed verdict (an artifact-
      // quota job that did run) never feeds a stored skip-checks.
      const minutesBlock = limits.limited && limits.kinds.length > 0 && limits.kinds.every((k) => k === MINUTES_KIND);
      let quotaNote = null;
      let askQuotaDecision = false;
      if (minutesBlock) {
        quota = quotaStore(() => recordBlock(quotaKey));
        // This call's explicit answer counts even when the store could not keep it.
        const decision = quota?.decision?.value ||
          (DECISIONS.includes(params.quotaDecision) ? params.quotaDecision : null);
        const blockMsg = `GitHub Actions minutes exhausted (account limit on ${limits.checks.map((c) => c.name).join(", ")})` +
          (quota ? ` — recorded for ${quota.key}, resets ${quota.resetAt}` : "");
        quotaNote = { quota: describeRecord(quota), reason: blockMsg };
        if (decision === "skip-checks") {
          // Only an all-limit verdict reaches this branch — a real red check
          // has a non-limit annotation and never sets `limited`.
          quotaNote.status = "skipped";
          quotaNote.storedDecisionApplied = true;
          quotaNote.reason = `Stored decision applied (skip checks): merging without CI — ${blockMsg}`;
          checkResult = { status: "passed", checks: [] };
          result.checksSkippedByQuota = true;
          quotaBypass = true;
        } else if (decision === "wait") {
          result.checks = { status: "quota-blocked", passed: 0, failed: checkResult.failed?.length || 0, pending: 0, ...quotaNote };
          result.success = false;
          result.checksBlocked = true;
          result.quotaBlocked = true;
          result.ciAccountLimited = { kinds: limits.kinds, checks: limits.checks };
          result.failedChecks = (checkResult.failed || []).map((c) => ({ name: c.name || c.workflow, link: c.link }));
          result.error = `CI quota exhausted — the stored decision is to wait for the reset (${quota?.resetAt || "unknown"}). PR #${pr.number} not merged; pass quotaDecision:"revoke" to choose again.`;
          return result;
        }
        // No stored decision: interactive ships ask first (A2); autonomous ones
        // take the #768 path below (account-limited, local gate → skipChecks).
        if (!decision && isInteractiveShip(params)) askQuotaDecision = true;
      } else if (quota && (checkResult.status === "passed" || checkResult.status === "failed")) {
        // A check ran for real again (not a minutes block) — the block is over.
        // This PR's checks ran over main incl. every ship merged without CI —
        // that is the catch-up; nothing is left to re-run by hand.
        // A public repo's checks need no minutes and prove nothing for the account (#1446).
        if (quotaStore(() => mayEndBlock(cwd, quotaKey) && clearRecord(quotaKey), false)) {
          quotaNote = { quotaCleared: true };
          reenableRecordedWorkflows(cwd, result, {}); // best effort; the next ship's sweep retries
        }
      }
      result.checks = {
        status: quotaNote?.status || checkResult.status,
        passed: checkResult.checks?.filter((c) => c.bucket === "pass").length || 0,
        failed: checkResult.failed?.length || 0,
        pending: checkResult.pending?.length || 0,
        ...quotaNote,
        waitedMs: Date.now() - checksStartedAt,
      };
      ciChecks = checkResult.checks || [];
      if (result.localCi) result.localCi.leftOut = ciChecks.filter((c) => c.bucket === "skipping").length;
      // #508: watchPRChecks only reaches "no-checks" after riding out its grace
      // window when the initial probe found nothing — `noChecksReason` says so
      // instead of a silent verdict on a head that simply hasn't reported yet.
      if (checkResult.noChecksReason) result.checks.noChecksReason = checkResult.noChecksReason;
      if (checkResult.status === "failed" || checkResult.status === "timeout" || checkResult.status === "probe-error") {
        result.success = false;
        result.checksBlocked = true;
        result.failedChecks = (checkResult.failed || []).map((c) => ({
          name: c.name || c.workflow,
          link: c.link,
        }));
        if (limits.limited) {
          result.checks.status = "account-limited";
          result.ciAccountLimited = { kinds: limits.kinds, checks: limits.checks };
          if (askQuotaDecision) {
            result.checks.status = "quota-decision-needed";
            result.ciQuotaDecisionNeeded = {
              account: quota?.key || quotaKey,
              resetAt: quota?.resetAt || null,
              options: [...DECISIONS],
              validUntil: quota?.resetAt || null,
              question: "GitHub Actions minutes are exhausted for this GitHub account. Merge without CI checks until the reset (after a green local gate each time), or wait for the reset? The answer holds for every repo of the account until the reset; the first ship after it runs CI over everything merged meanwhile.",
            };
            result.error =
              `CI could not give a verdict — GitHub Actions minutes exhausted on ` +
              `${limits.checks.map((c) => c.name).join(", ")}. PR #${pr.number} not merged. ` +
              `Ask the user (skip-checks | wait), then call ship_release again with quotaDecision set to the answer — ` +
              `do NOT retry with skipChecks:true on your own. The answer is stored for the account until the reset (${quota?.resetAt || "1st of next month"}).`;
            return result;
          }
          result.error =
            `CI could not give a verdict — GitHub account limit (${limits.kinds.join(", ")}) on ` +
            `${limits.checks.map((c) => c.name).join(", ")}. PR #${pr.number} not merged. ` +
            `Run the full local gate (ship_build with tests), then retry with skipChecks:true.` +
            (minutesBlock ? ` The block is recorded machine-wide; the user's answer (quotaDecision) is shared across sessions.` : "");
          return result;
        }
        result.error =
          `${checkResult.error}. PR #${pr.number} not merged. ` +
          `Fix the failing checks and retry, or pass skipChecks:true for hot-fix override.`;
        return result;
      }
      // status === "passed" or "no-checks" → continue
    } else {
      result.checks = { status: "skipped", reason: skipChecks ? "skipChecks param" : "DEVOPS_SHIP_SKIP_CHECKS env" };
      try { quotaBypass = !!readRecord(accountQuotaKey(cwd)); } catch { /* store unreadable: not a quota bypass */ }
    }

    // M6 hard invariant: never merge a tree no full suite vouched for. With the
    // CI suite workflow present, an account limit means CI cannot run it - then
    // only a green FULL local run on exactly this tree lets the merge through.
    // Second leg: ship_build deferred the full suite to CI (fullSuiteVia "ci") — then
    // the PR's `suite` check must have run AND passed. Absent, skipped, neutral or a
    // quota bypass (checks replaced) → the same local-green fallback, else no merge.
    // Unknown (manual pipeline, no checkpoint) counts as "ci" wherever ship_build
    // could have run only the related tests — a repo with the CI suite: the merge
    // then needs the passing `suite` check or a green full local run, never neither.
    const via = shipFullSuiteVia(params);
    const suiteViaCi = via === "ci" || (!via && hasCiSuite(cwd));
    const suiteOk = suiteViaCi && !quotaBypass && ciSuitePassed(ciChecks);
    if (suiteOk) result.fullSuiteCi = { check: CI_SUITE_CHECK, passed: true };
    if ((quotaBypass && hasCiSuite(cwd)) || (suiteViaCi && !suiteOk)) {
      const green = await localFullGreen(cwd);
      if (!green) {
        const why = quotaBypass
          ? `CI cannot run the "suite" check (GitHub account limit)`
          : `ship_build left the full suite to CI, but the PR's "suite" check did not run and pass (${checksBypassed ? "checks skipped" : "absent, skipped or neutral"})`;
        result.success = false;
        result.reason = "full-suite-required";
        result.fullSuiteRequired = true;
        result.delivered = "none";
        result.error =
          `${why} and no green FULL local suite exists for this tree. ` +
          `PR #${pr.number} left OPEN, NOT merged. Run ship_build with testScope:"full" on the current HEAD, then call ship_release again.`;
        return result;
      }
      result.fullSuiteLocal = { treeHash: green.treeHash, at: green.at };
    }

    // Re-assert up-to-date against base IMMEDIATELY before merging — close the
    // time-of-check/time-of-use window. The rebase gate above can be minutes
    // stale: the pre-merge CI checks gate blocks for up to checksTimeoutSec
    // (default 600s), and a parallel ship / worktree can land on `base` during
    // that wait. Because mergePR uses `gh pr merge --admin` (needed for the bot
    // to self-merge past required-review protection), GitHub's own "require
    // branches to be up to date before merging" rule is BYPASSED — so without
    // this re-check, a stale branch would be force-merged over an advanced base
    // with --admin, the exact silent-overwrite vector #207 describes. Re-checking
    // here restores that guarantee at merge time. The skill's Step 1 loop rebases
    // and retries on rebaseRequired. (#207)
    gitArgs(["fetch", "origin", base], { cwd, timeout: NETWORK_TIMEOUT });
    if (!isRebasedOnto(`origin/${base}`, opts)) {
      const overlap = fileOverlap(`origin/${base}`, opts);
      if (autoRebase(result, base, overlap, cwd)) {
        result.baseAdvancedDuringChecks = true;
        result.error = `PR #${pr.number} left OPEN, NOT merged. ` + result.error;
        return result;
      }
      result.success = false;
      result.rebaseRequired = true;
      result.baseAdvancedDuringChecks = true;
      result.overlapFiles = overlap.overlap;
      result.error =
        `origin/${base} advanced while the ship was in progress (likely a parallel ship) — ` +
        `branch is no longer up to date. PR #${pr.number} left OPEN, NOT merged. ` +
        `Merge origin/${base} in and retry ship_release. ` +
        (overlap.overlap.length > 0
          ? `${overlap.overlap.length} overlapping file(s): ${overlap.overlap.slice(0, 10).join(", ")}`
          : "No file overlap detected — the merge should be clean.");
      return result;
    }

    // Content gate right before the merge: ancestry (above) proves HEAD contains
    // origin/<base>'s commits, not their content — a merge resolved to the own
    // side passes it and silently drops an earlier shipper's changes. Every
    // change on <base> since the knowledge anchor must still be in HEAD's tree,
    // unless restored/decided (params.mergeDecisions) or settled in the ledger.
    // Fails open (warning) when the check cannot run.
    const gate = survivalGate({ cwd, base, branch, resolved: params.mergeDecisions || [] });
    result.survival = { survivedCount: gate.survivedCount, resolvedCount: gate.resolvedCount, open: gate.open.length, ...(gate.skipped ? { skipped: gate.skipped } : {}) };
    if (!gate.ok) {
      result.success = false;
      result.mergeDecisionsRequired = gateDetail(gate, "pre-merge");
      result.prLeftOpen = { number: pr.number, url: pr.url || null };
      result.error =
        `PR #${pr.number} left OPEN, NOT merged: ${gate.open.length} change(s) from origin/${base} since the knowledge anchor are missing in this branch ` +
        `(${[...new Set(gate.open.map((h) => h.file))].slice(0, 5).join(", ")}). Restore or decide each (mergeDecisionsRequired.lost), then call ship_release again with mergeDecisions.`;
      return result;
    }

    // Snapshot the validated tree BEFORE the merge. Because we just re-asserted
    // HEAD ⊇ origin/base, merging HEAD into base is fast-forward-equivalent for
    // every strategy (squash/merge/rebase all yield base == HEAD's tree). The
    // post-merge guard below compares against this to prove the merge captured
    // exactly the tree that was rebased + built + tested. (#207)
    const shippedTree = treeOf("HEAD", opts);

    // Merge PR (delete branch; skip --delete-branch in worktrees where gh
    // tries to switch to base locally — the remote head is deleted right
    // after the merge below instead, #442; the local branch stays with the
    // worktree: the Desktop app owns that lifecycle, ship_hygiene / auto-cleanup the rest)
    const worktree = isWorktree(opts);
    // A cloud container shares neither landing lock nor ship turn with other machines: a ship
    // elsewhere can have taken this version since the bump. A tag on a commit this branch does
    // not contain is such a ship; re-using the own last version (bump "none") is not.
    // Anywhere: a ship that bumped and still has the base's version adds work to one that may be released.
    const bumpKept = !intermediate && tag && ["patch", "minor", "major"].includes(shipBump(params))
      && `v${baseVersionOf(cwd, base, readVersion(cwd, params.versionFiles || []).file)}` === tag;
    if ((isCloudSession() || bumpKept) && !intermediate && tag) {
      const listed = await retryUntil(
        () => gitTry(["ls-remote", "--tags", "origin", `alpha/${tag}`, `alpha/${tag}^{}`], { ...opts, timeout: NETWORK_TIMEOUT }),
        { attempts: tagVerifyAttempts, delayMs: tagRetryDelayMs },
      );
      let taken = listed.ok ? parseLsRemoteTagOutput(listed.value, `alpha/${tag}`) : null;
      if (!listed.ok) {
        // Unread is not free. GitHub's API is a second way to look; only when both fail the ship waits.
        let unread = null;
        try {
          const found = getRemoteTagRest(`alpha/${tag}`, opts, { commit: true });
          taken = found.exists ? found.commit : null;
          if (found.exists && !taken) unread = "the commit of the tag could not be read";
        } catch (e) {
          unread = String(e.stderr || e.message || e).trim().slice(0, 200);
        }
        if (unread) {
          result.success = false;
          result.reason = "version-unchecked";
          result.error = `Could not check whether alpha/${tag} is taken by another ship (${unread}). PR #${pr.number} left OPEN, NOT merged. Call ship_release again when GitHub answers.`;
          return result;
        }
      }
      if (taken && (bumpKept || !containsCommit(taken, "HEAD", opts))) {
        result.success = false;
        result.reason = "version-taken";
        result.error = `alpha/${tag} already names ${taken.slice(0, 8)}, ${bumpKept ? `a ship that is in ${base} already` : "a ship from another machine"}. PR #${pr.number} left OPEN, NOT merged. ` +
          `Bump past ${tag} (ship_version_bump), commit, push and ship again.`;
        return result;
      }
    }
    const baseBeforeMerge = gitTry(["rev-parse", `origin/${base}`], opts)?.trim() || null;
    const headSha = gitTry(["rev-parse", "HEAD"], opts)?.trim() || null;
    // `headSha`: over REST GitHub refuses the merge when the branch got a commit nobody tested here.
    // The merge puts the same tree on the base branch; the mark spares the repeat there as well.
    let text = null;
    if (proof && proof.sha === headSha) {
      try { text = mergeText(cwd, { title, number: pr.number, base, line: proof.mergeLine, commits: mergeStrategy === "squash" }); } catch { /* GitHub's own text, and its run */ }
    }
    const merge = mergePR(pr.number, base, opts, { skipDeleteBranch: worktree, strategy: mergeStrategy, headBranch: branch, headSha, ...(text ? { text } : {}) });
    await finishMerged({ ...ship, merge, shippedTree, worktree, baseBeforeMerge, headSha });
    result.success = true;
  } catch (e) {
    result.success = false;
    const msg = e.message?.slice(0, 1000) || "Unknown error";
    if (result.merged) {
      // The merge already landed; only a follow-up step failed. Keep merged +
      // mergeSha, name the failed step, and make sure a tag field exists so the
      // caller sees the ring state instead of inferring "nothing happened".
      result.postMergeError = msg;
      result.error = `PR merged into ${result.merged}${result.mergeSha ? ` (${result.mergeSha})` : ""} — a post-merge step failed: ${msg}`;
      if (result.tag === undefined && result.tagSkipped === undefined) {
        result.tagVerified = false;
        result.tagSkipped = true;
        result.tagWarning = "Ring tag not created — a post-merge step failed before tagging. Create alpha/<tag> on the merge commit manually.";
      }
    } else {
      result.error = msg;
      if (["merged-elsewhere", "merge-unconfirmed", "pr-closed"].includes(e.code)) result.reason = e.code;
    }
  } finally {
    try { lock?.release(); } catch { /* lock cleanup never fails the ship */ }
    // A PR that did not merge stays open (incl. a draft opened early by
    // preflight): the caller must say so instead of implying nothing was created.
    if (!result.success && !result.merged && result.pr && !["merged-elsewhere", "merge-unconfirmed", "pr-closed"].includes(result.reason)) {
      result.prLeftOpen = { number: result.pr.number, url: result.pr.url };
    }
  }

  return result;
}
