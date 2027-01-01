import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";

// zod is a runtime dependency of the MCP server (installed where the server
// runs); the repo's devDependency copy serves the issues contract tests.
// The handler never invokes the schema — only the MCP registration does —
// so a minimal chainable stub is enough to load the module.
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, array: () => node, enum: () => node, number: () => node, preprocess: () => node } };
});

// Mock every lib the handler touches so we can drive a deterministic "ready"
// pipeline and isolate the session-worktree-clean gate. cwd is a synthetic
// path that is NOT the plugin source repo, so docSyncChecks() no-ops.
vi.mock("../lib/git.js", () => ({
  git: vi.fn(() => ""),
  gitTry: vi.fn(() => ""),
  gitArgs: vi.fn(() => ""),
  NETWORK_TIMEOUT: 60_000,
  currentBranch: vi.fn(() => "feat/topic"),
  dirtyState: vi.fn(() => ({ dirty: false, untracked: [], modified: [], lines: [] })),
  commitsAhead: vi.fn(() => 1),
  unpushedCommits: vi.fn(() => 0),
  isWorktree: vi.fn(() => false),
  detectParentBranch: vi.fn(() => null),
  detectDefaultBranch: vi.fn(() => "main"),
  branchExists: vi.fn(() => "remote"),
  fileOverlap: vi.fn(() => ({ mergeBase: "abc", branchFiles: [], baseFiles: [], overlap: [] })),
  getConfig: vi.fn(() => "diff3"),
  parkedConceptPaths: vi.fn(() => []),
}));

vi.mock("../lib/version.js", () => ({
  readVersion: vi.fn(() => ({ version: "1.0.0", type: "npm" })),
  verifyVersionFiles: vi.fn(() => ({ consistent: true, mismatches: [] })),
}));

vi.mock("../lib/sentinel.js", () => ({
  writeSentinel: vi.fn(),
}));

vi.mock("../lib/repo-mode.js", () => ({
  detectRepoMode: vi.fn(() => "git"),
  probeTimeoutError: (cwd) => `git did not answer within 10 s (ETIMEDOUT) — the repo mode of ${cwd} could not be determined. Retry the call. Nothing was skipped, committed, pushed or merged.`,
}));

vi.mock("../lib/worktree.js", () => ({
  dirtySessionWorktrees: vi.fn(() => []),
}));

// The marker scan reads real files off disk. Stub the scan (the lib has its own
// suite) and keep the real formatter, so these tests drive the gate itself.
vi.mock("../lib/conflict-markers.js", async (importOriginal) => ({
  ...(await importOriginal()),
  scanConflictMarkers: vi.fn(() => ({ clean: true, scanned: 0, scope: "diff+worktree", offenders: [], repoOffenders: [], repoScanned: 0, repoTruncated: false })),
}));

vi.mock("../lib/ci-quota.js", async (importOriginal) => ({
  ...(await importOriginal()),
  quotaKey: vi.fn(() => null),
  repoKey: vi.fn(() => null),
}));

// #949: never reach the real gh or the real quota file from these tests.
vi.mock("../lib/ci-workflow-guard.js", async (importOriginal) => ({
  ...(await importOriginal()),
  sweepOverdue: vi.fn(() => ({ restored: [], failed: [] })),
  pauseWorkflows: vi.fn(() => ({ disabled: 0, total: 0, errors: [] })),
  unrecordedDisabled: vi.fn(() => []),
}));

vi.mock("../lib/github.js", () => ({
  createPR: vi.fn(() => ({ number: 9, url: "https://example.com/pull/9" })),
  findExistingPR: vi.fn(() => null),
}));

// The rules-file commit is a side effect on the branch: only its call and the
// `blocked` it is given matter here (the lib has its own suite).
vi.mock("../lib/cloud-rules.js", () => ({ cloudRulesStep: vi.fn(() => null) }));

import { handler, pushOwnBranch } from "./preflight.js";
import { cloudRulesStep } from "../lib/cloud-rules.js";
import { gitArgs } from "../lib/git.js";
import { createPR, findExistingPR } from "../lib/github.js";
import * as quotaLib from "../lib/ci-quota.js";
import * as guardLib from "../lib/ci-workflow-guard.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitsAhead, isWorktree, fileOverlap, dirtyState, gitTry, branchExists, parkedConceptPaths, unpushedCommits } from "../lib/git.js";
import { dirtySessionWorktrees } from "../lib/worktree.js";
import { scanConflictMarkers } from "../lib/conflict-markers.js";
import { detectRepoMode } from "../lib/repo-mode.js";

const CLEAN_SCAN = { clean: true, scanned: 0, scope: "diff+worktree", offenders: [], repoOffenders: [], repoScanned: 0, repoTruncated: false };

const CWD = "/fake/consumer-repo";

beforeEach(() => {
  vi.clearAllMocks();
  // Re-apply defaults cleared by clearAllMocks.
  isWorktree.mockReturnValue(false);
  dirtySessionWorktrees.mockReturnValue([]);
  dirtyState.mockReturnValue({ dirty: false, untracked: [], modified: [], lines: [] });
  // Default: empty diff (no overlap, no out-of-band artifacts). Tests that need
  // a populated diff override this — resetting here keeps them isolated.
  fileOverlap.mockReturnValue({ mergeBase: "abc", branchFiles: [], baseFiles: [], overlap: [] });
  scanConflictMarkers.mockReturnValue(CLEAN_SCAN);
});

function checkByName(result, name) {
  return result.checks.find((c) => c.name === name);
}

describe("ship_preflight — unknown is never nothing", () => {
  test("commits ahead that cannot be counted block the ship as unknown, not as \"nothing to ship\"", async () => {
    commitsAhead.mockReturnValueOnce(null);
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(false);
    expect(result.errors.join("\n")).toMatch(/could not be counted/);
    expect(result.errors.join("\n")).not.toMatch(/nothing to ship/);
  });

  test("the ship's own worktree that cannot be read blocks it", async () => {
    dirtySessionWorktrees.mockReturnValue([{ path: "/r/.claude/worktrees/x", branch: "feat/topic", dirty: true, changes: null, unreadable: true }]);
    const result = await handler({ cwd: CWD });
    expect(result.errors.join("\n")).toMatch(/could not be read/);
  });
});

describe("ship_preflight — session-worktree-clean gate", () => {
  test("clean case: shipping from main with no dirty session worktree → ok, ready", async () => {
    const result = await handler({ cwd: CWD });
    const check = checkByName(result, "session-worktree-clean");
    expect(check).toEqual({ name: "session-worktree-clean", ok: true });
    expect(result.errors.some((e) => /session worktree/i.test(e))).toBe(false);
    expect(result.ready).toBe(true);
  });

  test("split-state: ship's OWN worktree dirty (branch === shipped branch) → blocked", async () => {
    // currentBranch mock = "feat/topic" — a dirty worktree on that same branch
    // is unambiguously this ship's own worktree, so it hard-blocks.
    dirtySessionWorktrees.mockReturnValue([
      { path: "/fake/consumer-repo/.claude/worktrees/topic-wt", branch: "feat/topic", dirty: true, changes: 3 },
    ]);
    const result = await handler({ cwd: CWD });

    const check = checkByName(result, "session-worktree-clean");
    expect(check).toMatchObject({
      name: "session-worktree-clean",
      ok: false,
      worktree: "/fake/consumer-repo/.claude/worktrees/topic-wt",
      branch: "feat/topic",
      changes: 3,
    });
    expect(result.errors.some((e) => /session worktree/i.test(e) && /uncommitted/i.test(e))).toBe(true);
    expect(result.ready).toBe(false);
  });

  test("timed-out repo probe → not ready, mode 'unknown', never file-only (#411)", async () => {
    detectRepoMode.mockReturnValueOnce("unknown");
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(false);
    expect(result.mode).toBe("unknown");
    expect(result.errors.some((e) => /ETIMEDOUT/.test(e))).toBe(true);
    expect(checkByName(result, "repo-mode")).toMatchObject({ ok: false, value: "unknown" });
  });

  test("dirty worktree on the BASE branch → blocked (related to ship target)", async () => {
    dirtySessionWorktrees.mockReturnValue([
      { path: "/fake/consumer-repo/.claude/worktrees/main-wt", branch: "main", dirty: true, changes: 1 },
    ]);
    const result = await handler({ cwd: CWD });
    expect(checkByName(result, "session-worktree-clean")).toMatchObject({ ok: false, branch: "main" });
    expect(result.ready).toBe(false);
  });

  test("UNRELATED dirty session worktree → warns, does NOT block (no false positive)", async () => {
    dirtySessionWorktrees.mockReturnValue([
      { path: "/fake/consumer-repo/.claude/worktrees/other-session", branch: "claude/other-session", dirty: true, changes: 5 },
    ]);
    const result = await handler({ cwd: CWD });

    const check = checkByName(result, "session-worktree-clean");
    expect(check).toMatchObject({ name: "session-worktree-clean", ok: true, branch: "claude/other-session", changes: 5 });
    expect(check.warning).toMatch(/unrelated to this ship/i);
    // Surfaced as a warning, but the ship is NOT blocked.
    expect(result.errors.some((e) => /session worktree/i.test(e))).toBe(false);
    expect(result.warnings.some((w) => /session worktree/i.test(w))).toBe(true);
    expect(result.ready).toBe(true);
  });

  test("multiple UNRELATED dirty worktrees → all warn, ship still ready (no false-positive block)", async () => {
    dirtySessionWorktrees.mockReturnValue([
      { path: "/r/.claude/worktrees/a", branch: "claude/a", dirty: true, changes: 1 },
      { path: "/r/.claude/worktrees/b", branch: "claude/b", dirty: true, changes: 2 },
    ]);
    const result = await handler({ cwd: CWD });
    const checks = result.checks.filter((c) => c.name === "session-worktree-clean");
    expect(checks).toHaveLength(2);
    expect(checks.every((c) => c.ok === true && c.warning)).toBe(true);
    expect(result.ready).toBe(true);
  });

  test("in-worktree ship (normal case): gate self-excludes → ok, helper not consulted", async () => {
    isWorktree.mockReturnValue(true);
    const result = await handler({ cwd: CWD });
    const check = checkByName(result, "session-worktree-clean");
    expect(check).toEqual({ name: "session-worktree-clean", ok: true });
    // When in-worktree we must NOT scan siblings (clean-tree already covers cwd).
    expect(dirtySessionWorktrees).not.toHaveBeenCalled();
    expect(result.ready).toBe(true);
  });
});

describe("ship_preflight — clean-tree gate", () => {
  test("git status unreadable → 'Working tree unreadable', never the generic dirty message", async () => {
    dirtyState.mockReturnValue({ dirty: true, error: "timed out", modified: [], untracked: [], lines: [] });
    const result = await handler({ cwd: CWD });
    expect(result.errors.some((e) => e.includes("Working tree unreadable: git status failed (timed out)"))).toBe(true);
    expect(result.errors.some((e) => e.includes("Dirty working tree"))).toBe(false);
    expect(result.ready).toBe(false);
  });

  test("a real dirty tree still reports its modified/untracked counts", async () => {
    dirtyState.mockReturnValue({ dirty: true, modified: ["a.js", "b.js"], untracked: ["c.js"], lines: [] });
    const result = await handler({ cwd: CWD });
    expect(result.errors.some((e) => e.includes("Dirty working tree: 2 modified, 1 untracked"))).toBe(true);
    expect(result.ready).toBe(false);
    expect(result.uncommittedWork).toBeUndefined();
  });

  test("tracked edits as the only blocker → uncommittedWork with the file list (#940)", async () => {
    dirtyState.mockReturnValue({ dirty: true, modified: ["a.js", "b.js"], untracked: [], lines: [] });
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(false);
    expect(result.uncommittedWork).toMatchObject({ files: ["a.js", "b.js"] });
  });

  test("tracked edits plus another hard error → no uncommittedWork (#940)", async () => {
    dirtyState.mockReturnValue({ dirty: true, modified: ["a.js"], untracked: [], lines: [] });
    branchExists.mockReturnValueOnce(false);
    const result = await handler({ cwd: CWD });
    expect(result.errors.some((e) => e.includes("does not exist"))).toBe(true);
    expect(result.uncommittedWork).toBeUndefined();
  });
});

describe("ship_preflight — out-of-band deploy detection (#243)", () => {
  test("plain code diff → not detected, non-blocking ok check, ready", async () => {
    fileOverlap.mockReturnValue({ mergeBase: "abc", branchFiles: ["src/app.ts", "README.md"], baseFiles: [], overlap: [] });
    const result = await handler({ cwd: CWD });
    expect(result.outOfBandDeploys.detected).toBe(false);
    expect(checkByName(result, "out-of-band-deploys")).toEqual({ name: "out-of-band-deploys", ok: true, deploy: false });
    expect(result.ready).toBe(true);
  });

  test("migration + edge function in diff → detected, warned, still ready (non-blocking)", async () => {
    fileOverlap.mockReturnValue({
      mergeBase: "abc",
      branchFiles: ["src/app.ts", "supabase/migrations/1.sql", "supabase/functions/f/index.ts"],
      baseFiles: [],
      overlap: [],
    });
    const result = await handler({ cwd: CWD });
    expect(result.outOfBandDeploys.detected).toBe(true);
    expect(result.outOfBandDeploys.kinds.sort()).toEqual(["function", "migration"]);
    const check = checkByName(result, "out-of-band-deploys");
    expect(check).toMatchObject({ ok: true, deploy: true, count: 2 });
    expect(result.warnings.some((w) => /out-of-band deploy/i.test(w))).toBe(true);
    // Detection must NOT block the ship — the gate is post-merge.
    expect(result.ready).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("custom override globs replace the defaults", async () => {
    fileOverlap.mockReturnValue({
      mergeBase: "abc",
      branchFiles: ["infra/terraform/main.tf", "supabase/migrations/1.sql"],
      baseFiles: [],
      overlap: [],
    });
    const result = await handler({ cwd: CWD, outOfBandGlobs: ["infra/**"] });
    expect(result.outOfBandDeploys.files).toEqual(["infra/terraform/main.tf"]);
  });
});

describe("ship_preflight — components hint (#695)", () => {
  test("no sub-app manifest in the diff → empty components, no check", async () => {
    fileOverlap.mockReturnValue({ mergeBase: "abc", branchFiles: ["src/app.ts"], baseFiles: [], overlap: [] });
    const result = await handler({ cwd: CWD });
    expect(result.components).toEqual([]);
    expect(checkByName(result, "components")).toBeUndefined();
  });

  test("a sub-app whose version changed against the base is reported, never blocking", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const cwd = mkdtempSync(join(tmpdir(), "preflight-components-"));
    try {
      mkdirSync(join(cwd, "desktop"));
      writeFileSync(join(cwd, "desktop", "Cargo.toml"), '[package]\nname = "desktop-app"\nversion = "0.10.0"\n');
      fileOverlap.mockReturnValue({ mergeBase: "abc", branchFiles: ["desktop/Cargo.toml", "desktop/src/main.rs"], baseFiles: [], overlap: [] });
      gitTry.mockImplementation((args) => (args[0] === "show" && args[1] === "origin/main:desktop/Cargo.toml"
        ? '[package]\nname = "desktop-app"\nversion = "0.9.2"\n' : ""));
      const result = await handler({ cwd });
      expect(result.components).toEqual([
        { dir: "desktop", manifest: "Cargo.toml", name: "desktop-app", version: "0.10.0", previousVersion: "0.9.2" },
      ]);
      expect(checkByName(result, "components")).toEqual({ name: "components", ok: true, value: ["desktop 0.10.0"] });
      expect(result.ready).toBe(true);
    } finally {
      gitTry.mockImplementation(() => "");
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("ship_preflight — rules-file check only when the whole preflight passes", () => {
  test("a ship blocked by a LATE hard gate (conflict markers) hands the rules step blocked: true", async () => {
    scanConflictMarkers.mockReturnValue({
      ...CLEAN_SCAN, clean: false, scanned: 3,
      offenders: [{ file: "CHANGELOG.md", count: 1, hits: [{ line: 109, marker: "|||||||" }] }],
    });
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(false);
    expect(cloudRulesStep).toHaveBeenCalledTimes(1);
    expect(cloudRulesStep.mock.calls[0][0].blocked).toBe(true);
  });

  test("a ship that passes every gate lets the rules step run unblocked", async () => {
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(true);
    expect(cloudRulesStep.mock.calls[0][0].blocked).toBe(false);
  });

  test("the rules check's warning reaches the result's warnings (#1321)", async () => {
    cloudRulesStep.mockReturnValueOnce({ name: "cloud-rules", ok: true, file: ".claude/rules/devops.md", missing: true, warning: ".claude/rules/devops.md is missing - not added to this branch." });
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(true);
    expect(result.warnings).toContain(".claude/rules/devops.md is missing - not added to this branch.");
  });
});

describe("ship_preflight — unresolved conflict markers", () => {
  const OFFENDER = { file: "CHANGELOG.md", count: 1, hits: [{ line: 109, marker: "|||||||" }] };

  test("clean scan → ok check, scope recorded, no offenders key, ready", async () => {
    scanConflictMarkers.mockReturnValue({ ...CLEAN_SCAN, scanned: 12 });
    const result = await handler({ cwd: CWD });
    expect(checkByName(result, "no-conflict-markers")).toEqual({
      name: "no-conflict-markers", ok: true, scanned: 12, scope: "diff+worktree",
    });
    expect(result.ready).toBe(true);
  });

  test("sweeps the whole repo, against the RESOLVED base (not the raw argument)", async () => {
    await handler({ cwd: CWD });
    expect(scanConflictMarkers).toHaveBeenCalledWith(CWD, { base: "main", scanRepo: true });
  });

  test("a marker OUTSIDE the ship's diff warns but does not block", async () => {
    // The v0.130.0 shape: broken content already on main, untouched by this
    // branch. Blocking an unrelated release on it would be the wrong trade.
    scanConflictMarkers.mockReturnValue({ ...CLEAN_SCAN, repoOffenders: [OFFENDER], repoScanned: 280 });
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.warnings.some((w) => /CHANGELOG\.md:109/.test(w) && /pre-existing/.test(w))).toBe(true);
    expect(checkByName(result, "no-conflict-markers")).toMatchObject({ ok: true, repoOffenders: [OFFENDER] });
  });

  test("a leftover marker is a hard error, not a warning", async () => {
    scanConflictMarkers.mockReturnValue({
      ...CLEAN_SCAN,
      clean: false,
      scanned: 3,
      offenders: [OFFENDER],
    });
    const result = await handler({ cwd: CWD });
    expect(result.ready).toBe(false);
    expect(result.errors.some((e) => /CHANGELOG\.md:109 \(\|{7}\)/.test(e))).toBe(true);
    // A blocking finding must not be downgraded into the advisory channel.
    expect(result.warnings.some((w) => /conflict marker/i.test(w))).toBe(false);
    expect(checkByName(result, "no-conflict-markers")).toMatchObject({
      ok: false,
      offenders: [{ file: "CHANGELOG.md", hits: [{ line: 109, marker: "|||||||" }] }],
    });
  });

});

describe("ship_preflight — canonical .claude ignore block", () => {
  test("a diff outside the ignore policy produces no claude-ignore check at all", async () => {
    fileOverlap.mockReturnValue({ mergeBase: "abc", branchFiles: ["src/app.ts"], baseFiles: [], overlap: [] });
    const result = await handler({ cwd: CWD });
    expect(checkByName(result, "claude-ignore")).toBeUndefined();
    expect(result.warnings.some((w) => /ignore block/.test(w))).toBe(false);
  });

  test("a diff touching .gitignore runs the check; a deviation warns with the fix and does not block", async () => {
    fileOverlap.mockReturnValue({ mergeBase: "abc", branchFiles: ["src/app.ts", ".gitignore"], baseFiles: [], overlap: [] });
    const result = await handler({ cwd: CWD });
    const check = checkByName(result, "claude-ignore");
    expect(check).toMatchObject({ ok: true, issues: ["missing-block"] });
    expect(check.fix).toMatch(/claude-ignore.js" migrate "/);
    expect(result.warnings.some((w) => w.includes(check.fix))).toBe(true);
    expect(result.ready).toBe(true);
  });

  test("an untracked file under .claude/ in the working tree triggers it too", async () => {
    dirtyState.mockReturnValue({ dirty: true, untracked: [".claude/batch.md"], modified: [], lines: ["?? .claude/batch.md"] });
    const result = await handler({ cwd: CWD });
    expect(checkByName(result, "claude-ignore")).toBeDefined();
  });
});

describe("ship_preflight — #752 recorded CI-quota block", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-quota-"));
    process.env.DEVOPS_CI_QUOTA_FILE = join(dir, "q.json");
  });
  afterEach(() => {
    delete process.env.DEVOPS_CI_QUOTA_FILE;
    quotaLib.quotaKey.mockReturnValue(null);
    rmSync(dir, { recursive: true, force: true });
  });

  test("no record: no ci-quota check, ciQuota null", async () => {
    quotaLib.quotaKey.mockReturnValue("o");
    const result = await handler({ cwd: CWD });
    expect(checkByName(result, "ci-quota")).toBeUndefined();
    expect(result.ciQuota).toBeNull();
  });

  test("active record is reported with the stored decision, still ready", async () => {
    quotaLib.quotaKey.mockReturnValue("o");
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "skip-checks");
    const result = await handler({ cwd: CWD });
    expect(result.ciQuota.decision).toBe("skip-checks");
    expect(checkByName(result, "ci-quota").ok).toBe(true);
    expect(result.warnings.some((w) => /quota exhausted/.test(w) && /skip-checks/.test(w))).toBe(true);
    expect(result.ready).toBe(true);
  });
});

describe("ship_preflight — #949 pause doomed workflows", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pf-guard-"));
    process.env.DEVOPS_CI_QUOTA_FILE = join(dir, "q.json");
    quotaLib.quotaKey.mockReturnValue("o");
    quotaLib.repoKey.mockReturnValue("o/r");
  });
  afterEach(() => {
    delete process.env.DEVOPS_CI_QUOTA_FILE;
    quotaLib.quotaKey.mockReturnValue(null);
    quotaLib.repoKey.mockReturnValue(null);
    guardLib.pauseWorkflows.mockReset().mockReturnValue({ disabled: 0, total: 0, errors: [] });
    guardLib.sweepOverdue.mockReset().mockReturnValue({ restored: [], failed: [] });
    rmSync(dir, { recursive: true, force: true });
  });

  test("stored skip-checks on a live block pauses the repo and says so on the card", async () => {
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "skip-checks");
    guardLib.pauseWorkflows.mockReturnValue({ disabled: 2, total: 2, errors: [] });
    const result = await handler({ cwd: CWD });
    expect(guardLib.pauseWorkflows).toHaveBeenCalledWith("o/r", expect.objectContaining({ until: expect.any(String) }));
    expect(result.workflowGuard.paused).toMatchObject({ repo: "o/r", count: 2 });
    expect(result.warnings.some((w) => /^2 Workflows in o\/r bis .+ deaktiviert \(Minutenlimit\)$/.test(w))).toBe(true);
    expect(result.ready).toBe(true);
  });

  test("a later ship names what is still off; a cloud ship says that nothing was paused (#1486)", async () => {
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "skip-checks");
    guardLib.pauseWorkflows.mockReturnValue({ disabled: 0, total: 2, errors: [], skipped: "already-disabled", until: "2026-11-01" });
    const later = await handler({ cwd: CWD });
    expect(later.workflowGuard.paused).toEqual({ repo: "o/r", count: 2, until: "2026-11-01" });
    expect(later.warnings).toContain("2 Workflows in o/r bis 2026-11-01 deaktiviert (Minutenlimit)");
    guardLib.pauseWorkflows.mockReturnValue({ disabled: 0, total: 0, errors: [], skipped: "cloud" });
    const cloud = await handler({ cwd: CWD });
    expect(cloud.workflowGuard).toBeNull();
    expect(cloud.warnings.some((w) => /^Cloud-Sitzung: Workflows in o\/r bleiben an/.test(w))).toBe(true);
  });

  test("no block, no decision or a wait decision: nothing is paused", async () => {
    await handler({ cwd: CWD });
    quotaLib.recordBlock("o");
    await handler({ cwd: CWD });
    quotaLib.setDecision("o", "wait");
    await handler({ cwd: CWD });
    expect(guardLib.pauseWorkflows).not.toHaveBeenCalled();
  });

  test("sweep results become warnings; failures never fail the preflight", async () => {
    guardLib.sweepOverdue.mockReturnValue({
      restored: [{ repo: "o/old", enabled: 3 }],
      failed: [{ repo: "o/bad", enabled: 0, errors: ["enable x: HTTP 502"] }],
    });
    const result = await handler({ cwd: CWD });
    expect(result.warnings).toContain("3 Workflows in o/old wieder aktiviert");
    expect(result.warnings.some((w) => /o\/bad.*nicht wieder aktiviert.*502/.test(w))).toBe(true);
    expect(result.workflowGuard.reenableFailed).toHaveLength(1);
    expect(result.ready).toBe(true);
  });

  test("a workflow that is off without a record is named, never enabled (#1446)", async () => {
    guardLib.unrecordedDisabled.mockReturnValueOnce([{ id: 7, name: "CI", path: ".github/workflows/ci.yml" }]);
    const result = await handler({ cwd: CWD });
    expect(result.workflowGuard.handDisabled).toEqual({ repo: "o/r", workflows: [{ id: 7, name: "CI", path: ".github/workflows/ci.yml" }] });
    expect(result.warnings.some((w) => /o\/r: CI/.test(w))).toBe(true);
    expect(result.ready).toBe(true);
  });

  test("a throwing guard is a warning, not an error", async () => {
    guardLib.sweepOverdue.mockImplementation(() => { throw new Error("EACCES"); });
    const result = await handler({ cwd: CWD });
    expect(result.warnings.some((w) => /CI-workflow guard: EACCES/.test(w))).toBe(true);
    expect(result.ready).toBe(true);
  });
});

describe("ship_preflight - early validation gate (M4)", () => {
  const gap = { requirement: "ship it", status: "unmet" };
  test("open own gaps are returned early as validationGaps + warning; preflight stays ready", async () => {
    const result = await handler({ cwd: CWD, validation: [gap, { requirement: "done", status: "met" }] });
    expect(result.validationGaps).toHaveLength(1);
    expect(result.validationGaps[0].requirement).toBe("ship it");
    expect(result.warnings.some((w) => /BEFORE ship_build/.test(w))).toBe(true);
    expect(result.ready).toBe(true);
  });
  test("no validation param: no field; all met: empty gaps", async () => {
    expect((await handler({ cwd: CWD })).validationGaps).toBeUndefined();
    expect((await handler({ cwd: CWD, validation: [{ requirement: "a", status: "met" }] })).validationGaps).toEqual([]);
  });
});

describe("ship_preflight - earlyPush (M5)", () => {
  beforeEach(() => {
    gitArgs.mockReset(); gitArgs.mockReturnValue("");
    createPR.mockClear(); findExistingPR.mockReset(); findExistingPR.mockReturnValue(null);
    gitTry.mockReturnValue("");
  });
  test("off by default: nothing pushed", async () => {
    const r = await handler({ cwd: CWD });
    expect(r.earlyPr).toBeUndefined();
    expect(gitArgs).not.toHaveBeenCalled();
  });
  test("ready + no rebase: pushes with lease and opens a draft PR", async () => {
    gitTry.mockImplementation((a) => (a[0] === "log" ? "feat: topic" : ""));
    const r = await handler({ cwd: CWD, earlyPush: true });
    expect(r.ready).toBe(true);
    expect(gitArgs).toHaveBeenCalledWith(["push", "-u", "origin", "feat/topic", "--force-with-lease"], expect.any(Object));
    expect(createPR).toHaveBeenCalledWith(expect.objectContaining({ title: "feat: topic", head: "feat/topic", base: "main", draft: true }), { cwd: CWD });
    expect(r.earlyPr).toEqual({ number: 9, url: "https://example.com/pull/9" });
    expect(r.earlyPush).toEqual({ pushed: true });
  });
  test("an existing PR is reused, no second PR", async () => {
    findExistingPR.mockReturnValue({ number: 3, url: "u3", mergeable: "UNKNOWN", isDraft: false });
    const r = await handler({ cwd: CWD, earlyPush: true });
    expect(createPR).not.toHaveBeenCalled();
    expect(r.earlyPr).toEqual({ number: 3, url: "u3", existing: true, draft: false });
  });
  test("push rejected: reported, never fatal, no PR", async () => {
    gitArgs.mockImplementation(() => { throw new Error("stale info"); });
    const r = await handler({ cwd: CWD, earlyPush: true });
    expect(r.ready).toBe(true);
    expect(r.earlyPr).toBeNull();
    expect(r.earlyPush.pushed).toBe(false);
    expect(r.earlyPush.error).toMatch(/push rejected/);
    expect(createPR).not.toHaveBeenCalled();
  });
  test("gh missing: branch is pushed, error reported", async () => {
    createPR.mockImplementationOnce(() => { throw new Error("spawn gh ENOENT"); });
    const r = await handler({ cwd: CWD, earlyPush: true });
    expect(r.earlyPr).toBeNull();
    expect(r.earlyPush).toMatchObject({ pushed: true });
    expect(r.earlyPush.error).toMatch(/draft PR not created/);
  });
  test("no remote / file-only / not ready: skipped without any git call", async () => {
    detectRepoMode.mockReturnValueOnce("git-no-remote");
    const noRemote = await handler({ cwd: CWD, earlyPush: true });
    expect(noRemote.earlyPush).toMatchObject({ pushed: false, skipped: "no remote" });
    detectRepoMode.mockReturnValueOnce("none");
    const fileOnly = await handler({ cwd: CWD, earlyPush: true });
    expect(fileOnly.earlyPr).toBeUndefined();
    expect(gitArgs).not.toHaveBeenCalled();
  });
});

describe("ship_preflight - concept pages landed (#952)", () => {
  const warn = (r) => r.warnings.find((w) => w.startsWith("Concept pages not landed"));
  beforeEach(() => { parkedConceptPaths.mockReturnValue([]); });
  test("clean -> no warning", async () => {
    expect(warn(await handler({ cwd: CWD }))).toBeUndefined();
  });
  test("untracked concept file -> warning, not an error of its own", async () => {
    dirtyState.mockReturnValue({ dirty: true, modified: [], untracked: ["docs/concepts/2026-10-29-x.html"], lines: [] });
    const r = await handler({ cwd: CWD });
    expect(warn(r)).toMatch(/2026-10-29-x\.html/);
    expect(r.errors.some((e) => /concept/i.test(e))).toBe(false);
  });
  test("parked-only file -> warning naming the ref", async () => {
    parkedConceptPaths.mockReturnValue([{ ref: "parked/autosave/s1", path: "docs/concepts/a.html" }]);
    expect(warn(await handler({ cwd: CWD }))).toMatch(/parked\/autosave\/s1/);
  });
  test("gitignored concept (absent from status, nothing parked) -> none", async () => {
    dirtyState.mockReturnValue({ dirty: false, modified: [], untracked: [], lines: [] });
    expect(warn(await handler({ cwd: CWD }))).toBeUndefined();
  });
});

describe("ship_preflight - unpushed commits are pushed, not refused", () => {
  test("own branch with unpushed commits -> plain push, gate green, warning", async () => {
    unpushedCommits.mockReturnValueOnce(2).mockReturnValueOnce(0);
    const r = await handler({ cwd: CWD });
    expect(gitArgs).toHaveBeenCalledWith(["push", "-u", "origin", "feat/topic"], expect.objectContaining({ cwd: CWD }));
    expect(checkByName(r, "all-pushed")).toMatchObject({ ok: true, value: 0, autoPushed: 2 });
    expect(r.warnings.some((w) => /2 unpushed commit\(s\) pushed to origin\/feat\/topic/.test(w))).toBe(true);
    expect(r.ready).toBe(true);
  });
  test("rejected push -> the gate stays red and names the push error", async () => {
    unpushedCommits.mockReturnValue(3);
    gitArgs.mockImplementationOnce(() => { throw Object.assign(new Error("push failed"), { stderr: "! [rejected] feat/topic -> feat/topic (fetch first)" }); });
    const r = await handler({ cwd: CWD });
    expect(r.ready).toBe(false);
    expect(r.errors.some((e) => /3 unpushed commit\(s\)/.test(e) && /automatic push failed: .*rejected/.test(e))).toBe(true);
    unpushedCommits.mockReturnValue(0);
  });
  test("autoPush: false -> looks only: nothing pushed, no error, the check says deferred", async () => {
    unpushedCommits.mockReturnValue(2);
    gitArgs.mockClear();
    const r = await handler({ cwd: CWD, autoPush: false });
    expect(gitArgs.mock.calls.some(([a]) => Array.isArray(a) && a[0] === "push")).toBe(false);
    expect(checkByName(r, "all-pushed")).toMatchObject({ ok: true, value: 2, deferred: true });
    expect(r.errors.some((e) => /unpushed/.test(e))).toBe(false);
    unpushedCommits.mockReturnValue(0);
  });
  test("never pushes a default branch or the base", () => {
    expect(pushOwnBranch({ branch: "main", base: "main", cwd: CWD }).pushed).toBe(false);
    expect(pushOwnBranch({ branch: "develop", base: "main", defaultBranch: "develop", cwd: CWD }).pushed).toBe(false);
    expect(pushOwnBranch({ branch: "HEAD", base: "main", cwd: CWD }).pushed).toBe(false);
    expect(gitArgs).not.toHaveBeenCalled();
  });
});
