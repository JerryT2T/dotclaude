/**
 * @tool ship_cleanup
 * @description Post-ship cleanup: delete local branch, prune worktrees and remotes.
 *   NOTE: ExitWorktree must be called by Claude BEFORE this tool if in a worktree.
 */

import { z } from "zod";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { git, gitArgs, gitTry, isWorktree, getWorktreeBranches, detectDefaultBranch, mergeRefusal, NETWORK_TIMEOUT } from "../lib/git.js";
import { DEFAULT_UNKNOWN } from "../lib/default-branch.js";
import { remoteBranchTip, dropTracking, landedIn } from "../lib/remote-branch.js";
import { dirtySessionWorktrees } from "../lib/worktree.js";
import { clearSentinel } from "../lib/sentinel.js";
import { clearLockoutMarker } from "../lib/lockout-marker.js";
import { releaseLandingLockFor } from "../lib/landing-lock.js";
import { leaveShipTurnFor } from "../lib/ship-turn.js";
import { detectRepoMode, refusesGitWrites, probeTimeoutError } from "../lib/repo-mode.js";

const require = createRequire(import.meta.url);
const { guardIgnored } = require("../../../hooks/lib/git-ignored-overlap.js");
const { gitRunner } = require("../../../hooks/lib/git-sync-recover.js");

/**
 * A completed ship moves the session's knowledge anchor to the new base tip:
 * the user now knows everything on origin/<base> (hooks/lib/knowledge-anchor.js).
 * Only a keep-mode exit whose remote branch is gone counts as completed (a
 * ship-blocked exit never pushed, or still has its remote branch). Never blocks
 * cleanup; a failed write only means the older (earlier, safer) anchor stays.
 */
export function recordShipAnchor(cwd, base, branchSync) {
  try {
    const done = branchSync && (branchSync.synced || ["tree-differs", "already-on-base"].includes(branchSync.reason));
    if (!done) return null;
    return require("../../../hooks/lib/knowledge-anchor.js").afterShip(cwd, { base });
  } catch {
    return null;
  }
}

export const schema = z.object({
  branch: z.string().describe("Feature branch to delete"),
  base: z.string().optional().describe("Base branch. Default: the repo's default branch (should already be checked out)"),
  cwd: z.string().describe("Working directory of the target repo (required — must be passed by the caller)"),
  keep: z.boolean().default(false).describe("Keep-mode: skip all branch/worktree deletion. Only clears the ship-in-progress sentinel (so Edit guards reset) and the do-ship lockout marker. Use when follow-up work is expected in this same branch/worktree."),
});

/**
 * Clear the per-ship state every exit must drop: the ship-in-progress sentinel
 * (main-branch guards resume) and do-ship's `.claude/.ship-lockout` marker (the
 * next interactive ship must not inherit an AFK lockout). Returns the entries
 * for `cleaned`; the marker is listed only when one was actually removed.
 */
function clearShipState(cwd) {
  clearSentinel(cwd);
  return clearLockoutMarker(cwd) ? ["sentinel", "lockout-marker"] : ["sentinel"];
}

/**
 * `git status --porcelain` lines of the worktree (leading status column kept),
 * timeout-bounded; null when git fails - the caller then runs its own check.
 */
export function porcelainLines(cwd, flags = []) {
  try {
    const out = execFileSync("git", ["--no-optional-locks", "-c", "core.quotePath=false", "status", "--porcelain", ...flags], {
      windowsHide: true, cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").filter((l) => l.trim() !== "");
  } catch { return null; }
}

/** Merging `head` into `base` changes nothing: all of it is in `base` already. */
function addsNothing(head, base, opts) {
  const merged = gitTry(["merge-tree", "--write-tree", base, head], opts);
  return !!merged && merged.trim().split("\n")[0] === gitTry(["rev-parse", `${base}^{tree}`], opts)?.trim();
}

/**
 * Keep-mode after a merged ship (#942): the squash landed on `origin/<base>`,
 * the remote branch is gone, but the kept local branch still carries the
 * pre-squash commits — they exist on no remote and the app refuses a clean
 * archive. When the branch's tree equals the merged base, point the branch at
 * `origin/<base>` (a guarded ref move like local-merge.js: same tree, so index
 * and working tree already match) and drop the gone upstream.
 *
 * Moves nothing unless all hold: HEAD is `branch`, the tree is clean, the
 * upstream was set and is gone (a ship-blocked exit never pushed or still has
 * its remote branch), and the trees match. Returns { synced, from, to } or
 * { synced: false, reason }.
 */
export function syncKeptBranch(cwd, branch, base) {
  const opts = { cwd };
  if (gitTry(["rev-parse", "--abbrev-ref", "HEAD"], opts) !== branch) return { synced: false, reason: "not-on-branch" };
  const { isRuntimeState } = require("../../../hooks/lib/runtime-ignores.js");
  const dirty = porcelainLines(cwd, ["--untracked-files=all"]);
  if (dirty === null || dirty.some((l) => !(l.startsWith("?? ") && isRuntimeState(l.slice(3))))) return { synced: false, reason: "dirty-tree" };
  // The upstream must be origin/<branch> itself — another upstream says nothing
  // about whether the ship's remote branch is gone.
  if (gitTry(["config", "--get", `branch.${branch}.remote`], opts) !== "origin" ||
      gitTry(["config", "--get", `branch.${branch}.merge`], opts) !== `refs/heads/${branch}`) {
    return { synced: false, reason: "no-upstream" };
  }
  const headSha = gitTry(["rev-parse", "HEAD"], opts);
  // Last pushed tip, read before the prune drops it: local commits on top of it
  // never reached the remote, so the squash cannot contain them.
  const pushedSha = gitTry(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], opts);
  if (pushedSha && pushedSha !== headSha) return { synced: false, reason: "unpushed-commits" };
  gitTry(["fetch", "--prune", "origin"], { cwd, timeout: NETWORK_TIMEOUT });
  // Origin itself, not the tracking ref: a narrow refspec never prunes that one.
  const remote = remoteBranchTip(branch, opts);
  if (!remote.known) return { synced: false, reason: "upstream-unknown" };
  if (remote.sha) return { synced: false, reason: "upstream-present" };
  dropTracking(branch, opts);
  const baseSha = gitTry(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${base}`], opts);
  if (!headSha || !baseSha) return { synced: false, reason: "unresolved-ref" };
  if (headSha === baseSha) return { synced: false, reason: "already-on-base" };
  if (gitTry(["rev-parse", `${headSha}^{tree}`], opts) !== gitTry(["rev-parse", `${baseSha}^{tree}`], opts)) {
    // A cloud thread goes on working on this very branch. Another ship that landed next to this
    // one makes the trees differ; when merging the branch would add nothing, all of it landed.
    if (process.env.CLAUDE_CODE_REMOTE === "true" && addsNothing(headSha, baseSha, opts)) {
      // `reset --keep` protects tracked changes only: a local file git ignores (an .env.local) is
      // overwritten without a word when the base brings one of that name.
      const top = gitTry(["rev-parse", "--show-toplevel"], opts);
      if (!top) return { synced: false, reason: "ignored-check-failed: no top level" };
      const guard = guardIgnored({
        run: gitRunner({ cwd: top, timeoutMs: 60_000 }), top, source: baseSha, dirty: new Set(dirty.map((l) => l.slice(3))),
      });
      if (guard.error) return { synced: false, reason: `ignored-check-failed: ${guard.error}` };
      if (guard.blocked) return { synced: false, reason: "ignored-overwrite", files: guard.blocked };
      try { gitArgs(["reset", "--keep", baseSha], opts); } catch (e) {
        return { synced: false, reason: `reset failed: ${String(e && e.message).split("\n")[0]}` };
      } finally { guard.restore(); }
      gitTry(["branch", "--unset-upstream", branch], opts);
      return { synced: true, from: headSha, to: baseSha };
    }
    return { synced: false, reason: "tree-differs" };
  }
  try {
    gitArgs(["update-ref", `refs/heads/${branch}`, baseSha, headSha], opts);
  } catch (e) {
    return { synced: false, reason: `update-ref failed: ${String(e && e.message).split("\n")[0]}` };
  }
  gitTry(["branch", "--unset-upstream", branch], opts);
  return { synced: true, from: headSha, to: baseSha };
}

/**
 * May `branch` go? Only when everything it holds, here and on origin, is proven to be in the
 * base. A commit pushed after the merge exists nowhere else.
 * @returns {{ ok: boolean, reason?: string, local: string|null, remote: string|null }}
 */
function deletionProof(branch, base, noRemote, opts) {
  const local = gitTry(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], opts) || null;
  const baseRef = noRemote ? `refs/heads/${base}` : `refs/remotes/origin/${base}`;
  let remote = null;
  if (!noRemote) {
    const net = { ...opts, timeout: NETWORK_TIMEOUT };
    gitTry(["fetch", "origin", `+refs/heads/${base}:${baseRef}`], net);
    const tip = remoteBranchTip(branch, opts);
    if (!tip.known) return { ok: false, reason: `origin did not answer, so what its '${branch}' holds is unknown`, local, remote };
    remote = tip.sha;
    if (remote) gitTry(["fetch", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`], net);
  }
  const baseName = noRemote ? base : `origin/${base}`;
  for (const [where, sha] of [["local", local], ["remote", remote]]) {
    if (sha && !landedIn(sha, baseRef, opts)) {
      return { ok: false, reason: `its ${where} tip ${sha.slice(0, 8)} is not proven to be in ${baseName}`, local, remote };
    }
  }
  return { ok: true, local, remote };
}

export async function handler(params) {
  const { branch, cwd, keep } = params;
  if (!cwd) throw new Error("cwd is required — MCP server runs in the plugin directory, not the target repo");
  const opts = { cwd };
  const detectedDefault = detectDefaultBranch(opts);
  const base = params.base || detectedDefault || "main";
  const intermediate = base !== (detectedDefault || "main");
  const cleaned = [];
  const warnings = [];

  // Repo-mode gate. This was the ONLY ship tool without one, while being the
  // most destructive: it runs `git checkout <base>`, `git pull --ff-only
  // origin <base>` and branch deletion.
  //   - "none":             those commands died with a raw git fatal, at the
  //                         last step of a pipeline preflight had declared
  //                         ready in file-only mode.
  //   - "git-foreign-root": far worse — the repo belongs to an ANCESTOR
  //                         directory, so the checkout and pull silently
  //                         operated on a repository the user never targeted.
  const repoMode = detectRepoMode(cwd);
  // Timed-out probe: keep the sentinel and the lockout marker (the ship may
  // still be in flight) and say so — never delete a branch on a guess, never
  // report a cleanup (#411).
  if (repoMode === "unknown") {
    return {
      success: false,
      skipped: false,
      reason: "git-probe-timeout",
      mode: repoMode,
      intermediate,
      branchBeforeCleanup: null,
      cleaned: [],
      warnings: [],
      error: probeTimeoutError(cwd),
    };
  }
  if (refusesGitWrites(repoMode)) {
    const shipState = clearShipState(cwd);
    const reason = repoMode === "none" ? "file-only-mode" : "foreign-repo-root";
    return {
      success: true,
      skipped: true,
      reason,
      mode: repoMode,
      intermediate,
      branchBeforeCleanup: null,
      cleaned: shipState,
      warnings: [
        repoMode === "none"
          ? "No git repository — nothing to clean up (no branch, no worktree, no remote)."
          : `Repository root is not this directory (${cwd} sits inside a parent repo). ` +
            `Refusing to check out, pull or delete branches in a repo this project does not own.`,
      ],
    };
  }

  // A landing lock this branch still holds (release crashed before its finally).
  let landingLockReleased = false;
  try { landingLockReleased = releaseLandingLockFor(cwd, { branch }); } catch { /* never blocks cleanup */ }
  // Its place in the repo's turn order too (parked at a decision point, or a crash leftover):
  // a ship that ended must not hold up the ships behind it.
  try { leaveShipTurnFor(cwd, { branch }); } catch { /* never blocks cleanup */ }
  const lockFields = landingLockReleased ? { landingLockReleased: true } : {};

  // Keep-mode (also every ship-blocked exit): skip all destructive cleanup.
  // Only the per-ship state goes, so Edit/branch guards stop treating this as
  // "ship in progress" and the next ship does not inherit the lockout marker.
  if (keep) {
    const shipState = clearShipState(cwd);
    const keepWarnings = [`Keep-mode: branch '${branch}' and worktree preserved for follow-up work`];
    let branchSync = { synced: false, reason: "intermediate" };
    if (!intermediate) {
      try { branchSync = syncKeptBranch(cwd, branch, base); } catch (e) { branchSync = { synced: false, reason: String(e && e.message) }; }
    }
    if (recordShipAnchor(cwd, base, branchSync)) shipState.push(`anchor-reset:${base}`);
    if (branchSync.synced) {
      shipState.push(`branch-synced:${base}`);
      keepWarnings.push(`Keep-mode: '${branch}' moved to origin/${base} (merged, same tree) — no unpushed commits left`);
    } else if (branchSync.reason === "tree-differs") {
      keepWarnings.push(`Keep-mode: '${branch}' left as is — its tree differs from origin/${base}, so it holds work that did not land`);
    } else if (branchSync.reason === "ignored-overwrite") {
      keepWarnings.push(`Keep-mode: everything of '${branch}' landed, but it was not moved to origin/${base}: that would overwrite local files git ignores (${branchSync.files.slice(0, 5).join(", ")}). Move them away, then git reset --keep origin/${base}`);
    } else if (/^ignored-check-failed/.test(branchSync.reason || "")) {
      keepWarnings.push(`Keep-mode: '${branch}' was not moved to origin/${base}: could not check whether local files git ignores are in the way`);
    }
    return {
      success: true,
      kept: true,
      intermediate,
      branchBeforeCleanup: git("rev-parse --abbrev-ref HEAD", opts) || null,
      cleaned: shipState,
      warnings: keepWarnings,
      branchSync,
      porcelain: porcelainLines(cwd),
      ...lockFields,
    };
  }

  // Guard: refuse to run inside a worktree
  if (isWorktree(opts)) {
    clearShipState(cwd);
    return {
      success: false,
      error: "Still inside a worktree. Harness-created worktree (Claude Desktop): call ship_cleanup with keep: true — the app owns the worktree lifecycle and ship_release already deleted the remote branch. EnterWorktree-created worktree: call ExitWorktree(action: 'remove') first, then retry.",
      cleaned: [],
      warnings: [],
    };
  }

  // Guard: the base and the default branch are never a ship's branch.
  if (!detectedDefault && repoMode === "git") {
    clearShipState(cwd);
    return { success: false, error: `${DEFAULT_UNKNOWN} '${branch}' could be that branch. Nothing was deleted.`, cleaned: [], warnings: [] };
  }
  if (branch === base || branch === (detectedDefault || "main")) {
    clearShipState(cwd);
    return { success: false, error: `'${branch}' is the base or default branch, not a shipped branch. Nothing was deleted.`, cleaned: [], warnings: [] };
  }

  // Guard: refuse to delete a branch attached to an active worktree. This checkout is the main
  // working tree (guard above) and does not count: it moves to the base below.
  const worktreeBranches = getWorktreeBranches(opts, { linkedOnly: true });
  if (!worktreeBranches) {
    clearShipState(cwd);
    return { success: false, error: `The worktree list could not be read, so it is unknown whether '${branch}' is in use. Nothing was deleted.`, cleaned: [], warnings: [] };
  }
  if (worktreeBranches.has(branch)) {
    clearShipState(cwd);
    return {
      success: false,
      error: `Branch '${branch}' is attached to an active worktree. Cannot delete — worktree session would break. Harness-created worktree (Claude Desktop): use keep: true — the app removes worktree + branch. EnterWorktree-created: ExitWorktree(action:'remove') first, then retry.`,
      cleaned: [],
      warnings: [],
    };
  }

  // Record the branch we're on before any checkout, so we can restore it
  const branchBeforeCleanup = git("rev-parse --abbrev-ref HEAD", opts);

  // No remote: ship_release merged into the local base itself, so there is no
  // origin to sync from, compare against or delete a branch on.
  const noRemote = repoMode === "git-no-remote";
  const proof = deletionProof(branch, base, noRemote, opts);

  // Guard: verify we're on base branch
  const current = branchBeforeCleanup;
  if (current !== base) {
    try {
      // Without the flag git replaces a local file it ignores (an .env.local) by the base's file of that name, unsaid.
      gitArgs(["checkout", "--no-overwrite-ignore", base], opts);
      cleaned.push(`checkout:${base}`);
    } catch (e) {
      clearShipState(cwd);
      return {
        success: false,
        error: `Failed to checkout ${base}: ${mergeRefusal(e)}. Branch '${branch}' was kept, nothing was deleted. Move the named file(s) away or commit them, then call ship_cleanup again.`,
        cleaned,
        warnings,
      };
    }
  }

  // Sync local base to origin/base. The PR merged remote-side, so origin/${base}
  // advanced but the local ref does NOT move on its own. This MUST run even when
  // we are already on ${base} — otherwise a ship that ends on main leaves local
  // main stale ("ship succeeded but main not updated locally").
  // See skills/do-ship/deep-knowledge/cleanup.md §2.
  if (!noRemote) {
    try {
      gitArgs(["fetch", "origin", base], { ...opts, timeout: NETWORK_TIMEOUT });
      gitArgs(["merge", "--no-overwrite-ignore", "--ff-only", `origin/${base}`], { ...opts, timeout: NETWORK_TIMEOUT });
      cleaned.push(`sync:${base}`);
    } catch (e) {
      warnings.push(
        `Could not fast-forward local '${base}' to origin/${base}: ${mergeRefusal(e)}. ` +
          `Local '${base}' may be stale — run: git pull --ff-only origin ${base}`
      );
    }
    // Hard post-condition: local base must equal origin/base after a ship.
    const localBase = gitTry(["rev-parse", base], opts);
    const remoteBase = gitTry(["rev-parse", `origin/${base}`], opts);
    if (localBase && remoteBase && localBase !== remoteBase) {
      warnings.push(
        `Local '${base}' (${localBase.slice(0, 7)}) != origin/${base} (${remoteBase.slice(0, 7)}) ` +
          `after ship — main not fully landed locally.`
      );
    }
  }

  if (!proof.ok) {
    warnings.push(`Branch '${branch}' was kept: ${proof.reason}. Ship what is missing or delete the branch by hand.`);
  } else {
    // The merge step should have deleted the remote branch already. The lease pins the checked
    // tip: a push that arrived since then makes the delete fail instead of losing that commit.
    if (proof.remote) {
      try {
        gitArgs(["push", `--force-with-lease=refs/heads/${branch}:${proof.remote}`, "origin", "--delete", branch], { ...opts, timeout: NETWORK_TIMEOUT });
        cleaned.push(`remote-branch:${branch}`);
        dropTracking(branch, opts);
      } catch (e) {
        warnings.push(`Remote branch ${branch} was not deleted: ${String(e.stderr || e.message || e).trim().split("\n")[0]}`);
      }
    } else if (!noRemote) {
      dropTracking(branch, opts);
    }

    if (!proof.local) {
      warnings.push(`Local branch ${branch} not found or already deleted`);
    } else if (gitTry(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], opts) !== proof.local) {
      warnings.push(`Local branch ${branch} moved during the cleanup and was kept`);
    } else {
      try {
        gitArgs(["branch", "-D", branch], opts);
        cleaned.push(`local-branch:${branch}`);
      } catch (e) {
        warnings.push(`Local branch ${branch} was not deleted: ${String(e.stderr || e.message || e).trim().split("\n")[0]}`);
      }
    }
  }

  // Prune
  git("worktree prune", opts);
  cleaned.push("worktree-prune");

  if (!noRemote) {
    git("remote prune origin", opts);
    cleaned.push("remote-prune");
  }

  // For intermediate merges: note that the base (feature branch) stays alive
  if (intermediate) {
    warnings.push(`Intermediate merge: base branch '${base}' preserved for further sub-branch merges or final ship to main`);
  }

  // Final-gate invariant: every file in a session worktree must be
  // tracked→committed→pushed→merged OR gitignored — never in limbo. The hard
  // block lives in preflight; cleanup runs AFTER the merge, so we only warn
  // loudly here (failing cleanup post-merge would strand the user). A dirty
  // sibling session worktree means work was driven from the main repo while
  // the worktree was left untouched — its changes are NOT on main.
  for (const wt of dirtySessionWorktrees(opts)) {
    warnings.push(
      `WARNING: session worktree '${wt.path}' (branch '${wt.branch || "detached"}') ${wt.unreadable ? "could not be read (git status failed), so uncommitted changes are unknown" : `still has ${wt.changes} uncommitted change(s)`} AFTER ship. These changes were NOT included in this ship — inspect the worktree and commit-or-discard before archiving the session.`
    );
  }

  // Restore the original branch if we switched away from one that still exists
  if (branchBeforeCleanup && branchBeforeCleanup !== base && (branchBeforeCleanup !== branch || !proof.ok)) {
    try {
      gitArgs(["checkout", "--no-overwrite-ignore", branchBeforeCleanup], opts);
      cleaned.push(`restored:${branchBeforeCleanup}`);
    } catch {
      warnings.push(`Could not restore original branch '${branchBeforeCleanup}' — staying on '${base}'`);
    }
  }

  cleaned.push(...clearShipState(cwd).filter((c) => c !== "sentinel"));
  return {
    success: true,
    intermediate,
    branchBeforeCleanup,
    cleaned,
    warnings,
    ...(proof.ok ? {} : { branchKept: { branch, reason: proof.reason } }),
    porcelain: porcelainLines(cwd),
    ...lockFields,
  };
}
