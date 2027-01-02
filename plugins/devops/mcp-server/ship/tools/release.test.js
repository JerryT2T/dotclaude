import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";

// No real waiting for the CI `suite` check to register; tests that cover it opt in.
process.env.DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS = "0";
process.env.DEVOPS_SHIP_SUITE_REGISTER_INTERVAL_MS = "1";

// zod is a runtime dependency of the MCP server (installed where the server
// runs); the repo's devDependency copy serves the issues contract tests.
// The handler never invokes the schema — only the MCP registration does —
// so a minimal chainable stub is enough to load the module.
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, enum: () => node, number: () => node, array: () => node, preprocess: () => node } };
});

// Mock node:child_process so the optional commit path (execFileSync) never
// shells out to a real git during tests. The mocked git.js / github.js below
// cover every other process call.
vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => ""),
  execSync: vi.fn(() => ""),
}));

vi.mock("../lib/repo-mode.js", () => ({
  detectRepoMode: vi.fn(() => "git"),
  probeTimeoutError: (cwd) => `git did not answer within 10 s (ETIMEDOUT) — the repo mode of ${cwd} could not be determined. Retry the call. Nothing was skipped, committed, pushed or merged.`,
}));

// The tag default (#372) reads the version file; the test cwd is not a real
// project, so pin what "the version file says" per test.
vi.mock("../lib/version.js", () => ({
  readVersion: vi.fn(() => ({ version: "2.3.4", type: "npm", file: "package.json" })),
}));

vi.mock("../lib/base-version.js", async (importOriginal) => ({ ...(await importOriginal()), baseVersionOf: vi.fn(() => null) }));

vi.mock("../lib/git.js", () => ({
  git: vi.fn(() => ""),
  NETWORK_TIMEOUT: 60_000,
  gitStrict: vi.fn(() => ""),
  gitArgs: vi.fn(() => ""),
  gitTry: vi.fn(),
  currentBranch: vi.fn(() => "feature-x"),
  headShort: vi.fn(() => "abc1234"),
  dirtyState: vi.fn(() => ({ dirty: false, modified: [], untracked: [], lines: [] })),
  isWorktree: vi.fn(() => false),
  isRebasedOnto: vi.fn(() => true),
  fileOverlap: vi.fn(() => ({ mergeBase: "base", branchFiles: [], baseFiles: [], overlap: [] })),
  syncLocalBranch: vi.fn(() => ({ updated: true, method: "fetch-refspec" })),
  treeOf: vi.fn((ref) => (ref === "HEAD" ? "T1" : "T1")),
  detectDefaultBranch: vi.fn(() => "main"),
}));

vi.mock("../lib/sub-branches.js", () => ({
  pruneMergedSubBranches: vi.fn(() => ({ deleted: [], kept: [] })),
}));

vi.mock("../lib/github.js", () => ({
  createPR: vi.fn(() => ({ number: 42, url: "https://example.com/pull/42" })),
  mergePR: vi.fn(() => ({ sha: "merge12", verified: true })),
  createRelease: vi.fn(() => undefined),
  findExistingPR: vi.fn(() => null),
  findMergedPR: vi.fn(() => null),
  watchPRChecks: vi.fn(() => ({ status: "passed", checks: [] })),
  deleteRemoteBranch: vi.fn(() => ({ ok: true, method: "gh-api" })),
  markPRReady: vi.fn(() => ({ ok: true })),
  editPRBody: vi.fn(),
  workflowRunActive: vi.fn(() => false),
  getRemoteTagRest: vi.fn(() => ({ exists: false })),
  DEFAULT_CHECKS_TIMEOUT_SEC: 1800,
}));

// The landing lock has its own real-fs suite (lib/landing-lock.test.js); here a
// stub records acquire/release and lets tests pick the outcome.
const lockStub = { refresh: vi.fn(() => true), release: vi.fn(() => true) };
vi.mock("../lib/landing-lock.js", () => ({
  acquireLandingLock: vi.fn(async () => ({ outcome: "acquired", waitedMs: 0, held: true, refresh: lockStub.refresh, release: lockStub.release })),
  LANDING_LOCK_TTL_MS: 150_000,
  LANDING_LOCK_HEARTBEAT_MS: 30_000,
}));

// M6: the full-suite lookup. findFullGreen is the export the test-scope change adds.
vi.mock("../lib/test-results.js", () => ({
  treeKey: vi.fn(() => ({ treeHash: "T1", method: "head" })),
  findFullGreen: vi.fn(() => null),
}));

// hasCiSuite looks for .github/workflows/ci-suite.yml; tests flip existsSync.
vi.mock("node:fs", async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, existsSync: vi.fn((...a) => orig.existsSync(...a)) };
});

// #752: repo key is test-controlled; the store is a temp file (DEVOPS_CI_QUOTA_FILE).
vi.mock("../lib/ci-quota.js", async (importOriginal) => {
  const orig = await importOriginal();
  return { ...orig, quotaKey: vi.fn(() => null), repoKey: vi.fn(() => null), mayEndBlock: vi.fn(() => true), clearRecord: vi.fn(orig.clearRecord), setDecision: vi.fn(orig.setDecision) };
});

// #949: no real gh from the release tests.
vi.mock("../lib/ci-workflow-guard.js", async (importOriginal) => ({
  ...(await importOriginal()),
  restoreWorkflows: vi.fn(() => ({ repo: "o/r", enabled: 0, errors: [] })),
}));

vi.mock("../lib/ci-account-limits.js", () => ({
  classifyFailedChecks: vi.fn(() => ({ limited: false, kinds: [], checks: [] })),
}));

// The marker scan reads real files off disk. Stub the scan (the lib has its own
// suite) and keep the real formatter, so these tests drive the gate itself.
vi.mock("../lib/conflict-markers.js", async (importOriginal) => ({
  ...(await importOriginal()),
  scanConflictMarkers: vi.fn(() => ({ clean: true, scanned: 0, scope: "diff+worktree", offenders: [], repoOffenders: [], repoScanned: 0, repoTruncated: false })),
}));

// The local merge has its own real-git suite (lib/local-merge.test.js); here
// only the handler's use of it matters.
vi.mock("../lib/local-merge.js", async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    localMerge: vi.fn(() => ({ mergeSha: "deadbeef99", strategy: "squash", via: "ref" })),
    localTag: vi.fn(() => ({ created: true })),
  };
});

// The version-file merge has its own real-git suite (lib/merge-integrate.test.js).
// Default: it refuses, so every older test keeps the plain rebaseRequired path;
// the survival gate passes unless a test says otherwise.
vi.mock("../lib/merge-integrate.js", async (importOriginal) => ({
  ...(await importOriginal()),
  mergeVersionFiles: vi.fn(() => ({ ok: false, reason: "no-version-file" })),
  survivalGate: vi.fn(() => ({ ok: true, open: [], lost: [], survivedCount: 0, resolvedCount: 0, anchor: null })),
}));

// The proof has its own real-git suite (lib/local-ci.test.js).
vi.mock("../lib/local-ci.js", async (importOriginal) => ({
  ...(await importOriginal()),
  localProof: vi.fn(() => null),
  mergeText: vi.fn((_cwd, o) => ({ subject: `${o.title} (#${o.number})`, body: o.line })),
}));

import { handler, PR_TITLE_MAX } from "./release.js";
import * as localCi from "../lib/local-ci.js";
import { mergeVersionFiles as rebaseVersionFiles, survivalGate } from "../lib/merge-integrate.js";
import * as localMergeLib from "../lib/local-merge.js";
import { readVersion } from "../lib/version.js";
import { baseVersionOf } from "../lib/base-version.js";
import { execFileSync } from "node:child_process";
import { detectRepoMode } from "../lib/repo-mode.js";
import * as gitLib from "../lib/git.js";
import * as ghLib from "../lib/github.js";
import * as limitsLib from "../lib/ci-account-limits.js";
import * as quotaLib from "../lib/ci-quota.js";
import * as guardLib from "../lib/ci-workflow-guard.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanConflictMarkers } from "../lib/conflict-markers.js";
import { acquireLandingLock } from "../lib/landing-lock.js";
import * as testResults from "../lib/test-results.js";
import * as nodeFs from "node:fs";
const fsOrig = await vi.importActual("node:fs");

function params(overrides = {}) {
  return {
    base: "main",
    title: "feat: thing",
    body: "## Summary\nCloses #1",
    tag: "v1.0.0",
    releaseNotes: "notes",
    prerelease: false,
    commitMessage: null,
    mergeStrategy: "squash",
    skipChecks: false,
    checksTimeoutSec: 600,
    cwd: "/repo",
    // Keep tests fast — production defaults are 4 attempts with a 1s×3^n backoff.
    tagVerifyAttempts: 2,
    tagRetryDelayMs: 0,
    ...overrides,
  };
}

// All `gitStrict` invocations that fetch the base branch, with their global
// invocation order — used to prove the pre-merge re-check fetches a FRESH
// origin/base before re-checking (the load-bearing #207 ordering invariant).
function fetchBaseCalls() {
  return gitLib.gitStrict.mock.calls
    .map((c, i) => ({ cmd: c[0], order: gitLib.gitStrict.mock.invocationCallOrder[i] }))
    .filter((x) => typeof x.cmd === "string" && /^fetch origin main\b/.test(x.cmd));
}

// The push now goes through gitArgs (array form, no shell) — F2. Return the
// arg ARRAY of the `push` invocation (e.g. ["push","-u","origin","feature-x",
// "--force-with-lease=..."]).
function pushCall() {
  const call = gitLib.gitArgs.mock.calls.find(
    (c) => Array.isArray(c[0]) && c[0][0] === "push",
  );
  return call ? call[0] : undefined;
}

// The staging adds also go through gitArgs — return every `add` arg array.
function addCalls() {
  return gitLib.gitArgs.mock.calls
    .map((c) => c[0])
    .filter((a) => Array.isArray(a) && a[0] === "add");
}

beforeEach(() => {
  vi.clearAllMocks();
  // Restore the default happy-path implementations. clearAllMocks keeps a
  // mockReturnValue set by an earlier test (the repo-mode suite pins
  // "unknown" / "none"), so the mode is restored explicitly too.
  detectRepoMode.mockReturnValue("git");
  gitLib.currentBranch.mockReturnValue("feature-x");
  gitLib.headShort.mockReturnValue("abc1234");
  gitLib.dirtyState.mockReturnValue({ dirty: false, modified: [], untracked: [], lines: [] });
  gitLib.isWorktree.mockReturnValue(false);
  gitLib.isRebasedOnto.mockReturnValue(true);
  gitLib.detectDefaultBranch.mockReturnValue("main");
  gitLib.fileOverlap.mockReturnValue({ mergeBase: "base", branchFiles: [], baseFiles: [], overlap: [] });
  gitLib.syncLocalBranch.mockReturnValue({ updated: true, method: "fetch-refspec" });
  // Distinct-but-equal trees keyed by ref → postMergeTreeMatch is true ONLY when
  // the code looks up the two correct refs (HEAD and origin/main), not by accident.
  gitLib.treeOf.mockImplementation((ref) => (ref === "HEAD" ? "T1" : "T1"));
  // ls-remote --tags returns the alpha channel tag → tag already exists, skip creation path.
  gitLib.git.mockImplementation((cmd) =>
    cmd.includes("ls-remote --tags") ? "merge12ab\trefs/tags/alpha/v1.0.0" : "remoteSha",
  );
  gitLib.gitStrict.mockReturnValue("");
  // gitArgs handles staging adds, the remote-ref rev-parse, and the push (F1/F2).
  // Default: the rev-parse resolves to a remote sha (→ explicit lease); adds and
  // push return empty. Individual tests override for the brand-new-branch and
  // staging-failure paths.
  //
  // Base fetches and the channel-tag push take branch/tag names, so they run
  // as argv (gitArgs, no shell — AUD-C014); the reads with a name use gitTry.
  // Route both to the string fakes `gitStrict` / `git` ("fetch origin main",
  // "ls-remote --tags origin alpha/v1.0.0") so the ordering and failure
  // scenarios below stay readable.
  gitLib.gitArgs.mockImplementation((args, o) => {
    if (!Array.isArray(args)) return "";
    if (args[0] === "fetch" || (args[0] === "push" && !args.includes("-u"))) return gitLib.gitStrict(args.join(" "), o);
    return args[0] === "rev-parse" ? "remoteSha" : "";
  });
  gitLib.gitTry.mockImplementation((args, o) => gitLib.git(args.join(" "), o));
  ghLib.findExistingPR.mockReturnValue(null);
  ghLib.createPR.mockReturnValue({ number: 42, url: "https://example.com/pull/42" });
  ghLib.mergePR.mockReturnValue({ sha: "merge12", verified: true });
  ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [] });
  ghLib.deleteRemoteBranch.mockReturnValue({ ok: true, method: "gh-api" });
  scanConflictMarkers.mockReturnValue({ clean: true, scanned: 0, scope: "diff+worktree", offenders: [], repoOffenders: [], repoScanned: 0, repoTruncated: false });
});

describe("ship_release — requirement gate", () => {
  test("an own gap (partial, no waitsOn) refuses the merge before anything is pushed", async () => {
    const result = await handler(params({ validation: [
      { requirement: "Tooltip erscheint", status: "partial", evidence: "halb" },
      { requirement: "Live-Check", status: "partial", waitsOn: "deploy", evidence: "erst nach Restart" },
    ] }));
    expect(result.success).toBe(false);
    expect(result.reason).toBe("validation-gaps");
    expect(result.delivered).toBe("none");
    expect(result.gaps).toEqual([{ requirement: "Tooltip erscheint", reason: "open" }]);
    expect(ghLib.createPR).not.toHaveBeenCalled();
  });

  test("waitsOn pending blocks the ship too — the own review has not returned", async () => {
    const result = await handler(params({ validation: [{ requirement: "Review", status: "partial", waitsOn: "pending", evidence: "redteam läuft" }] }));
    expect(result.reason).toBe("validation-gaps");
  });

  test("only waiting requirements, or acceptGaps from the user, pass the gate", async () => {
    const waiting = await handler(params({ validation: [{ requirement: "Anhören", status: "partial", waitsOn: "user", evidence: "Clips gerendert" }] }));
    expect(waiting.reason).not.toBe("validation-gaps");
    const accepted = await handler(params({ acceptGaps: true, validation: [{ requirement: "R", status: "unmet" }] }));
    expect(accepted.reason).not.toBe("validation-gaps");
  });

  describe("fallback: no `validation` passed → the checkout's last card speaks", () => {
    const vg = createRequire(import.meta.url)("../../../hooks/lib/validation-gaps.js");
    const cwd = "/repo-fallback-" + process.pid;
    afterEach(() => vg.writeRepoOpen(cwd, []));

    test("an own gap on the last card refuses the merge, source 'card'", async () => {
      vg.writeRepoOpen(cwd, [{ requirement: "Tooltip", status: "partial", waitsOn: null, evidence: "halb" }]);
      const result = await handler(params({ cwd }));
      expect(result.reason).toBe("validation-gaps");
      expect(result.validationSource).toBe("card");
      expect(result.error).toMatch(/last completion card/);
      expect(ghLib.createPR).not.toHaveBeenCalled();
    });

    test("an explicit validation wins over the card copy", async () => {
      vg.writeRepoOpen(cwd, [{ requirement: "Tooltip", status: "partial", waitsOn: null, evidence: "halb" }]);
      const result = await handler(params({ cwd, validation: [{ requirement: "Tooltip", status: "met", evidence: "fertig" }] }));
      expect(result.reason).not.toBe("validation-gaps");
    });

    test("a card older than 12 h no longer blocks", () => {
      vg.writeRepoOpen(cwd, [{ requirement: "Tooltip", status: "partial", waitsOn: null }]);
      expect(vg.readRepoOpen(cwd)).toHaveLength(1);
      expect(vg.readRepoOpen(cwd, { now: Date.now() + vg.REPO_FLAG_MAX_AGE_MS + 1000 })).toBeNull();
    });

    test("no card copy → no gate (legacy callers keep working)", async () => {
      const result = await handler(params({ cwd }));
      expect(result.reason).not.toBe("validation-gaps");
    });
  });
});

describe("ship_release — unresolved conflict markers", () => {
  const dirty = {
    clean: false,
    scanned: 4,
    scope: "diff+worktree",
    offenders: [{ file: "CHANGELOG.md", count: 1, hits: [{ line: 109, marker: "|||||||" }] }],
  };

  test("blocks before anything is committed, pushed, PR'd or merged", async () => {
    scanConflictMarkers.mockReturnValue(dirty);
    const result = await handler(params({ commitMessage: "chore(release): v1.0.0" }));

    expect(result.success).toBe(false);
    expect(result.conflictMarkers).toEqual(dirty.offenders);
    expect(result.error).toMatch(/CHANGELOG\.md:109/);
    expect(result.error).toMatch(/Nothing was committed, pushed or merged/);
    // The whole point of gating here: the branch is still untouched.
    expect(result.commit).toBeUndefined();
    expect(result.pushed).toBeUndefined();
    expect(result.merged).toBeUndefined();
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(gitLib.gitArgs).not.toHaveBeenCalled();
  });

  test("runs AFTER preflight's own scan — catches a marker from the ship's rebase", async () => {
    // ship_preflight scans, then skill Step 1b rebases and resolves conflicts.
    // Only this gate sees what that resolution left behind.
    scanConflictMarkers.mockReturnValue(dirty);
    const result = await handler(params({ base: "main" }));
    expect(scanConflictMarkers).toHaveBeenCalledWith("/repo", { base: "main" });
    expect(result.success).toBe(false);
  });

  test("a clean scan does not disturb the happy path", async () => {
    const result = await handler(params());
    expect(result.success).toBe(true);
    expect(result.conflictMarkers).toBeUndefined();
    expect(result.merged).toBe("main");
  });
});

describe("ship_release — #207 parallel-change data-loss guards", () => {
  test("REGRESSION: base advancing during the CI-checks wait blocks the merge", async () => {
    // Phase-1 entry gate passes; Phase-2 pre-merge re-check fails — simulates a
    // parallel ship landing on main while we waited for CI checks.
    gitLib.isRebasedOnto.mockReturnValueOnce(true).mockReturnValueOnce(false);
    gitLib.fileOverlap.mockReturnValue({
      mergeBase: "base",
      branchFiles: ["a.js"],
      baseFiles: ["b.js"],
      overlap: [],
    });

    const res = await handler(params());

    expect(res.success).toBe(false);
    expect(res.rebaseRequired).toBe(true);
    expect(res.baseAdvancedDuringChecks).toBe(true);
    // The merge MUST NOT have happened — that is the whole point of #207.
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(res.error).toMatch(/no longer up to date|advanced/i);

    // The re-check must observe FRESH data: a second `fetch origin main` must
    // precede the second isRebasedOnto. Without this, a refactor could drop the
    // re-check's fetch and silently re-introduce the stale-ref overwrite vector.
    const fetches = fetchBaseCalls();
    expect(fetches.length).toBe(2);
    expect(fetches[1].order).toBeLessThan(gitLib.isRebasedOnto.mock.invocationCallOrder[1]);
  });

  test("REGRESSION: re-check survives the skipChecks bypass (hot-fix path)", async () => {
    // Hot-fix bypass skips the CI wait — but is exactly when a human is rushing
    // and a parallel ship is most likely to have landed. The Phase-2 re-check
    // MUST still fire. Guards against a refactor folding it into the checks block.
    gitLib.isRebasedOnto.mockReturnValueOnce(true).mockReturnValueOnce(false);

    const res = await handler(params({ skipChecks: true }));

    expect(res.checks.status).toBe("skipped");
    expect(res.success).toBe(false);
    expect(res.baseAdvancedDuringChecks).toBe(true);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(fetchBaseCalls().length).toBe(2);
  });

  test("REGRESSION: Phase-1 entry gate blocks a non-rebased branch before any push/PR/merge", async () => {
    // Both gates would fail — but Phase 1 must catch it FIRST, before push.
    // baseAdvancedDuringChecks stays undefined (the discriminator between the
    // two gates), and nothing reaches the network-mutating steps.
    gitLib.isRebasedOnto.mockReturnValue(false);

    const res = await handler(params());

    expect(res.success).toBe(false);
    expect(res.rebaseRequired).toBe(true);
    expect(res.baseAdvancedDuringChecks).toBeUndefined();
    expect(res.pushed).toBeUndefined();
    expect(pushCall()).toBeUndefined();
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    // Only the entry-gate fetch ran — the re-check is never reached.
    expect(fetchBaseCalls().length).toBe(1);
  });

  test("checks gate failure blocks the merge (fail-closed)", async () => {
    ghLib.watchPRChecks.mockReturnValue({
      status: "failed",
      checks: [],
      failed: [{ name: "build", link: "https://example.com/run/1" }],
      pending: [],
      error: "1 check(s) failed: build",
    });

    const res = await handler(params());

    expect(res.success).toBe(false);
    expect(res.checksBlocked).toBe(true);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    // Blocked before the re-check — only the entry-gate fetch ran.
    expect(fetchBaseCalls().length).toBe(1);
  });

  test("account-limited checks block with ciAccountLimited instead of a plain failure", async () => {
    ghLib.watchPRChecks.mockReturnValue({
      status: "failed",
      checks: [],
      failed: [{ name: "e2e", link: "https://github.com/o/r/actions/runs/1/job/2" }],
      pending: [],
      error: "1 check(s) failed: e2e",
    });
    limitsLib.classifyFailedChecks.mockReturnValueOnce({
      limited: true,
      kinds: ["artifact-quota"],
      checks: [{ name: "e2e", kind: "artifact-quota" }],
    });

    const res = await handler(params());

    expect(res.success).toBe(false);
    expect(res.checksBlocked).toBe(true);
    expect(res.checks.status).toBe("account-limited");
    expect(res.ciAccountLimited.kinds).toEqual(["artifact-quota"]);
    expect(res.error).toMatch(/skipChecks:true/);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  // #508 — watchPRChecks only reaches "no-checks" after riding out its grace
  // window; when it does, the reason must reach the release result instead of
  // a silent no-checks (release.js just relays the field watchPRChecks sets).
  test("surfaces noChecksReason from watchPRChecks instead of a silent no-checks", async () => {
    ghLib.watchPRChecks.mockReturnValue({
      status: "no-checks",
      checks: [],
      noChecksReason: "No CI checks reported within 90s of the push — proceeding as no-checks.",
    });

    const res = await handler(params());

    expect(res.success).toBe(true);
    expect(res.checks.status).toBe("no-checks");
    expect(res.checks.noChecksReason).toMatch(/No CI checks reported within/);
  });

  test("probe-error on checks is fail-closed (treated as block-worthy)", async () => {
    ghLib.watchPRChecks.mockReturnValue({ status: "probe-error", error: "gh auth failed" });

    const res = await handler(params());

    expect(res.success).toBe(false);
    expect(res.checksBlocked).toBe(true);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("existing CONFLICTING PR is refused before merge", async () => {
    ghLib.findExistingPR.mockReturnValue({ number: 7, url: "https://example.com/pull/7", mergeable: "CONFLICTING" });

    const res = await handler(params());

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/CONFLICTING/);
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("happy path: rebased at both gates → merge proceeds, tree matches the two correct refs", async () => {
    const res = await handler(params());

    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(ghLib.mergePR).toHaveBeenCalledTimes(1);
    // Both gates ran: entry + re-check.
    expect(gitLib.isRebasedOnto).toHaveBeenCalledTimes(2);
    expect(fetchBaseCalls().length).toBe(2);
    // The post-merge guard compares the two CORRECT, distinct refs (not HEAD↔HEAD).
    expect(gitLib.treeOf).toHaveBeenCalledWith("HEAD", expect.anything());
    expect(gitLib.treeOf).toHaveBeenCalledWith("origin/main", expect.anything());
    expect(res.postMergeTreeMatch).toBe(true);
    expect(res.postMergeWarning).toBeUndefined();
  });

  test("post-merge tree mismatch surfaces a non-fatal warning (parallel non-overlap merge)", async () => {
    // HEAD tree differs from origin/main tree after merge → a concurrent ship was
    // three-way merged in. The ship still succeeded (changes preserved), but the
    // skill is told to verify consistency.
    gitLib.treeOf.mockImplementation((ref) => (ref === "HEAD" ? "tree-head" : "tree-base"));

    const res = await handler(params());

    expect(res.success).toBe(true);
    expect(res.postMergeTreeMatch).toBe(false);
    expect(res.postMergeWarning).toMatch(/does not match|consistent/i);
  });

  test("a null tree (rev-parse failure) yields a non-fatal mismatch warning, not a false match", async () => {
    gitLib.treeOf.mockReturnValue(null);

    const res = await handler(params());

    expect(res.success).toBe(true);
    expect(res.postMergeTreeMatch).toBe(false);
    expect(res.postMergeWarning).toBeTruthy();
  });

  test("push uses an explicit lease pinned to the remote sha (not a bare lease)", async () => {
    await handler(params());

    const push = pushCall();
    expect(push).toBeDefined();
    // Array form (no shell): branch and lease are discrete args — F2.
    expect(push).toEqual(["push", "-u", "origin", "feature-x", "--force-with-lease=feature-x:remoteSha"]);
  });

  test("brand-new branch (no remote-tracking ref) falls back to a bare lease", async () => {
    gitLib.git.mockImplementation((cmd) =>
      cmd.includes("ls-remote --tags") ? "abc\trefs/tags/v1.0.0" : cmd.startsWith("diff") ? null : "",
    );
    // rev-parse --verify --quiet exits non-zero when the ref is absent → gitArgs
    // throws → treated as "no remote-tracking ref yet" → bare lease.
    gitLib.gitArgs.mockImplementation((args) => {
      if (Array.isArray(args) && args[0] === "rev-parse") throw new Error("ref absent");
      return "";
    });

    await handler(params());

    const push = pushCall();
    expect(push).toBeDefined();
    expect(push).toContain("--force-with-lease");
    expect(push.some((a) => a.startsWith("--force-with-lease="))).toBe(false);
  });
});

describe("ship_release — alpha channel tagging (ring model)", () => {
  test("creates annotated alpha/<tag> on origin/base, pushes, defers the GitHub Release", async () => {
    // First ls-remote (existence check) → empty; post-push verify → tag present.
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls === 1 ? "" : "abc\trefs/tags/alpha/v1.0.0";
      }
      return "remoteSha";
    });

    const res = await handler(params());

    expect(res.success).toBe(true);
    expect(res.tag).toBe("alpha/v1.0.0");
    expect(res.channel).toBe("alpha");
    expect(res.tagVerified).toBe(true);
    // Annotated tag with channel payload, created on the merge commit.
    const { execFileSync } = await import("node:child_process");
    const tagCall = execFileSync.mock.calls.find((c) => c[0] === "git" && c[1][0] === "tag");
    expect(tagCall).toBeDefined();
    expect(tagCall[1]).toEqual([
      "tag", "-a", "alpha/v1.0.0", "origin/main", "-m",
      expect.stringContaining('"channel":"alpha"'),
    ]);
    // No Release at ship time — promotion owns Releases (spec §3.1).
    expect(ghLib.createRelease).not.toHaveBeenCalled();
    expect(res.releaseDeferred).toBe(true);
  });

  test("tags the merge commit GitHub reported, not the moving origin/base tip", async () => {
    const full = "a".repeat(40);
    ghLib.mergePR.mockReturnValue({ sha: "merge12", fullSha: full, verified: true });
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls === 1 ? "" : "t\trefs/tags/alpha/v1.0.0";
      }
      return "remoteSha";
    });
    const res = await handler(params());
    expect(res.mergeSha).toBe("aaaaaaaa");
    const tagCall = execFileSync.mock.calls.find((c) => c[0] === "git" && c[1][0] === "tag");
    expect(tagCall[1].slice(0, 4)).toEqual(["tag", "-a", "alpha/v1.0.0", full]);
  });

  test("existing alpha tag on a DIFFERENT commit (bump none) → not verified, no false success", async () => {
    gitLib.git.mockImplementation((cmd) =>
      cmd.includes("ls-remote --tags")
        ? "t1\trefs/tags/alpha/v1.0.0\n" + "f".repeat(40) + "\trefs/tags/alpha/v1.0.0^{}"
        : "remoteSha");
    const res = await handler(params());
    expect(res.tagVerified).toBe(false);
    expect(res.tagWarning).toMatch(/points at ffffffff, not this merge/);
    expect(execFileSync.mock.calls.find((c) => c[0] === "git" && c[1]?.[0] === "tag")).toBeUndefined();
  });

  test("existing alpha tag on remote → skip creation, still verified", async () => {
    const res = await handler(params());
    expect(res.tagVerified).toBe(true);
    expect(res.tagWarning).toMatch(/alpha\/v1\.0\.0 already exists/);
    const { execFileSync } = await import("node:child_process");
    expect(execFileSync.mock.calls.find((c) => c[0] === "git" && c[1]?.[0] === "tag")).toBeUndefined();
  });

  test("intermediate merge still skips tagging entirely", async () => {
    const res = await handler(params({ base: "feat/parent" }));
    expect(res.tag).toBeNull();
    expect(res.tagSkipped).toMatch(/intermediate/);
    expect(ghLib.createRelease).not.toHaveBeenCalled();
  });
});

// #372 — an automated caller omitted `tag` and the tool merged silently with no
// ring tag: main moved ahead of every ring, ship_promote had nothing to promote,
// and the result read all-green. Omitted now defaults from the version file;
// explicit null stays an opt-out but is reported, never silent.
describe("ship_release — tag default from the version file (#372)", () => {
  function untaggedRemote() {
    // existence check → empty; post-push verify → the defaulted tag is there.
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls === 1 ? "" : "abc	refs/tags/alpha/v2.3.4";
      }
      return "remoteSha";
    });
  }

  test("tag omitted on a final merge → v<version> from the version file, flagged tagDefaulted", async () => {
    untaggedRemote();
    const p = params(); delete p.tag;
    const res = await handler(p);
    expect(res.success).toBe(true);
    expect(readVersion).toHaveBeenCalledWith("/repo", []);
    expect(res.tag).toBe("alpha/v2.3.4");
    expect(res.channel).toBe("alpha");
    expect(res.tagDefaulted).toBe(true);
    expect(res.tagSkipped).toBeUndefined();
    const { execFileSync } = await import("node:child_process");
    const tagCall = execFileSync.mock.calls.find((c) => c[0] === "git" && c[1][0] === "tag");
    expect(tagCall[1]).toEqual([
      "tag", "-a", "alpha/v2.3.4", "origin/main", "-m",
      expect.stringContaining('"version":"2.3.4"'),
    ]);
  });

  test("I1: bump none → no ring tag, tagSkipped + tagSkipReason the card shows", async () => {
    const p = params({ bump: "none" }); delete p.tag;
    const res = await handler(p);
    expect(res.success).toBe(true);
    expect(res.tag).toBeNull();
    expect(res.tagSkipped).toBe(true);
    expect(res.tagSkipReason).toMatch(/bump: none — version unchanged \(v2\.3\.4\)/);
    expect(res.tagWarning).toMatch(/No ring tag created — bump: none/);
    const { execFileSync } = await import("node:child_process");
    expect(execFileSync.mock.calls.find((c) => c[0] === "git" && c[1][0] === "tag")).toBeUndefined();
  });

  test("bump none, but the branch raised the version itself → tagged like any release", async () => {
    baseVersionOf.mockReturnValueOnce("2.3.3");
    const p = params({ bump: "none" }); delete p.tag;
    const res = await handler(p);
    expect(res.tag).toBe("alpha/v2.3.4");
    expect(res.tagSkipReason).toBeUndefined();
  });

  test("bump none and the base has the same version → still no tag", async () => {
    baseVersionOf.mockReturnValueOnce("2.3.4");
    const p = params({ bump: "none" }); delete p.tag;
    expect((await handler(p)).tagSkipReason).toMatch(/version unchanged/);
  });

  test("I1: bump none from this ship's checkpoint applies without the param, even over an explicit tag", async () => {
    const cpDir = mkdtempSync(join(tmpdir(), "rel-bump-"));
    try {
      const cp = createRequire(import.meta.url)("../../../hooks/lib/ship-checkpoint.js");
      cp.recordShipStep("ship_preflight", { cwd: cpDir }, { ready: true, branch: "feat/x", base: "main" });
      cp.recordShipStep("ship_version_bump", { cwd: cpDir, bump: "none" }, { success: true, bump: "none", vOld: "2.3.4", vNew: "2.3.4" });
      const res = await handler(params({ cwd: cpDir, tag: "v2.3.4" }));
      expect(res.tagSkipped).toBe(true);
      expect(res.tagSkipReason).toMatch(/bump: none/);
    } finally { rmSync(cpDir, { recursive: true, force: true }); }
  });

  test("explicit tag wins over the version file and is not flagged as defaulted", async () => {
    const res = await handler(params({ tag: "v9.9.9" }));
    expect(res.tag).toBe("alpha/v9.9.9");
    expect(res.tagDefaulted).toBeUndefined();
    expect(readVersion).not.toHaveBeenCalled();
  });

  test("explicit tag: null on a final merge → no tag, but tagSkipped + tagWarning name the gap", async () => {
    const res = await handler(params({ tag: null }));
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.tag).toBeNull();
    expect(res.tagSkipped).toBe(true);
    expect(res.tagWarning).toMatch(/tag: null/);
    expect(res.tagWarning).toMatch(/ship_promote has nothing to promote/);
    expect(readVersion).not.toHaveBeenCalled();
    const { execFileSync } = await import("node:child_process");
    expect(execFileSync.mock.calls.find((c) => c[0] === "git" && c[1]?.[0] === "tag")).toBeUndefined();
  });

  // #694: a JSON client delivered the opt-out as the string "null" and the
  // tool pushed refs/tags/alpha/null with tagVerified: true.
  for (const raw of ["null", "NULL", "", "   ", "undefined"]) {
    test(`tag ${JSON.stringify(raw)} on a final merge is the opt-out, never an alpha/<junk> tag`, async () => {
      const res = await handler(params({ tag: raw }));
      expect(res.success).toBe(true);
      expect(res.tag).toBeNull();
      expect(res.tagSkipped).toBe(true);
      expect(res.tagVerified).toBeUndefined();
      expect(readVersion).not.toHaveBeenCalled();
      const { execFileSync } = await import("node:child_process");
      const gitCalls = execFileSync.mock.calls.filter((c) => c[0] === "git");
      expect(gitCalls.find((c) => c[1]?.[0] === "tag")).toBeUndefined();
      expect(gitCalls.flatMap((c) => c[1] || []).join(" ")).not.toMatch(/alpha\//);
    });
  }

  test("tag omitted but no version file → merge still succeeds, tagSkipped + warning name the missing file", async () => {
    readVersion.mockReturnValueOnce({ version: null, type: null, file: null });
    const p = params(); delete p.tag;
    const res = await handler(p);
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.tag).toBeNull();
    expect(res.tagSkipped).toBe(true);
    expect(res.tagWarning).toMatch(/no version file/);
    expect(res.tagDefaulted).toBeUndefined();
  });

  test("tag omitted on an intermediate merge → no version-file read, deferred as before", async () => {
    const p = params({ base: "feat/parent" }); delete p.tag;
    const res = await handler(p);
    expect(res.tag).toBeUndefined();
    expect(res.tagSkipped).toBeUndefined();
    expect(readVersion).not.toHaveBeenCalled();
  });
});

// F1 — the commitMessage staging path (previously untested: every case above
// passes commitMessage:null). Staging goes through gitArgs (array form, no
// shell) so a path with a space/metachar cannot word-split, and a failed
// `git add` THROWS to abort the ship instead of being swallowed as null while
// includedUntracked falsely reports success.
describe("ship_release — commitMessage staging (F1: no silent drop)", () => {
  test("untracked path containing a space is staged as ONE pathspec and recorded", async () => {
    gitLib.dirtyState.mockReturnValue({
      dirty: true,
      modified: [],
      untracked: ["new file with space.txt"],
      lines: ["?? new file with space.txt"],
    });

    const res = await handler(params({ commitMessage: "chore: add file" }));

    expect(res.success).toBe(true);
    // The space-containing path is a SINGLE argument — never split by a shell.
    expect(addCalls()).toContainEqual(["add", "--", ":/new file with space.txt"]);
    // includedUntracked reflects a file that was ACTUALLY staged.
    expect(res.includedUntracked).toEqual(["new file with space.txt"]);
    expect(ghLib.mergePR).toHaveBeenCalledTimes(1);
  });

  test("modified files are staged via `git add -u :/` (array form)", async () => {
    gitLib.dirtyState.mockReturnValue({
      dirty: true,
      modified: ["src/a.js"],
      untracked: [],
      lines: [" M src/a.js"],
    });

    const res = await handler(params({ commitMessage: "chore: edit" }));

    expect(res.success).toBe(true);
    expect(addCalls()).toContainEqual(["add", "-u", ":/"]);
  });

  test("a failed untracked `git add` ABORTS the ship — no commit, no merge, no false includedUntracked", async () => {
    gitLib.dirtyState.mockReturnValue({
      dirty: true,
      modified: [],
      untracked: ["weird&name.txt"],
      lines: ["?? weird&name.txt"],
    });
    // Simulate git add failing (the exact silent-drop vector: an add that fails
    // must not be swallowed). gitArgs THROWS → handler try/catch aborts.
    gitLib.gitArgs.mockImplementation((args) => {
      if (Array.isArray(args) && args[0] === "add") throw new Error("fatal: pathspec did not match");
      if (Array.isArray(args) && args[0] === "rev-parse") return "remoteSha";
      return "";
    });

    const res = await handler(params({ commitMessage: "chore: add weird" }));

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/pathspec|did not match/i);
    // Aborted BEFORE push/merge — the file is not silently dropped into a commit.
    expect(res.includedUntracked).toBeUndefined();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(pushCall()).toBeUndefined();
  });

  test("a failed `git add -u` (modified) ABORTS the ship rather than committing a partial tree", async () => {
    gitLib.dirtyState.mockReturnValue({
      dirty: true,
      modified: ["src/a.js"],
      untracked: [],
      lines: [" M src/a.js"],
    });
    gitLib.gitArgs.mockImplementation((args) => {
      if (Array.isArray(args) && args[0] === "add") throw new Error("fatal: unable to stage");
      if (Array.isArray(args) && args[0] === "rev-parse") return "remoteSha";
      return "";
    });

    const res = await handler(params({ commitMessage: "chore: edit" }));

    expect(res.success).toBe(false);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });
});

describe("ship_release — git status unreadable (dirtyState.error)", () => {
  test("with commitMessage: fails with 'git status failed' and 'Nothing was committed', nothing runs", async () => {
    gitLib.dirtyState.mockReturnValue({ dirty: true, error: "timed out", modified: [], untracked: [], lines: [] });

    const res = await handler(params({ commitMessage: "chore(release): v1.0.0" }));

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/git status failed/);
    expect(res.error).toMatch(/Nothing was committed/);
    expect(res.commit).toBeUndefined();
    expect(addCalls()).toEqual([]);
    expect(execFileSync).not.toHaveBeenCalledWith("git", expect.arrayContaining(["commit"]), expect.anything());
    expect(pushCall()).toBeUndefined();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(ghLib.createPR).not.toHaveBeenCalled();
  });

  test("without commitMessage: fails with 'cannot prove the working tree is clean'", async () => {
    gitLib.dirtyState.mockReturnValue({ dirty: true, error: "timed out", modified: [], untracked: [], lines: [] });

    const res = await handler(params({ commitMessage: null }));

    expect(res.success).toBe(false);
    expect(res.error).toMatch(/cannot prove the working tree is clean/);
    expect(res.commit).toBeUndefined();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(pushCall()).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// #251 — the channel-tag verification must not trust one negative read
// ---------------------------------------------------------------------------

describe("ship_release — #251 channel-tag verification", () => {
  test("a verification that lags once still reports tagVerified", async () => {
    // ls-remote calls: 1 = existence check (empty → create), 2 = first verify
    // (still empty, replica lag), 3 = second verify (tag visible).
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls >= 3 ? "abc\trefs/tags/alpha/v1.0.0" : "";
      }
      return "remoteSha";
    });

    const res = await handler(params({ tagVerifyAttempts: 3 }));
    expect(res.success).toBe(true);
    expect(res.tagVerified).toBe(true);
    expect(res.tagError).toBeUndefined();
  });

  test("a tag genuinely absent after every attempt stays unverified", async () => {
    gitLib.git.mockImplementation((cmd) => (cmd.includes("ls-remote --tags") ? "" : "remoteSha"));
    const res = await handler(params({ tagVerifyAttempts: 2 }));
    expect(res.success).toBe(true); // tag trouble never fails the ship
    expect(res.tagVerified).toBe(false);
  });

  test("the existence check is an exact ref — a tail-matching sibling does not count", async () => {
    // `ls-remote --tags origin alpha/v1.0.0` tail-matches per PATH COMPONENT,
    // so real git can return `refs/tags/hotfix/alpha/v1.0.0` for this query.
    // The old substring check (`out.includes("alpha/v1.0.0")`) said "already
    // exists" and skipped creation; the exact-ref check must not. Picking a ref
    // real git can actually produce is what makes this test discriminating —
    // a made-up line both checks reject would prove nothing.
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls === 1
          ? "abc\trefs/tags/hotfix/alpha/v1.0.0" // sibling only — channel tag absent
          : "abc\trefs/tags/alpha/v1.0.0";
      }
      return "remoteSha";
    });

    const res = await handler(params());
    expect(res.tagWarning).toBeUndefined(); // did NOT mistake the sibling for the channel tag
    const { execFileSync } = await import("node:child_process");
    const tagCall = execFileSync.mock.calls.find((c) => c[0] === "git" && c[1][0] === "tag");
    expect(tagCall).toBeDefined();
    expect(tagCall[1][2]).toBe("alpha/v1.0.0");
    expect(res.tagVerified).toBe(true);
  });

  test("an unreadable remote is not silently read as 'tag absent'", async () => {
    // git() returns null on a transient failure. The existence read is retried,
    // and a persisting null is reported rather than assumed to mean "absent".
    gitLib.git.mockImplementation((cmd) => (cmd.includes("ls-remote --tags") ? null : "remoteSha"));
    const res = await handler(params({ tagVerifyAttempts: 2 }));
    expect(res.success).toBe(true); // tag trouble never fails the ship
    expect(res.tagWarning).toMatch(/Could not read remote tags/);
    expect(res.tagVerified).toBe(false);
  });

  test("the channel-tag push gets the 60s timeout, not the 15s default", async () => {
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls === 1 ? "" : "abc\trefs/tags/alpha/v1.0.0";
      }
      return "remoteSha";
    });

    await handler(params());
    const push = gitLib.gitStrict.mock.calls.find((c) => c[0] === "push origin alpha/v1.0.0");
    expect(push).toBeDefined();
    expect(push[1]).toMatchObject({ timeout: 60000 });
  });
});

// #398 — the merge is the one irreversible step; the result must be truthful
// about merge and tag SEPARATELY whatever fails after it.
describe("ship_release — #398 post-merge truth contract", () => {
  // Existence read empty → create path (tag + push + verify).
  // `reads`: how often the tag is read as absent — a cloud ship also looks right before the merge.
  function createPathLsRemote(reads = 1) {
    let lsCalls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) {
        lsCalls += 1;
        return lsCalls <= reads ? "" : "abc\trefs/tags/alpha/v1.0.0";
      }
      return "remoteSha";
    });
  }

  test("happy path carries mergeSha from the mergePR contract and no merge warning", async () => {
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.mergeSha).toBe("merge12");
    expect(res.mergeWarning).toBeUndefined();
    expect(res.mergeVerified).toBeUndefined();
  });

  test("REGRESSION: merged but post-merge fetch failed → merged + recovered mergeSha + tag still created", async () => {
    // mergePR landed the merge, then its fetch/rev-parse timed out (the #398
    // ETIMEDOUT). The handler must re-fetch, recover the sha, and still tag.
    ghLib.mergePR.mockReturnValue({ sha: null, verified: true, warning: "merged, but origin/main could not be fetched/resolved after 3 attempts (ETIMEDOUT) — mergeSha unknown" });
    createPathLsRemote();
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) return "rec0ver1\trefs/tags/alpha/v1.0.0";
      if (cmd.startsWith("rev-parse --short origin/main")) return "rec0ver\n";
      return "remoteSha";
    });

    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.mergeSha).toBe("rec0ver");
    expect(res.mergeWarning).toMatch(/ETIMEDOUT/);
    expect(res.tag).toBe("alpha/v1.0.0");
    expect(res.tagVerified).toBe(true);
  });

  test("merged but origin/base never readable → merged reported, tag explicitly SKIPPED (never a stale-ref tag)", async () => {
    ghLib.mergePR.mockReturnValue({ sha: null, verified: true, warning: "merged, but origin/main could not be fetched" });
    // The pre-merge fetches also go through gitStrict — let the first two (entry
    // gate + pre-merge re-check) succeed, fail every fetch after the merge.
    let fetches = 0;
    gitLib.gitStrict.mockImplementation((cmd) => {
      if (/^fetch origin main\b/.test(cmd)) {
        fetches += 1;
        if (fetches > 2) throw new Error("spawnSync git ETIMEDOUT");
      }
      return "";
    });

    const res = await handler(params({ tagVerifyAttempts: 2 }));
    expect(res.merged).toBe("main");
    expect(res.mergeSha).toBeNull();
    expect(res.tagSkipped).toBe(true);
    expect(res.tagVerified).toBe(false);
    expect(res.tagWarning).toMatch(/NOT created .*stale ref/);
    // No tag object was created on a ref we could not refresh.
    const tagCall = execFileSync.mock.calls.find((c) => c[0] === "git" && c[1][0] === "tag");
    expect(tagCall).toBeUndefined();
  });

  test("an unverified merge (state unreadable) is surfaced as mergeVerified:false, not hidden", async () => {
    ghLib.mergePR.mockReturnValue({ sha: "merge12", verified: false, warning: "merge command succeeded but PR state could not be verified after 3 attempts" });
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.mergeVerified).toBe(false);
    expect(res.mergeWarning).toMatch(/could not be verified/);
  });

  test("a throw in a post-merge step keeps merged + mergeSha and names the failed step", async () => {
    gitLib.syncLocalBranch.mockImplementation(() => { throw new Error("spawnSync cmd.exe ETIMEDOUT"); });
    const res = await handler(params());
    expect(res.success).toBe(false);
    expect(res.merged).toBe("main");
    expect(res.mergeSha).toBe("merge12");
    expect(res.postMergeError).toMatch(/ETIMEDOUT/);
    expect(res.error).toMatch(/PR merged into main \(merge12\) — a post-merge step failed/);
    // A tag field exists so the ring gap is visible.
    expect(res.tagSkipped).toBe(true);
    expect(res.tagVerified).toBe(false);
  });

  test("a mergePR throw (merge provably not done) still yields NO merged field", async () => {
    ghLib.mergePR.mockImplementation(() => { throw new Error("PR #42 merge failed: not mergeable"); });
    const res = await handler(params());
    expect(res.success).toBe(false);
    expect(res.merged).toBeUndefined();
    expect(res.postMergeError).toBeUndefined();
    expect(res.error).toMatch(/not mergeable/);
  });

  test("the tag push is retried on its own before giving up", async () => {
    createPathLsRemote();
    let pushes = 0;
    gitLib.gitStrict.mockImplementation((cmd) => {
      if (cmd === "push origin alpha/v1.0.0") {
        pushes += 1;
        if (pushes === 1) throw new Error("spawnSync git ETIMEDOUT");
      }
      return "";
    });
    const res = await handler(params({ tagVerifyAttempts: 3 }));
    expect(pushes).toBe(2);
    expect(res.tag).toBe("alpha/v1.0.0");
    expect(res.tagVerified).toBe(true);
    expect(res.tagError).toBeUndefined();
  });

  test("tag-on-version.yml tagged the merge first: the refused push takes that tag, no error", async () => {
    let ls = 0;
    gitLib.git.mockImplementation((cmd) => {
      if (cmd.includes("ls-remote --tags")) return ++ls === 1 ? "" : "0b1ec7\trefs/tags/alpha/v1.0.0\nmergeSha\trefs/tags/alpha/v1.0.0^{}";
      if (cmd === "rev-parse alpha/v1.0.0^{commit}") return "mergeSha\n";
      return "remoteSha";
    });
    let pushes = 0;
    gitLib.gitStrict.mockImplementation((cmd) => {
      if (cmd === "push origin alpha/v1.0.0") { pushes += 1; throw new Error("! [rejected] alpha/v1.0.0 (already exists)"); }
      return "";
    });
    const res = await handler(params({ tagVerifyAttempts: 3 }));
    expect(pushes).toBe(1);
    expect(res.tagVerified).toBe(true);
    expect(res.tagError).toBeUndefined();
  });

  test("a tag push that fails every attempt is reported as tagError with merged intact", async () => {
    createPathLsRemote();
    gitLib.gitStrict.mockImplementation((cmd) => {
      if (cmd === "push origin alpha/v1.0.0") throw new Error("remote hung up");
      return "";
    });
    const res = await handler(params({ tagVerifyAttempts: 2 }));
    expect(res.success).toBe(true); // tag trouble never fails the ship
    expect(res.merged).toBe("main");
    expect(res.tagVerified).toBe(false);
    expect(res.tagError).toMatch(/tag push failed after 2 attempts/);
  });

  // #566: a permission refusal fails the same on every retry — one attempt,
  // then a copy-ready hand-off for the owner, the merge untouched.
  test("a tag push refused with 403 is not retried and hands the owner the tag commands", async () => {
    createPathLsRemote();
    let pushes = 0;
    gitLib.gitStrict.mockImplementation((cmd) => {
      if (cmd === "push origin alpha/v1.0.0") {
        pushes += 1;
        throw new Error("remote: Permission to o/r.git denied to bot. fatal: unable to access: The requested URL returned error: 403");
      }
      return "";
    });
    const res = await handler(params({ tagVerifyAttempts: 4 }));
    expect(pushes).toBe(1);
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.tagVerified).toBe(false);
    expect(res.tagError).toMatch(/refused \(permission\) — not retried/);
    const h = res.tagHandoff;
    expect(h.permanent).toBe(true);
    expect(h.commands).toEqual([
      "git fetch origin main",
      `git tag -a alpha/v1.0.0 ${res.mergeSha} -m '{"channel":"alpha","version":"1.0.0"}'`,
      "git push origin alpha/v1.0.0",
      "git ls-remote --tags origin alpha/v1.0.0",
    ]);
    expect(h.note).toMatch(/lightweight/);
    expect(h.note).toMatch(/Everything up-to-date/);
    expect(h.gates).toMatch(/promotion/);
  });

  test("a transient push failure keeps retrying and still carries a hand-off", async () => {
    createPathLsRemote();
    gitLib.gitStrict.mockImplementation((cmd) => {
      if (cmd === "push origin alpha/v1.0.0") throw new Error("remote hung up");
      return "";
    });
    const res = await handler(params({ tagVerifyAttempts: 2 }));
    expect(res.tagHandoff.permanent).toBe(false);
    expect(res.tagHandoff.commands).toHaveLength(4);
  });

  // #1212: a cloud session cannot push the tag; the repo's tag-on-version.yml can.
  describe("cloud session tag via CI workflow (#1212)", () => {
    const refuse = () => gitLib.gitStrict.mockImplementation((cmd) => {
      if (cmd === "push origin alpha/v1.0.0") throw new Error("fatal: unexpected disconnect while reading sideband packet");
      return "";
    });
    const withWorkflow = (present) => nodeFs.existsSync.mockImplementation((p, ...r) =>
      /tag-on-version\.yml$/.test(String(p)) ? present : fsOrig.existsSync(p, ...r));
    beforeEach(() => { process.env.CLAUDE_CODE_REMOTE = "true"; ghLib.getRemoteTagRest.mockReset(); });
    afterEach(() => { delete process.env.CLAUDE_CODE_REMOTE; nodeFs.existsSync.mockImplementation((...a) => fsOrig.existsSync(...a)); });

    test("workflow present, poll finds the tag: verified, no hand-off", async () => {
      createPathLsRemote(2); refuse(); withWorkflow(true);
      ghLib.getRemoteTagRest.mockReturnValueOnce({ exists: false }).mockReturnValue({ exists: true, sha: "abc" });
      const res = await handler(params({ tagPollAttempts: 3, tagPollDelayMs: 0 }));
      expect(res.success).toBe(true);
      expect(res.tagVerified).toBe(true);
      expect(res.tagCreatedBy).toBe("ci");
      expect(res.tagHandoff).toBeUndefined();
      expect(res.tagError).toBeUndefined();
      expect(ghLib.getRemoteTagRest).toHaveBeenCalledWith("alpha/v1.0.0", expect.anything(), { commit: true });
      expect(ghLib.getRemoteTagRest).toHaveBeenCalledTimes(2);
    });

    test("the tag the poll finds belongs to another merge: not verified, not handed out as commands", async () => {
      createPathLsRemote(2); refuse(); withWorkflow(true);
      ghLib.mergePR.mockReturnValueOnce({ sha: "a".repeat(7), verified: true, fullSha: "a".repeat(40) });
      gitLib.git.mockImplementation((cmd) => (cmd.includes("ls-remote --tags") ? "" : cmd.includes("--is-ancestor") ? null : "remoteSha"));
      ghLib.getRemoteTagRest.mockReturnValue({ exists: true, sha: "t", commit: "b".repeat(40) });
      const res = await handler(params({ tagPollAttempts: 3, tagPollDelayMs: 0 }));
      expect(res.merged).toBe("main");
      expect(res.tagVerified).toBe(false);
      expect(res.tagWarning).toMatch(/points at bbbbbbbb, not this merge \(aaaaaaaa\)/);
      expect(res.tagHandoff).toBeUndefined();
    });

    test("workflow present, tag never appears: polls the budget, then the hand-off", async () => {
      createPathLsRemote(2); refuse(); withWorkflow(true);
      ghLib.getRemoteTagRest.mockReturnValue({ exists: false });
      const res = await handler(params({ tagPollAttempts: 3, tagPollDelayMs: 0 }));
      expect(ghLib.getRemoteTagRest).toHaveBeenCalledTimes(3);
      expect(res.tagVerified).toBe(false);
      expect(res.tagHandoff.workflowNote).toMatch(/tag-on-version\.yml/);
      expect(res.tagHandoff.setupOffer).toBeUndefined();
    });

    test("workflow missing: hand-off plus the Tag-Workflow einrichten reply, no polling", async () => {
      createPathLsRemote(2); refuse(); withWorkflow(false);
      const res = await handler(params({ tagPollDelayMs: 0 }));
      expect(ghLib.getRemoteTagRest).not.toHaveBeenCalled();
      expect(res.tagVerified).toBe(false);
      expect(res.tagHandoff.commands).toHaveLength(4);
      expect(res.tagHandoff.setupOffer.reply).toBe("Tag-Workflow einrichten");
    });
  });

  test("a successful tag push carries no hand-off", async () => {
    createPathLsRemote();
    const res = await handler(params());
    expect(res.tagVerified).toBe(true);
    expect(res.tagHandoff).toBeUndefined();
  });
});

// A PR title a few characters over budget used to be a hard schema reject, and
// the reject landed here — after preflight, build and the version bump had
// already committed. The ship died with the version raised and no PR to show
// for it, which reads as a crash rather than as "your title was too long".
describe("ship_release — over-long PR title is clamped, never fatal", () => {
  const LONG = "fix(ship): clamp over-long PR titles on a word boundary instead of aborting the entire release pipeline";

  test("an over-long title still ships and reports what was cut", async () => {
    const res = await handler(params({ title: LONG }));

    expect(res.success).toBe(true);
    expect(res.titleClamped).toEqual({
      original: LONG,
      applied: expect.any(String),
      max: PR_TITLE_MAX,
    });
    expect(res.titleClamped.applied.length).toBeLessThanOrEqual(PR_TITLE_MAX);
  });

  test("the PR is created with the clamped title, not the raw one", async () => {
    await handler(params({ title: LONG }));

    const [prArgs] = ghLib.createPR.mock.calls.at(-1);
    expect(prArgs.title.length).toBeLessThanOrEqual(PR_TITLE_MAX);
    expect(prArgs.title).not.toBe(LONG);
    // Word boundary, so the conventional-commit prefix survives intact.
    expect(prArgs.title.startsWith("fix(ship): clamp over-long PR titles")).toBe(true);
  });

  test("a title within budget is passed through untouched and not reported", async () => {
    const res = await handler(params({ title: "fix(ship): short enough" }));

    expect(res.titleClamped).toBeUndefined();
    expect(ghLib.createPR.mock.calls.at(-1)[0].title).toBe("fix(ship): short enough");
  });
});

describe("repo modes without a usable origin", () => {
  test("git-no-remote: commits, merges locally into base and tags locally — no push, no PR", async () => {
    detectRepoMode.mockReturnValue("git-no-remote");
    gitLib.dirtyState.mockReturnValue({ dirty: true, modified: ["package.json"], untracked: [], lines: [] });

    const result = await handler(params({ commitMessage: "chore(release): v1.0.0" }));

    expect(result.commit).toBe("abc1234");
    expect(localMergeLib.localMerge).toHaveBeenCalledWith(expect.objectContaining({
      branch: "feature-x", base: "main", strategy: "squash", cwd: "/repo",
    }));
    expect(result.success).toBe(true);
    expect(result.merged).toBe("main");
    expect(result.mergeSha).toBe("deadbeef");
    expect(result.delivered).toBe("local-merge");
    expect(result.pushed).toBe(false);
    expect(result.tag).toBe("alpha/v1.0.0");
    expect(result.tagLocal).toBe(true);
    expect(localMergeLib.localTag).toHaveBeenCalledWith(expect.objectContaining({ tag: "alpha/v1.0.0", sha: "deadbeef" }));
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("git-no-remote: a base that moved ahead asks for a rebase and reports no merge", async () => {
    detectRepoMode.mockReturnValue("git-no-remote");
    localMergeLib.localMerge.mockImplementationOnce(() => {
      throw new localMergeLib.LocalMergeError("rebase-required", "'main' has commits that 'feature-x' does not contain. Rebase first: git rebase main");
    });
    const result = await handler(params({ commitMessage: "chore(release): v1.0.0" }));
    expect(result.success).toBe(false);
    expect(result.rebaseRequired).toBe(true);
    expect(result.merged).toBeNull();
    expect(result.delivered).toBe("local-commit-only");
    expect(result.error).toMatch(/git rebase main/);
  });

  test("git-no-remote: COMMITS the pending work before landing it", async () => {
    // Regression: this used to return before the commit block while still
    // reporting success + delivered:"local-commit-only", so the version bump
    // and CHANGELOG edits were abandoned in the working tree while the
    // pipeline claimed the work had been delivered.
    detectRepoMode.mockReturnValue("git-no-remote");
    gitLib.dirtyState.mockReturnValue({
      dirty: true, modified: ["package.json"], untracked: [], lines: [],
    });

    const result = await handler(params({ commitMessage: "chore(release): v1.0.0" }));

    // The commit actually happened.
    expect(execFileSync).toHaveBeenCalledWith(
      "git",
      ["commit", "-m", "chore(release): v1.0.0"],
      expect.objectContaining({ cwd: "/repo" }),
    );
    expect(result.commit).toBe("abc1234");

    // ...and the report is honest about what did NOT happen.
    expect(result.success).toBe(true);
    expect(result.reason).toBe("no-remote");
    expect(result.pushed).toBe(false);

    // Nothing that needs an origin was attempted.
    expect(gitLib.gitArgs).not.toHaveBeenCalledWith(
      expect.arrayContaining(["push"]),
      expect.anything(),
    );
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("git-foreign-root: refuses outright, commits nothing", async () => {
    detectRepoMode.mockReturnValue("git-foreign-root");

    const result = await handler(params({ commitMessage: "chore(release): v1.0.0" }));

    expect(result.success).toBe(false);
    expect(result.reason).toBe("foreign-repo-root");
    expect(result.delivered).toBe("none");
    expect(execFileSync).not.toHaveBeenCalledWith("git", ["commit", "-m", "chore(release): v1.0.0"], expect.anything());
  });

  test("file-only: nothing is delivered and nothing is claimed", async () => {
    detectRepoMode.mockReturnValue("none");

    const result = await handler(params());

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("file-only-mode");
    expect(result.delivered).toBe("none");
    expect(result.merged).toBeUndefined();
  });

  test("timed-out probe: a loud failure, never a skipped success (#411)", async () => {
    detectRepoMode.mockReturnValue("unknown");

    const result = await handler(params());

    expect(result.success).toBe(false);
    expect(result.skipped).toBe(false);
    expect(result.reason).toBe("git-probe-timeout");
    expect(result.error).toMatch(/ETIMEDOUT/);
    expect(result.merged).toBeUndefined();
    expect(execFileSync).not.toHaveBeenCalledWith("git", ["commit", "-m", "chore(release): v1.0.0"], expect.anything());
  });
});

// #442 — in a worktree `gh pr merge --delete-branch` is skipped (gh would try
// to check out base locally), so the merged head stayed on origin: 10/10
// Desktop ships left their remote branch behind, 34 stale claude/* heads on
// one consumer. ship_release now deletes the remote head itself after the
// merge and drops the stale remote-tracking ref (the next push pins its lease
// to it). Reported, never thrown — the merge already landed.
describe("ship_release — remote branch deletion in worktrees (#442)", () => {
  const updateRefCalls = () =>
    gitLib.gitArgs.mock.calls.map((c) => c[0]).filter((a) => Array.isArray(a) && a[0] === "update-ref");

  test("worktree ship: merge skips --delete-branch, the head is deleted on origin afterwards, tracking ref dropped", async () => {
    gitLib.isWorktree.mockReturnValue(true);
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(ghLib.mergePR).toHaveBeenCalledWith(42, "main", expect.anything(), expect.objectContaining({ skipDeleteBranch: true }));
    expect(ghLib.deleteRemoteBranch).toHaveBeenCalledTimes(1);
    expect(ghLib.deleteRemoteBranch).toHaveBeenCalledWith("feature-x", expect.objectContaining({ expectSha: ghLib.mergePR.mock.calls[0][3].headSha }));
    expect(res.remoteBranchDeleted).toBe(true);
    expect(res.remoteBranchWarning).toBeUndefined();
    expect(updateRefCalls()).toEqual([["update-ref", "-d", "refs/remotes/origin/feature-x"]]);
  });

  test("final ship sweeps merged-in sub-branches (#876); an intermediate merge does not", async () => {
    const sub = await import("../lib/sub-branches.js");
    sub.pruneMergedSubBranches.mockClear();
    sub.pruneMergedSubBranches.mockReturnValueOnce({ deleted: [{ name: "feature-x-b1", where: "remote" }], kept: [] });
    const res = await handler(params());
    expect(sub.pruneMergedSubBranches).toHaveBeenCalledWith(expect.objectContaining({ branch: "feature-x", defaultBranch: "main" }), expect.anything());
    expect(res.subBranchesDeleted).toEqual(["feature-x-b1"]);
    sub.pruneMergedSubBranches.mockClear();
    await handler(params({ base: "integ" }));
    expect(sub.pruneMergedSubBranches).not.toHaveBeenCalled();
  });

  test("non-worktree ship: mergePR deletes the branch with the merge, no separate delete", async () => {
    gitLib.isWorktree.mockReturnValue(false);
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(ghLib.mergePR).toHaveBeenCalledWith(42, "main", expect.anything(), expect.objectContaining({ skipDeleteBranch: false }));
    expect(ghLib.deleteRemoteBranch).not.toHaveBeenCalled();
    expect(res.remoteBranchDeleted).toBeUndefined();
    expect(updateRefCalls()).toEqual([]);
  });

  test("a failed remote delete is reported on a still-successful, merged result — never thrown", async () => {
    gitLib.isWorktree.mockReturnValue(true);
    ghLib.deleteRemoteBranch.mockReturnValue({ ok: false, error: "gh api: HTTP 403" });
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.merged).toBe("main");
    expect(res.remoteBranchDeleted).toBe(false);
    expect(res.remoteBranchWarning).toMatch(/origin\/feature-x could not be deleted/);
    expect(res.remoteBranchWarning).toMatch(/HTTP 403/);
    expect(updateRefCalls()).toEqual([]);
    // The ring tag still happens — tag trouble and branch trouble never fail a landed merge.
    expect(res.tag).toBe("alpha/v1.0.0");
  });

  test("a branch that moved after the merge is named as unshipped work, not as a leftover", async () => {
    gitLib.isWorktree.mockReturnValue(true);
    ghLib.deleteRemoteBranch.mockReturnValue({ ok: false, moved: true, error: "origin/feature-x got commits after the merge" });
    const res = await handler(params());
    expect(res).toMatchObject({ success: true, remoteBranchDeleted: false, remoteBranchWarning: expect.stringMatching(/not in main: ship them/) });
    expect(updateRefCalls()).toEqual([]);
  });

  test("only the head is deleted — the base of a hierarchical merge is never touched", async () => {
    gitLib.isWorktree.mockReturnValue(true);
    gitLib.currentBranch.mockReturnValue("feat/42-video/core");
    const res = await handler(params({ base: "feat/42-video" }));
    expect(res.merged).toBe("feat/42-video");
    expect(ghLib.deleteRemoteBranch).toHaveBeenCalledWith("feat/42-video/core", expect.anything());
    expect(ghLib.deleteRemoteBranch).not.toHaveBeenCalledWith("feat/42-video", expect.anything());
  });

  test("a missing remote-tracking ref (never fetched) does not disturb the result", async () => {
    gitLib.isWorktree.mockReturnValue(true);
    gitLib.gitArgs.mockImplementation((args) => {
      if (Array.isArray(args) && args[0] === "rev-parse") return "remoteSha";
      if (Array.isArray(args) && args[0] === "update-ref") throw new Error("fatal: no such ref");
      return "";
    });
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.remoteBranchDeleted).toBe(true);
    expect(res.remoteBranchWarning).toBeUndefined();
  });
});

describe("ship_release — names never reach a shell (AUD-C014)", () => {
  test("base fetch and channel-tag reads/pushes pass the name as one argv element", async () => {
    const evil = "main&whoami";
    gitLib.detectDefaultBranch.mockReturnValue(evil);
    await handler(params({ base: evil }));
    const argvCalls = gitLib.gitArgs.mock.calls.map((c) => c[0]).filter(Array.isArray);
    expect(argvCalls.some((a) => a[0] === "fetch" && a[1] === "origin" && a[2] === evil)).toBe(true);
    const tryCalls = gitLib.gitTry.mock.calls.map((c) => c[0]);
    expect(tryCalls.every(Array.isArray)).toBe(true);
    // the string-form helpers are only reached through the argv routing above
    for (const [cmd] of gitLib.git.mock.calls) {
      expect(tryCalls.some((a) => a.join(" ") === cmd)).toBe(true);
    }
    for (const [cmd] of gitLib.gitStrict.mock.calls) {
      expect(argvCalls.some((a) => a.join(" ") === cmd)).toBe(true);
    }
  });
});

describe("ship_release — automatic version-file merge", () => {
  beforeEach(() => {
    rebaseVersionFiles.mockReturnValue({ ok: false, reason: "no-version-file" });
  });

  test("only version files collide: merged in and bumped again, nothing pushed, retest owed", async () => {
    gitLib.isRebasedOnto.mockReturnValue(false);
    gitLib.fileOverlap.mockReturnValue({ mergeBase: "b", branchFiles: [], baseFiles: [], overlap: ["CHANGELOG.md", ".claude-plugin/marketplace.json"] });
    rebaseVersionFiles.mockReturnValue({ ok: true, from: "0.2.0", to: "0.3.0", bump: "minor", resolved: ["CHANGELOG.md"], commit: "f00" });
    const res = await handler(params());
    expect(rebaseVersionFiles).toHaveBeenCalledWith({ upstream: "origin/main", cwd: "/repo" });
    expect(res).toMatchObject({ success: false, rebaseRequired: true, retestRequired: true });
    expect(res.autoRebased.to).toBe("0.3.0");
    expect(res.error).toMatch(/run ship_build .* then call ship_release again/);
    expect(pushCall()).toBeUndefined();
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("a code file in the overlap never tries the automatic path", async () => {
    gitLib.isRebasedOnto.mockReturnValue(false);
    gitLib.fileOverlap.mockReturnValue({ mergeBase: "b", branchFiles: [], baseFiles: [], overlap: ["CHANGELOG.md", "src/a.js"] });
    const res = await handler(params());
    expect(rebaseVersionFiles).not.toHaveBeenCalled();
    expect(res.rebaseRequired).toBe(true);
    expect(res.autoRebased).toBeUndefined();
  });

  test("a refused automatic rebase falls back to the manual answer and says why", async () => {
    gitLib.isRebasedOnto.mockReturnValue(false);
    gitLib.fileOverlap.mockReturnValue({ mergeBase: "b", branchFiles: [], baseFiles: [], overlap: ["README.md"] });
    rebaseVersionFiles.mockReturnValue({ ok: false, reason: "non-version-hunk", files: ["README.md"] });
    const res = await handler(params());
    expect(res).toMatchObject({ success: false, rebaseRequired: true, autoRebaseRefused: "non-version-hunk: README.md" });
    expect(res.retestRequired).toBeUndefined();
    expect(pushCall()).toBeUndefined();
  });

  test("base advanced during the checks wait: rebased, PR left open, not merged", async () => {
    gitLib.isRebasedOnto.mockReturnValueOnce(true).mockReturnValueOnce(false);
    rebaseVersionFiles.mockReturnValue({ ok: true, from: "0.2.0", to: "0.3.0", bump: "minor", resolved: [], commit: "f00" });
    const res = await handler(params());
    expect(res).toMatchObject({ success: false, rebaseRequired: true, retestRequired: true, baseAdvancedDuringChecks: true });
    expect(res.error).toMatch(/^PR #42 left OPEN, NOT merged/);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("a retry with commitMessage on a clean tree reuses the release commit", async () => {
    const res = await handler(params({ commitMessage: "chore: release v1.0.0" }));
    expect(res.commitSkipped).toBe("clean tree");
    expect(res.success).toBe(true);
    expect(execFileSync.mock.calls.some((c) => c[1] && c[1][0] === "commit")).toBe(false);
  });
});

describe("ship_release — survival gate right before the merge", () => {
  const lostHunk = { id: "abc123def456", file: "ui.css", header: "@@ -6,1 +6,1 @@", verdict: "same-aspect-candidate", author: "alice", upstreamPr: 12, missing: ["color: red;"], resurrected: [], candidatePath: "ui.css" };

  test("an upstream change missing in HEAD: PR left open, not merged, detail lists the hunk", async () => {
    survivalGate.mockReturnValueOnce({ ok: false, open: [lostHunk], lost: [lostHunk], survivedCount: 4, resolvedCount: 0, anchor: "a1" });
    const res = await handler(params());
    expect(res.success).toBe(false);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(res.prLeftOpen).toMatchObject({ number: 42 });
    expect(res.mergeDecisionsRequired).toMatchObject({ where: "pre-merge", survivedCount: 4, anchor: "a1" });
    expect(res.mergeDecisionsRequired.lost[0]).toMatchObject({ id: "abc123def456", file: "ui.css", upstreamPr: 12, author: "alice", verdict: "same-aspect-candidate" });
    expect(res.error).toMatch(/^PR #42 left OPEN, NOT merged: 1 change/);
  });

  test("resolved hunks are passed through and a clean gate merges", async () => {
    const res = await handler(params({ mergeDecisions: [{ hunk: "abc123def456", action: "decided" }] }));
    expect(survivalGate).toHaveBeenCalledWith(expect.objectContaining({ base: "main", branch: "feature-x", resolved: [{ hunk: "abc123def456", action: "decided" }] }));
    expect(ghLib.mergePR).toHaveBeenCalled();
    expect(res.survival).toMatchObject({ open: 0 });
  });

  test("a check that cannot run fails open with a note", async () => {
    survivalGate.mockReturnValueOnce({ ok: true, skipped: "no-anchor", open: [], lost: [], survivedCount: 0, resolvedCount: 0, anchor: null });
    const res = await handler(params());
    expect(ghLib.mergePR).toHaveBeenCalled();
    expect(res.survival.skipped).toBe("no-anchor");
  });
});

describe("ship_release — #949 re-enable paused workflows before the PR push", () => {
  let dir;
  // Always in the future: a fixed date turned the "still live" cases red the
  // day it passed (2026-11-01).
  const UNTIL = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
  const pushOrder = () => gitLib.gitArgs.mock.invocationCallOrder[gitLib.gitArgs.mock.calls.findIndex((c) => Array.isArray(c[0]) && c[0][0] === "push" && c[0].includes("-u"))];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rel-guard-"));
    process.env.DEVOPS_CI_QUOTA_FILE = join(dir, "q.json");
    quotaLib.quotaKey.mockReturnValue("o");
    quotaLib.repoKey.mockReturnValue("o/r");
    guardLib.restoreWorkflows.mockClear().mockReturnValue({ repo: "o/r", enabled: 2, errors: [] });
    ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [], failed: [], pending: [] });
  });
  afterEach(() => {
    delete process.env.DEVOPS_CI_QUOTA_FILE;
    quotaLib.quotaKey.mockReturnValue(null);
    quotaLib.repoKey.mockReturnValue(null);
    rmSync(dir, { recursive: true, force: true });
  });
  const pause = () => quotaLib.recordDisabled("o/r", { ids: [{ id: 1, name: "t", path: "p" }], until: UNTIL, state: "disabled" });

  test("no record: nothing is enabled", async () => {
    await handler(params());
    expect(guardLib.restoreWorkflows).not.toHaveBeenCalled();
  });

  test("record still covered by a live skip-checks decision: left disabled", async () => {
    pause();
    quotaLib.recordBlock("o", { resetAt: UNTIL });
    quotaLib.setDecision("o", "skip-checks");
    // the block is still real: the probe sees the billing failure again
    ghLib.watchPRChecks.mockReturnValue({ status: "failed", checks: [], failed: [{ name: "build", link: "https://github.com/o/r/actions/runs/1/job/7" }], pending: [], error: "1 check(s) failed: build" });
    limitsLib.classifyFailedChecks.mockReturnValue({ limited: true, kinds: ["actions-minutes"], checks: [{ name: "build", kind: "actions-minutes" }] });
    try {
      await handler(params());
    } finally {
      limitsLib.classifyFailedChecks.mockReturnValue({ limited: false, kinds: [], checks: [] });
    }
    expect(guardLib.restoreWorkflows).not.toHaveBeenCalled();
  });

  test("quota gone: enabled before the PR push, card line in warnings, CI awaited normally", async () => {
    pause();
    const res = await handler(params());
    expect(guardLib.restoreWorkflows).toHaveBeenCalledWith("o/r", expect.anything());
    expect(res.workflowsReenabled).toEqual({ repo: "o/r", count: 2 });
    expect(res.warnings).toContain("2 Workflows in o/r wieder aktiviert");
    expect(pushOrder()).toBeGreaterThan(guardLib.restoreWorkflows.mock.invocationCallOrder[0]);
    expect(ghLib.watchPRChecks).toHaveBeenCalled();
  });

  test("quotaDecision revoke re-enables although the decision was still stored", async () => {
    pause();
    quotaLib.recordBlock("o", { resetAt: UNTIL });
    quotaLib.setDecision("o", "skip-checks");
    const res = await handler(params({ quotaDecision: "revoke" }));
    expect(res.workflowsReenabled.count).toBe(2);
  });

  test("a failed enable is a warning, the ship goes on and the record stays for the retry", async () => {
    pause();
    guardLib.restoreWorkflows.mockReturnValue({ repo: "o/r", enabled: 0, errors: ["enable t: HTTP 502"] });
    const res = await handler(params());
    expect(res.workflowsReenableFailed).toEqual(["enable t: HTTP 502"]);
    expect(res.warnings.some((w) => /nicht wieder aktiviert.*502/.test(w))).toBe(true);
    expect(res.pushed).toBe(true);
    expect(quotaLib.readDisabled("o/r")).not.toBeNull();
  });
});

describe("ship_release — #752 shared CI-quota block (on top of the #768 detector)", () => {
  let dir;
  const billing = {
    status: "failed",
    checks: [],
    failed: [{ name: "build", link: "https://github.com/o/r/actions/runs/1/job/7" }],
    pending: [],
    error: "1 check(s) failed: build",
  };
  const minutes = { limited: true, kinds: ["actions-minutes"], checks: [{ name: "build", kind: "actions-minutes" }] };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rel-quota-"));
    process.env.DEVOPS_CI_QUOTA_FILE = join(dir, "q.json");
    quotaLib.quotaKey.mockReturnValue("o");
    ghLib.watchPRChecks.mockReturnValue(billing);
    limitsLib.classifyFailedChecks.mockReturnValue(minutes);
  });
  afterEach(() => {
    delete process.env.DEVOPS_CI_QUOTA_FILE;
    quotaLib.quotaKey.mockReturnValue(null);
    limitsLib.classifyFailedChecks.mockReturnValue({ limited: false, kinds: [], checks: [] });
    rmSync(dir, { recursive: true, force: true });
  });

  test("first detection keeps the #768 account-limited result and records the block", async () => {
    const res = await handler(params());
    expect(res.success).toBe(false);
    expect(res.checks.status).toBe("account-limited");
    expect(res.ciAccountLimited.kinds).toEqual(["actions-minutes"]);
    expect(res.checks.quota.account).toBe("o");
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(quotaLib.readRecord("o")).not.toBeNull();
  });

  describe("A2: interactive first ship asks before any skipChecks merge", () => {
    test("interactive + no stored answer → ciQuotaDecisionNeeded, no merge, no skipChecks advice", async () => {
      const res = await handler(params({ interactive: true }));
      expect(res.success).toBe(false);
      expect(res.checks.status).toBe("quota-decision-needed");
      expect(res.ciQuotaDecisionNeeded).toMatchObject({ account: "o", options: ["skip-checks", "wait"] });
      expect(res.error).toMatch(/Ask the user/);
      expect(res.error).toMatch(/do NOT retry with skipChecks/);
      expect(ghLib.mergePR).not.toHaveBeenCalled();
    });

    test("autonomous (interactive omitted) keeps the account-limited → skipChecks fallback", async () => {
      const res = await handler(params());
      expect(res.ciQuotaDecisionNeeded).toBeUndefined();
      expect(res.checks.status).toBe("account-limited");
      expect(res.error).toMatch(/retry with skipChecks:true/);
    });

    test("a live lockout marker counts as autonomous even with interactive:true", async () => {
      const { writeMarker } = createRequire(import.meta.url)("../../../hooks/lib/ship-lockout-marker.js");
      writeMarker(dir);
      const res = await handler(params({ interactive: true, cwd: dir }));
      expect(res.ciQuotaDecisionNeeded).toBeUndefined();
      expect(res.checks.status).toBe("account-limited");
    });

    test("the answer (passed after asking) merges now and is reused without asking again", async () => {
      await handler(params({ interactive: true }));
      const res = await handler(params({ interactive: true, quotaDecision: "skip-checks" }));
      expect(res.success).toBe(true);
      expect(res.checks.storedDecisionApplied).toBe(true);
      expect(ghLib.mergePR).toHaveBeenCalled();
      const again = await handler(params({ interactive: true }));
      expect(again.ciQuotaDecisionNeeded).toBeUndefined();
      expect(again.checks.storedDecisionApplied).toBe(true);
    });

    test("an unwritable store still honours this call's explicit answer", async () => {
      quotaLib.setDecision.mockImplementationOnce(() => { throw new Error("EACCES"); });
      const res = await handler(params({ interactive: true, quotaDecision: "skip-checks" }));
      expect(res.success).toBe(true);
      expect(res.ciQuotaDecisionNeeded).toBeUndefined();
    });
  });

  test("an artifact-quota block is not recorded", async () => {
    limitsLib.classifyFailedChecks.mockReturnValue({ limited: true, kinds: ["artifact-quota"], checks: [{ name: "e2e", kind: "artifact-quota" }] });
    const res = await handler(params());
    expect(res.checks.status).toBe("account-limited");
    expect(quotaLib.readRecord("o")).toBeNull();
  });

  test("explicit skip-checks answer is stored and applied in a later ship without re-asking", async () => {
    await handler(params());
    const res = await handler(params({ quotaDecision: "skip-checks" }));
    expect(res.success).toBe(true);
    expect(res.checks.status).toBe("skipped");
    expect(res.checks.storedDecisionApplied).toBe(true);
    expect(ghLib.mergePR).toHaveBeenCalled();
    ghLib.mergePR.mockClear();
    const third = await handler(params());
    expect(third.checks.storedDecisionApplied).toBe(true);
    expect(ghLib.watchPRChecks.mock.calls.at(-1)[2].timeoutSec).toBeLessThanOrEqual(60);
  });

  test("decision without a recorded block is ignored, not stored", async () => {
    ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [], failed: [], pending: [] });
    const res = await handler(params({ quotaDecision: "skip-checks" }));
    expect(res.quotaDecisionIgnored).toBeDefined();
    expect(quotaLib.readRecord("o")).toBeNull();
  });

  test("stored wait decision blocks without re-asking", async () => {
    quotaLib.recordBlock("o");
    const res = await handler(params({ quotaDecision: "wait" }));
    expect(res.success).toBe(false);
    expect(res.quotaBlocked).toBe(true);
    expect(res.checks.status).toBe("quota-blocked");
    expect(res.error).toMatch(/stored decision is to wait/);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("a real red check is never skipped, even with a stored skip decision", async () => {
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "skip-checks");
    limitsLib.classifyFailedChecks.mockReturnValue({ limited: false, kinds: [], checks: [{ name: "build", kind: null }] });
    const res = await handler(params());
    expect(res.success).toBe(false);
    expect(res.checksBlocked).toBe(true);
    expect(res.checks.status).toBe("failed");
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(quotaLib.readRecord("o")).toBeNull();
  });

  test("passing checks clear the record (quota is back)", async () => {
    quotaLib.recordBlock("o");
    ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [], failed: [], pending: [] });
    const res = await handler(params());
    expect(res.checks.quotaCleared).toBe(true);
    expect(quotaLib.readRecord("o")).toBeNull();
  });

  test("checks of a repo that is not known to be private leave the account's block (#1446)", async () => {
    quotaLib.recordBlock("o");
    quotaLib.mayEndBlock.mockReturnValueOnce(false);
    ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [], failed: [], pending: [] });
    const res = await handler(params());
    expect(res.checks.quotaCleared).toBeUndefined();
    expect(quotaLib.readRecord("o")).not.toBeNull();
  });

  test("ship review: a record never merges on a short probe that saw no checks yet", async () => {
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "wait");
    ghLib.watchPRChecks
      .mockReturnValueOnce({ status: "no-checks", checks: [], failed: [], pending: [] })
      .mockReturnValueOnce(billing);
    const res = await handler(params());
    expect(ghLib.watchPRChecks).toHaveBeenCalledTimes(2);
    expect(ghLib.watchPRChecks.mock.calls.at(-1)[2].noChecksGraceMs).toBeUndefined();
    expect(res.quotaBlocked).toBe(true);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("REGRESSION (review): a quota record + checks still pending in the short probe → full wait, never a skip past them", async () => {
    // Pending checks are running checks — a minutes block fails its jobs within
    // seconds. Skipping them merged past an unseen (possibly red) check.
    quotaLib.recordBlock("o");
    ghLib.watchPRChecks
      .mockReturnValueOnce({ status: "timeout", checks: [], failed: [], pending: [{ name: "lint" }] })
      .mockReturnValueOnce({ status: "failed", checks: [], failed: [{ name: "lint" }], pending: [], error: "1 check(s) failed" });
    limitsLib.classifyFailedChecks.mockReturnValue({ limited: false, kinds: [], checks: [{ name: "lint", kind: null }] });
    const res = await handler(params());
    expect(ghLib.watchPRChecks).toHaveBeenCalledTimes(2);
    expect(ghLib.watchPRChecks.mock.calls[0][2].timeoutSec).toBeLessThanOrEqual(60);
    expect(res.checksSkippedByQuota).toBeUndefined();
    expect(res.success).toBe(false);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("ship review: a mixed minutes + artifact-quota verdict is no stored skip", async () => {
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "skip-checks");
    limitsLib.classifyFailedChecks.mockReturnValue({
      limited: true,
      kinds: ["actions-minutes", "artifact-quota"],
      checks: [{ name: "build", kind: "actions-minutes" }, { name: "e2e", kind: "artifact-quota" }],
    });
    const res = await handler(params());
    expect(res.checks.storedDecisionApplied).toBeUndefined();
    expect(res.checks.status).toBe("account-limited");
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("ship review: an unwritable store is a warning, never a failed ship", async () => {
    quotaLib.recordBlock("o");
    quotaLib.clearRecord.mockImplementationOnce(() => { throw new Error("EACCES: read-only home"); });
    ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [], failed: [], pending: [] });
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(ghLib.mergePR).toHaveBeenCalled();
    expect(res.warnings.some((w) => /CI-quota store: EACCES/.test(w))).toBe(true);
  });

  test("ship review: a quota decision with bypassed checks is named as ignored", async () => {
    const res = await handler(params({ skipChecks: true, quotaDecision: "wait" }));
    expect(res.quotaDecisionIgnored).toMatch(/bypassed/);
  });

  test("revoke forgets the decision but keeps the block", async () => {
    quotaLib.recordBlock("o");
    quotaLib.setDecision("o", "skip-checks");
    const res = await handler(params({ quotaDecision: "revoke" }));
    expect(res.quotaDecisionRevoked).toBe(true);
    expect(res.checks.status).toBe("account-limited");
    expect(quotaLib.readRecord("o").decision).toBeUndefined();
  });
});

describe("ship_release — tag format gate", () => {
  test.each(["0.18.0", "v1.0.0-beta.1", "alpha/v1.0.0"])("tag %s is refused before any side effect", async (tag) => {
    const res = await handler(params({ tag }));
    expect(res.success).toBe(false);
    expect(res.error).toMatch(/not of the form vX\.Y\.Z/);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    expect(ghLib.createPR).not.toHaveBeenCalled();
  });
});

describe("landing lock (M4)", () => {
  test("acquired before the base check, reported, refreshed around CI and released", async () => {
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.landingLock).toEqual({ waitedMs: 0, outcome: "acquired" });
    expect(acquireLandingLock).toHaveBeenCalledTimes(1);
    expect(acquireLandingLock.mock.calls[0][1]).toMatchObject({ branch: "feature-x", enabled: true, waitMs: 600_000 });
    expect(lockStub.refresh).toHaveBeenCalled();
    expect(lockStub.release).toHaveBeenCalledTimes(1);
  });

  test("released on a failing exit path too", async () => {
    gitLib.isRebasedOnto.mockReturnValue(false);
    const res = await handler(params());
    expect(res.rebaseRequired).toBe(true);
    expect(lockStub.release).toHaveBeenCalledTimes(1);
    gitLib.isRebasedOnto.mockReturnValue(true);
  });

  test("timeout-proceeded never blocks the ship; param switch is passed through", async () => {
    acquireLandingLock.mockResolvedValueOnce({ outcome: "timeout-proceeded", waitedMs: 600_000, held: false, refresh: () => false, release: () => false });
    const res = await handler(params({ landingLock: false, landingLockWaitSec: 5 }));
    expect(res.success).toBe(true);
    expect(res.landingLock.outcome).toBe("timeout-proceeded");
    expect(acquireLandingLock.mock.calls[0][1]).toMatchObject({ enabled: false, waitMs: 5000 });
  });
});

describe("channel state (M2)", () => {
  test("returns channels and promotion lag from one bounded ls-remote", async () => {
    gitLib.gitTry.mockImplementation((args) => {
      if (args[0] === "ls-remote" && args.length === 3) {
        return ["a\trefs/tags/alpha/v1.0.0", "b\trefs/tags/alpha/v0.9.0", "c\trefs/tags/beta/v0.8.0", "d\trefs/tags/stable/v0.7.0"].join("\n");
      }
      return args[0] === "diff" ? null : "";
    });
    const res = await handler(params());
    gitLib.gitTry.mockReset();
    expect(res.channels).toEqual({ alpha: "1.0.0", beta: "0.8.0", stable: "0.7.0" });
    expect(res.betaLag.versions).toBe(2);
    expect(res.stableLag.versions).toBe(2);
  });

  test("absent when the listing is unreadable (older-server fallback in the skill)", async () => {
    gitLib.gitTry.mockReset();
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.channels).toBeUndefined();
  });
});

describe("early draft PR (M5)", () => {
  test("a draft found for the branch is marked ready with the final title/body before CI", async () => {
    ghLib.findExistingPR.mockReturnValueOnce({ number: 7, url: "https://example.com/pull/7", mergeable: "MERGEABLE", isDraft: true });
    const res = await handler(params());
    expect(ghLib.createPR).not.toHaveBeenCalled();
    expect(ghLib.markPRReady).toHaveBeenCalledWith(7, { title: "feat: thing", body: "## Summary\nCloses #1" }, { cwd: "/repo" });
    expect(ghLib.markPRReady.mock.invocationCallOrder[0]).toBeLessThan(ghLib.watchPRChecks.mock.invocationCallOrder[0]);
    expect(res.draftPrReady).toBe(true);
    expect(res.prReused).toBe(true);
  });

  test("a non-draft PR is left alone", async () => {
    ghLib.findExistingPR.mockReturnValueOnce({ number: 7, url: "u", mergeable: "MERGEABLE", isDraft: false });
    await handler(params());
    expect(ghLib.markPRReady).not.toHaveBeenCalled();
  });

  test("ready failure is a warning, the ship continues", async () => {
    ghLib.findExistingPR.mockReturnValueOnce({ number: 7, url: "u", mergeable: "MERGEABLE", isDraft: true });
    ghLib.markPRReady.mockReturnValueOnce({ ok: false, error: "boom" });
    const res = await handler(params());
    expect(res.draftPrReady).toBe(false);
    expect(res.warnings.join(" ")).toMatch(/gh pr ready #7 failed: boom/);
  });

  test("a blocked ship reports the open PR as prLeftOpen", async () => {
    ghLib.watchPRChecks.mockReturnValueOnce({ status: "failed", checks: [], failed: [{ name: "x" }], pending: [], error: "1 check(s) failed" });
    const res = await handler(params());
    expect(res.success).toBe(false);
    expect(res.prLeftOpen).toEqual({ number: 42, url: "https://example.com/pull/42" });
  });
});

describe("full-suite merge gate (M6)", () => {
  const withSuite = (on) => nodeFs.existsSync.mockImplementation((p) => on && /ci-suite\.yml$/.test(String(p).replace(/\\/g, "/")));
  afterEach(() => { nodeFs.existsSync.mockReset(); testResults.findFullGreen.mockReset(); testResults.findFullGreen.mockReturnValue(null); });

  test("quota-bypassed checks + CI suite + no green full run: no merge", async () => {
    withSuite(true);
    // skipChecks alone (no quota record, full suite ran locally) is the hot-fix path - not gated
    expect((await handler(params({ skipChecks: true, fullSuiteVia: "local" }))).success).toBe(true);
    ghLib.mergePR.mockClear();
    const dir = mkdtempSync(join(tmpdir(), "m6-"));
    try {
      const prevFile = process.env.DEVOPS_CI_QUOTA_FILE;
      process.env.DEVOPS_CI_QUOTA_FILE = join(dir, "q.json");
      quotaLib.quotaKey.mockReturnValue("acct-m6");
      quotaLib.recordBlock("acct-m6");
      const blocked = await handler(params({ skipChecks: true, fullSuiteVia: "local" }));
      expect(blocked.success).toBe(false);
      expect(blocked.reason).toBe("full-suite-required");
      expect(blocked.fullSuiteRequired).toBe(true);
      expect(blocked.error).toMatch(/testScope:"full"/);
      expect(ghLib.mergePR).not.toHaveBeenCalled();
      expect(blocked.prLeftOpen.number).toBe(42);

      testResults.findFullGreen.mockReturnValue({ treeHash: "T1", at: "2026-10-26T10:00:00Z" });
      const ok = await handler(params({ skipChecks: true, fullSuiteVia: "local" }));
      expect(ok.success).toBe(true);
      expect(ok.fullSuiteLocal.treeHash).toBe("T1");
      expect(testResults.findFullGreen).toHaveBeenCalledWith("/repo", expect.objectContaining({ treeHash: "T1" }));

      // no CI suite workflow in the repo: the gate does not apply
      withSuite(false);
      testResults.findFullGreen.mockReturnValue(null);
      expect((await handler(params({ skipChecks: true, fullSuiteVia: "local" }))).success).toBe(true);
      process.env.DEVOPS_CI_QUOTA_FILE = prevFile;
    } finally {
      quotaLib.quotaKey.mockReturnValue(null);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("fullSuiteVia ci: a passed `suite` check lets the merge through, waitedMs recorded", async () => {
    ghLib.watchPRChecks.mockReturnValueOnce({ status: "passed", checks: [{ name: "suite", bucket: "pass" }, { name: "suite (shard 1/4)", bucket: "pass" }], failed: [], pending: [] });
    const res = await handler(params({ fullSuiteVia: "ci" }));
    expect(res.success).toBe(true);
    expect(res.fullSuiteCi).toEqual({ check: "suite", passed: true });
    expect(typeof res.checks.waitedMs).toBe("number");
    expect(testResults.findFullGreen).not.toHaveBeenCalled();
  });

  test.each([
    ["absent", [{ name: "lint", bucket: "pass" }]],
    ["skipped", [{ name: "suite", bucket: "skipping" }]],
    ["neutral/pending", [{ name: "suite", bucket: "pending" }]],
    ["only a shard", [{ name: "suite (shard 1/4)", bucket: "pass" }]],
  ])("fullSuiteVia ci: `suite` %s and no green full run → full-suite-required, no merge", async (_label, checks) => {
    ghLib.mergePR.mockClear();
    ghLib.watchPRChecks.mockReturnValueOnce({ status: "passed", checks, failed: [], pending: [] });
    const res = await handler(params({ fullSuiteVia: "ci" }));
    expect(res.success).toBe(false);
    expect(res.reason).toBe("full-suite-required");
    expect(res.error).toMatch(/did not run and pass/);
    expect(ghLib.mergePR).not.toHaveBeenCalled();
  });

  test("fullSuiteVia ci: suite absent but a green full local run on this tree → merge", async () => {
    testResults.findFullGreen.mockReturnValue({ treeHash: "T1", at: "2026-10-26T10:00:00Z" });
    ghLib.watchPRChecks.mockReturnValueOnce({ status: "no-checks", checks: [], failed: [], pending: [] });
    const res = await handler(params({ fullSuiteVia: "ci" }));
    expect(res.success).toBe(true);
    expect(res.fullSuiteLocal.treeHash).toBe("T1");
  });

  describe("release waits for the CI suite instead of a local full run", () => {
    const lint = { name: "lint", bucket: "pass" };
    const suiteGreen = [lint, { name: "suite", bucket: "pass" }];
    const ok = (checks) => ({ status: "passed", checks, failed: [], pending: [] });
    beforeEach(() => { withSuite(true); process.env.DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS = "5000"; });
    afterEach(() => { withSuite(false); process.env.DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS = "0"; });

    test("suite not yet registered on first read -> keeps watching, merges once green, no local run", async () => {
      ghLib.mergePR.mockClear();
      testResults.findFullGreen.mockClear();
      ghLib.watchPRChecks.mockReturnValueOnce(ok([lint])).mockReturnValueOnce(ok(suiteGreen));
      const res = await handler(params({ fullSuiteVia: "ci" }));
      expect(res.success).toBe(true);
      expect(res.fullSuiteCi).toEqual({ check: "suite", passed: true });
      expect(ghLib.watchPRChecks).toHaveBeenCalledTimes(2);
      expect(testResults.findFullGreen).not.toHaveBeenCalled();
    });

    test("suite green on first read -> single watch, no local run", async () => {
      testResults.findFullGreen.mockClear();
      ghLib.watchPRChecks.mockClear();
      ghLib.watchPRChecks.mockReturnValueOnce(ok(suiteGreen));
      const res = await handler(params({ fullSuiteVia: "ci" }));
      expect(res.success).toBe(true);
      expect(ghLib.watchPRChecks).toHaveBeenCalledTimes(1);
      expect(testResults.findFullGreen).not.toHaveBeenCalled();
    });

    test("suite never appears within the grace -> local fallback as before (full-suite-required)", async () => {
      process.env.DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS = "20";
      ghLib.mergePR.mockClear();
      ghLib.watchPRChecks.mockReturnValue(ok([lint]));
      const res = await handler(params({ fullSuiteVia: "ci" }));
      expect(res.reason).toBe("full-suite-required");
      expect(ghLib.mergePR).not.toHaveBeenCalled();
    });

    test("REGRESSION: the suite run waits in GitHub's queue past the grace -> waits on, merges, no local run", async () => {
      process.env.DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS = "0";
      testResults.findFullGreen.mockClear();
      ghLib.watchPRChecks.mockReset();
      ghLib.watchPRChecks.mockReturnValue(ok(suiteGreen)).mockReturnValueOnce(ok([lint])).mockReturnValueOnce(ok([lint]));
      ghLib.workflowRunActive.mockReset().mockReturnValue(true);
      const res = await handler(params({ fullSuiteVia: "ci" }));
      expect(res.success).toBe(true);
      expect(res.fullSuiteCi).toEqual({ check: "suite", passed: true });
      expect(ghLib.workflowRunActive.mock.calls[0][0]).toBe("ci-suite.yml");
      expect(testResults.findFullGreen).not.toHaveBeenCalled();
      ghLib.workflowRunActive.mockReturnValue(false);
      ghLib.watchPRChecks.mockReset().mockReturnValue(ok([]));
    });

    test("still queued when the check wait is over -> a timeout, never full-suite-required", async () => {
      process.env.DEVOPS_SHIP_SUITE_REGISTER_GRACE_MS = "0";
      ghLib.mergePR.mockClear();
      ghLib.watchPRChecks.mockReset();
      ghLib.watchPRChecks.mockReturnValue(ok([lint]));
      ghLib.workflowRunActive.mockReset().mockReturnValue(true);
      const res = await handler(params({ fullSuiteVia: "ci", checksTimeoutSec: 0.05 }));
      expect(res.reason).not.toBe("full-suite-required");
      expect(res.checks.status).toBe("timeout");
      expect(res.error).toMatch(/still waits in GitHub's queue/);
      expect(ghLib.mergePR).not.toHaveBeenCalled();
      ghLib.workflowRunActive.mockReturnValue(false);
      ghLib.watchPRChecks.mockReset().mockReturnValue(ok([]));
    });

    test("no CI suite workflow in the repo -> no waiting, local semantics unchanged", async () => {
      withSuite(false);
      ghLib.watchPRChecks.mockClear();
      ghLib.watchPRChecks.mockReturnValueOnce(ok([lint]));
      await handler(params({ fullSuiteVia: "local" }));
      expect(ghLib.watchPRChecks).toHaveBeenCalledTimes(1);
    });

    test("suite skipped (bucket skipping) -> no waiting, existing fallback", async () => {
      ghLib.watchPRChecks.mockClear();
      ghLib.watchPRChecks.mockReturnValueOnce(ok([{ name: "suite", bucket: "skipping" }]));
      const res = await handler(params({ fullSuiteVia: "ci" }));
      expect(res.reason).toBe("full-suite-required");
      expect(ghLib.watchPRChecks).toHaveBeenCalledTimes(1);
    });
  });

  test("REGRESSION (review): fullSuiteVia unknown + CI suite in the repo → treated as ci, never a merge without evidence", async () => {
    withSuite(true);
    ghLib.mergePR.mockClear();
    ghLib.watchPRChecks.mockReturnValueOnce({ status: "no-checks", checks: [], failed: [], pending: [] });
    const res = await handler(params());
    expect(res.reason).toBe("full-suite-required");
    expect(ghLib.mergePR).not.toHaveBeenCalled();
    // unknown without a CI suite: the full suite always ran locally — no gate
    withSuite(false);
    expect((await handler(params())).success).toBe(true);
  });

  test("REGRESSION (review): the local-green lookup keys on HEAD's tree, not the working tree", async () => {
    testResults.findFullGreen.mockReturnValue({ treeHash: "T1", at: "2026-10-26T10:00:00Z" });
    const { localFullGreen } = await import("./release.js");
    await localFullGreen("/repo");
    expect(gitLib.treeOf).toHaveBeenCalledWith("HEAD", { cwd: "/repo" });
    expect(testResults.treeKey).not.toHaveBeenCalled();
  });

  test("fullSuiteVia ci + skipChecks: the suite never ran → local green required", async () => {
    const res = await handler(params({ fullSuiteVia: "ci", skipChecks: true }));
    expect(res.reason).toBe("full-suite-required");
    expect(res.error).toMatch(/checks skipped/);
  });

  test("ciSuitePassed reads only the aggregator job", async () => {
    const { ciSuitePassed } = await import("./release.js");
    expect(ciSuitePassed([{ name: "suite", bucket: "pass" }])).toBe(true);
    expect(ciSuitePassed([{ name: "suite", bucket: "fail" }])).toBe(false);
    expect(ciSuitePassed(undefined)).toBe(false);
  });

  test("a missing findFullGreen export reads as no green run", async () => {
    // exercised via the same path: the mock lacks nothing, so assert the helper directly
    const { localFullGreen } = await import("./release.js");
    testResults.findFullGreen.mockReturnValue(null);
    expect(await localFullGreen("/repo")).toBeNull();
  });
});

describe("ship_release — a state that was green here is marked for GitHub", () => {
  const proof = { sha: "s1", tree: "T1", jobs: ["ci.yml: check"], prLine: "<!-- Locally-Green=s1 -->", mergeLine: "Locally-Green=T1" };
  const pushOrder = () => gitLib.gitArgs.mock.invocationCallOrder[gitLib.gitArgs.mock.calls.findIndex((c) => c[0][0] === "push")];
  beforeEach(() => {
    localCi.localProof.mockReturnValue(proof);
    gitLib.gitTry.mockImplementation((a, o) => (a[0] === "rev-parse" && a[1] === "HEAD" ? "s1" : gitLib.git(a.join(" "), o)));
    ghLib.watchPRChecks.mockReturnValue({ status: "passed", checks: [{ name: "check", bucket: "skipping" }] });
  });
  afterEach(() => localCi.localProof.mockReturnValue(null));

  test("a new PR is opened with the mark, the merge commit names the tree", async () => {
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(ghLib.createPR.mock.calls[0][0].body).toBe("## Summary\nCloses #1\n\n<!-- Locally-Green=s1 -->");
    expect(ghLib.mergePR.mock.calls[0][3].text).toEqual({ subject: "feat: thing (#42)", body: "Locally-Green=T1" });
    expect(res.localCi).toMatchObject({ jobs: ["ci.yml: check"], leftOut: 1 });
  });

  test("an open PR is marked before the push that GitHub reacts to", async () => {
    ghLib.findExistingPR.mockReturnValue({ number: 7, url: "u", mergeable: "MERGEABLE" });
    await handler(params());
    expect(ghLib.editPRBody.mock.calls[0][0]).toBe(7);
    expect(ghLib.editPRBody.mock.calls[0][1]("old")).toBe("old\n\n<!-- Locally-Green=s1 -->");
    expect(ghLib.editPRBody.mock.invocationCallOrder[0]).toBeLessThan(pushOrder());
  });

  test("a mark that cannot be set costs a run on GitHub, not the ship", async () => {
    ghLib.findExistingPR.mockReturnValue({ number: 7, url: "u", mergeable: "MERGEABLE" });
    ghLib.editPRBody.mockImplementationOnce(() => { throw new Error("HTTP 502"); });
    const res = await handler(params());
    expect(res.success).toBe(true);
    expect(res.warnings.join()).toMatch(/GitHub runs the jobs too: HTTP 502/);
  });

  test("without a proof nothing is marked; a HEAD that moved gets no mark on the merge", async () => {
    gitLib.gitTry.mockImplementation((a, o) => (a[0] === "rev-parse" && a[1] === "HEAD" ? "s2" : gitLib.git(a.join(" "), o)));
    await handler(params());
    expect(ghLib.mergePR.mock.calls[0][3]).not.toHaveProperty("text");
    localCi.localProof.mockReturnValue(null);
    ghLib.createPR.mockClear();
    const res = await handler(params());
    expect(ghLib.createPR.mock.calls[0][0].body).toBe("## Summary\nCloses #1");
    expect(res).not.toHaveProperty("localCi");
  });
});
