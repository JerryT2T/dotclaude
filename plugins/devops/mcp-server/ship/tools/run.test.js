import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
// zod is a runtime dep of the MCP server, not installed in the test env; the handler never parses its own schema.
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, enum: () => node, number: () => node, array: () => node, preprocess: () => node } };
});
import { handler, localCiTest, insertChangelogEntry, prTextDefaults, TURN_PARK_MS } from "./run.js";

const ver = vi.hoisted(() => ({ current: "1.2.3", drift: [], synced: [] }));
vi.mock("../lib/version.js", () => ({ verifyVersionFiles: () => ({ consistent: !ver.drift.length, mismatches: ver.drift.map((file) => ({ file })) }), updateVersionFiles: (...a) => { ver.synced.push(a); return []; }, readVersion: () => ({ version: ver.current, file: "package.json" }), bumpVersion: (v, b) => (b === "minor" ? "1.3.0" : b === "major" ? "2.0.0" : "1.2.4") }));
vi.mock("node:fs", async (orig) => {
  const real = await orig();
  return { ...real, existsSync: vi.fn(() => true), readFileSync: vi.fn(() => "# Changelog\n\n## [1.2.3] — 2026-10-01\n\n- old\n"), writeFileSync: vi.fn() };
});
vi.mock("../lib/git.js", () => ({ gitTry: vi.fn(() => "/repo"), dirtyState: () => ({ modified: [] }), NETWORK_TIMEOUT: 60_000 }));

import * as fs from "node:fs";

const any = { safeParse: (data) => ({ success: true, data }) };
const ok = {
  ship_preflight: () => ({ ready: true, needsRebase: false, base: "main", branch: "feat/x", mode: "git", intermediate: false, inWorktree: true, checks: [], earlyPush: { pushed: true } }),
  ship_build: () => ({ success: true, steps: [{ step: "lint", success: true }, { step: "test", success: true }], testScope: "related", fullSuiteVia: "ci", relatedFiles: ["a.test.js"] }),
  ship_version_bump: () => ({ success: true, bump: "minor", vOld: "1.2.3", vNew: "1.3.0" }),
  ship_release: () => ({ success: true, pr: 42, merged: "main", mergeSha: "abc", tag: "alpha/v1.3.0", tagVerified: true, channels: { alpha: "1.3.0" }, betaLag: 2, stableLag: 5, landingLock: { waitedMs: 0, outcome: "acquired" }, checks: { status: "passed", passed: 3, waitedMs: 90_000 } }),
  ship_cleanup: () => ({ success: true, porcelain: [] }),
  ship_hygiene: () => ({ success: true, card: { tests: { method: "Hygiene", result: "ok" } } }),
};

/** In-memory checkpoint that mimics recordShipStep's essentials. */
function harness(over = {}, initial = null) {
  let cp = initial;
  const calls = [];
  const fns = { ...ok, ...over };
  const tools = Object.fromEntries(Object.keys(ok).map((n) => [n, [any, async (p) => { calls.push([n, p]); return fns[n](p, calls); }]]));
  const checkpoint = {
    open: () => cp,
    write: (_cwd, data) => { cp = data; },
    record: (tool, _p, r) => {
      if (tool === "ship_preflight" && r.ready) cp = cp || { steps: { preflight: true }, base: r.base, branch: r.branch };
      if (!cp) return;
      if (tool === "ship_build" && r.success) cp = { ...cp, steps: { ...cp.steps, build: { fullSuiteVia: r.fullSuiteVia } } };
      if (tool === "ship_version_bump" && r.vNew) cp = { ...cp, steps: { ...cp.steps, bump: { bump: r.bump, vNew: r.vNew } } };
      if (tool === "ship_release" && (r.pr || r.merged)) cp = { ...cp, steps: { ...cp.steps, release: { pr: r.pr, merged: r.merged, tag: r.tag, tagVerified: r.tagVerified } } };
      if (tool === "ship_cleanup" && r.success) cp = null;
    },
  };
  const timings = [];
  // The repo's ship turn: first in line unless a test scripts something else (never the real ticket files).
  const turn = { outcome: "first", waitedMs: 0, position: 1, ahead: [], held: true, beat: vi.fn(() => true), park: vi.fn(() => true), leave: vi.fn(() => { turn.held = false; return true; }) };
  const deps = {
    tools, checkpoint,
    turn: vi.fn(async () => turn),
    rebase: vi.fn(() => ({ ok: true, pushed: true })),
    survival: vi.fn(() => ({ ok: true, open: [], lost: [], survivedCount: 3, resolvedCount: 0, anchor: "a1" })),
    recordDecisions: vi.fn(() => ({ written: false, count: 0, committed: false })),
    probe: vi.fn(() => ({ status: "healthy" })),
    treeHash: async () => "T1",
    landed: vi.fn(() => null),
    released: vi.fn(() => null),
    tagWorkflow: { add: vi.fn(() => null), drop: vi.fn(() => true), clearOffer: vi.fn() },
    recordTiming: (e) => timings.push(e.tool),
    summarize: () => ({ totalMs: 300_000, perTool: { ship_build: 120_000 }, repeats: {}, calls: 6 }),
    now: () => Date.parse("2026-10-26T12:00:00Z"),
  };
  return { deps, calls, timings, turn, cp: () => cp, names: () => calls.map((c) => c[0]) };
}

const DEFAULTS = { majorConfirmed: false, commitMessage: null, acceptGaps: false, interactive: false, skipChecks: false, outOfBandGlobs: null, earlyPush: true, build: {}, codexGate: false, codex: null, queued: false, lang: "de" };
const P = (extra = {}) => ({ ...DEFAULTS, cwd: "/repo", title: "feat: x", body: "Closes #1", bump: "minor", changelogEntry: "### Added\n- thing", ...extra });

beforeEach(() => { delete process.env.DEVOPS_SHIP_RUN; fs.writeFileSync.mockClear(); ver.current = "1.2.3"; ver.drift = []; ver.synced = []; });
afterEach(() => { delete process.env.DEVOPS_SHIP_RUN; });

describe("ship_run — happy path", () => {
  test("runs every stage once, in order, and merges the card fields", async () => {
    const h = harness();
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.names()).toEqual(["ship_preflight", "ship_build", "ship_version_bump", "ship_release", "ship_cleanup", "ship_hygiene"]);
    expect(h.timings).toEqual(h.names()); // telemetry for every sub-step
    expect(res).toMatchObject({ version: "1.3.0", pr: 42, merged: "main", mergeSha: "abc", tag: "alpha/v1.3.0", betaLag: 2, stableLag: 5, porcelain: [], testScope: "related", kept: true });
    expect(res.tests.map((t) => t.method)).toEqual(expect.arrayContaining(["ship_build: lint", "Test-Scope", "CI-Checks", "Hygiene", "Ship-Dauer"]));
    const rel = h.calls.find((c) => c[0] === "ship_release")[1];
    expect(rel).toMatchObject({ base: "main", bump: "minor", fullSuiteVia: "ci", mergeStrategy: "squash", commitMessage: "chore(release): v1.3.0" });
    expect(h.calls[0][1].earlyPush).toBe(true);
    expect(h.deps.probe).toHaveBeenCalled();
  });

  test("writes the CHANGELOG entry in the repo's heading format before the bump", async () => {
    const h = harness();
    await handler(P(), h.deps);
    const text = fs.writeFileSync.mock.calls[0][1];
    expect(text).toMatch(/^# Changelog\n\n## \[1\.3\.0\] — 2026-10-26\n\n### Added\n- thing\n\n## \[1\.2\.3\]/);
  });

  test("queued: no hygiene; file-overlap → merge strategy", async () => {
    const h = harness({ ship_preflight: () => ({ ...ok.ship_preflight(), checks: [{ name: "file-overlap", ok: false }] }) });
    await handler(P({ queued: true }), h.deps);
    expect(h.names()).not.toContain("ship_hygiene");
    expect(h.calls.find((c) => c[0] === "ship_release")[1].mergeStrategy).toBe("merge");
  });

  test("outside a worktree without keep → full cleanup; inside without keep:false → exit-worktree-first", async () => {
    const h = harness({ ship_preflight: () => ({ ...ok.ship_preflight(), inWorktree: false }) });
    await handler(P(), h.deps);
    expect(h.calls.find((c) => c[0] === "ship_cleanup")[1]).toMatchObject({ branch: "feat/x", keep: false });
    const h2 = harness();
    const res = await handler(P({ keep: false }), h2.deps);
    expect(res.cleanup).toEqual({ done: false, reason: "exit-worktree-first" });
  });
});

describe("ship_run — declared version files (#941)", () => {
  test("versionFiles reach ship_preflight and ship_version_bump", async () => {
    const versionFiles = [{ path: "src/version.ts", pattern: "V = '([^']+)'" }];
    const h = harness();
    await handler(P({ versionFiles }), h.deps);
    expect(h.calls.find((c) => c[0] === "ship_preflight")[1].versionFiles).toEqual(versionFiles);
    expect(h.calls.find((c) => c[0] === "ship_version_bump")[1].versionFiles).toEqual(versionFiles);
  });

  test("absent → neither call carries the field", async () => {
    const h = harness();
    await handler(P(), h.deps);
    expect(h.calls.find((c) => c[0] === "ship_preflight")[1]).not.toHaveProperty("versionFiles");
    expect(h.calls.find((c) => c[0] === "ship_version_bump")[1]).not.toHaveProperty("versionFiles");
  });
});

describe("ship_run — decision points", () => {
  test.each([
    ["preflight-failed", { ship_preflight: () => ({ ready: false, errors: ["dirty"] }) }, {}],
    ["uncommitted-work", { ship_preflight: () => ({ ready: false, errors: ["dirty"], uncommittedWork: { files: ["a.js"], ahead: 0 } }) }, {}],
    ["validation-gaps", { ship_preflight: () => ({ ...ok.ship_preflight(), validationGaps: [{ requirement: "r" }] }) }, {}],
    ["build-red", { ship_build: () => ({ success: false, steps: [{ step: "test", success: false }] }) }, {}],
    ["codex-judgment", {}, { codexGate: true }],
    ["bump-required", {}, { bump: undefined }],
    ["major-bump", {}, { bump: "major" }],
    ["bump-mismatch", { ship_version_bump: () => ({ success: false, vNew: "1.3.0", mismatches: [{ file: "README.md" }] }) }, {}],
    ["version-file-missing", { ship_version_bump: () => ({ success: false, needs: "version-file-missing", hint: "declare versionFiles" }) }, {}],
    ["checks-failed", { ship_release: () => ({ success: false, checksBlocked: true, failedChecks: [{ name: "lint" }] }) }, {}],
    ["release-failed", { ship_release: () => ({ success: false, error: "boom" }) }, {}],
  ])("%s", async (need, over, extra) => {
    const h = harness(over);
    const res = await handler(P(extra), h.deps);
    expect(res.ok).toBe(false);
    expect(res.needs).toBe(need);
    expect(res.resume).toBeDefined();
    expect(h.names()).not.toContain("ship_cleanup");
  });

  test("codex gate returns stage build-done; the re-call with codex skips preflight-build work already landed", async () => {
    const h = harness();
    const first = await handler(P({ codexGate: true }), h.deps);
    expect(first.stage).toBe("build-done");
    const res = await handler(P({ codexGate: true, codex: { rc: 0, outcome: "clean" } }), h.deps);
    expect(res.ok).toBe(true);
    expect(h.names().filter((n) => n === "ship_build")).toHaveLength(1); // same tree → not rebuilt
  });

  test("needsRebase: conflict-free rebase then preflight again; a conflict returns needs conflict", async () => {
    let n = 0;
    const h = harness({ ship_preflight: () => ({ ...ok.ship_preflight(), needsRebase: n++ === 0 }) });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.deps.rebase).toHaveBeenCalledWith("main", "/repo");
    expect(h.names().filter((x) => x === "ship_preflight")).toHaveLength(2);

    const h2 = harness({ ship_preflight: () => ({ ...ok.ship_preflight(), needsRebase: true }) });
    h2.deps.rebase.mockReturnValue({ ok: false, reason: "code-conflict", files: ["src/a.js"] });
    const c = await handler(P(), h2.deps);
    expect(c).toMatchObject({ needs: "conflict", detail: { files: ["src/a.js"] } });
    expect(c.resume.hint).toContain("git merge origin/main");

    // Files git ignores in the way: the usual hint (merge by hand) would destroy them.
    h2.deps.rebase.mockReturnValue({ ok: false, reason: "ignored-overwrite", files: [".env.local"] });
    const i = await handler(P(), h2.deps);
    expect(i).toMatchObject({ needs: "conflict", detail: { reason: "ignored-overwrite", files: [".env.local"] } });
    expect(i.resume.hint).toContain("do NOT merge by hand");
  });

  test("full-suite-required: one full local build (ciSuite false) and a retry; twice → needs", async () => {
    let r = 0;
    const h = harness({ ship_release: () => (r++ === 0 ? { success: false, reason: "full-suite-required", error: "x" } : ok.ship_release()) });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.calls.filter((c) => c[0] === "ship_build")[1][1]).toMatchObject({ ciSuite: false, stepTimeoutSec: 3600 });
    const h2 = harness({ ship_release: () => ({ success: false, reason: "full-suite-required", error: "x" }) });
    expect((await handler(P(), h2.deps)).needs).toBe("full-suite-required");
  });

  test("early-push re-probe sees exhausted minutes → build switches to the full suite before release", async () => {
    const h = harness();
    h.deps.probe.mockImplementation((_c, o) => (o.force ? { status: "exhausted", recorded: true } : { status: "healthy" }));
    const res = await handler(P(), h.deps);
    expect(res.switchedToFullSuite).toBe(true);
    expect(h.names().filter((x) => x === "ship_build")).toHaveLength(2);
    expect(h.deps.probe).toHaveBeenCalledWith("/repo", { force: true, branch: "feat/x" });
  });

  test("rebaseRequired at release: rebase, retest, retry — merged release is never retried", async () => {
    let r = 0;
    const h = harness({ ship_release: () => (r++ === 0 ? { success: false, rebaseRequired: true, baseAdvancedDuringChecks: true } : ok.ship_release()) });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(res.purposeRecheck).toBe(true);
    expect(h.names().filter((x) => x === "ship_release")).toHaveLength(2);
    const h2 = harness({ ship_release: () => ({ success: false, merged: "main", postMergeError: "tag push" }) });
    const res2 = await handler(P(), h2.deps);
    expect(h2.names().filter((x) => x === "ship_release")).toHaveLength(1);
    expect(res2.merged).toBe("main");
  });
});

describe("ship_run — resume", () => {
  test("a landed bump skips preflight, build and bump; a landed merge skips release too", async () => {
    ver.current = "1.3.0"; // the branch carries the bump
    const h = harness({}, { steps: { preflight: true, build: {}, bump: { bump: "minor", vNew: "1.3.0" } }, base: "main", branch: "feat/x", run: { preflight: { base: "main", branch: "feat/x", mode: "git", inWorktree: true }, bumpTree: "T1" } });
    const res = await handler(P(), h.deps);
    expect(h.names()).toEqual(["ship_release", "ship_cleanup", "ship_hygiene"]);
    expect(res.version).toBe("1.3.0");

    const h2 = harness({}, { steps: { preflight: true, bump: { vNew: "1.3.0" }, release: { pr: 42, merged: "main", tag: "alpha/v1.3.0", tagVerified: true } }, base: "main", branch: "feat/x", run: { preflight: { base: "main", branch: "feat/x", mode: "git", inWorktree: true }, bumpTree: "T1" } });
    const res2 = await handler(P(), h2.deps);
    expect(h2.names()).toEqual(["ship_cleanup", "ship_hygiene"]);
    expect(res2).toMatchObject({ merged: "main", pr: 42 });
    expect(fs.writeFileSync).not.toHaveBeenCalled(); // no second CHANGELOG entry
  });

  test("a recorded bump the branch no longer carries is redone, not trusted (#1027)", async () => {
    // A conflict rebase dropped the release commit: checkpoint says 1.3.0, the tree is still on 1.2.3.
    const h = harness({}, { steps: { preflight: true, build: {}, bump: { bump: "minor", vNew: "1.3.0" } }, base: "main", branch: "feat/x", run: { preflight: { base: "main", branch: "feat/x", mode: "git", inWorktree: true }, bumpTree: "T1" } });
    const res = await handler(P(), h.deps);
    expect(h.names()).toContain("ship_version_bump");
    expect(h.names().indexOf("ship_version_bump")).toBeLessThan(h.names().indexOf("ship_release"));
    expect(res.warnings.join(" ")).toMatch(/checkpoint bump to 1.3.0 is not on the branch/);
    expect(fs.writeFileSync).toHaveBeenCalled(); // CHANGELOG entry written again
  });
});

describe("ship_run — bump drift in secondary targets", () => {
  const resumed = () => harness({}, { steps: { preflight: true, build: {}, bump: { bump: "minor", vNew: "1.3.0" } }, base: "main", branch: "feat/x", run: { preflight: { base: "main", branch: "feat/x", mode: "git", inWorktree: true }, bumpTree: "T1" } });

  test("source carries the bump but a plugin.json lags: synced in place, no second bump, no second CHANGELOG entry", async () => {
    ver.current = "1.3.0";
    ver.drift = ["plugins/devops/.claude-plugin/plugin.json", "CHANGELOG.md"];
    const h = resumed();
    const res = await handler(P(), h.deps);
    expect(h.names()).not.toContain("ship_version_bump");
    expect(ver.synced).toEqual([["1.3.0", "1.3.0", "/repo", []]]);
    expect(res.warnings.join(" ")).toMatch(/missing in plugins\/devops\/.claude-plugin\/plugin.json — synced/);
    expect(res.warnings.join(" ")).not.toMatch(/CHANGELOG/);
    expect(fs.writeFileSync).not.toHaveBeenCalled();
  });

  test("a clean tree is left alone", async () => {
    ver.current = "1.3.0";
    const h = resumed();
    await handler(P(), h.deps);
    expect(ver.synced).toEqual([]);
    expect(h.names()).not.toContain("ship_version_bump");
  });
});

describe("ship_run — switches and helpers", () => {
  test("DEVOPS_SHIP_RUN=0 disables it and names the manual pipeline", async () => {
    process.env.DEVOPS_SHIP_RUN = "0";
    const h = harness();
    const res = await handler(P(), h.deps);
    expect(res).toMatchObject({ disabled: true, fallback: expect.stringContaining("manual-pipeline.md") });
    expect(h.calls).toHaveLength(0);
  });

  test("insertChangelogEntry: format of the newest heading, idempotent, fresh file", () => {
    const now = Date.parse("2026-10-26T12:00:00Z");
    expect(insertChangelogEntry("# C\n\n## v1.0.0 (2026-01-02)\n- a\n", "1.1.0", "- b", now)).toBe("# C\n\n## v1.1.0 (2026-10-26)\n\n- b\n\n## v1.0.0 (2026-01-02)\n- a\n");
    expect(insertChangelogEntry("## [1.1.0] — 2026-10-26\n", "1.1.0", "- b", now)).toBeNull();
    const crlf = insertChangelogEntry("# C\r\n\r\n## [1.0.0] — 2026-01-02\r\n- a\r\n", "1.1.0", "- b\n- c", now);
    expect(crlf).toBe("# C\r\n\r\n## [1.1.0] — 2026-10-26\r\n\r\n- b\r\n- c\r\n\r\n## [1.0.0] — 2026-01-02\r\n- a\r\n");
    expect(insertChangelogEntry("", "0.1.0", "## [0.1.0]\n\n- first", now)).toBe("# Changelog\n\n## [0.1.0] — 2026-10-26\n\n- first\n");
  });
});

describe("ship_run — landPr (#955)", () => {
  const prData = { author: "app/dependabot", isDraft: false, mergeable: "MERGEABLE", state: "OPEN", headRefName: "dependabot/npm/x", headSha: "f00", baseRefName: "main", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS", name: "t" }] };
  const land = (pr = prData, over = {}) => {
    const h = harness();
    const github = { readPR: vi.fn(() => pr), merge: vi.fn(() => ({ sha: "abc1234", verified: true })), deleteBranch: vi.fn(() => ({ ok: true })), ...over };
    return { h, github, run: () => handler({ ...DEFAULTS, cwd: "/repo", landPr: 37 }, { ...h.deps, github, repoMode: () => "git" }) };
  };

  test("lands an eligible PR: squash merge, branch delete, no pipeline stages", async () => {
    const { h, github, run } = land();
    const r = await run();
    expect(r.ok).toBe(true);
    expect(r.landed).toMatchObject({ pr: 37, mergeSha: "abc1234", verified: true });
    expect(github.merge).toHaveBeenCalledWith(37, "main", { cwd: "/repo" }, { strategy: "squash", skipDeleteBranch: true, headSha: "f00" });
    expect(github.deleteBranch).toHaveBeenCalledWith("dependabot/npm/x", { cwd: "/repo", expectSha: "f00" });
    expect(h.names()).toEqual([]);
  });

  test("refuses a human-authored PR with needs land-refused and does not merge", async () => {
    const { github, run } = land({ ...prData, author: "octocat" });
    const r = await run();
    expect(r).toMatchObject({ ok: false, needs: "land-refused" });
    expect(r.detail.reason).toMatch(/not Dependabot/);
    expect(github.merge).not.toHaveBeenCalled();
  });

  test("a PR an earlier call merged without hearing back is finished, not refused", async () => {
    const { github, run } = land({ ...prData, state: "MERGED", mergeable: "UNKNOWN", mergeSha: "abc1234def" });
    expect(await run()).toMatchObject({ ok: true, landed: { pr: 37, mergeSha: "abc1234d", alreadyMerged: true } });
    expect(github.merge).not.toHaveBeenCalled();
    expect(github.deleteBranch).toHaveBeenCalled();
  });

  test("refuses a PR with a pending check", async () => {
    const { github, run } = land({ ...prData, statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: "", name: "t" }] });
    expect((await run()).needs).toBe("land-refused");
    expect(github.merge).not.toHaveBeenCalled();
  });

  test("refuses outside a usable repo (detectRepoMode)", async () => {
    const h = harness();
    const github = { readPR: vi.fn(), merge: vi.fn(), deleteBranch: vi.fn() };
    const r = await handler({ ...DEFAULTS, cwd: "/x", landPr: 1 }, { ...h.deps, github, repoMode: () => "none" });
    expect(r.needs).toBe("land-refused");
    expect(github.readPR).not.toHaveBeenCalled();
  });

  test("a failed merge is a tool-error, a failed branch delete only a warning", async () => {
    const bad = land(prData, { merge: vi.fn(() => { throw new Error("boom"); }) });
    expect((await bad.run()).needs).toBe("tool-error");
    const warn = land(prData, { deleteBranch: vi.fn(() => ({ ok: false, error: "x" })) });
    const r = await warn.run();
    expect(r.ok).toBe(true);
    expect(r.warnings[0]).toMatch(/not deleted/);
  });
});

describe("ship_run — survival gate (needs merge-decisions)", () => {
  const lost = { id: "h1", file: "ui.css", header: "@@ -6,1 +6,1 @@", verdict: "same-aspect-candidate", author: "alice", upstreamPr: 12, missing: ["color: red;"], resurrected: [], candidatePath: "ui.css" };
  const blocked = { ok: false, open: [lost], lost: [lost], survivedCount: 3, resolvedCount: 0, anchor: "a1" };

  test("runs after preflight; a lost hunk stops before the build with the detail", async () => {
    const h = harness();
    h.deps.survival.mockReturnValueOnce(blocked);
    const res = await handler(P(), h.deps);
    expect(res).toMatchObject({ ok: false, stage: "preflight", needs: "merge-decisions" });
    expect(res.detail).toMatchObject({ where: "preflight", survivedCount: 3, anchor: "a1" });
    expect(res.detail.lost[0]).toMatchObject({ id: "h1", file: "ui.css", upstreamPr: 12, author: "alice", verdict: "same-aspect-candidate" });
    expect(res.resume.mergeDecisions.resolved[0]).toHaveProperty("hunk");
    expect(h.names()).toEqual(["ship_preflight"]);
    expect(h.deps.survival).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/repo", base: "main", branch: "feat/x", resolved: [] }));
  });

  test("the re-call passes resolved hunks to the gate, records decisions, and hands them to the release", async () => {
    const h = harness();
    const resolved = [{ hunk: "h1", action: "decided", aspect: "ui.css›.button›color", value: "color: yellow" }];
    h.deps.recordDecisions.mockReturnValueOnce({ written: true, count: 1, committed: true });
    const res = await handler(P({ mergeDecisions: { resolved } }), h.deps);
    expect(res.ok).toBe(true);
    expect(h.deps.survival).toHaveBeenCalledWith(expect.objectContaining({ resolved }));
    expect(h.deps.recordDecisions).toHaveBeenCalledWith("/repo", resolved, expect.any(Object));
    expect(res.mergeDecisions).toEqual({ recorded: 1, committed: true });
    const rel = h.calls.find((c) => c[0] === "ship_release")[1];
    expect(rel.mergeDecisions).toEqual([{ hunk: "h1", action: "decided" }]);
  });

  test("resolved hunks persist in the checkpoint across re-calls", async () => {
    const h = harness();
    h.deps.survival.mockReturnValueOnce({ ...blocked, open: [{ ...lost, id: "h2" }] });
    const first = await handler(P({ mergeDecisions: { resolved: [{ hunk: "h1", action: "restored" }] } }), h.deps);
    expect(first.needs).toBe("merge-decisions");
    expect(h.cp().run.mergeDecisions.resolved).toEqual([{ hunk: "h1", action: "restored" }]);
    await handler(P({ mergeDecisions: { resolved: [{ hunk: "h2", action: "restored" }] } }), h.deps);
    expect(h.deps.survival.mock.calls[1][0].resolved.map((r) => r.hunk)).toEqual(["h1", "h2"]);
  });

  test("release reports a pre-merge loss → needs merge-decisions with the PR left open", async () => {
    const h = harness({ ship_release: () => ({ success: false, pr: 42, prLeftOpen: { number: 42 }, mergeDecisionsRequired: { where: "pre-merge", lost: [{ id: "h1" }], survivedCount: 2, anchor: "a1" } }) });
    const res = await handler(P(), h.deps);
    expect(res).toMatchObject({ ok: false, stage: "release", needs: "merge-decisions" });
    expect(res.detail).toMatchObject({ where: "pre-merge", prLeftOpen: { number: 42 } });
  });

  test("integration after rebaseRequired at release is a merge followed by the gate", async () => {
    let r = 0;
    const h = harness({ ship_release: () => (r++ === 0 ? { success: false, rebaseRequired: true, prLeftOpen: { number: 42 } } : ok.ship_release()) });
    h.deps.survival.mockReturnValueOnce({ ok: true, open: [], lost: [], survivedCount: 1, resolvedCount: 0 }).mockReturnValueOnce(blocked);
    const res = await handler(P(), h.deps);
    expect(h.deps.rebase).toHaveBeenCalledWith("main", "/repo");
    expect(res).toMatchObject({ needs: "merge-decisions", detail: { where: "after-integration", prLeftOpen: { number: 42 } } });
  });

  test("a resume after the bump with decisions re-gates and rebuilds the changed tree before the release", async () => {
    const h = harness({}, { steps: { preflight: true, build: { fullSuiteVia: "ci" }, bump: { bump: "minor", vNew: "1.3.0" } }, base: "main", branch: "feat/x", run: { preflight: { base: "main", branch: "feat/x", mode: "git", intermediate: false, inWorktree: true, mergeStrategy: "squash" }, buildTree: "T0", build: { steps: [] } } });
    ver.current = "1.3.0";
    const res = await handler(P({ mergeDecisions: { resolved: [{ hunk: "h1", action: "restored" }] } }), h.deps);
    expect(res.ok).toBe(true);
    expect(h.deps.survival.mock.calls[0][0]).toMatchObject({ base: "main", branch: "feat/x" });
    expect(h.names()).toEqual(["ship_build", "ship_release", "ship_cleanup", "ship_hygiene"]);
  });

  test("a ledger-only change after the bump does not rerun the build (#1398)", async () => {
    const trees = [];
    const mk = (treeFor) => {
      const h = harness({}, { steps: { preflight: true, build: { fullSuiteVia: "ci" }, bump: { bump: "minor", vNew: "1.3.0" } }, base: "main", branch: "feat/x", run: { preflight: { base: "main", branch: "feat/x", mode: "git", intermediate: false, inWorktree: true, mergeStrategy: "squash" }, buildTree: "T0", bumpTree: "TB", build: { steps: [] } } });
      h.deps.treeHash = async (_cwd, opts) => { trees.push(opts); return treeFor(opts); };
      return h;
    };
    ver.current = "1.3.0";
    // only the ledger differs: the excluded key still equals the bumped tree
    const h = mk((opts) => (opts && opts.exclude ? "TB" : "T2"));
    const res = await handler(P({ mergeDecisions: { resolved: [{ hunk: "h1", action: "decided", aspect: "VERSION›x›y" }] } }), h.deps);
    expect(res.ok).toBe(true);
    expect(h.names()).toEqual(["ship_release", "ship_cleanup", "ship_hygiene"]);
    expect(trees.some((o) => o && o.exclude.includes(".claude/merge-decisions.json"))).toBe(true);
    // a restored hunk changes code: the build reruns
    const h2 = mk((opts) => (opts && opts.exclude ? "TX" : "T2"));
    await handler(P({ mergeDecisions: { resolved: [{ hunk: "h1", action: "restored" }] } }), h2.deps);
    expect(h2.names()).toContain("ship_build");
  });

  test("a skipped check (fail open) only warns", async () => {
    const h = harness();
    h.deps.survival.mockReturnValueOnce({ ok: true, skipped: "no-anchor", open: [], lost: [], survivedCount: 0, resolvedCount: 0 });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(res.warnings.join(" ")).toMatch(/survival check skipped \(preflight\): no-anchor/);
  });
});

// #1191: resume after a blocked release + ship_cleanup (no checkpoint): the branch's own release commit is reused.
describe("bump already on the branch (#1191)", () => {
  test("no checkpoint bump, landedBump finds v1.3.0 → ship_version_bump is not called, the release ships 1.3.0", async () => {
    const h = harness();
    h.deps.landedBump = vi.fn(() => ({ vNew: "1.3.0", vOld: "1.2.3", commit: "c0ffee0000000000000000000000000000000000" }));
    const r = await handler({ cwd: "/repo", bump: "minor", changelogEntry: "- x" }, h.deps);
    expect(r.ok).toBe(true);
    expect(h.names()).not.toContain("ship_version_bump");
    const rel = h.calls.find((c) => c[0] === "ship_release")[1];
    expect(rel.commitMessage).toBe("chore(release): v1.3.0");
    expect(r.warnings.join(" ")).toMatch(/bump reused, not repeated/);
    expect(fs.writeFileSync).not.toHaveBeenCalled(); // no second CHANGELOG heading
  });
  test("nothing landed → the bump runs as usual", async () => {
    const h = harness();
    h.deps.landedBump = vi.fn(() => null);
    await handler({ cwd: "/repo", bump: "minor", changelogEntry: "- x" }, h.deps);
    expect(h.names()).toContain("ship_version_bump");
  });
});

describe("ship_run — a build step the time limit stopped", () => {
  const timedOut = (limitSec) => ({ success: false, steps: [{ step: "test", success: false }], failedAt: "test", timeoutHit: { step: "test", limitSec } });

  test("is retried with a doubled limit and the ship goes on when it passes", async () => {
    let n = 0;
    const h = harness({ ship_build: (p) => (++n === 1 ? timedOut(p.stepTimeoutSec || 300) : ok.ship_build()) });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    const builds = h.calls.filter((c) => c[0] === "ship_build");
    expect(builds).toHaveLength(2);
    expect(builds[1][1].stepTimeoutSec).toBe(600);
    expect(res.buildTimeoutRetries).toEqual([{ step: "test", fromSec: 300, toSec: 600 }]);
  });

  test("escalates 300 → 600 → 1200 and then reports build-red with the timeout", async () => {
    const h = harness({ ship_build: (p) => timedOut(p.stepTimeoutSec || 300) });
    const res = await handler(P(), h.deps);
    expect(res.needs).toBe("build-red");
    expect(h.calls.filter((c) => c[0] === "ship_build").map((c) => c[1].stepTimeoutSec)).toEqual([undefined, 600, 1200]);
    expect(res.detail.timeoutHit.limitSec).toBe(1200);
  });

  test("never goes past the cap", async () => {
    const h = harness({ ship_build: (p) => timedOut(p.stepTimeoutSec || 300) });
    const res = await handler(P({ build: { stepTimeoutSec: 3600 } }), h.deps);
    expect(res.needs).toBe("build-red");
    expect(h.calls.filter((c) => c[0] === "ship_build")).toHaveLength(1);
  });

  test("a red test is not retried", async () => {
    const h = harness({ ship_build: () => ({ success: false, steps: [{ step: "test", success: false }], failedAt: "test" }) });
    const res = await handler(P(), h.deps);
    expect(res.needs).toBe("build-red");
    expect(h.calls.filter((c) => c[0] === "ship_build")).toHaveLength(1);
  });
});

describe("ship_run — PR title and body are derived when not passed", () => {
  const log = () => "feat(ship): keep the turn\nfix(ship): typo\nchore(release): v1.3.0";
  test("a call without body no longer fails the release params", async () => {
    const h = harness();
    const res = await handler(P({ body: undefined, title: undefined }), h.deps);
    expect(res.ok).toBe(true);
    const rel = h.calls.find((c) => c[0] === "ship_release")[1];
    expect(typeof rel.title).toBe("string");
    expect(rel.body).toBe("### Added\n- thing"); // the CHANGELOG entry
    expect(res.warnings.some((w) => /PR title and body not passed/.test(w))).toBe(true);
  });
  test("title: oldest work commit; body: commit list without the release commit", () => {
    const r = prTextDefaults({ changelogEntry: null }, { cwd: "/repo", base: "main", branch: "feat/x" }, log);
    expect(r).toEqual({ title: "feat(ship): keep the turn", body: "- feat(ship): keep the turn\n- fix(ship): typo", defaulted: ["title", "body"] });
  });
  test("passed values are kept, an empty body is a body", () => {
    expect(prTextDefaults({ title: "feat: x", body: "" }, { cwd: "/repo", base: "main", branch: "feat/x" }, log)).toEqual({ title: "feat: x", body: "", defaulted: [] });
  });
  test("no commits readable -> the branch name", () => {
    expect(prTextDefaults({}, { cwd: "/repo", base: "main", branch: "feat/x" }, () => null).title).toBe("feat/x");
  });
});

describe("ship_run — the repo's ship turn", () => {
  /** A turn that calls onWait once (the ship is not first) and then resolves with `end`. */
  const waiting = (h, end = {}) => {
    h.deps.turn = vi.fn(async (_cwd, opts) => {
      const verdict = await opts.onWait({ position: 2, ahead: [{ branch: "feat/first" }], waitedMs: 0 });
      Object.assign(h.turn, verdict === "abort" ? { outcome: "aborted", held: false } : { outcome: "waited", waitedMs: 95_000 }, end);
      return h.turn;
    });
  };

  test("the check during the wait pushes nothing: preflight runs with autoPush off and no early push", async () => {
    const h = harness();
    const seen = [];
    const base = h.deps.tools.ship_preflight[1];
    h.deps.tools.ship_preflight[1] = async (p) => { seen.push({ earlyPush: p.earlyPush, autoPush: p.autoPush }); return base(p); };
    waiting(h);
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(seen[0]).toEqual({ earlyPush: false, autoPush: false });
    expect(seen.slice(1).every((p) => p.autoPush !== false)).toBe(true); // at its turn the ship pushes as usual
  });

  test("is taken before the first preflight and given back right after the merge", async () => {
    const h = harness();
    const order = [];
    h.deps.turn = vi.fn(async () => { order.push("turn"); return h.turn; });
    const base = h.deps.tools.ship_preflight[1];
    h.deps.tools.ship_preflight[1] = async (p) => { order.push("preflight"); return base(p); };
    const cleanup = h.deps.tools.ship_cleanup[1];
    h.deps.tools.ship_cleanup[1] = async (p) => { order.push(`cleanup:${h.turn.leave.mock.calls.length}`); return cleanup(p); };
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(order.slice(0, 2)).toEqual(["turn", "preflight"]);
    expect(order).toContain("cleanup:1"); // the next ship starts while this one cleans up
    expect(h.deps.turn.mock.calls[0][1]).toMatchObject({ worktree: "/repo", waitMs: 40 * 60_000 });
    expect(res.turn).toEqual({ outcome: "first", waitedMs: 0, position: 1 });
    expect(h.turn.park).not.toHaveBeenCalled();
  });

  test("a waiting ship runs one preflight without the early push, then the real one when its turn came", async () => {
    const h = harness();
    waiting(h);
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    const pre = h.calls.filter((c) => c[0] === "ship_preflight").map((c) => c[1].earlyPush);
    expect(pre).toEqual([false, true]);
    expect(h.names().filter((n) => n === "ship_build")).toHaveLength(1);
    expect(res.turn).toMatchObject({ outcome: "waited", waitedMs: 95_000 });
    expect(res.tests.map((t) => t.method)).toContain("Ship-Reihenfolge");
  });

  test("a waiting ship that cannot run anyway says so at once and gives its place back", async () => {
    const h = harness({ ship_preflight: () => ({ ready: false, errors: ["behind and dirty"] }) });
    waiting(h);
    const res = await handler(P(), h.deps);
    expect(res.needs).toBe("preflight-failed");
    expect(h.calls.filter((c) => c[0] === "ship_preflight")).toHaveLength(1);
    expect(h.names()).not.toContain("ship_build");
  });

  test("the wait limit returns turn-wait and never builds", async () => {
    const h = harness();
    Object.assign(h.turn, { outcome: "timeout", waitedMs: 2_400_000, position: 3, ahead: [{ branch: "feat/a" }, { branch: "feat/b" }], held: false, parked: true });
    const res = await handler(P({ turnWaitSec: 2400 }), h.deps);
    expect(res).toMatchObject({ ok: false, stage: "turn", needs: "turn-wait", detail: { position: 3, waitedMs: 2_400_000, parked: true } });
    expect(res.detail.ahead).toHaveLength(2);
    expect(h.names()).toEqual([]);
    expect(h.deps.turn.mock.calls[0][1].waitMs).toBe(2_400_000);
  });

  test("a decision point the model answers at once parks the place, every other one gives it back", async () => {
    const h = harness();
    const res = await handler(P({ codexGate: true }), h.deps);
    expect(res.needs).toBe("codex-judgment");
    expect(h.turn.park).toHaveBeenCalledWith(TURN_PARK_MS["codex-judgment"]);
    expect(h.turn.leave).not.toHaveBeenCalled();
    expect(res.partial.turn.parkedForSec).toBe(600);

    const red = harness({ ship_build: () => ({ success: false, steps: [{ step: "test", success: false }] }) });
    const r2 = await handler(P(), red.deps);
    expect(r2.needs).toBe("build-red");
    expect(red.turn.park).not.toHaveBeenCalled();
    expect(red.turn.leave).toHaveBeenCalledTimes(1);
  });

  test("shipTurn:false and a merged release skip the turn", async () => {
    const h = harness();
    await handler(P({ shipTurn: false }), h.deps);
    expect(h.deps.turn).not.toHaveBeenCalled();
    const done = harness({}, { steps: { preflight: true, build: { fullSuiteVia: "ci" }, bump: { bump: "minor", vNew: "1.2.3" }, release: { pr: 42, merged: "main", tag: "alpha/v1.2.3", tagVerified: true } }, base: "main", branch: "feat/x" });
    await handler(P(), done.deps);
    expect(done.deps.turn).not.toHaveBeenCalled();
  });
});

describe("ship_run — machine load reported by ship_build", () => {
  test("a step ship_build already gave more time under load is not restarted from zero", async () => {
    const stretched = { success: false, steps: [{ step: "test", success: false }], failedAt: "test", timeoutHit: { step: "test", limitSec: 1439 }, limitStretched: [{ step: "test", fromSec: 300, toSec: 600, reason: "priority:game.exe" }, { step: "test", fromSec: 600, toSec: 1200, reason: "priority:game.exe" }] };
    const h = harness({ ship_build: () => stretched });
    const res = await handler(P(), h.deps);
    expect(res.needs).toBe("build-red");
    expect(h.calls.filter((c) => c[0] === "ship_build")).toHaveLength(1);
    expect(res.partial.buildTimeoutRetries).toBeUndefined();
    expect(res.partial.machineLoad).toEqual({ waitedMs: 0, stretched: stretched.limitStretched });
  });

  test("a build its own guard ended under load is handed back at once, marked inner (#1405)", async () => {
    const h = harness({ ship_build: () => ({ success: false, steps: [{ step: "build", success: false }], failedAt: "build", timeoutHit: { step: "build", limitSec: 300, inner: true } }) });
    const res = await handler(P(), h.deps);
    expect(res.needs).toBe("build-red");
    expect(res.detail.timeoutHit.inner).toBe(true);
    expect(h.calls.filter((c) => c[0] === "ship_build")).toHaveLength(1);
  });

  test("a stretched lint does not stop the retry of a test step that timed out on a free machine", async () => {
    let n = 0;
    const h = harness({ ship_build: () => (++n === 1
      ? { success: false, steps: [{ step: "test", success: false }], failedAt: "test", timeoutHit: { step: "test", limitSec: 300 }, limitStretched: [{ step: "lint", fromSec: 300, toSec: 600, reason: "budget:cpu" }] }
      : ok.ship_build()) });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.calls.filter((c) => c[0] === "ship_build")).toHaveLength(2);
  });

  test("steps the load governor held back show up on the card (#1503)", async () => {
    const h = harness({ ship_build: () => ({ ...ok.ship_build(), heldBack: [{ step: "test", heldMs: 390_000 }] }) });
    const res = await handler(P(), h.deps);
    expect(res.machineLoad.heldMs).toBe(390_000);
    expect(res.tests).toContainEqual({ method: "PC-Last", result: "Schritte 6:30 min vom Last-Wächter gebremst" });
  });

  test("the wait for a free machine and raised limits show up on the card", async () => {
    const h = harness({ ship_build: () => ({ ...ok.ship_build(), loadWait: { waitedMs: 150_000, waits: [{ step: "test", waitedMs: 150_000, outcome: "waited" }] }, limitStretched: [{ step: "test", fromSec: 300, toSec: 600, reason: "budget:cpu" }] }) });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(res.machineLoad.waitedMs).toBe(150_000);
    expect(res.tests).toContainEqual({ method: "PC-Last", result: "2:30 min auf freie Ressourcen gewartet · Zeitlimit 1x unter Last verlängert" });
    const en = await handler(P({ lang: "en" }), harness({ ship_build: () => ({ ...ok.ship_build(), loadWait: { waitedMs: 150_000, waits: [] } }) }).deps);
    expect(en.tests).toContainEqual({ method: "Machine load", result: "waited 2:30 min for a free machine" });
  });

  test("build.loadWaitSec reaches ship_build", async () => {
    const h = harness();
    await handler(P({ build: { loadWaitSec: 0 } }), h.deps);
    expect(h.calls.find((c) => c[0] === "ship_build")[1].loadWaitSec).toBe(0);
  });
});

describe("ship_run — a cloud ship brings its own tag workflow (#1437)", () => {
  const offer = { setupOffer: { text: "Tag-Workflow einrichten", reply: "Tag-Workflow einrichten" }, commands: ["git tag -a alpha/v1.3.0"] };
  const untagged = () => ({ ...ok.ship_release(), tagVerified: false, tagHandoff: structuredClone(offer) });

  test("it is added after the preflight and before the build, once", async () => {
    const order = [];
    const h = harness({ ship_build: () => { order.push("build"); return ok.ship_build(); } });
    h.deps.tagWorkflow.add = vi.fn(() => { order.push("add"); return { added: true, sha: "c1", paths: ["a.yml"] }; });
    const res = await handler(P(), h.deps);
    expect(order).toEqual(["add", "build"]);
    expect(h.deps.tagWorkflow.add).toHaveBeenCalledWith(expect.objectContaining({ base: "main", mode: "git", intermediate: false, bump: "minor" }));
    expect(res.tagWorkflow).toMatchObject({ added: true });
    expect(res.warnings.join()).not.toMatch(/not set up/);
  });

  test("a refused setup is said once with its reason; the hand-off stays, the offer goes", async () => {
    const h = harness({ ship_release: untagged });
    h.deps.tagWorkflow.add = vi.fn(() => ({ added: false, reason: "no JSON version file" }));
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(res.warnings.filter((w) => /no JSON version file/.test(w))).toHaveLength(1);
    expect(res.release.tagHandoff.setupOffer).toBeUndefined();
    expect(res.release.tagHandoff.commands).toHaveLength(1);
    expect(h.deps.tagWorkflow.clearOffer).toHaveBeenCalled();
  });

  test("a push refused for the workflow scope ships without the workflow commit", async () => {
    let n = 0;
    const h = harness({ ship_release: () => (++n === 1 ? { success: false, error: "refusing to allow a GitHub App to create or update workflow `x.yml` without `workflows` permission" } : untagged()) });
    h.deps.tagWorkflow.add = vi.fn(() => ({ added: true, sha: "c1", paths: ["x.yml"] }));
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.deps.tagWorkflow.drop).toHaveBeenCalledWith("/repo", "c1", "main");
    expect(n).toBe(2);
    expect(res.release.tagHandoff.setupOffer).toBeUndefined();
    expect(res.warnings.filter((w) => /workflow` scope/.test(w))).toHaveLength(1);
  });

  test("a call that ended before its push: the next preflight is refused, drops the commit and goes on", async () => {
    let n = 0;
    const refusal = "1 unpushed commit(s) — push before shipping (automatic push failed: refusing to allow a GitHub App to create or update workflow `x.yml` without `workflows` permission)";
    const h = harness({
      ship_build: () => (++n === 1 ? { success: false, error: "red" } : ok.ship_build()),
      ship_preflight: () => (n === 1 && !h.deps.tagWorkflow.drop.mock.calls.length ? { ...ok.ship_preflight(), ready: false, errors: [refusal] } : ok.ship_preflight()),
    });
    h.deps.tagWorkflow.add = vi.fn(() => ({ added: true, sha: "c1", paths: ["x.yml"] }));
    expect(await handler(P(), h.deps)).toMatchObject({ ok: false });
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.deps.tagWorkflow.drop).toHaveBeenCalledTimes(1);
    expect(h.deps.tagWorkflow.add).toHaveBeenCalledTimes(1);
  });

  test("the same refusal without a commit of this ship, or one that cannot be dropped, stays release-failed", async () => {
    const refused = { ship_release: () => ({ success: false, error: "without `workflow` scope" }) };
    expect(await handler(P(), harness(refused).deps)).toMatchObject({ ok: false, needs: "release-failed" });
    const h = harness(refused);
    h.deps.tagWorkflow = { add: () => ({ added: true, sha: "c1", paths: [] }), drop: () => false, clearOffer: vi.fn() };
    expect(await handler(P(), h.deps)).toMatchObject({ ok: false, needs: "release-failed" });
  });

  test("nothing to add: the offer of the release is untouched", async () => {
    const res = await handler(P(), harness({ ship_release: untagged }).deps);
    expect(res.release.tagHandoff.setupOffer).toBeDefined();
    expect(res).not.toHaveProperty("tagWorkflow");
  });
});

describe("ship_run — a private repo spares GitHub the tests", () => {
  const local = (over = {}) => ({ first: vi.fn(() => true), adopt: vi.fn(() => ({ added: true, sha: "w1", paths: ["ci.yml"], jobs: ["ci.yml: check"] })), ...over });

  test("no early draft PR, the condition is committed before the build, the card says what was left out", async () => {
    const order = [];
    const h = harness({
      ship_build: () => { order.push("build"); return ok.ship_build(); },
      ship_release: () => ({ ...ok.ship_release(), localCi: { jobs: ["ci.yml: check"], leftOut: 1 } }),
    });
    h.deps.localCi = local({ adopt: vi.fn(() => { order.push("adopt"); return { added: true, sha: "w1", paths: [], jobs: ["ci.yml: check"] }; }) });
    const res = await handler(P(), h.deps);
    expect(res.tests.find((t) => t.method === "CI-Datei ergänzt").result).toBe("ci.yml: check (aus: # local-first: off)");
    expect(h.calls[0][1].earlyPush).toBe(false);
    expect(order).toEqual(["adopt", "build"]);
    expect(res.localCi).toMatchObject({ added: true });
    expect(res.tests.find((t) => t.method === "CI auf GitHub").result).toBe("ausgelassen, genau dieser Stand war hier schon grün (ci.yml: check)");
  });

  test("any other repo keeps the early draft PR and gets no line", async () => {
    const h = harness();
    h.deps.localCi = { first: () => false, adopt: () => null };
    const res = await handler(P(), h.deps);
    expect(h.calls[0][1].earlyPush).toBe(true);
    expect(res).not.toHaveProperty("localCi");
    expect(res.tests.some((t) => t.method === "CI auf GitHub")).toBe(false);
  });

  test("a push refused for workflow files drops both commits, the newer one first", async () => {
    let n = 0;
    const h = harness({ ship_release: () => (++n === 1 ? { success: false, error: "refusing to allow an OAuth App to create or update workflow `ci.yml` without `workflow` scope" } : ok.ship_release()) });
    h.deps.localCi = local();
    h.deps.tagWorkflow.add = vi.fn(() => ({ added: true, sha: "c1", paths: ["x.yml"] }));
    const res = await handler(P(), h.deps);
    expect(res.ok).toBe(true);
    expect(h.deps.tagWorkflow.drop.mock.calls.map((c) => c[1])).toEqual(["w1", "c1"]);
    expect(res.localCi).toMatchObject({ added: false });
  });

  test("the line claims nothing GitHub did not confirm", () => {
    const build = { localCi: { onGithub: [{ job: "ci.yml: check", reason: "`npm test` was not green here" }] } };
    expect(localCiTest({ localCi: { jobs: ["ci.yml: check"], leftOut: 0 } }, null, "en")).toBeNull();
    expect(localCiTest({}, build, "en")).toEqual({ method: "CI on GitHub", result: "ran there: ci.yml: check, `npm test` was not green here" });
  });
});
