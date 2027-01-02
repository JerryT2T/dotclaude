import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";

// zod is a runtime dep of the MCP server, not installed in the test env. The
// handler never invokes the schema (only MCP registration does), so a minimal
// chainable stub suffices to load the module.
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, number: () => node } };
});

vi.mock("node:child_process", () => ({
  execSync: vi.fn(() => ""),
  execFileSync: vi.fn(() => ""),
  spawn: vi.fn(),
  spawnSync: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })), // only run-child.js's kill paths
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => false),
  readFileSync: vi.fn(() => "{}"),
  readdirSync: vi.fn(() => []),
  copyFileSync: vi.fn(),
  mkdirSync: vi.fn(),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
  writeFileSync: vi.fn(),
}));

// Green-result store (#762) — covered for real in lib/test-results.test.js.
vi.mock("../lib/test-results.js", () => ({
  treeKey: vi.fn(() => null),
  findGreen: vi.fn(() => null),
  recordResult: vi.fn(() => null),
  usualDurationMs: vi.fn(() => null),
  normalizeCmd: (c) => String(c || "").trim().replace(/\s+/g, " ").replace(/^npm (?:t|test)(?=$| )/, "npm run test"),
}));

// Real parsers; only the machine probes are stubbed (no 500 ms CPU sample, no live lock file).
vi.mock("../lib/test-step.js", async (importOriginal) => ({
  ...(await importOriginal()),
  sampleCpu: vi.fn(async () => ({ busyPct: 10, cores: 8 })),
  readLockHolder: vi.fn(() => null),
  ciSuiteWorkflowPresent: vi.fn(() => false),
  hasGithubOrigin: vi.fn(() => false),
  changedVsBase: vi.fn(() => null),
}));

// The load governor's answers (lib/load-gate.js has its own suite): a free machine unless a test says otherwise.
const released = vi.hoisted(() => vi.fn());
vi.mock("../lib/load-gate.js", () => ({
  DEFAULT_LOAD_WAIT_SEC: 600,
  waitForLoad: vi.fn(async () => ({ outcome: "free", waitedMs: 0 })),
  machinePressed: vi.fn(() => ({ pressed: false })),
  holdForeground: vi.fn(() => released),
  heldBack: vi.fn(() => null),
}));

// Private repos test here first (lib/local-ci.js has its own suite): a repo of unknown visibility unless a test says otherwise.
vi.mock("../lib/local-ci.js", () => ({ localFirst: vi.fn(() => false), runLocalCi: vi.fn(async () => null) }));

import { handler, latestCacheVersion } from "./build.js";
import { localFirst, runLocalCi } from "../lib/local-ci.js";
import { waitForLoad, machinePressed, holdForeground, heldBack } from "../lib/load-gate.js";
import { execSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { treeKey, findGreen, recordResult, usualDurationMs } from "../lib/test-results.js";
import { sampleCpu, readLockHolder, ciSuiteWorkflowPresent, hasGithubOrigin, changedVsBase } from "../lib/test-step.js";

const PLUGIN_ROOT = "/plugin-root";
const CWD = "/consumer-repo";

// Normalize backslashes so path assertions are OS-agnostic (node:path.join
// emits `\` on win32).
const norm = (s) => String(s).replace(/\\/g, "/");
function execCommands() {
  return [...execSync.mock.calls, ...spawn.mock.calls].map((c) => norm(c[0]));
}

/**
 * A fake child process for the mocked spawn(): emits its output and closes on
 * a microtask (fake timers do not touch those). `hang` leaves it running — the
 * test then drives stdout/stderr/close itself.
 */
function proc({ status = 0, stdout = "", stderr = "", signal = null, error = null, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = undefined; // killTree() resolves at once without a pid
  if (!hang) {
    queueMicrotask(() => {
      if (stdout.length) child.stdout.emit("data", Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      if (stderr.length) child.stderr.emit("data", Buffer.from(stderr));
      if (error) child.emit("error", error);
      else child.emit("close", status, signal);
    });
  }
  return child;
}

/** The test command gets `factory()`'s child; every other command (generators, lint) succeeds. */
function mockTest(factory) {
  spawn.mockImplementation((cmd) => (String(cmd).includes("npm run test") ? factory() : proc()));
}

let savedPluginRoot;

beforeEach(() => {
  vi.clearAllMocks();
  savedPluginRoot = process.env.CLAUDE_PLUGIN_ROOT;
  // Pin pluginRoot() to a known dir via the authoritative env var so scriptPath
  // resolves deterministically (pluginRoot step 1: env set + existsSync true).
  process.env.CLAUDE_PLUGIN_ROOT = PLUGIN_ROOT;
  existsSync.mockImplementation((p) => {
    const s = norm(p);
    if (s === PLUGIN_ROOT) return true; // pluginRoot resolves here
    if (s.endsWith("/deep-knowledge")) return true; // project has a root deep-knowledge/
    return false; // package.json absent → no build/lint/test commands
  });
  execSync.mockReturnValue(""); // every generator + build-id succeeds by default
  readFileSync.mockImplementation(() => "{}"); // clearAllMocks keeps per-test implementations
  spawn.mockImplementation(() => proc());
  treeKey.mockImplementation(() => null);
  findGreen.mockImplementation(() => null);
  recordResult.mockImplementation(() => null);
  usualDurationMs.mockImplementation(() => null);
  sampleCpu.mockImplementation(async () => ({ busyPct: 10, cores: 8 }));
  readLockHolder.mockImplementation(() => null);
  waitForLoad.mockImplementation(async () => ({ outcome: "free", waitedMs: 0 }));
  machinePressed.mockImplementation(() => ({ pressed: false }));
});

afterEach(() => {
  vi.useRealTimers();
  if (savedPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT;
  else process.env.CLAUDE_PLUGIN_ROOT = savedPluginRoot;
});

describe("ship_build — script-path resolution", () => {
  test("resolves generator + build-id scripts under the plugin root (lazy accessors CALLED)", async () => {
    await handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: false });
    const cmds = execCommands();
    // The plugin deep-knowledge index generator ran with a resolved path.
    expect(cmds.some((c) => c.includes("scripts/gen-dk-index.mjs"))).toBe(true);
    // The build-id script ran (getBuildId).
    expect(cmds.some((c) => c.includes("scripts/build-id.js"))).toBe(true);
    // Every resolved command points under the pinned plugin root.
    expect(cmds.some((c) => c.includes(`${PLUGIN_ROOT}/scripts/`))).toBe(true);
  });

  test("buildIdOnly short-circuits to the build-id hash", async () => {
    execSync.mockReturnValue("deadbeef\n");
    const res = await handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: true });
    expect(res).toEqual({ success: true, buildId: "deadbeef", skipped: true });
  });
});

describe("ship_build — project deep-knowledge index (F5 regression)", () => {
  test("project deep-knowledge generator runs with the RESOLVED path, not a stringified arrow fn", async () => {
    await handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: false });

    const projectDkCall = execCommands().find(
      (c) => c.includes("deep-knowledge") && c.includes("gen-dk-index.mjs"),
    );
    // The project deep-knowledge index MUST be regenerated (existsSync → true).
    expect(projectDkCall).toBeDefined();
    // F5: `${DK_INDEX_SCRIPT}` (no parens) stringified the arrow function into
    // the command (`() => scriptPath("gen-dk-index.mjs")`). The fix `${DK_INDEX_SCRIPT()}`
    // substitutes the resolved path — so the command must contain NEITHER the
    // arrow token NOR the accessor name.
    expect(projectDkCall).not.toContain("=>");
    expect(projectDkCall).not.toContain("scriptPath");
    // It targets the project's deep-knowledge dir as the argument.
    expect(projectDkCall).toContain(`${CWD}/deep-knowledge`);
  });

  test("project deep-knowledge generator is skipped when the dir is absent", async () => {
    existsSync.mockImplementation((p) => norm(p) === PLUGIN_ROOT); // no deep-knowledge dir
    await handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: false });
    const projectDkCall = execCommands().find(
      (c) => c.includes("deep-knowledge") && c.includes("gen-dk-index.mjs"),
    );
    expect(projectDkCall).toBeUndefined();
  });
});

describe("ship_build — generator failures surfaced, not swallowed", () => {
  test("a failing deep-knowledge generator produces a warning in the result", async () => {
    spawn.mockImplementation((cmd) => (String(cmd).includes("gen-dk-index.mjs") ? proc({ status: 1, stderr: "generator boom" }) : proc()));

    const res = await handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: false });

    expect(res.success).toBe(true); // generator failure is non-fatal to the build
    expect(Array.isArray(res.warnings)).toBe(true);
    expect(res.warnings.some((w) => /dk-index/.test(w.generator))).toBe(true);
    expect(res.warnings.some((w) => /boom/.test(w.error))).toBe(true);
  });

  test("all generators succeed → empty warnings array", async () => {
    const res = await handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: false });
    expect(res.success).toBe(true);
    expect(res.warnings).toEqual([]);
  });
});

describe("ship_build — README roster generator (stale MCP server regression)", () => {
  // 2026-09-25: the session's ship server ran from cache devops/0.201.4 while the
  // repo was at 0.203.0; its bundled gen-readme-sections.mjs did not know
  // SubagentStart and rewrote README.md + architecture.html with 57 of 58 hooks.
  const SRC = "/dotclaude";
  const REPO_GEN = `${SRC}/plugins/devops/scripts/gen-readme-sections.mjs`;
  const BUNDLED_GEN = `${PLUGIN_ROOT}/scripts/gen-readme-sections.mjs`;
  const readmeCalls = () => execCommands().filter((c) => c.includes("gen-readme-sections.mjs"));
  const build = (cwd) => handler({ cwd, buildCmd: null, lintCmd: null, testCmd: null, buildIdOnly: false });

  function pluginSourceRepo({ repoGenerator, repoVersion = null, bundledVersion = null }) {
    existsSync.mockImplementation((p) => {
      const s = norm(p);
      if (s === PLUGIN_ROOT || s === `${SRC}/plugins/devops`) return true;
      if (s === REPO_GEN) return repoGenerator;
      return false;
    });
    const versions = {
      [`${SRC}/plugins/devops/.claude-plugin/plugin.json`]: repoVersion,
      [`${PLUGIN_ROOT}/.claude-plugin/plugin.json`]: bundledVersion,
    };
    readFileSync.mockImplementation((p) => {
      const version = versions[norm(p)];
      if (!version) throw new Error(`ENOENT: ${p}`);
      return JSON.stringify({ name: "devops", version });
    });
  }

  test("plugin source repo runs its OWN generator, never the older bundled one", async () => {
    pluginSourceRepo({ repoGenerator: true, repoVersion: "0.203.0", bundledVersion: "0.201.4" });
    const res = await build(SRC);
    const calls = readmeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`"${REPO_GEN}" "${SRC}"`);
    expect(calls[0]).not.toContain(BUNDLED_GEN);
    expect(res.warnings).toEqual([]);
  });

  test("consumer repo keeps the bundled generator (unchanged behavior)", async () => {
    await build(CWD);
    const calls = readmeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`"${BUNDLED_GEN}" "${CWD}"`);
  });

  test.each([
    ["older", "0.201.4", "0.203.0"],
    ["numerically older (not lexicographic)", "0.99.0", "0.100.0"],
    ["unknown version", null, "0.203.0"],
    ["repo version unknown", "0.203.0", null],
  ])("repo without its own generator + %s bundled one → markers left untouched, warning", async (_, bundledVersion, repoVersion) => {
    pluginSourceRepo({ repoGenerator: false, repoVersion, bundledVersion });
    const res = await build(SRC);
    expect(readmeCalls()).toEqual([]);
    const warning = res.warnings.find((w) => w.generator === "readme-sections");
    expect(warning?.error).toMatch(/skipped/);
    expect(res.success).toBe(true);
  });

  test.each([
    ["same", "0.203.0", "0.203.0"],
    ["newer", "0.204.0", "0.203.0"],
  ])("repo without its own generator + %s bundled one → bundled runs", async (_, bundledVersion, repoVersion) => {
    pluginSourceRepo({ repoGenerator: false, repoVersion, bundledVersion });
    const res = await build(SRC);
    const calls = readmeCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(`"${BUNDLED_GEN}" "${SRC}"`);
    expect(res.warnings).toEqual([]);
  });
});

describe("latestCacheVersion (AUD-C047)", () => {
  test("numeric semver order, not lexicographic", () => {
    expect(latestCacheVersion(["0.183.9", "0.183.12", "0.99.40"])).toBe("0.183.12");
    expect(latestCacheVersion(["0.9.0", "0.10.0"])).toBe("0.10.0");
  });
  test("non-semver names only when nothing else exists", () => {
    expect(latestCacheVersion(["zzz-temp", "0.2.0"])).toBe("0.2.0");
    expect(latestCacheVersion(["b", "a"])).toBe("b");
    expect(latestCacheVersion([])).toBeNull();
  });
});

const TEST = "npm run test";
const testCalls = () => spawn.mock.calls.filter((c) => String(c[0]).includes(TEST));
const testCall = () => testCalls()[0];
const buildWithTests = (extra = {}, ctx = undefined) => handler({ cwd: CWD, buildCmd: null, lintCmd: null, testCmd: TEST, buildIdOnly: false, ...extra }, ctx);
const red = (stdout, stderr = "") => ({ status: 1, stdout, stderr });
const LOCK_WAITING = "[suite-lock] another full test run is active (pid 4242, C:/other) — waiting for it to finish\n";

describe("ship_build — harness-side failures are named, not read as red tests", () => {
  test("runs asynchronously through the shell, hidden window, no sync spawn", async () => {
    await buildWithTests();
    expect(testCall()[1]).toMatchObject({ cwd: CWD, shell: true, windowsHide: true });
  });

  test("output beyond 64 MiB stops the step as output-overflow", async () => {
    mockTest(() => proc({ status: 0, stdout: Buffer.alloc(64 * 1024 * 1024 + 1) }));
    const res = await buildWithTests();
    expect(res.success).toBe(false);
    expect(res.failedAt).toBe("test");
    const step = res.steps.find((s) => s.step === "test");
    expect(step.failure).toBe("output-overflow");
    expect(step.output).toMatch(/not by a failing test/);
    expect(res.failureKind).toBeUndefined();
  });

  test("I2: the step limit defaults to 300 s and is configurable", async () => {
    vi.useFakeTimers();
    mockTest(() => proc({ hang: true }));
    let p = buildWithTests();
    await vi.advanceTimersByTimeAsync(299_000);
    expect(testCalls()).toHaveLength(1); // still running, not stopped yet
    await vi.advanceTimersByTimeAsync(3_000);
    expect((await p).timeoutHit).toMatchObject({ step: "test", limitSec: 300 });

    p = buildWithTests({ stepTimeoutSec: 600 });
    await vi.advanceTimersByTimeAsync(400_000);
    let settled = false;
    p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false); // 400 s < 600 s
    await vi.advanceTimersByTimeAsync(202_000);
    expect((await p).timeoutHit).toMatchObject({ step: "test", limitSec: 600 });
  });

  test("I2: a timed-out step names the limit in the result (timeoutHit)", async () => {
    mockTest(() => proc({ status: null, signal: "SIGTERM" }));
    const res = await buildWithTests();
    expect(res.failedAt).toBe("test");
    expect(res.timeoutHit).toMatchObject({ step: "test", limitSec: 300 });
    expect(res.timeoutHit.note).toMatch(/300 s step limit.*stepTimeoutSec/);
    const step = res.steps.find((s) => s.step === "test");
    expect(step.failure).toBe("timeout");
    expect(step.output).toMatch(/300 s limit/);
  });

  test("I2: a red test carries no timeoutHit", async () => {
    mockTest(() => proc(red(" FAIL  a.test.js > x\n")));
    const res = await buildWithTests();
    expect(res.failedAt).toBe("test");
    expect(res.timeoutHit).toBeUndefined();
  });

  test("a spawn error is a plain red step, not a harness timeout", async () => {
    mockTest(() => proc({ error: new Error("spawn ENOENT") }));
    const res = await buildWithTests();
    expect(res.success).toBe(false);
    expect(res.steps.find((s) => s.step === "test")).toMatchObject({ output: expect.stringContaining("ENOENT") });
    expect(res.timeoutHit).toBeUndefined();
  });
});

describe("ship_build — the suite-lock wait does not eat the step limit", () => {
  // 2026-10-29: `npm test` with stepTimeoutSec 300 was killed at 300 s although
  // 147 s of it were spent waiting on another worktree's suite-lock.
  let child;
  beforeEach(() => {
    vi.useFakeTimers();
    child = proc({ hang: true });
    mockTest(() => child);
  });
  const stderr = (text) => child.stderr.emit("data", Buffer.from(text));
  const close = (code = 0) => child.emit("close", code, null);

  test("a run that waited 100 s on the lock and then needed 25 s passes a 30 s limit", async () => {
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(0);
    stderr(LOCK_WAITING);
    await vi.advanceTimersByTimeAsync(100_000);
    stderr("[suite-lock] acquired after 100 s\n");
    await vi.advanceTimersByTimeAsync(25_000);
    close();
    const res = await p;
    expect(res.success).toBe(true);
    expect(res.timeoutHit).toBeUndefined();
    expect(res.load).toMatchObject({ lockWaitMs: 100_000 });
  });

  test("the limit clock restarts at lock acquisition: a run over the limit afterwards still times out", async () => {
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(0);
    stderr(LOCK_WAITING);
    await vi.advanceTimersByTimeAsync(100_000);
    stderr("[suite-lock] acquired after 100 s\n");
    await vi.advanceTimersByTimeAsync(25_000); // 125 s in: 25 s of the 30 s run
    let settled = false;
    p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    const res = await p;
    expect(res.timeoutHit).toMatchObject({ step: "test", limitSec: 30 });
  });

  test("a lock wait that never ends is capped (35 min) — the step still times out", async () => {
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(0);
    stderr(LOCK_WAITING);
    await vi.advanceTimersByTimeAsync(35 * 60_000 + 25_000);
    let settled = false;
    p.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await p).timeoutHit).toMatchObject({ step: "test", limitSec: 30 });
  });

  test("without a lock wait the limit is unchanged", async () => {
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(32_000);
    expect((await p).timeoutHit).toMatchObject({ step: "test", limitSec: 30 });
  });
});

describe("ship_build — progress heartbeat during a long step", () => {
  // 2026-10-29: Claude Code aborted ship_run with "sent no response or progress for
  // 1800s" — nothing ever reported that the step was alive.
  test("calls progress every 30 s with the running time and the lock wait", async () => {
    vi.useFakeTimers();
    const child = proc({ hang: true });
    mockTest(() => child);
    const progress = vi.fn();
    const p = buildWithTests({ stepTimeoutSec: 1800 }, { progress });
    await vi.advanceTimersByTimeAsync(0);
    child.stderr.emit("data", Buffer.from(LOCK_WAITING));
    await vi.advanceTimersByTimeAsync(100_000);
    expect(progress).toHaveBeenCalledTimes(3);
    expect(progress.mock.calls[0][0]).toBe("test: running 30s, lock wait 30s");
    expect(progress.mock.calls[2][0]).toBe("test: running 1m30s, lock wait 1m30s");
    child.stderr.emit("data", Buffer.from("[suite-lock] acquired after 100 s\n"));
    await vi.advanceTimersByTimeAsync(150_000);
    expect(progress.mock.calls.at(-1)[0]).toBe("test: running 4m00s, lock wait 1m40s");
    child.emit("close", 0, null);
    expect((await p).success).toBe(true);
    const calls = progress.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(progress).toHaveBeenCalledTimes(calls); // heartbeat stopped with the step
  });

  test("no progress callback → nothing to call, the step runs as before", async () => {
    const res = await buildWithTests();
    expect(res.success).toBe(true);
  });
});

describe("ship_build — green-result reuse by tree hash (#762)", () => {
  const KEY = { treeHash: "a".repeat(40), method: "worktree" };

  test("a matching green record skips the test run and reports testsReused", async () => {
    treeKey.mockImplementation(() => KEY);
    findGreen.mockImplementation(() => ({ treeHash: KEY.treeHash, testCmd: TEST, passed: true, at: "2026-10-20T10:00:00.000Z", source: "agent" }));
    const res = await buildWithTests();
    expect(res.success).toBe(true);
    expect(testCall()).toBeUndefined();
    expect(res.testsReused).toEqual({ treeHash: KEY.treeHash, at: "2026-10-20T10:00:00.000Z", source: "agent", testCmd: TEST });
    expect(res.steps.find((s) => s.step === "test")).toMatchObject({ success: true, reused: true });
    expect(findGreen).toHaveBeenCalledWith(CWD, { treeHash: KEY.treeHash, testCmd: TEST });
  });

  test("no record → runs, and a green run on an unchanged tree is recorded", async () => {
    treeKey.mockImplementation(() => KEY);
    const res = await buildWithTests();
    expect(testCall()).toBeDefined();
    expect(res.testsReused).toBeUndefined();
    expect(recordResult).toHaveBeenCalledWith(CWD, expect.objectContaining({ treeHash: KEY.treeHash, testCmd: TEST, passed: true, source: "ship_build" }));
  });

  test("tree changed during the run → not recorded", async () => {
    let n = 0;
    treeKey.mockImplementation(() => (n++ === 0 ? KEY : { treeHash: "b".repeat(40), method: "worktree" }));
    await buildWithTests();
    expect(recordResult).not.toHaveBeenCalled();
  });

  test("reuseGreen:false always runs", async () => {
    treeKey.mockImplementation(() => KEY);
    findGreen.mockImplementation(() => ({ treeHash: KEY.treeHash, testCmd: TEST, passed: true, at: "x", source: "agent" }));
    const res = await buildWithTests({ reuseGreen: false });
    expect(testCall()).toBeDefined();
    expect(res.testsReused).toBeUndefined();
  });

  test("a red run is never recorded", async () => {
    treeKey.mockImplementation(() => KEY);
    mockTest(() => proc(red(" FAIL  a.test.js > x\n")));
    await buildWithTests();
    expect(recordResult).not.toHaveBeenCalled();
  });
});

describe("ship_build — red test step: retry, classification, names (#762)", () => {
  const EPERM = "Error: EPERM, operation not permitted, rmdir 'C:\\Users\\x\\AppData\\Local\\Temp\\vitest-iso-123'";

  test("EPERM temp-cleanup red → one retry; green retry passes the step", async () => {
    let n = 0;
    mockTest(() => proc(n++ === 0 ? red("Unhandled Errors\n", EPERM) : { status: 0, stdout: "ok", stderr: "" }));
    const res = await buildWithTests();
    expect(res.success).toBe(true);
    expect(testCalls()).toHaveLength(2);
    expect(res.steps.find((s) => s.step === "test").retried).toMatchObject({ secondPassed: true });
  });

  test("EPERM twice and no failing test → failureKind environment", async () => {
    mockTest(() => proc(red("Unhandled Errors\n", EPERM)));
    const res = await buildWithTests();
    expect(testCalls()).toHaveLength(2);
    expect(res.failureKind).toBe("environment");
    expect(res.failingTests).toEqual([]);
  });

  test("a plain red run is not retried, failureKind test, every failing name returned past the output tail", async () => {
    const names = Array.from({ length: 300 }, (_, i) => `plugins/f${i}.test.js > suite > case number ${i}`);
    mockTest(() => proc(red(names.map((n) => ` FAIL  ${n}\n${"x".repeat(200)}`).join("\n"))));
    const res = await buildWithTests();
    expect(testCalls()).toHaveLength(1);
    expect(res.failureKind).toBe("test");
    expect(res.failingTests).toEqual(names);
    expect(res.steps.find((s) => s.step === "test").output.length).toBeLessThanOrEqual(4000);
  });

  test("stdout and stderr both reach the output (stderr no longer hides the vitest summary)", async () => {
    mockTest(() => proc(red(" FAIL  a.test.js > x\n", "[suite-lock] acquired after 2 s\n")));
    const res = await buildWithTests();
    const out = res.steps.find((s) => s.step === "test").output;
    expect(out).toContain("FAIL  a.test.js > x");
    expect(out).toContain("[suite-lock]");
  });
});

describe("ship_build — red full run under load: the failing files run again", () => {
  const NAMES = ["plugins/a.test.js > s > one", "plugins/a.test.js > s > two", "plugins/b.test.js > s > three"];
  const REDRUN = () => ({ status: 1, stdout: NAMES.map((n) => ` FAIL  ${n}`).join("\n"), stderr: "" });
  function setup(second, script = "vitest run") {
    existsSync.mockImplementation((p) => norm(p) === PLUGIN_ROOT || norm(p).endsWith("package.json"));
    readFileSync.mockImplementation(() => JSON.stringify({ scripts: { test: script } }));
    treeKey.mockImplementation(() => ({ treeHash: "t1" }));
    spawn.mockImplementation((cmd) => {
      const c = String(cmd);
      if (c.includes("npx vitest run")) return proc(second);
      return proc(c.includes("npm run test") ? REDRUN() : {});
    });
    sampleCpu.mockImplementation(async () => ({ busyPct: 97, cores: 8 }));
  }
  const reruns = () => spawn.mock.calls.map((c) => String(c[0])).filter((c) => c.includes("npx vitest run"));

  test("green on the second run: the step passes, says so, and the tree is recorded", async () => {
    setup({ status: 0, stdout: "ok", stderr: "" });
    const res = await handler({ cwd: CWD, ciSuite: false, testCmd: "npm run test" });
    expect(res.success).toBe(true);
    expect(reruns()).toEqual(['npx vitest run "plugins/a.test.js" "plugins/b.test.js"']);
    expect(res.steps.find((s) => s.step === "test").rerunFailed).toMatchObject({ files: 2, passed: true, failingTests: NAMES });
    expect(res.load.note).toMatch(/3 test\(s\) in 2 file\(s\)/);
    expect(recordResult).toHaveBeenCalledTimes(1);
  });

  test("red again: the first result stands and nothing is recorded", async () => {
    setup({ status: 1, stdout: " FAIL  plugins/a.test.js > s > one", stderr: "" });
    const res = await handler({ cwd: CWD, ciSuite: false, testCmd: "npm run test" });
    expect(res.success).toBe(false);
    expect(res.failingTests).toEqual(NAMES);
    expect(res.steps.find((s) => s.step === "test").rerunFailed.passed).toBe(false);
    expect(recordResult).not.toHaveBeenCalled();
  });

  test("no load: no second run", async () => {
    setup({ status: 0, stdout: "ok", stderr: "" });
    sampleCpu.mockImplementation(async () => ({ busyPct: 10, cores: 8 }));
    const res = await handler({ cwd: CWD, ciSuite: false, testCmd: "npm run test" });
    expect(res.success).toBe(false);
    expect(reruns()).toEqual([]);
  });

  test("a test script other than plain vitest run: no second run", async () => {
    setup({ status: 0, stdout: "ok", stderr: "" }, "jest");
    const res = await handler({ cwd: CWD, ciSuite: false, testCmd: "npm run test" });
    expect(res.success).toBe(false);
    expect(reruns()).toEqual([]);
  });
});

describe("ship_build — an explicit narrower testCmd is never the full suite (#1277)", () => {
  const NARROW = "npx vitest run plugins/a.test.js";
  function setup() {
    existsSync.mockImplementation((p) => norm(p) === PLUGIN_ROOT || norm(p).endsWith("package.json"));
    readFileSync.mockImplementation(() => JSON.stringify({ scripts: { test: "vitest run" } }));
    treeKey.mockImplementation(() => ({ treeHash: "t1" }));
    findGreen.mockImplementation(() => null);
    spawn.mockImplementation(() => proc({ status: 0, stdout: "ok", stderr: "" }));
  }

  test("with a CI suite: related scope, fullSuiteVia ci, ran as given, nothing recorded or reused", async () => {
    setup();
    findGreen.mockImplementation(() => ({ treeHash: "t1", testCmd: NARROW, passed: true, at: "x", source: "agent" }));
    const res = await handler({ cwd: CWD, ciSuite: true, testCmd: NARROW });
    expect(res.success).toBe(true);
    expect(res).toMatchObject({ testScope: "related", fullSuiteVia: "ci" });
    expect(res.testScopeReason).toMatch(/CI `suite` check/);
    expect(res.testsReused).toBeUndefined();
    expect(spawn.mock.calls.some((c) => String(c[0]).includes(NARROW))).toBe(true);
    expect(recordResult).not.toHaveBeenCalled();
  });

  test("without a CI suite: still fullSuiteVia ci, so ship_release needs a recorded full local green", async () => {
    setup();
    const res = await handler({ cwd: CWD, ciSuite: false, testCmd: NARROW });
    expect(res).toMatchObject({ testScope: "related", fullSuiteVia: "ci" });
    expect(res.testScopeReason).toMatch(/no CI full-suite check/);
    expect(recordResult).not.toHaveBeenCalled();
  });

  test("an explicit testCmd equal to the detected script stays the full local suite", async () => {
    setup();
    const res = await handler({ cwd: CWD, ciSuite: true, testCmd: "npm test" });
    expect(res).toMatchObject({ testScope: "full", fullSuiteVia: "local" });
    expect(recordResult).toHaveBeenCalledTimes(1);
  });
});

describe("ship_build — load signal (#762)", () => {
  test("a lock wait from the suite-lock stderr lines is returned as load", async () => {
    mockTest(() => proc({
      status: 0, stdout: "",
      stderr: `${LOCK_WAITING}[suite-lock] acquired after 312 s\n`,
    }));
    const res = await buildWithTests();
    expect(res.success).toBe(true);
    expect(res.load).toMatchObject({ lockWaitMs: 312_000, holder: { pid: 4242, cwd: "C:/other" } });
    expect(res.load.note).toMatch(/312 s on the machine-wide test lock/);
  });

  test("a live lock holder at start or a busy CPU is reported", async () => {
    readLockHolder.mockImplementation(() => ({ pid: 7, cwd: "C:/x", heldMs: 1000 }));
    sampleCpu.mockImplementation(async () => ({ busyPct: 97, cores: 8 }));
    const res = await buildWithTests();
    expect(res.load).toMatchObject({ holder: { pid: 7 }, cpuBusyPct: 97 });
  });

  test("a live holder yields an early preRunWarning (pid, cwd, heldMs, ETA) and a stderr line", async () => {
    readLockHolder.mockImplementation(() => ({ pid: 7, cwd: "C:/x", heldMs: 42_000 }));
    usualDurationMs.mockImplementation(() => 120_000);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await buildWithTests();
    expect(res.preRunWarning).toMatchObject({ holder: { pid: 7, cwd: "C:/x" }, heldMs: 42_000, usualMs: 120_000 });
    expect(res.preRunWarning.eta).toMatch(/120 s.*holder up for 42 s/);
    expect(err.mock.calls.some(([m]) => /\[ship_build\].*pid 7/.test(m))).toBe(true);
    err.mockRestore();
    usualDurationMs.mockImplementation(() => null);
  });

  test("a busy CPU alone yields a preRunWarning", async () => {
    sampleCpu.mockImplementation(async () => ({ busyPct: 95, cores: 8 }));
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await buildWithTests();
    expect(res.preRunWarning).toMatchObject({ holder: null, cpuBusyPct: 95 });
    err.mockRestore();
  });

  test("an unloaded run carries no load field and no preRunWarning", async () => {
    const res = await buildWithTests();
    expect(res.load).toBeUndefined();
    expect(res.preRunWarning).toBeUndefined();
  });
});


describe("ship_build — machine load: the governor is asked before every heavy step", () => {
  const all = (extra = {}, ctx = undefined) => handler({ cwd: CWD, buildCmd: "npm run build", lintCmd: "npm run lint", testCmd: TEST, buildIdOnly: false, ...extra }, ctx);
  const asked = () => waitForLoad.mock.calls.map(([cmd, o]) => [cmd, o.step]);

  test("build, lint and test each ask with the command they are about to run; generators do not", async () => {
    const res = await all();
    expect(res.success).toBe(true);
    expect(asked()).toEqual([["npm run build", "build"], ["npm run lint", "lint"], [TEST, "test"]]);
    expect(res.loadWait).toBeUndefined();
  });

  test("a reused green run starts nothing and asks nothing", async () => {
    treeKey.mockImplementation(() => ({ treeHash: "T".repeat(40), method: "head" }));
    findGreen.mockImplementation(() => ({ at: "2026-12-06T10:00:00Z", source: "ship_build", testCmd: TEST }));
    await buildWithTests();
    expect(waitForLoad).not.toHaveBeenCalled();
  });

  test("a wait is reported per step and the step then runs", async () => {
    waitForLoad.mockImplementation(async (_cmd, o) => (o.step === "test"
      ? { outcome: "waited", waitedMs: 120_000, reason: "priority:game.exe", text: "CPU: game.exe has priority" }
      : { outcome: "free", waitedMs: 0 }));
    const res = await all();
    expect(res.success).toBe(true);
    expect(res.loadWait).toEqual({ waitedMs: 120_000, waits: [{ step: "test", waitedMs: 120_000, outcome: "waited", reason: "priority:game.exe" }] });
    expect(res.warnings).toEqual([]);
  });

  test("still pressed after the wait: the step starts anyway and the result says so, also on a red build", async () => {
    waitForLoad.mockImplementation(async () => ({ outcome: "timeout", waitedMs: 600_000, reason: "budget:cpu", text: "CPU over the 80 % budget" }));
    mockTest(() => proc({ status: 1, stdout: " FAIL  a.test.js > x\n" }));
    const res = await buildWithTests();
    expect(res.success).toBe(false);
    expect(testCalls()).toHaveLength(1);
    expect(res.loadWait.waits[0]).toMatchObject({ step: "test", outcome: "timeout", waitedMs: 600_000 });
    expect(res.warnings).toEqual([{ step: "test", warning: expect.stringMatching(/still under load after 10m00s \(CPU over the 80 % budget\) — test started anyway/) }]);
  });

  test("the wait budget is one for all steps and leaves the steps to come their time", async () => {
    vi.useFakeTimers();
    waitForLoad.mockImplementation(async (_cmd, o) => (o.step === "build" ? { outcome: "waited", waitedMs: 500_000, reason: "ram" } : { outcome: "free", waitedMs: 0 }));
    await all();
    const room = waitForLoad.mock.calls.map(([, o]) => o.maxWaitMs);
    // ceiling 25 min − 1 min margin = 1440 s; three steps of 300 s: the build may wait 1440 − 900 = 540 s
    expect(room[0]).toBe(540_000);
    expect(room[1]).toBe(100_000); // 600 s budget − 500 s spent
    expect(room[2]).toBe(100_000);
  });

  test("loadWaitSec 0 asks once and never waits", async () => {
    await buildWithTests({ loadWaitSec: 0 });
    expect(waitForLoad.mock.calls[0][1].maxWaitMs).toBe(0);
  });

  test("a gate that throws never holds a step back", async () => {
    waitForLoad.mockImplementation(async () => { throw new Error("state unreadable"); });
    const res = await buildWithTests();
    expect(res.success).toBe(true);
  });
});

describe("ship_build — a project's own build guard under machine load (#1405)", () => {
  const PRESSED = { pressed: true, reason: "priority:game.exe", text: "CPU: game.exe has priority" };
  const GUARD = "[build-guard] ng build exceeded the 300000ms hard ceiling\n";
  const build = (p) => { spawn.mockImplementation((cmd) => (String(cmd).includes("npm run build") ? proc(p) : proc())); };
  const go = () => handler({ cwd: CWD, buildCmd: "npm run build", lintCmd: null, testCmd: null, buildIdOnly: false });

  test("the step's process learns how long it may run, raises included; the environment stays", async () => {
    await go();
    const env = spawn.mock.calls.find(([c]) => String(c).includes("npm run build"))[1].env;
    expect(Number(env.DEVOPS_STEP_TIMEOUT_SEC)).toBeGreaterThan(1400); // 25 min ceiling − 1 min margin
    expect(env.CLAUDE_PLUGIN_ROOT).toBe(PLUGIN_ROOT);
  });

  test.each([["stderr", { stderr: GUARD }], ["stdout beside other stderr", { stdout: GUARD, stderr: "warning x\n" }]])("ended by its own guard on a pressed machine → a load timeout (%s)", async (_n, streams) => {
    machinePressed.mockImplementation(() => PRESSED);
    build({ status: 1, ...streams });
    const res = await go();
    expect(res.success).toBe(false);
    expect(res.timeoutHit).toMatchObject({ step: "build", inner: true, reason: "priority:game.exe" });
  });

  test("the same line on a free machine, or a real build error under load, stays a red build", async () => {
    machinePressed.mockImplementation(() => ({ pressed: false }));
    build({ status: 1, stderr: GUARD });
    expect((await go()).timeoutHit).toBeUndefined();
    machinePressed.mockImplementation(() => PRESSED);
    for (const line of ["error TS2322: Type 'string' is not assignable", "bundle initial exceeded maximum budget. Budget 500.00 kB was not met by 12 kB", "Test timed out after 5000ms", "build: connect timed out after 30 s", "Module exceeded 3 ms budget limit"]) {
      build({ status: 1, stderr: `${line}\n` });
      expect((await go()).timeoutHit, line).toBeUndefined();
    }
  });
});

describe("ship_build — a step at its limit on a pressed machine gets more time in place", () => {
  const PRESSED = { pressed: true, resources: ["cpu"], reason: "priority:game.exe", text: "CPU: game.exe has priority" };
  let child;
  beforeEach(() => {
    vi.useFakeTimers();
    child = proc({ hang: true });
    mockTest(() => child);
  });

  test("the limit doubles instead of a stop and a restart from zero", async () => {
    machinePressed.mockImplementation(() => PRESSED);
    const progress = vi.fn();
    const p = buildWithTests({ stepTimeoutSec: 30 }, { progress });
    await vi.advanceTimersByTimeAsync(50_000); // 20 s past the 30 s limit
    expect(testCalls()).toHaveLength(1);
    child.emit("close", 0, null);
    const res = await p;
    expect(res.success).toBe(true);
    expect(res.timeoutHit).toBeUndefined();
    expect(res.limitStretched).toEqual([{ step: "test", fromSec: 30, toSec: 60, reason: "priority:game.exe" }]);
    expect(res.steps.find((s) => s.step === "test").limitStretched).toEqual([{ fromSec: 30, toSec: 60 }]);
    expect(progress.mock.calls.map((c) => c[0])).toContain("test: reached the 30 s limit while the machine is under load (CPU: game.exe has priority) — limit raised to 60 s");
  });

  test("a step the governor holds back for over a minute says so while it runs and in the result (#1503)", async () => {
    heldBack.mockImplementation(() => ({ level: "capped", text: "CPU" }));
    const progress = vi.fn();
    released.mockClear();
    const p = buildWithTests({ stepTimeoutSec: 300 }, { progress });
    await vi.advanceTimersByTimeAsync(95_000);
    expect(holdForeground).toHaveBeenCalledWith("test", expect.any(String));
    expect(released).not.toHaveBeenCalled();
    child.emit("close", 0, null);
    const res = await p;
    heldBack.mockImplementation(() => null);
    const lines = progress.mock.calls.map((c) => c[0]).filter((l) => /^test: running/.test(l));
    expect(lines[0]).not.toMatch(/held back/);
    expect(lines.at(-1)).toMatch(/held back by the load governor for 1m30s \(capped: CPU\)/);
    expect(res.heldBack).toEqual([{ step: "test", heldMs: 90_000 }]);
    expect(released).toHaveBeenCalledTimes(1);
  });

  test("the load is asked again at every limit: free by then → stopped, with the raised limit named", async () => {
    machinePressed.mockImplementationOnce(() => PRESSED).mockImplementation(() => ({ pressed: false }));
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(63_000);
    const res = await p;
    expect(machinePressed).toHaveBeenCalledTimes(2);
    expect(res.timeoutHit).toMatchObject({ step: "test", limitSec: 60 });
    expect(res.limitStretched).toHaveLength(1);
  });

  test("never past the 25 min call ceiling (minus its margin): 300 → 600 → 1200 → 1439 s, then the stop", async () => {
    machinePressed.mockImplementation(() => PRESSED);
    const p = buildWithTests();
    await vi.advanceTimersByTimeAsync(1_445_000);
    const res = await p;
    expect(res.limitStretched.map((x) => [x.fromSec, x.toSec])).toEqual([[300, 600], [600, 1200], [1200, 1439]]);
    expect(res.timeoutHit).toMatchObject({ step: "test", limitSec: 1439 });
    expect(testCalls()).toHaveLength(1);
  });

  test("a machine that is not pressed: stopped at the limit as before", async () => {
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(32_000);
    const res = await p;
    expect(res.timeoutHit).toMatchObject({ step: "test", limitSec: 30 });
    expect(res.limitStretched).toBeUndefined();
  });

  test("no governor on the machine: the CPU sample decides", async () => {
    machinePressed.mockImplementation(() => null);
    sampleCpu.mockImplementation(async () => ({ busyPct: 97, cores: 8 }));
    const p = buildWithTests({ stepTimeoutSec: 30 });
    await vi.advanceTimersByTimeAsync(40_000);
    child.emit("close", 0, null);
    const res = await p;
    expect(res.success).toBe(true);
    expect(res.limitStretched).toEqual([{ step: "test", fromSec: 30, toSec: 60, reason: "cpu:97%" }]);
  });
});

describe("ship_build — a private repo tests here first", () => {
  const scripts = { lint: "eslint .", test: "vitest run" };
  function setup({ privateRepo, red = false } = {}) {
    existsSync.mockImplementation((p) => norm(p) === PLUGIN_ROOT || /package\.json$|\.test\.js$/.test(norm(p)));
    readFileSync.mockImplementation(() => JSON.stringify({ scripts }));
    treeKey.mockImplementation(() => ({ treeHash: "t1" }));
    findGreen.mockImplementation(() => null);
    ciSuiteWorkflowPresent.mockReturnValue(true);
    hasGithubOrigin.mockReturnValue(true);
    changedVsBase.mockReturnValue({ files: ["a.test.js"], deleted: [] });
    localFirst.mockReturnValue(!!privateRepo);
    runLocalCi.mockImplementation(async () => null);
    spawn.mockImplementation((cmd) => proc(red && /run test$/.test(cmd) ? { status: 1, stdout: " FAIL  b.test.js > b\n" } : { status: 0, stdout: "ok" }));
  }
  const tests = () => execCommands().filter((c) => /run test$|vitest/.test(c));
  afterEach(() => {
    vi.unstubAllEnvs();
    for (const f of [ciSuiteWorkflowPresent, hasGithubOrigin, localFirst]) f.mockReturnValue(false);
    runLocalCi.mockImplementation(async () => null);
  });

  test("private: the full suite here, recorded; public or unknown: unchanged, related tests and CI", async () => {
    setup({ privateRepo: true });
    expect(await handler({ cwd: CWD })).toMatchObject({ success: true, testScope: "full", fullSuiteVia: "local", testScopeReason: expect.stringMatching(/private repo/) });
    expect(recordResult).toHaveBeenCalledTimes(1);
    setup({ privateRepo: false });
    expect(await handler({ cwd: CWD })).toMatchObject({ success: true, testScope: "related", fullSuiteVia: "ci" });
  });

  test("red in the cloud: the CI suite decides; red on the PC stays red", async () => {
    setup({ privateRepo: true, red: true });
    vi.stubEnv("CLAUDE_CODE_REMOTE", "true");
    const cloud = await handler({ cwd: CWD });
    expect(cloud).toMatchObject({ success: true, testScope: "related", fullSuiteVia: "ci" });
    expect(cloud.warnings.map((w) => w.warning).join()).toMatch(/red \(1 tests\) in this cloud container/);
    expect(tests().some((c) => /a\.test\.js/.test(c))).toBe(true);
    vi.stubEnv("CLAUDE_CODE_REMOTE", "");
    expect(await handler({ cwd: CWD })).toMatchObject({ success: false, failedAt: "test" });
  });

  test("the CI jobs get the commands that were green, and a red one is no red ship", async () => {
    setup({ privateRepo: true });
    spawn.mockImplementation((cmd) => proc({ status: /typecheck/.test(cmd) ? 1 : 0, stdout: "out" }));
    runLocalCi.mockImplementation(async ({ exec }) => {
      const r = await exec("npm run typecheck", CWD, { MOCK: "1" });
      return { green: [], onGithub: [{ job: "ci.yml: check", reason: String(r.success) }] };
    });
    const res = await handler({ cwd: CWD });
    expect(runLocalCi.mock.calls.at(-1)[0].done).toEqual(["npm run lint", "npm run test"]);
    expect(spawn.mock.calls.at(-1)[1].env.MOCK).toBe("1");
    expect(res).toMatchObject({ success: true, localCi: { onGithub: [{ reason: "false" }] } });
    expect(res.steps.at(-1)).toMatchObject({ step: "ci", success: false, optional: true });
  });

  test("ciSuite: true is an order for CI", async () => {
    setup({ privateRepo: true });
    expect(await handler({ cwd: CWD, ciSuite: true })).toMatchObject({ fullSuiteVia: "ci" });
    expect(runLocalCi).not.toHaveBeenCalled();
  });
});
