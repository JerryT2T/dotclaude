/**
 * @tool ship_preflight
 * @description Pre-flight safety checks before shipping.
 */

import { z } from "zod";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, statSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gitArgs, gitTry, currentBranch, dirtyState, commitsAhead, unpushedCommits, isWorktree, detectParentBranch, detectDefaultBranch, branchExists, fileOverlap, getConfig, parkedConceptPaths, NETWORK_TIMEOUT } from "../lib/git.js";
import { DEFAULT_UNKNOWN } from "../lib/default-branch.js";
import { privateConceptLinks } from "../lib/concept-links.js";
import { foreignTip, trackRemoteBranch } from "../lib/remote-branch.js";
import { dirtySessionWorktrees } from "../lib/worktree.js";
import { readVersion, verifyVersionFiles } from "../lib/version.js";
import { versionFilesSchema } from "./version-bump.js";
import { writeSentinel } from "../lib/sentinel.js";
import { detectRepoMode, probeTimeoutError } from "../lib/repo-mode.js";
import { detectOutOfBandDeploys, DEFAULT_OUT_OF_BAND_GLOBS, globToRegExp } from "../lib/infra-deploy.js";
import { scanConflictMarkers, describeMarkers } from "../lib/conflict-markers.js";
import { detectComponents } from "../lib/components.js";
import { claudeIgnoreCheck, touchesIgnorePolicy } from "../lib/claude-ignore.js";
import { cloudRulesStep } from "../lib/cloud-rules.js";
import { scanWorkflows } from "../lib/workflow-hygiene.js";
import { quotaKey, repoKey, readRecord, describeRecord } from "../lib/ci-quota.js";
import { pauseWorkflows, sweepOverdue, unrecordedDisabled, pausedLine, notPausedLine, resumedLine, handDisabledLine } from "../lib/ci-workflow-guard.js";
import { createPR, findExistingPR } from "../lib/github.js";
import { createRequire } from "node:module";

// Same reading of `validation` as ship_release, the completion card and stop.flow.guard.
const { classify } = createRequire(import.meta.url)("../../../hooks/lib/validation-gaps.js");
const { leftBehindBranches } = createRequire(import.meta.url)("../../../scripts/lib/stranded-branch.js");

export const schema = z.object({
  base: z.string().optional().describe("Base branch to ship into. Omit to auto-detect: parent branch (from sub-branch naming) or the repository's default branch (origin/HEAD, typically 'main' or 'master')."),
  outOfBandGlobs: z.array(z.string()).nullable().default(null).describe("Override globs for out-of-band deploy detection (#243): paths a code merge does NOT deploy (DB migrations, edge/serverless functions). Omit/null for the defaults (**/migrations/**, supabase/migrations/**, supabase/functions/**). do-ship passes these from the ship-extension reference.md `outOfBandDeploy:` field."),
  earlyPush: z.boolean().default(false).describe("Start CI while the local gates still run: when the repo is ready, needs no rebase and has a remote, push the branch (force-with-lease) and open a DRAFT PR. Result: earlyPr { number, url, existing? } and earlyPush { pushed, error? }. ship_release marks the draft ready and takes over; a ship that ends blocked leaves the draft open (release result prLeftOpen). Never fatal: push rejected, gh missing or an existing PR only yield earlyPush.error / earlyPr.existing."),
  autoPush: z.boolean().default(true).describe("Push the unpushed commits of the ship's own branch instead of failing the all-pushed gate. false = look only: unpushed commits are reported (check all-pushed: deferred) and neither pushed nor counted as an error. ship_run passes false for the check it runs while the ship still waits for its turn, so a waiting ship never starts CI."),
  validation: z.preprocess(
    v => { if (typeof v !== "string") return v; try { return JSON.parse(v); } catch { return v; } },
    z.array(z.object({
      requirement: z.string(),
      status: z.enum(["met", "partial", "unmet"]).optional(),
      evidence: z.string().optional(),
      waitsOn: z.enum(["user", "deploy", "external", "pending"]).optional(),
    })).optional(),
  ).describe("Optional early requirement gate: the same items ship_release checks. Open own gaps are returned as validationGaps (+ a warning) so they are closed BEFORE the build; preflight stays ready. ship_release remains the final authority."),
  cwd: z.string().describe("Working directory of the target repo (required — must be passed by the caller)"),
  versionFiles: versionFilesSchema,
});

/**
 * Push the ship's own branch when it carries unpushed commits. A plain push, never forced:
 * a remote branch that moved rejects it and the gate reports that. Never the base or a
 * default branch. Never throws.
 * @returns {{pushed: boolean, count?: number, error?: string}}
 */
export function pushOwnBranch({ branch, base, defaultBranch = null, cwd, count = null }) {
  if (!branch || branch === "HEAD" || branch === base || branch === defaultBranch || /^(main|master)$/.test(branch)) {
    return { pushed: false, error: `${branch || "detached HEAD"} is not a ship branch` };
  }
  try {
    gitArgs(["push", "-u", "origin", branch], { cwd, timeout: NETWORK_TIMEOUT });
    return { pushed: true, count };
  } catch (e) {
    return { pushed: false, error: String(e.stderr || e.message || e).slice(0, 600).trim() };
  }
}

/**
 * Early draft PR (earlyPush): push the branch and open a draft PR so CI starts
 * while local lint/tests/Codex still run. Never throws.
 */
export function openEarlyDraft({ branch, base, cwd }) {
  const opts = { cwd };
  // #1202: track origin/<branch> explicitly (a narrow-refspec clone never does), so the lease is current.
  trackRemoteBranch(branch, opts);
  const foreign = foreignTip(branch, `origin/${base}`, opts);
  if (foreign) return { earlyPush: { pushed: false, error: `origin/${branch} holds commits of another session (${foreign.slice(0, 8)}): git merge origin/${branch}` }, earlyPr: null };
  try {
    gitArgs(["push", "-u", "origin", branch, "--force-with-lease"], { cwd, timeout: 60_000 });
  } catch (e) {
    return { earlyPush: { pushed: false, error: `push rejected: ${String(e.stderr || e.message || e).slice(0, 600).trim()}` }, earlyPr: null };
  }
  try {
    const existing = findExistingPR({ base, head: branch }, opts);
    if (existing) return { earlyPush: { pushed: true }, earlyPr: { number: existing.number, url: existing.url, existing: true, draft: existing.isDraft === true } };
    const title = (gitTry(["log", "-1", "--format=%s"], opts) || branch).slice(0, 70);
    const pr = createPR({
      title, base, head: branch, draft: true,
      body: "Draft opened early by ship_preflight so CI runs while the local gates finish. ship_release marks it ready and replaces title and body.",
    }, opts);
    return { earlyPush: { pushed: true }, earlyPr: { number: pr.number, url: pr.url } };
  } catch (e) {
    return { earlyPush: { pushed: true, error: `draft PR not created: ${String(e.stderr || e.message || e).slice(0, 300).trim()}` }, earlyPr: null };
  }
}

function latestMtime(dir, depth) {
  let max = 0
  let entries
  try { entries = readdirSync(dir) } catch { return max }
  for (const name of entries) {
    if (name === ".git" || name === "node_modules") continue
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.mtimeMs > max) max = st.mtimeMs
    if (depth > 0 && st.isDirectory()) {
      const child = latestMtime(full, depth - 1)
      if (child > max) max = child
    }
  }
  return max
}

// Cosmetic-only: used in completion-card display for file-only mode.
// NOT a stable identity token — collisions within 1s, depth limited to 2.
function pseudoCommit(mtimeMs) {
  const ts = Math.floor(mtimeMs / 1000)
  return createHash("sha1").update("mtime-" + ts).digest("hex").slice(0, 7)
}

/**
 * Skill names (e.g. 'auto-frustrated') that a channel feature in
 * `<pluginDir>/features.json` registers, whatever the channel: those never get
 * a curated README row (docs/dev/feature-flags.md). Unreadable registry → none.
 * @param {string} pluginDir
 * @returns {Set<string>}
 */
export function featureGatedSkills(pluginDir) {
  const out = new Set();
  try {
    const reg = JSON.parse(readFileSync(join(pluginDir, "features.json"), "utf8"));
    for (const f of Object.values((reg && reg.features) || {})) {
      for (const p of (f && Array.isArray(f.skills) ? f.skills : [])) {
        const name = String(p).replace(/\\/g, "/").replace(/^skills\//, "").replace(/\/+$/, "");
        if (name) out.add(name);
      }
    }
  } catch { /* no registry: nothing is gated */ }
  return out;
}

// Doc-sync check (plugin source repo only). Two guarantees:
//   1. Auto-marker counts/roster in README.md + architecture.html are current.
//   2. Every skill/agent on disk has a (manually curated) row in the README
//      tables — the one thing the generator deliberately does NOT auto-write.
//   3. Hand-written README sections whose sources (docs/readme-doc-map.json)
//      this branch changed while README.md stayed untouched — named, so
//      Docs-Sync (Step 2.6) reads exactly those sections instead of guessing.
// Returns check objects (with `.warning` so they flow into the warnings list).
// Never produces errors — doc drift warns, it does not block a ship.
function docSyncChecks(cwd, branchFiles = []) {
  const pluginDir = join(cwd, "plugins", "devops");
  if (!existsSync(pluginDir)) return []; // consumer repo — nothing to verify
  const out = [];

  // 1. Marker staleness via the generator's --check mode
  const genScript = join(pluginDir, "scripts", "gen-readme-sections.mjs");
  if (existsSync(genScript)) {
    try {
      execFileSync(process.execPath, [genScript, "--check", cwd], { windowsHide: true, stdio: "pipe" });
      out.push({ name: "doc-markers", ok: true });
    } catch {
      out.push({
        name: "doc-markers",
        ok: false,
        warning: "README/architecture.html auto-markers are stale — ship_build regenerates them automatically",
      });
    }
  }

  // 2. Skill/agent table completeness (curated rows, not auto-generated)
  try {
    const readme = readFileSync(join(cwd, "README.md"), "utf8");
    const skills = readdirSync(join(pluginDir, "skills"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(pluginDir, "skills", d.name, "SKILL.md")))
      .map((d) => d.name);
    const agents = readdirSync(join(pluginDir, "agents"))
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""));

    // A feature-flagged skill never gets a README row, on any channel
    // (docs/dev/feature-flags.md): it is not missing, it is gated.
    const gated = featureGatedSkills(pluginDir);
    const missingSkills = skills.filter((s) => !gated.has(s) && !readme.includes(`/${s}`));
    const missingAgents = agents.filter((a) => !readme.includes(`**${a}**`));

    if (missingSkills.length || missingAgents.length) {
      const parts = [];
      if (missingSkills.length) parts.push(`skills: ${missingSkills.join(", ")}`);
      if (missingAgents.length) parts.push(`agents: ${missingAgents.join(", ")}`);
      out.push({
        name: "doc-tables",
        ok: false,
        warning: `README tables missing rows for ${parts.join(" · ")} — add a curated description`,
      });
    } else {
      out.push({ name: "doc-tables", ok: true });
    }
  } catch { /* README or dirs unreadable — skip silently */ }

  // 3. README sections whose sources changed (curated prose the generator
  //    cannot keep current — the completion-card section drifted for 57
  //    design changes because no ship connected the renderer to it).
  const sections = readmeSectionsToCheck(join(pluginDir, "docs", "readme-doc-map.json"), branchFiles);
  if (sections.length) {
    out.push({
      name: "doc-readme-sections",
      ok: true,
      sections,
      warning: `README sections whose sources this branch changed — check them in Docs-Sync: ${sections.join(" · ")}`,
    });
  }

  return out;
}

/**
 * Sections of docs/readme-doc-map.json with a changed source, as long as the
 * branch did not touch README.md itself (then the author already looked).
 * Tests never count as a source.
 */
export function readmeSectionsToCheck(mapFile, branchFiles) {
  const files = (Array.isArray(branchFiles) ? branchFiles : []).filter(Boolean);
  if (!files.length || files.includes("README.md") || !existsSync(mapFile)) return [];
  let map;
  try { map = JSON.parse(readFileSync(mapFile, "utf8")); } catch { return []; }
  const sources = files.filter((f) => !/\.test\.[cm]?js$/.test(f));
  const hit = [];
  for (const entry of map.sections || []) {
    const res = (entry.sources || []).map(globToRegExp);
    if (sources.some((f) => res.some((re) => re.test(f)))) hit.push(entry.section);
  }
  return hit;
}

export async function handler(params) {
  let { base } = params;
  const cwd = params.cwd;
  if (!cwd) throw new Error("cwd is required — MCP server runs in the plugin directory, not the target repo");
  const opts = { cwd };
  const checks = [];
  const errors = [];

  const repoMode = detectRepoMode(cwd)

  // A timed-out probe must not masquerade as file-only (#411): preflight would
  // declare a real repo ready in file-only mode and the pipeline would skip it.
  if (repoMode === "unknown") {
    return {
      ready: false,
      mode: "unknown",
      branch: null,
      base: null,
      autoDetectedBase: null,
      intermediate: false,
      ahead: null,
      unpushed: null,
      inWorktree: false,
      needsRebase: false,
      version: null,
      projectType: null,
      outOfBandDeploys: { detected: false, globs: [], files: [], matched: [], kinds: [] },
      checks: [{ name: "repo-mode", value: "unknown", ok: false, error: probeTimeoutError(cwd) }],
      warnings: [],
      errors: [probeTimeoutError(cwd)],
    }
  }

  // file-only: not a git repo — return synthetic preflight result immediately
  if (repoMode === "none") {
    const mtime = latestMtime(cwd, 2)
    const commit = pseudoCommit(mtime)
    return {
      ready: true,
      mode: "file-only",
      branch: "<file-only>",
      base: null,
      autoDetectedBase: null,
      intermediate: false,
      ahead: null,
      unpushed: null,
      inWorktree: false,
      needsRebase: false,
      version: null,
      projectType: null,
      outOfBandDeploys: { detected: false, globs: [], files: [], matched: [], kinds: [] },
      components: [],
      checks: [{ name: "repo-mode", value: "none", ok: true }],
      warnings: [],
      errors: [],
      commit,
    }
  }

  const noRemote = repoMode === "git-no-remote"

  // 1. Current branch
  const branch = currentBranch(opts);
  if (!branch || branch === "HEAD") {
    errors.push(`Cannot ship from '${branch || "detached HEAD"}' — must be on a feature branch`);
    checks.push({ name: "branch", value: branch, ok: false });
  }

  // Resolve the repo's default branch once — used both as a fallback for `base`
  // and as the reference point for the "intermediate merge" check below.
  const detectedDefault = detectDefaultBranch(opts);
  const defaultUnknown = !detectedDefault && !noRemote;
  const defaultBranch = detectedDefault || "main";
  if (defaultUnknown) errors.push(DEFAULT_UNKNOWN);
  const baseWasExplicit = typeof base === "string" && base.length > 0;

  // 2. Auto-detect parent branch for sub-branch → feature-branch merges.
  //    Only when the caller didn't pass an explicit base.
  let autoDetectedBase = null;
  if (!baseWasExplicit && branch && branch !== defaultBranch) {
    const parent = detectParentBranch(branch, opts);
    if (parent) {
      autoDetectedBase = parent.parent;
      base = parent.parent;
    }
  }
  // No explicit base and no parent detected → fall back to the repo default.
  if (!base) base = defaultBranch;

  const intermediate = base !== defaultBranch;

  if (branch === base) {
    errors.push(`Cannot ship from '${branch}' — already on base branch '${base}'`);
  }
  checks.push({ name: "branch", value: branch, ok: !errors.length });

  checks.push(defaultUnknown ? { name: "default-branch", value: "unknown", ok: false } : { name: "default-branch", value: defaultBranch });
  if (autoDetectedBase) {
    checks.push({ name: "auto-detected-base", value: autoDetectedBase, source: "sub-branch naming" });
  } else if (!baseWasExplicit && base === defaultBranch && branch && (branch.match(/\//g) || []).length >= 2) {
    checks.push({ name: "sub-branch-warning", value: branch, message: "Branch looks like a sub-branch but no parent branch was found. Push the integration branch first." });
    errors.push(`Branch '${branch}' looks like a sub-branch (2+ path segments) but no parent branch exists. Push the integration branch first, or pass an explicit base.`);
  }
  checks.push({ name: "intermediate", value: intermediate });

  // 3. Verify base branch exists (locally or on origin)
  const baseExists = branchExists(base, opts);
  if (!baseExists) {
    errors.push(`Base branch '${base}' does not exist locally or on origin`);
  }
  checks.push({ name: "base-exists", ok: !!baseExists, value: baseExists });

  // 4. Dirty state
  const state = dirtyState(opts);
  let dirtyError = null;
  if (state.error) {
    errors.push(`Working tree unreadable: git status failed (${state.error}) — cannot prove it is clean`);
  } else if (state.dirty) {
    dirtyError = `Dirty working tree: ${state.modified.length} modified, ${state.untracked.length} untracked`;
    errors.push(dirtyError);
  }
  checks.push({ name: "clean-tree", ok: !state.dirty, modified: state.modified.length, untracked: state.untracked.length });

  // 5. Fetch base from origin to ensure accurate commit count (skip when no remote)
  if (!noRemote) gitTry(["fetch", "origin", base], { ...opts, timeout: NETWORK_TIMEOUT });

  // 6. Commits ahead (compare against origin/ ref for accuracy)
  const originBase = `origin/${base}`;
  const aheadRef = !noRemote && (baseExists === "remote" || baseExists === "local") ? originBase : base;
  const ahead = commitsAhead(aheadRef, opts);
  const noAheadError = ahead === 0 ? `No commits ahead of ${base} — nothing to ship` : null;
  if (noAheadError) errors.push(noAheadError);
  if (ahead === null) errors.push(`Commits ahead of ${aheadRef} could not be counted (git rev-list failed) — unknown, not zero; fetch ${base} and retry`);
  checks.push({ name: "commits-ahead", value: ahead, ok: ahead > 0 });

  // 6b. The address of a private concept page must not reach a public repo (#1490). Before the push below.
  const linkFiles = noRemote ? [] : privateConceptLinks({ cwd, range: `${aheadRef}...HEAD`, local: [...(state.modified || []), ...(state.untracked || [])] });
  if (linkFiles.length) {
    checks.push({ name: "concept-links", ok: false, files: linkFiles });
    errors.push(`Link to a private concept page in a repo that is not private: ${linkFiles.join(", ")}. Nothing was pushed. Take the file out of every commit of this branch, not only the last one.`);
  }

  // 7. Unpushed commits (must be 0 before shipping; skip when no remote). The ship's own
  //    branch is pushed here instead of ending the ship: 38 ships in two weeks stopped at
  //    this gate only to be restarted after a plain `git push`.
  let unpushed = noRemote ? null : unpushedCommits(opts);
  let autoPushed = null;
  // With an unknown default branch the ship stops anyway, and this branch could be that default.
  const pushDeferred = (params.autoPush === false || defaultUnknown || linkFiles.length > 0) && !noRemote && unpushed !== null && unpushed > 0;
  if (!pushDeferred && !noRemote && unpushed !== null && unpushed > 0) {
    autoPushed = pushOwnBranch({ branch, base, defaultBranch, cwd, count: unpushed });
    if (autoPushed.pushed) {
      unpushed = unpushedCommits(opts);
    }
    if (unpushed !== null && unpushed > 0) {
      errors.push(`${unpushed} unpushed commit(s) — push before shipping${autoPushed.error ? ` (automatic push failed: ${autoPushed.error})` : ""}`);
    }
  }
  checks.push({ name: "all-pushed", value: unpushed, ok: unpushed === 0 || unpushed === null || pushDeferred, ...(pushDeferred && { deferred: true }), ...(autoPushed && autoPushed.pushed && { autoPushed: autoPushed.count, warning: `${autoPushed.count} unpushed commit(s) pushed to origin/${branch}` }), ...(noRemote && { skipped: true, reason: "no-remote" }) });

  // 8. Base branch ahead check (skip when no remote — nothing to compare against)
  if (!noRemote) {
    const baseBehindCount = (() => {
      const count = gitTry(["rev-list", "--count", `HEAD..${originBase}`], opts);
      return count ? parseInt(count, 10) : 0;
    })();
    checks.push({
      name: "base-ahead",
      value: baseBehindCount,
      ok: baseBehindCount === 0,
      ...(baseBehindCount > 0 && { warning: `Base branch '${base}' is ${baseBehindCount} commit(s) ahead — rebase will be handled automatically` }),
    });
  } else {
    checks.push({ name: "base-ahead", value: 0, ok: true, skipped: true, reason: "no-remote" });
  }

  // 9. File overlap detection (skip when no remote — no origin ref to compare)
  // Captured for reuse by 9b so the branch diff is computed once, not twice.
  let step9Overlap = null;
  if (!noRemote) {
    const overlap = fileOverlap(originBase, opts);
    step9Overlap = overlap;
    if (overlap.overlap.length > 0) {
      checks.push({
        name: "file-overlap",
        ok: false,
        count: overlap.overlap.length,
        files: overlap.overlap.slice(0, 20),
        totalBranchFiles: overlap.branchFiles.length,
        totalBaseFiles: overlap.baseFiles.length,
        mergeBase: overlap.mergeBase?.slice(0, 8),
        warning: `${overlap.overlap.length} file(s) modified in both branches — will be resolved during rebase`,
      });
    } else {
      checks.push({ name: "file-overlap", ok: true, count: 0 });
    }
  } else {
    checks.push({ name: "file-overlap", ok: true, count: 0, skipped: true, reason: "no-remote" });
  }

  // 9b. Out-of-band deploy detection (#243). A code merge does NOT apply DB
  //     migrations or deploy edge/serverless functions — so when the diff
  //     touches those paths, the shipped code references infra that was never
  //     applied and the change is silently NOT live. Detect it here (non-blocking)
  //     so Step 4d/Step 6 can raise a mandatory post-merge deploy gate instead of
  //     a clean "all done" card. Uses the same merge-base diff as file-overlap.
  const infraBase = !noRemote && (baseExists === "remote" || baseExists === "local") ? originBase : base;
  // Reuse the Step 9 diff when it already targeted the same ref; else compute it.
  const branchFilesForInfra = (step9Overlap && infraBase === originBase)
    ? step9Overlap.branchFiles
    : fileOverlap(infraBase, opts).branchFiles;
  const oobGlobs = Array.isArray(params.outOfBandGlobs) && params.outOfBandGlobs.length
    ? params.outOfBandGlobs
    : DEFAULT_OUT_OF_BAND_GLOBS;
  const outOfBandDeploys = detectOutOfBandDeploys(branchFilesForInfra, oobGlobs);
  if (outOfBandDeploys.detected) {
    checks.push({
      name: "out-of-band-deploys",
      ok: true, // non-blocking: the merge still proceeds; the gate is post-merge
      deploy: true,
      count: outOfBandDeploys.files.length,
      kinds: outOfBandDeploys.kinds,
      files: outOfBandDeploys.files.slice(0, 20),
      globs: oobGlobs,
      warning: `${outOfBandDeploys.files.length} out-of-band deploy artifact(s) touched (${outOfBandDeploys.kinds.join(", ")}) — a code merge does NOT deploy these. A post-merge deploy gate is required; the completion card must not report "all done".`,
    });
  } else {
    checks.push({ name: "out-of-band-deploys", ok: true, deploy: false });
  }

  // 9c. Sub-app releases (#695): manifests outside the repo root whose own
  //     version this diff changed. A hint for the completion card's
  //     `delivery.ship.components` — the caller names, tags and channels them.
  const components = detectComponents(branchFilesForInfra, {
    cwd,
    readBase: (path) => gitTry(["show", `${infraBase}:${path}`], opts),
  });
  if (components.length) {
    checks.push({ name: "components", ok: true, value: components.map(c => `${c.dir} ${c.version}`) });
  }

  // 9d. Canonical `.claude` ignore block — only when this ship touches the
  //     ignore policy (.gitignore, info/exclude, anything under .claude/),
  //     committed or still in the working tree. Otherwise: no check, no output.
  //     A deviation is a warning with the migrate command, never a block.
  const touched = [...branchFilesForInfra, ...(state.modified || []), ...(state.untracked || []), ...(state.runtime || [])];
  if (touchesIgnorePolicy(touched)) {
    const commonDir = gitTry(["rev-parse", "--path-format=absolute", "--git-common-dir"], opts) || null;
    const ignoreCheck = claudeIgnoreCheck({ cwd, files: touched, commonDir });
    if (ignoreCheck) checks.push(ignoreCheck);
  }

  // 9e. Workflow hygiene: habits that let a shared GitHub account limit
  //     (artifact quota, minutes) block a ship. Never a gate — the skill
  //     applies the mechanical fixes inside this ship (Step 1e).
  const workflowHygiene = scanWorkflows(cwd);
  if (workflowHygiene.findings.length) {
    checks.push({
      name: "workflow-hygiene",
      ok: true,
      count: workflowHygiene.findings.length,
      warning: `${workflowHygiene.findings.length} workflow finding(s) — apply the fixes in this ship (do-ship Step 1e)`,
    });
  }

  // 10. Git config check. For merges by hand only: the ship's own merge passes diff3
  //     itself (lib/merge-integrate.js), so an unset value never asks for a rebase —
  //     the loop could not change it and ended every ship as "base kept moving".
  const conflictStyle = getConfig("merge.conflictstyle", opts);
  if (conflictStyle !== "diff3" && conflictStyle !== "zdiff3") {
    checks.push({ name: "config-conflictstyle", ok: false, current: conflictStyle, recommended: "diff3", warning: "merge.conflictstyle is not diff3 — the ship sets it for its own merges; set it before resolving a conflict by hand" });
  } else {
    checks.push({ name: "config-conflictstyle", ok: true, current: conflictStyle });
  }

  // 11. Unresolved conflict markers in the files this ship would land.
  //     The check above *enforces* diff3, which is what puts the fourth and
  //     least-familiar marker (`|||||||`) into a conflicted file — and a
  //     resolution that deletes the other three and misses that one passes every
  //     other gate here, because nothing else in the pipeline reads file
  //     content. v0.130.0 shipped exactly that line into CHANGELOG.md on main.
  //     Hard error: a marker is unambiguously broken content and trivially fixed.
  //     The rest of the repo is swept too, but only as a warning: a marker that
  //     predates this branch is a repo defect, not this release's. Reporting it
  //     is the part that was missing — the v0.130.0 line survived five ships
  //     because nothing ever looked at a file the shipping branch hadn't touched.
  const markerScan = scanConflictMarkers(cwd, { base, scanRepo: true });
  if (!markerScan.clean) {
    errors.push(`${describeMarkers(markerScan.offenders)} — resolve before shipping`);
  }
  checks.push({
    name: "no-conflict-markers",
    ok: markerScan.clean,
    scanned: markerScan.scanned,
    scope: markerScan.scope,
    ...(markerScan.clean ? {} : { offenders: markerScan.offenders }),
    ...(markerScan.repoOffenders.length > 0 && {
      repoOffenders: markerScan.repoOffenders,
      warning: `${describeMarkers(markerScan.repoOffenders)} — pre-existing, outside this ship's diff; fix separately`,
    }),
  });

  // Version consistency (skip for intermediate merges — versions only matter on main)
  let versionInfo = { version: null, type: null };
  if (!intermediate) {
    versionInfo = readVersion(cwd, params.versionFiles || []);
    let versionOk = true;
    let versionMismatches = [];
    if (versionInfo.version) {
      const result = verifyVersionFiles(versionInfo.version, cwd, params.versionFiles || []);
      versionOk = result.consistent;
      versionMismatches = result.mismatches;
      if (!versionOk) {
        errors.push(`Version mismatch: ${versionMismatches.map(m => `${m.file} (${m.found ?? "no version"}, expected ${m.expected})`).join(", ")}`);
      }
    }
    checks.push({ name: "version-consistent", ok: versionOk, version: versionInfo.version, mismatches: versionMismatches });
  } else {
    checks.push({ name: "version-consistent", ok: true, skipped: true, reason: "intermediate merge" });
  }

  // Worktree detection
  const inWorktree = isWorktree(opts);
  checks.push({ name: "worktree", value: inWorktree });

  // Session-worktree split-state gate. When shipping from the MAIN repo
  // (inWorktree === false), a sibling agent session worktree under
  // `.claude/worktrees/` may have been left dirty because the git-mutating
  // work + ship were driven from the main repo instead of inside the worktree.
  // The branch/commits land on main fine, but the session worktree is in a
  // "limbo" state (uncommitted/partial changes) — and the harness later warns
  // "Archive session with N uncommitted changes". Block the ship so the user
  // commits-or-discards inside the worktree first. In-worktree ships (the
  // normal case) self-exclude — clean-tree already covers the cwd.
  if (!inWorktree) {
    const dirtyWts = dirtySessionWorktrees(opts);
    if (dirtyWts.length === 0) {
      checks.push({ name: "session-worktree-clean", ok: true });
    } else {
      for (const wt of dirtyWts) {
        const desc = `Session worktree '${wt.path}' (branch '${wt.branch || "detached"}') ${wt.unreadable ? "could not be read (git status failed), so uncommitted changes are unknown" : `has ${wt.changes} uncommitted change(s)`}`;
        // Hard-block ONLY the worktree that belongs to THIS ship — its branch is
        // the branch (or base) being shipped. An unrelated session worktree (a
        // different concurrent session — common when several agents run in
        // parallel) must NOT block this ship; surface it as a loud, non-blocking
        // warning instead. Keeps the #193 guarantee for the ship's own worktree
        // without over-reaching across unrelated sessions.
        if (wt.branch && (wt.branch === branch || wt.branch === base)) {
          errors.push(`${desc} — you shipped from the main repo while this ship's own worktree was left dirty. Commit or discard those changes inside the worktree before shipping.`);
          checks.push({ name: "session-worktree-clean", ok: false, worktree: wt.path, branch: wt.branch, changes: wt.changes });
        } else {
          checks.push({ name: "session-worktree-clean", ok: true, worktree: wt.path, branch: wt.branch, changes: wt.changes, warning: `${desc} — unrelated to this ship; if that work isn't already on its target branch, commit it inside that worktree (not the main repo).` });
        }
      }
    }
  } else {
    checks.push({ name: "session-worktree-clean", ok: true });
  }

  // Doc-sync (plugin source repo only — no-op elsewhere). Non-blocking.
  checks.push(...docSyncChecks(cwd, branchFilesForInfra));

  // Concept pages that did not land (#952). Warning only. Untracked/modified
  // docs/concepts files come from `git status`, which omits gitignored paths,
  // so a concept disposed with `gitignore` is never flagged.
  {
    const open = [...(state.untracked || []), ...(state.modified || [])].filter((p) => /^docs\/concepts\//.test(p));
    let parked = [];
    try { parked = parkedConceptPaths(defaultBranch, opts) || []; } catch { parked = []; }
    const parts = [];
    if (open.length) parts.push(`${open.length} concept file(s) under docs/concepts/ are uncommitted (${open.slice(0, 3).join(", ")}${open.length > 3 ? ", ..." : ""}) - commit them on this branch or ship will leave them behind`);
    if (parked.length) {
      const byRef = new Map();
      for (const { ref } of parked) byRef.set(ref, (byRef.get(ref) || 0) + 1);
      const refs = [...byRef].slice(0, 3).map(([r, n]) => `${r} (${n})`).join(", ");
      parts.push(`${parked.length} concept file(s) exist only on parked ref(s) ${refs} - neither HEAD nor ${defaultBranch} has them; restore with \`git checkout <ref> -- docs/concepts\` and commit`);
    }
    checks.push(parts.length ? { name: "concept-pages-landed", ok: true, warning: `Concept pages not landed: ${parts.join("; ")}.` } : { name: "concept-pages-landed", ok: true });
  }

  // 9d2. The managed .claude/rules/devops.md (scripts/cloud-rules.js): report
  //      only (#1321) - a missing or outdated file becomes a warning naming
  //      the file and how to land it on its own; preflight never commits or
  //      stages it on the branch. It runs AFTER every hard gate above, so a
  //      blocked ship reports nothing about it.
  {
    const rulesCheck = cloudRulesStep({
      cwd, state, ahead, mode: repoMode,
      blocked: errors.some((e) => e !== dirtyError),
    });
    if (rulesCheck) checks.push(rulesCheck); // a failure carries `warning`, collected below
  }

  // Collect warnings from checks (non-blocking issues resolved autonomously)
  const warnings =checks.filter(c => c.warning).map(c => c.warning);
  if (noRemote) warnings.push("No origin remote — push, PR creation, and merge will be skipped");
  // #1202: say up front how a cloud ship lands.
  else if (process.env.CLAUDE_CODE_REMOTE === "true") warnings.push("Cloud session: PR and merge go through the GitHub REST API; the cloud proxy refuses tag pushes: " +
    (existsSync(join(cwd, ".github", "workflows", "tag-on-version.yml"))
      ? "tag-on-version.yml sets the release tag after the merge and ship_release waits for it"
      : "in a repo with ring tags ship_run adds tag-on-version.yml to this ship, elsewhere the release tag is handed to the owner"));

  // Determine if rebase is needed (any merge-safety warnings present).
  //
  // Never without a remote: there is no `origin/<base>` to rebase onto.
  const needsRebase = !noRemote && checks.some(c =>
    !c.ok && (c.name === "base-ahead" || c.name === "file-overlap")
  );

  // #752: a CI-quota block recorded by any session on this machine. Informational —
  // ship_release re-detects it (ci-account-limits) and never applies it to a real red check.
  let ciQuota = null;
  if (!noRemote) {
    const rec = readRecord(quotaKey(cwd));
    if (rec) {
      ciQuota = describeRecord(rec);
      const stored = rec.decision
        ? `stored decision "${rec.decision.value}" (${rec.decision.decidedAt}, valid until ${rec.decision.expiresAt}) is applied without re-asking — no question, no re-run item on the card`
        : "no decision stored yet — ask the user once and pass it as ship_release quotaDecision";
      const msg = `GitHub Actions quota exhausted (recorded ${rec.detectedAt}, resets ${rec.resetAt}) — CI checks cannot run; ship_release skips the long checks wait. ${stored}.`;
      checks.push({ name: "ci-quota", ok: true, ...ciQuota });
      warnings.push(msg);
    }
  }

  // #949: workflows this plugin paused during an earlier skip-checks period come
  // back as soon as the period ended / the block cleared / the decision was
  // revoked — for EVERY repo in the record, before this ship pushes anything.
  // A stored skip-checks decision on a live minutes block pauses this repo's
  // pull_request/push workflows before the first push (the doomed runs are
  // the "Run failed" mails). Best effort: never fails the preflight.
  let workflowGuard = null;
  if (!noRemote) {
    try {
      const sweep = sweepOverdue({ cwd });
      workflowGuard = {};
      if (sweep.restored.length) {
        workflowGuard.resumed = sweep.restored;
        for (const r of sweep.restored) warnings.push(resumedLine(r.repo, r.enabled));
      }
      if (sweep.failed.length) {
        workflowGuard.reenableFailed = sweep.failed;
        for (const f of sweep.failed) warnings.push(`Workflows in ${f.repo} konnten nicht wieder aktiviert werden (${f.errors[0]}) - wird beim nächsten Ship erneut versucht`);
      }
      const rec = ciQuota ? readRecord(quotaKey(cwd)) : null;
      const repo = repoKey(cwd);
      if (rec?.decision?.value === "skip-checks" && repo) {
        const p = pauseWorkflows(repo, { until: rec.resetAt, cwd });
        if (p.disabled || p.skipped === "already-disabled") {
          const until = p.until || rec.resetAt;
          workflowGuard.paused = { repo, count: p.total, until };
          warnings.push(pausedLine(repo, p.total, until));
        } else if (p.skipped === "cloud") {
          warnings.push(notPausedLine(repo, rec.resetAt));
        }
        if (p.errors.length) {
          workflowGuard.pauseErrors = p.errors;
          warnings.push(`Workflows in ${repo}: ${p.errors[0]} - Ship läuft trotzdem weiter`);
        }
      }
      const off = repo ? unrecordedDisabled(repo, { cwd }) : [];
      if (off.length) {
        workflowGuard.handDisabled = { repo, workflows: off };
        warnings.push(handDisabledLine(repo, off));
      }
      if (!Object.keys(workflowGuard).length) workflowGuard = null;
    } catch (e) {
      warnings.push(`CI-workflow guard: ${String(e.message || e).split("\n")[0]}`);
    }
  }

  // Early requirement gate (explicit `validation` only - the card fallback and
  // acceptGaps stay with ship_release, the final authority).
  let validationGaps;
  if (Array.isArray(params.validation) && params.validation.length) {
    const { gaps } = classify(params.validation, { openTasks: 0 });
    validationGaps = gaps;
    if (gaps.length) {
      warnings.push(`${gaps.length} requirement(s) are still your own work (${gaps.map(g => g.requirement).join("; ")}) - close them BEFORE ship_build; ship_release will refuse the merge otherwise.`);
    }
  }

  // #951: a pushed branch this worktree left behind (switched away from, or shipped past)
  // that has content missing from the base and no open PR. Silent when gh is unavailable.
  if (!noRemote && branch) {
    try {
      for (const s of leftBehindBranches(cwd, branch)) {
        warnings.push(`Branch ${s.branch} (${s.commits} commit${s.commits === 1 ? "" : "s"}) was left behind in this worktree: pushed, content not in ${base}, no open PR - open a PR for it or discard it on purpose.`);
      }
    } catch { /* advisory only */ }
  }

  const ready = errors.length === 0;

  // Tracked edits as the only blocker (#940): the session's work is still
  // uncommitted. That is a decision point (commit it as the ship's work
  // commit), not a failure. Untracked files keep their own path.
  const uncommittedWork = !ready && dirtyError && state.modified.length > 0 && state.untracked.length === 0 &&
    errors.every((e) => e === dirtyError || e === noAheadError)
    ? { files: state.modified, ahead }
    : null;

  // Mark the ship pipeline as in-progress only after all hard gates passed,
  // so pre.main.guard / pre.edit.branch don't block ship internals when Claude
  // falls back to Bash. Cleared by ship_cleanup on every exit path.
  if (ready) writeSentinel(cwd);

  let early = {};
  if (params.earlyPush) {
    early = ready && !needsRebase && !noRemote && repoMode === "git" && branch && branch !== base && ahead !== 0
      ? openEarlyDraft({ branch, base, cwd })
      : { earlyPush: { pushed: false, skipped: !ready ? "not ready" : needsRebase ? "needs rebase" : noRemote ? "no remote" : repoMode !== "git" ? `mode ${repoMode}` : "nothing ahead of base" }, earlyPr: null };
  }

  return {
    ready,
    mode: repoMode,
    branch,
    base,
    autoDetectedBase,
    intermediate,
    ahead,
    unpushed,
    inWorktree,
    needsRebase,
    version: versionInfo.version,
    projectType: versionInfo.type,
    outOfBandDeploys,
    components,
    workflowHygiene,
    ciQuota,
    workflowGuard,
    ...(validationGaps && { validationGaps }),
    ...(uncommittedWork && { uncommittedWork }),
    ...early,
    checks,
    warnings,
    errors,
  };
}
