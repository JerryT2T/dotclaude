/**
 * @module ship/lib/git
 * @description Thin wrappers around git CLI for deterministic execSync calls.
 */

import { execSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";

// A limit, not a wait: a healthy call returns in milliseconds. With several ships and test
// suites running, a purely local call (status, rev-parse, merge-base) took longer than the
// former 15 s and ended the ship with ETIMEDOUT on a repo that was fine.
const DEFAULT_TIMEOUT = 60_000;
// For every git call that talks to the remote (ls-remote, fetch, pull, push):
// on Windows each of these includes a git-credential-manager roundtrip that
// reproducibly takes ~30s under CPU load (parallel sessions, test runs). A 15 s
// limit turned that into a deterministic ETIMEDOUT — ship_promote refused with
// "cannot reach remote" on a perfectly healthy remote.
export const NETWORK_TIMEOUT = 60_000;

/**
 * Run a git command and return trimmed stdout, or null on failure.
 */
export function git(cmd, opts = {}) {
  const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = opts;
  try {
    return execSync(`git ${cmd}`, { windowsHide: true,
      cwd,
      encoding: "utf8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Run a git command and throw on failure (returns trimmed stdout).
 */
export function gitStrict(cmd, opts = {}) {
  const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = opts;
  return execSync(`git ${cmd}`, { windowsHide: true,
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

/**
 * Run git with an explicit ARGUMENT ARRAY (no shell) and return trimmed stdout,
 * THROWING on failure — the array-form counterpart to gitStrict().
 *
 * git()/gitStrict() build a single string that execSync runs through a shell
 * (cmd.exe on Windows). Any interpolated branch name, ref, or path that
 * contains a shell metacharacter (& ( ) | ; ^ or a space) can then word-split,
 * escape, or truncate the command — a legal git branch such as `feat/fix-(x)`
 * silently mangles the command, and with git() the resulting failure is
 * swallowed as null (fail-open). gitArgs passes each argument verbatim to git,
 * so no metacharacter is ever interpreted and a failed command throws instead
 * of vanishing. Use for any call interpolating a value the caller does not
 * fully control (branch/ref/path). (F1/F2)
 */
export function gitArgs(args, opts = {}) {
  const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = opts;
  return execFileSync("git", args, { windowsHide: true,
    cwd,
    encoding: "utf8",
    timeout,
    stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

/**
 * gitArgs() that returns null on failure instead of throwing — the array-form
 * counterpart to git(). Use wherever a branch/ref/tag name is interpolated
 * and a failure is an expected answer (ref absent, offline). (AUD-C014)
 */
export function gitTry(args, opts = {}) {
  try {
    return gitArgs(args, opts);
  } catch {
    return null;
  }
}

/**
 * Why git refused a merge, on one line: its error line plus the files it lists
 * below it. `--no-overwrite-ignore` makes that list name an ignored local file
 * too, which git otherwise overwrites without a word (fast-forward only).
 */
export function mergeRefusal(e) {
  const lines = String((e && (e.stderr || e.message)) || e).split(/\r?\n/).filter(Boolean);
  const at = Math.max(0, lines.findIndex((l) => /^(error|fatal):/.test(l)));
  const files = [];
  for (let i = at + 1; i < lines.length && /^\t/.test(lines[i]); i++) files.push(lines[i].trim());
  return [lines[at] || "unknown error", files.join(", ")].filter(Boolean).join(" ");
}

/**
 * Get current branch name.
 */
export function currentBranch(opts) {
  return git("rev-parse --abbrev-ref HEAD", opts);
}

/**
 * Check if working tree is dirty. Returns { dirty, untracked, modified, lines }.
 *
 * Uses `--porcelain -z` so the output is NUL-separated with unescaped paths.
 * This avoids two bugs of the plain-porcelain + trim() approach:
 *   1. `.trim()` on the whole output consumed the leading space of the first
 *      line, shifting `slice(3)` off-by-one for dotfile paths (e.g. the first
 *      line " M .claude-plugin/marketplace.json" became
 *      "M .claude-plugin/..." → slice(3) = "claude-plugin/..." with the
 *      leading dot eaten, making `git add` fail with "pathspec did not match").
 *   2. Paths with special characters were quoted/escaped in porcelain v1.
 *
 * Paths are returned relative to the repository root (porcelain semantics),
 * regardless of `opts.cwd`.
 *
 * `--untracked-files=all` overrides a `status.showUntrackedFiles=no` config,
 * which would otherwise hide every new file from the clean-tree check and
 * from release staging (AUD-C013).
 *
 * Untracked runtime state of the plugin (hooks/lib/runtime-ignores.js) is listed as
 * `runtime`, never as dirt: preflight and the checkpoint write such files themselves, and
 * in a repo without the managed ignore block they made the ship refuse its own tree.
 */
export function dirtyState(opts) {
  const { cwd = process.cwd(), timeout = DEFAULT_TIMEOUT } = opts || {};
  let raw;
  try {
    raw = execSync("git status --porcelain -z --untracked-files=all", { windowsHide: true,
      cwd,
      encoding: "utf8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err) {
    // Fail closed: a status that timed out or failed proves nothing is clean —
    // "clean" here let a release commit without the new files it never saw.
    const why = String((err && (err.stderr || err.message)) || "git status failed").trim().split("\n")[0];
    return { dirty: true, untracked: [], modified: [], lines: [], runtime: [], error: why || "git status failed" };
  }

  const tokens = raw.split("\0");
  const lines = [];
  const untracked = [];
  const modified = [];
  const runtime = [];
  const { isRuntimeState } = createRequire(import.meta.url)("../../../hooks/lib/runtime-ignores.js");

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok || tok.length < 3) continue;
    const xy = tok.slice(0, 2);
    const path = tok.slice(3);
    if (xy === "??" && isRuntimeState(path)) { runtime.push(path); continue; }
    lines.push(tok);

    if (xy === "??") untracked.push(path);
    else modified.push(path);

    // Rename/copy entries emit the source path as a separate NUL-terminated
    // token right after — consume it so it does not become a phantom entry.
    if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") i++;
  }

  return {
    dirty: lines.length > 0,
    untracked,
    modified,
    lines,
    runtime,
  };
}

/**
 * Count commits ahead of base branch; null when git could not count (never 0:
 * that reads as "nothing to ship").
 */
export function commitsAhead(base = "main", opts) {
  const count = gitTry(["rev-list", "--count", `${base}..HEAD`], opts);
  return count ? parseInt(count, 10) : null;
}

/**
 * Count commits not yet pushed to upstream.
 * Returns null if no upstream is configured (new branches that were never pushed).
 * Callers treat null as "OK" — the push step in ship_release will set upstream via -u.
 */
export function unpushedCommits(opts) {
  // Guard: check if upstream is set before using @{upstream}
  const upstream = git("rev-parse --abbrev-ref @{upstream}", opts);
  if (upstream === null) {
    return null; // no upstream configured — branch never pushed, ship_release handles this
  }
  const count = git("rev-list --count @{upstream}..HEAD", opts);
  return count !== null ? parseInt(count, 10) : null;
}

/**
 * Get short commit hash of HEAD.
 */
export function headShort(opts) {
  return git("rev-parse --short HEAD", opts);
}

/**
 * Check if inside a git worktree (not the main working tree).
 */
export function isWorktree(opts) {
  const result = git("rev-parse --git-common-dir", opts);
  const gitDir = git("rev-parse --git-dir", opts);
  return result !== null && gitDir !== null && result !== gitDir;
}

/**
 * Get all branches currently attached to active worktrees.
 * Returns a Set of branch names (e.g. "claude/priceless-goldwasser").
 * Includes the main working tree's branch as well, unless `linkedOnly`: git lists the
 * main working tree first, and then an unreadable list is null instead of empty.
 */
export function getWorktreeBranches(opts, { linkedOnly = false } = {}) {
  const output = git("worktree list --porcelain", opts);
  if (!output) return linkedOnly ? null : new Set();
  const branches = new Set();
  const records = output.split(/\n\s*\n/).slice(linkedOnly ? 1 : 0);
  for (const line of records.join("\n").split("\n")) {
    if (line.startsWith("branch refs/heads/")) {
      branches.add(line.slice("branch refs/heads/".length));
    }
  }
  return branches;
}

/**
 * Return the absolute path of the worktree that currently has `branch` checked
 * out, or null if no worktree has it. Used to fast-forward a branch in-place
 * (you cannot update the ref of a checked-out branch from elsewhere).
 */
export function worktreePathForBranch(branch, opts) {
  const output = git("worktree list --porcelain", opts);
  if (!output) return null;
  let currentPath = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      currentPath = line.slice("worktree ".length);
    } else if (line === `branch refs/heads/${branch}`) {
      return currentPath;
    }
  }
  return null;
}

/**
 * Fast-forward the LOCAL `branch` ref to its `origin/branch` counterpart,
 * worktree-safe. After a PR merges remote-side, `origin/branch` advances but the
 * local ref does NOT move on its own — leaving the local branch (and any
 * checkout used for local testing) stale across ships.
 *
 * Strategy depends on whether the branch is checked out:
 *   - checked out in some worktree W → `git -C W merge --ff-only origin/branch`
 *     (git refuses `fetch origin branch:branch` into a checked-out branch).
 *   - not checked out anywhere        → `git fetch origin branch:branch`
 *     (direct ref update; no working tree to touch).
 *
 * Only ever fast-forwards — never force-moves a diverged local branch and never
 * touches a dirty working tree's conflicting files (merge --ff-only aborts
 * rather than overwrite). On a non-ff divergence it returns a warning instead.
 *
 * Returns { updated, method, path?, warning? } where method is one of
 * "merge-ff" | "fetch-refspec" | "already-current" | "none".
 */
export function syncLocalBranch(branch, opts = {}) {
  // Refresh origin/branch first (best-effort; failure surfaces below as "none").
  gitTry(["fetch", "origin", branch], { ...opts, timeout: opts.timeout ?? NETWORK_TIMEOUT });

  const remoteRef = gitTry(["rev-parse", "--verify", `refs/remotes/origin/${branch}`], opts);
  if (!remoteRef) {
    return {
      updated: false,
      method: "none",
      warning: `origin/${branch} not found — cannot sync local '${branch}'.`,
    };
  }

  const localRef = gitTry(["rev-parse", "--verify", `refs/heads/${branch}`], opts);
  if (localRef === remoteRef) {
    return { updated: false, method: "already-current" };
  }

  const wtPath = worktreePathForBranch(branch, opts);
  if (wtPath) {
    try {
      gitArgs(["merge", "--no-overwrite-ignore", "--ff-only", `origin/${branch}`], { ...opts, cwd: wtPath });
      return { updated: true, method: "merge-ff", path: wtPath };
    } catch (e) {
      return {
        updated: false,
        method: "merge-ff",
        path: wtPath,
        warning:
          `Local '${branch}' (checked out at ${wtPath}) is not fast-forwardable to ` +
          `origin/${branch} — diverged or its working tree blocks the merge. ` +
          `Reconcile manually: cd "${wtPath}" && git merge origin/${branch}. ` +
          `(${mergeRefusal(e).slice(0, 300)})`,
      };
    }
  }

  // Not checked out anywhere → update the ref directly (ff-only by git default).
  try {
    gitArgs(["fetch", "origin", `${branch}:${branch}`], { ...opts, timeout: opts.timeout ?? NETWORK_TIMEOUT });
    return { updated: true, method: "fetch-refspec" };
  } catch (e) {
    return {
      updated: false,
      method: "fetch-refspec",
      warning: `Could not fast-forward local '${branch}' to origin/${branch}: ${(e.message || "").slice(0, 200)}`,
    };
  }
}

/** The one question a clone without origin/HEAD asks its remote. */
const DEFAULT_BRANCH_TIMEOUT = 20_000;

/**
 * The default branch as the remote names it, stored as origin/HEAD so that every later
 * reader in this clone (hooks, hygiene, git itself) is right as well. null: no answer.
 */
function askRemoteDefaultBranch(opts) {
  const net = { ...opts, timeout: DEFAULT_BRANCH_TIMEOUT };
  const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD\s*$/m.exec(gitTry(["ls-remote", "--symref", "origin", "HEAD"], net) || "");
  if (!m) return null;
  const name = m[1];
  // set-head refuses a branch without a tracking ref, which a single-branch clone lacks.
  if (!gitTry(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${name}`], opts)) {
    gitTry(["fetch", "--no-tags", "origin", `+refs/heads/${name}:refs/remotes/origin/${name}`], { ...opts, timeout: NETWORK_TIMEOUT });
  }
  gitTry(["remote", "set-head", "origin", name], opts);
  return name;
}

/**
 * Detect the repository's default branch: the branch `origin/HEAD` points to, or, when a clone
 * lacks that ref (cloud sessions, #1485), the one the remote names.
 *
 * null WITH an origin means unknown: say so, never assume "main" — the real default branch would
 * then pass as an intermediate one and ship without a version. null without an origin means a
 * fresh local repo; there the caller falls back to "main".
 */
export function detectDefaultBranch(opts) {
  const ref = git("symbolic-ref --short refs/remotes/origin/HEAD", opts);
  if (!ref) {
    if (gitTry(["remote", "get-url", "origin"], opts)) return askRemoteDefaultBranch(opts);
    // No remote, where many
    // `git init`s still default to master. The local branch that exists is
    // the base a local ship merges into; "main" stays the caller's fallback.
    for (const name of ["main", "master"]) {
      if (gitTry(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], opts)) return name;
    }
    return null;
  }
  // `symbolic-ref --short` returns e.g. "origin/main" — strip the remote prefix.
  return ref.startsWith("origin/") ? ref.slice("origin/".length) : ref;
}

/**
 * Check if a branch exists locally or on origin.
 */
export function branchExists(name, opts) {
  const local = gitTry(["rev-parse", "--verify", `refs/heads/${name}`], opts);
  if (local !== null) return "local";
  const remote = gitTry(["rev-parse", "--verify", `refs/remotes/origin/${name}`], opts);
  if (remote !== null) return "remote";
  return null;
}

/**
 * Detect files modified in both the current branch and the base since their common ancestor.
 * Returns { mergeBase, branchFiles, baseFiles, overlap }.
 */
export function fileOverlap(base, opts) {
  const mergeBase = gitTry(["merge-base", "HEAD", base], opts);
  if (!mergeBase) return { mergeBase: null, branchFiles: [], baseFiles: [], overlap: [] };

  const branchRaw = gitTry(["diff", "--name-only", "-z", mergeBase, "HEAD"], opts) || "";
  const baseRaw = gitTry(["diff", "--name-only", "-z", mergeBase, base], opts) || "";

  const branchFiles = branchRaw.split("\0").filter(Boolean);
  const baseFiles = baseRaw.split("\0").filter(Boolean);
  const baseSet = new Set(baseFiles);
  const overlap = branchFiles.filter((f) => baseSet.has(f));

  return { mergeBase, branchFiles, baseFiles, overlap };
}

/**
 * Check if the current branch contains all commits from the given base ref.
 * Returns true if HEAD is up-to-date with (or ahead of) base.
 */
export function isRebasedOnto(base, opts) {
  const behind = gitTry(["rev-list", "--count", `HEAD..${base}`], opts);
  return behind !== null && parseInt(behind, 10) === 0;
}

/**
 * Return the tree object id of a ref (e.g. "HEAD", "origin/main"), or null.
 *
 * The tree id is content-addressed: two refs with byte-identical working
 * trees share the same tree id even when their commit ids differ — e.g. a
 * squash-merged base and the branch it was built from. ship_release uses this
 * to assert, AFTER the merge, that origin/base captured exactly the tree that
 * was rebased + built + tested — proving no parallel change was dropped or
 * overwritten. See merge-safety.md "How ship_release Prevents Overwrites". (#207)
 */
export function treeOf(ref, opts) {
  // NOT `rev-parse <ref>^{tree}`: git()/execSync runs through cmd.exe on
  // Windows, where `^` is the escape character — the caret was eaten
  // ("HEAD{tree}" → fatal) and treeOf returned null on EVERY Windows call,
  // firing ship_release's post-merge tree guard as a permanent false alarm.
  // `show -s --format=%T` yields the same tree id with shell-safe syntax.
  return gitTry(["show", "-s", "--format=%T", ref], opts);
}

/**
 * Check git config value. Returns the value or null.
 */
export function getConfig(key, opts) {
  return git(`config --get ${key}`, opts);
}

/** Roles an agent sub-branch name ends in (`<parent>-<role>`, agents/*.md). */
const SUB_BRANCH_ROLES = Object.freeze(["ai", "aix", "analyst", "builder", "core", "design", "designer", "frontend", "windows", "feature", "qa", "qax"]);

/**
 * Detect parent branch from sub-branch naming convention.
 * Convention: sub-branches are `<parent>-<role>` (e.g.
 * feat/42-video-filters-core) — a slash-nested `<parent>/<role>` cannot be
 * created while the parent exists (git holds no refs/heads/a next to
 * refs/heads/a/core), so it is only read as a legacy form (a parent that
 * lives on origin only). Only a known role suffix counts: `feat/login-v2` is
 * never a sub-branch of `feat/login`.
 * Returns { parent, source } or null if no parent found.
 */
export function detectParentBranch(branch, opts) {
  if (!branch) return null;
  const dash = branch.lastIndexOf("-");
  if (dash > 0 && SUB_BRANCH_ROLES.includes(branch.slice(dash + 1))) {
    const candidate = branch.slice(0, dash);
    const source = branchExists(candidate, opts);
    if (source) return { parent: candidate, source };
  }
  const lastSlash = branch.lastIndexOf("/");
  if (lastSlash <= 0) return null;

  const candidate = branch.slice(0, lastSlash);
  const source = branchExists(candidate, opts);
  if (source) return { parent: candidate, source };

  // Try one more level up (e.g. feat/42/frontend/sub → feat/42/frontend → feat/42)
  const secondSlash = candidate.lastIndexOf("/");
  if (secondSlash > 0) {
    const grandparent = candidate.slice(0, secondSlash);
    const gpSource = branchExists(grandparent, opts);
    if (gpSource) return { parent: grandparent, source: gpSource };
  }

  return null;
}

/**
 * Concept pages stranded on parked autosave refs (#952): `docs/concepts/*`
 * paths that exist on a `refs/heads/parked/autosave/*` ref but on neither HEAD
 * nor the default branch. Bounded to the newest `maxRefs` refs. Fail-open: any
 * failure yields []. Returns [{ ref, path }] (ref without `refs/heads/`).
 */
export function parkedConceptPaths(defaultBranch, opts = {}, maxRefs = 50) {
  const out = gitTry(["for-each-ref", "--sort=-committerdate", `--count=${maxRefs}`, "--format=%(refname)", "refs/heads/parked/autosave"], opts);
  if (!out) return [];
  const lsTree = (ref) => {
    const r = gitTry(["ls-tree", "-r", "-z", "--name-only", ref, "--", "docs/concepts"], opts);
    return r ? r.split("\0").filter(Boolean) : [];
  };
  const known = new Set(lsTree("HEAD"));
  if (defaultBranch) {
    for (const ref of [`refs/heads/${defaultBranch}`, `refs/remotes/origin/${defaultBranch}`]) {
      for (const f of lsTree(ref)) known.add(f);
    }
  }
  const stranded = [];
  for (const ref of out.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, maxRefs)) {
    for (const path of lsTree(ref)) {
      if (!known.has(path)) stranded.push({ ref: ref.replace(/^refs\/heads\//, ""), path });
    }
  }
  return stranded;
}
