/**
 * @tool ship_build
 * @description Build project, run lint/tests, compute build-ID. Auto-detects
 * available scripts from package.json (build, lint, test) — only runs what
 * exists. Explicit params override auto-detection. Use buildIdOnly=true to
 * skip all commands and only hash.
 */

import { z } from "zod";
import { execSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions } from "../lib/channels.js";
import { killTree } from "../../lib/run-child.js";
import { findGreen, normalizeCmd, recordResult, treeKey, usualDurationMs } from "../lib/test-results.js";
import { quotaKey, readRecord } from "../lib/ci-quota.js";
import {
  ciSuiteWorkflowPresent, changedVsBase, decideNarrowedScope, decideTestScope, hasGithubOrigin,
  BUSY_PCT, MAX_LOCK_EXTENSION_MS, buildLoad, buildPreRunWarning, classifyFailure, createLockWatch, isEnvCleanupFailure, parseFailingTests, parseLockWait, readLockHolder, sampleCpu, withMeasuredWait,
} from "../lib/test-step.js";
import * as loadGate from "../lib/load-gate.js";
import { localFirst, runLocalCi } from "../lib/local-ci.js";
import { isCloudSession } from "../lib/tag-handoff.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Resolve plugin root at call time — survives cache rebuilds while MCP server is running.
 *
 * The problem: __dirname is set at import time and points to the cache version that existed
 * when the MCP server started. If the plugin updates mid-session, the old cache is deleted
 * and __dirname points to a non-existent path. process.cwd() has the same issue.
 *
 * Solution: walk up from __dirname to the cache parent dir, then find the current version.
 * Cache layout: .claude/plugins/cache/dotclaude/devops/{version}/
 */
function pluginRoot() {
  // 1. Env var (authoritative if set)
  if (process.env.CLAUDE_PLUGIN_ROOT && existsSync(process.env.CLAUDE_PLUGIN_ROOT)) {
    return process.env.CLAUDE_PLUGIN_ROOT;
  }
  // 2. Static path still valid (no update happened)
  const staticRoot = resolve(__dirname, "..", "..", "..");
  if (existsSync(join(staticRoot, "scripts", "build-id.js"))) {
    return staticRoot;
  }
  // 3. Cache was rebuilt — find current version in parent directory
  //    staticRoot was e.g. .../cache/dotclaude/devops/0.36.4/
  //    parent is          .../cache/dotclaude/devops/
  const cacheParent = dirname(staticRoot);
  try {
    const versions = readdirSync(cacheParent).filter(
      v => existsSync(join(cacheParent, v, "scripts", "build-id.js"))
    );
    const latest = latestCacheVersion(versions);
    if (latest) return join(cacheParent, latest);
  } catch { /* cacheParent doesn't exist or isn't readable */ }
  // 4. Give up — return stale path, caller will get existsSync guard
  return staticRoot;
}
/**
 * Newest cache folder name by numeric semver (lexicographic order put 0.183.9
 * above 0.183.12 — AUD-C047). Non-semver names only win when no semver one exists.
 */
export function latestCacheVersion(names) {
  const semver = names.filter((v) => /^\d+\.\d+\.\d+$/.test(v));
  if (semver.length > 0) return [...semver].sort(compareVersions).pop();
  return names.length > 0 ? [...names].sort().pop() : null;
}
function scriptPath(name) { return join(pluginRoot(), "scripts", name); }

// Lazy accessors — resolved at call time, not import time
const BUILD_ID_SCRIPT = () => scriptPath("build-id.js");
const DK_INDEX_SCRIPT = () => scriptPath("gen-dk-index.mjs");
const PROJECT_MAP_SCRIPT = () => scriptPath("gen-project-map.mjs");
const README_SECTIONS_SCRIPT = () => scriptPath("gen-readme-sections.mjs");

/** x.y.z from a plugin dir's .claude-plugin/plugin.json, or null when unreadable. */
function pluginVersion(dir) {
  try {
    const { version } = JSON.parse(readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"));
    const m = /^(\d+\.\d+\.\d+)/.exec(typeof version === "string" ? version : "");
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/**
 * Pick the gen-readme-sections.mjs that rewrites the roster markers. The markers
 * live only in the plugin source repo, and that repo can be AHEAD of the plugin
 * version this MCP server was spawned from — servers keep the version the
 * session started with. A bundled generator that predates a new hook event drops
 * it from the roster (2026-09-25: a 0.201.4 server on a 0.203.0 repo wrote 57
 * instead of 58 hooks and removed the SubagentStart section).
 *   1. The repo ships its own generator → run that one (as ship_preflight does).
 *   2. The repo has plugins/devops but no generator → run the bundled copy only
 *      when it is provably not older than the repo's plugin; otherwise skip.
 *   3. Consumer repo (no plugins/devops) → bundled copy, which no-ops there.
 * Returns { script } or { skip: <reason> }.
 */
function readmeSectionsScript(cwd) {
  const repoPluginDir = join(cwd, "plugins", "devops");
  const repoScript = join(repoPluginDir, "scripts", "gen-readme-sections.mjs");
  if (existsSync(repoScript)) return { script: repoScript };
  const bundled = README_SECTIONS_SCRIPT();
  if (!existsSync(repoPluginDir)) return { script: bundled };
  const repoVersion = pluginVersion(repoPluginDir);
  const bundledVersion = pluginVersion(pluginRoot());
  if (repoVersion && bundledVersion && compareVersions(bundledVersion, repoVersion) >= 0) {
    return { script: bundled };
  }
  return {
    skip: `skipped — bundled generator (v${bundledVersion ?? "?"}) may be older than the repo's plugin ` +
      `(v${repoVersion ?? "?"}); roster markers left untouched`,
  };
}

/** Per-step limit; the former 120 s stopped full suites under load. */
export const DEFAULT_STEP_TIMEOUT_SEC = 300;
/**
 * The server ends a ship_build call after this long (SHIP_TIMEOUTS_MS.ship_build in server.js). Waiting for a
 * free machine and a limit raised under load both stay inside it, minus a margin for the build-ID and the result.
 */
export const BUILD_CEILING_MS = 25 * 60_000;
const CEILING_MARGIN_MS = 60_000;
/** A limit is only raised when at least this much time can be added. */
const MIN_STRETCH_MS = 30_000;

export const schema = z.object({
  buildCmd: z.string().nullable().default(null).describe("Build command (null = auto-detect from package.json)"),
  lintCmd: z.string().nullable().default(null).describe("Lint command (null = auto-detect from package.json)"),
  testCmd: z.string().nullable().default(null).describe("Test command (null = auto-detect from package.json)"),
  stepTimeoutSec: z.number().int().min(30).max(3600).default(DEFAULT_STEP_TIMEOUT_SEC).describe("Per-step limit (build, lint, test) in seconds. Default 300. A step stopped by it fails with failure: 'timeout' and the result names the limit (timeoutHit) — a harness stop, not a red test. The step's process gets the longest time it may run as env DEVOPS_STEP_TIMEOUT_SEC; a build its own time guard ended under machine load comes back as timeoutHit with inner: true."),
  buildIdOnly: z.boolean().default(false).describe("Skip build, only compute build-ID"),
  loadWaitSec: z.number().int().min(0).max(3600).default(loadGate.DEFAULT_LOAD_WAIT_SEC).describe("How long the build, lint and test steps together may wait for a free machine before they start. Each step asks the load governor first (the same admission a shell command passes) and, while CPU, disk or RAM is pressed, waits and asks again every few seconds; the wait never counts against the step limit. After it the step starts anyway. 0 = never wait. Result: loadWait { waitedMs, waits[] }. A step that reaches its limit while the machine is pressed gets its limit doubled in place instead of being stopped (result: limitStretched[]), inside the 25 min call ceiling."),
  reuseGreen: z.boolean().default(true).describe("Skip the test step when a green run of the same testCmd on the identical tree (git tree hash) is recorded and younger than 24 h — the result then carries testsReused. false = always run."),
  ciSuite: z.boolean().nullable().default(null).describe("Does a CI check run the FULL suite on the PR (job `suite`)? null = detect (.github/workflows declares job `suite` + github.com origin). true = assume it, false = never. With a CI suite and no known-exhausted Actions quota, the test step runs only the tests related to the diff (result: testScope \"related\", fullSuiteVia \"ci\"); otherwise the full suite runs locally and is recorded (testScope \"full\", fullSuiteVia \"local\"). An explicit testCmd always runs as given: equal to the detected test script it is the full local suite; any other command is narrowed (testScope \"related\", fullSuiteVia \"ci\", never recorded or reused), so ship_release waits for the CI `suite` check or needs a green full local suite."),
  cwd: z.string().describe("Working directory of the target repo (required — must be passed by the caller)"),
});

/**
 * Read package.json scripts and return commands for available scripts.
 * Only returns a command if the script actually exists in package.json.
 */
function detectScripts(cwd) {
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) return { build: null, lint: null, test: null };
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    const s = pkg.scripts || {};
    return {
      build: s.build ? "npm run build" : null,
      lint: s.lint ? "npm run lint" : null,
      test: s.test ? "npm run test" : null,
    };
  } catch {
    return { build: null, lint: null, test: null };
  }
}

/** `timeoutHit` for a step the limit stopped — so the caller raises stepTimeoutSec instead of debugging a green suite. */
function timeoutNote(step, res) {
  if (res.failure !== "timeout") return {};
  return {
    timeoutHit: {
      step,
      limitSec: res.limitSec,
      note: `${step} was stopped at the ${res.limitSec} s step limit (not a failing ${step}). Re-run ship_build with a higher stepTimeoutSec, or run the step separately and pass a narrower testCmd.`,
    },
  };
}

/**
 * The build's OWN time guard ended it ("ng build exceeded the 300000ms hard ceiling", "timed out after 300 s").
 * Wording is all there is to go by, so it only counts for the build step and only while the machine is pressed
 * (innerCeiling in the handler): on a free machine the same line stays a red build. (#1405)
 */
const INNER_CEILING_RE = /\b(?:exceed(?:ed|s)?|timed[ -]?out|timeout)\b[^\n]*?\b(\d+)\s*(ms|s|sec|secs|seconds?|min|minutes?)\b/i;
/** A guard around a whole build is never shorter; a 5 s test or connect timeout inside a build is a real error. */
const MIN_INNER_CEILING_MS = 60_000;

/** The line in which the build's own time guard names itself, or "". */
function ownCeilingLine(text) {
  for (const line of String(text).split("\n")) {
    const m = INNER_CEILING_RE.exec(line);
    if (!m || !/\bbuild\b/i.test(line)) continue;
    const ms = Number(m[1]) * (/^ms$/i.test(m[2]) ? 1 : /^m/i.test(m[2]) ? 60_000 : 1000);
    if (ms >= MIN_INNER_CEILING_MS) return line.trim().slice(0, 160);
  }
  return "";
}

/** Output cap per stream (the former spawnSync/execSync maxBuffer); beyond it the step is stopped as output-overflow. */
const MAX_OUTPUT = 64 * 1024 * 1024;
/** Progress heartbeat while a step runs, and how often its limit is checked. */
const HEARTBEAT_MS = 30_000;
/** A step held back for this long is named in the progress line and the result (#1503). */
const HELD_NOTE_MS = 60_000;
const TICK_MS = 1000;

/** 4m10s / 45s. */
function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

function capture() {
  const chunks = [];
  let size = 0;
  return {
    /** false once the cap is exceeded (the chunk is dropped). */
    push(b) {
      const buf = Buffer.isBuffer(b) ? b : Buffer.from(String(b));
      if (size + buf.length > MAX_OUTPUT) return false;
      chunks.push(buf);
      size += buf.length;
      return true;
    },
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

/**
 * One shell command, asynchronously: the event loop stays free (a blocked loop
 * sends no MCP progress), stdout and stderr are kept apart, `progress` gets a
 * heartbeat every 30 s. The step limit does not run while the machine-wide
 * suite-lock holds the run back — it is extended by the measured lock wait
 * (createLockWatch), capped. At the limit `onLimit({ elapsedMs, limitMs })` is
 * asked once per reached limit: it returns the milliseconds to add (the
 * machine is pressed — the step is slow, not stuck) or 0 (stop the step).
 * Resolves, never rejects:
 * { status, signal, stdout, stderr, failure: "timeout"|"output-overflow"|null, error, limitSec, stretched, heldMs }.
 * `held(pid)` tells on every heartbeat whether the load governor holds the step back; heldMs sums that up.
 */
function spawnCapped(cmd, cwd, limitSec, { label = "step", progress = null, onLimit = null, maxMs = null, held = null, env = {} } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let limitMs = limitSec * 1000;
    const stretched = [];
    let asking = false;
    const watch = createLockWatch();
    const out = capture();
    const err = capture();
    let failure = null;
    let settled = false;
    let child;
    let tick;
    let beat;
    let heldMs = 0;
    const finish = (status, signal, error = null) => {
      if (settled) return;
      settled = true;
      clearInterval(tick);
      clearInterval(beat);
      resolve({ status, signal, stdout: out.text(), stderr: err.text(), failure, error, lockWaitMs: watch.waitedMs(), limitSec: Math.round(limitMs / 1000), stretched, heldMs });
    };
    const stop = (kind) => {
      if (failure) return;
      failure = kind;
      killTree(child).then(() => finish(null, "SIGTERM"));
    };
    try {
      child = spawn(cmd, {
        cwd, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
        // The longest this step may run, raises under load included: a project's own build guard that reads it
        // does not end the build before the harness would (#1405).
        env: { ...process.env, ...env, DEVOPS_STEP_TIMEOUT_SEC: String(Math.round(Math.max(limitMs, maxMs || 0) / 1000)) },
        // POSIX: own process group, so the kill reaches the shell's grandchildren too.
        detached: process.platform !== "win32",
      });
    } catch (e) {
      resolve({ status: null, signal: null, stdout: "", stderr: "", failure: null, error: e });
      return;
    }
    child.stdout.on("data", (b) => { if (!out.push(b)) stop("output-overflow"); });
    child.stderr.on("data", (b) => {
      watch.feed(String(b));
      if (!err.push(b)) stop("output-overflow");
    });
    tick = setInterval(async () => {
      if (asking || failure || settled) return;
      const elapsedMs = Date.now() - started;
      if (elapsedMs <= limitMs + Math.min(MAX_LOCK_EXTENSION_MS, watch.waitedMs())) return;
      if (!onLimit) { stop("timeout"); return; }
      asking = true;
      let more = 0;
      try { more = Number(await onLimit({ elapsedMs, limitMs })) || 0; } catch { more = 0; }
      asking = false;
      if (settled || failure) return;
      if (more > 0) {
        stretched.push({ fromSec: Math.round(limitMs / 1000), toSec: Math.round((limitMs + more) / 1000) });
        limitMs += more;
      } else {
        stop("timeout");
      }
    }, TICK_MS);
    if (progress || held) {
      beat = setInterval(() => {
        const waited = watch.waitedMs();
        const h = held ? held(child.pid) : null;
        if (h) heldMs += HEARTBEAT_MS;
        const note = h && heldMs >= HELD_NOTE_MS ? `, held back by the load governor for ${fmtDur(heldMs)} (${h.level}${h.text ? `: ${h.text}` : ""})` : "";
        if (progress) progress(`${label}: running ${fmtDur(Date.now() - started)}${waited >= 1000 ? `, lock wait ${fmtDur(waited)}` : ""}${note}`);
      }, HEARTBEAT_MS);
    }
    child.on("error", (e) => finish(null, null, e));
    child.on("close", (code, signal) => finish(code, signal));
  });
}

/** Harness-side failure kind of a finished step, or undefined for a plain non-zero exit. */
function harnessFailure(r) {
  if (r.failure) return r.failure;
  return r.status === null && r.signal ? "timeout" : undefined;
}

/** Name a harness-side failure in the step output so it is not mistaken for a red test. */
function nameFailure(out, failure, limitSec, tail) {
  out.failure = failure;
  if (failure === "timeout") out.limitSec = limitSec;
  out.output = `[${failure}: the command was stopped by the ship harness, not by a failing test — ${failure === "timeout" ? `${limitSec} s limit` : "output exceeded 64 MiB"}]\n` + tail;
  return out;
}

/** `limitStretched` for a step whose limit was raised while it ran, `heldMs` for one the governor held back, else nothing. */
const stretchNote = (r) => ({
  ...(r.stretched && r.stretched.length ? { limitStretched: r.stretched } : {}),
  ...(r.heldMs >= HELD_NOTE_MS ? { heldMs: r.heldMs } : {}),
});

async function run(cmd, cwd, limitSec = DEFAULT_STEP_TIMEOUT_SEC, ctx = {}) {
  const r = await spawnCapped(cmd, cwd, limitSec, ctx);
  if (!r.error && !r.failure && r.status === 0) return { success: true, output: r.stdout.slice(-2000), ...stretchNote(r) }; // tail 2k chars
  const tail = (r.stderr || r.stdout || r.error?.message || "").slice(-2000);
  const out = { success: false, output: tail, ...stretchNote(r) };
  const failure = harnessFailure(r);
  if (failure) return nameFailure(out, failure, r.limitSec ?? limitSec, tail);
  const ownCeiling = ownCeilingLine(`${r.stdout || ""}\n${r.stderr || ""}`);
  return ownCeiling ? { ...out, ownCeiling } : out;
}

/** Tail kept of a red test step's output; failing test names are returned separately and in full. */
const RED_TAIL = 4000;

/**
 * The test step: stdout AND stderr are both kept on success too — the
 * suite-lock wait lines go to stderr, the vitest failure summary to stdout.
 * `full` is for parsing only and never returned.
 */
async function runTest(cmd, cwd, limitSec, ctx = {}) {
  const r = await spawnCapped(cmd, cwd, limitSec, { label: "test", ...ctx });
  const full = r.stderr ? `${r.stdout}\n${r.stderr}` : r.stdout;
  if (!r.error && !r.failure && r.status === 0) return { success: true, output: r.stdout.slice(-2000), full, ...stretchNote(r) };
  const tail = (full || r.error?.message || "").slice(-RED_TAIL);
  const out = { success: false, output: tail, full, ...stretchNote(r) };
  if (r.lockWaitMs > 0) out.lockWaitMs = r.lockWaitMs; // the meter's reading: a stopped run prints no wait line
  const failure = harnessFailure(r);
  return failure ? nameFailure(out, failure, r.limitSec ?? limitSec, tail) : out;
}

/** More failing files than this is not load noise worth a second look: the red stands. */
const RERUN_MAX_FILES = 50;

/**
 * The filtered vitest command for the files of a red full run, or null when
 * the project's test script is not a plain `vitest run` or no file is named.
 * A filtered run skips the machine-wide suite lock (vitest.suite-lock.mjs).
 */
function rerunFailedCmd(cwd, testCmd, failingTests) {
  if (!/^npm (run )?t(est)?$/.test(String(testCmd).trim())) return null;
  let script = "";
  try { script = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"))?.scripts?.test || ""; } catch { return null; }
  if (!/^vitest run\s*$/.test(script)) return null;
  const files = [...new Set(failingTests.map((n) => n.split(" > ")[0].trim()).filter(Boolean))];
  if (!files.length || files.length > RERUN_MAX_FILES) return null;
  const cmd = `npx vitest run ${files.map((f) => `"${f}"`).join(" ")}`;
  return cmd.length > 6000 ? null : { cmd, files };
}

/**
 * Test step with green-result reuse, one retry on an EPERM/EBUSY temp-cleanup
 * failure, failure classification and the load signal (#762). Returns
 * { step, extra } — extra holds testsReused / load / failureKind / failingTests.
 */
async function testStep(testCmd, cwd, limitSec, reuseGreen, planScope = null, ctx = {}) {
  const fullScope = (reason) => ({ testScope: "full", fullSuiteVia: "local", testScopeReason: reason });
  const key = treeKey(cwd);
  if (reuseGreen !== false && key) {
    const hit = findGreen(cwd, { treeHash: key.treeHash, testCmd });
    if (hit) {
      return {
        step: {
          step: "test", cmd: testCmd, success: true, reused: true,
          output: `reused green run (${hit.source}, ${hit.at}) on tree ${key.treeHash.slice(0, 12)} — not re-run`,
        },
        extra: { ...fullScope("reused a recorded green full run on this exact tree"), testsReused: { treeHash: key.treeHash, at: hit.at, source: hit.source, testCmd: hit.testCmd } },
      };
    }
  }

  const plan = planScope ? planScope() : null;
  const scopeExtra = plan
    ? { testScope: plan.scope, fullSuiteVia: plan.fullSuiteVia, testScopeReason: plan.reason, ...(plan.files ? { relatedFiles: plan.files } : {}) }
    : fullScope("full suite run locally");
  if (plan?.scope === "related") {
    // Lint ran before; the full suite is the CI `suite` check. Never recorded
    // as a full run, never reuses one.
    if (plan.empty) {
      return { step: { step: "test", cmd: testCmd, success: true, skipped: true, output: plan.reason }, extra: scopeExtra };
    }
    if (ctx.admit) await ctx.admit("test", plan.cmd);
    const relStarted = Date.now();
    const res = await runTest(plan.cmd, cwd, limitSec, ctx);
    const { full, ...stepRes } = res;
    const step = { step: "test", cmd: plan.cmd, ...stepRes, durationMs: Date.now() - relStarted };
    const extra = { ...scopeExtra };
    if (!res.success && !res.failure) {
      extra.failingTests = parseFailingTests(full);
      extra.failureKind = classifyFailure(full, extra.failingTests);
    }
    return { step, extra };
  }

  if (ctx.admit) await ctx.admit("test", testCmd);
  const holderAtStart = readLockHolder();
  const cpu = await sampleCpu();
  const preRun = buildPreRunWarning({ holder: holderAtStart, cpu, usualMs: usualDurationMs(cwd, testCmd) });
  if (preRun) console.error(`[ship_build] ${preRun.note}`);
  const started = Date.now();
  let res = await runTest(testCmd, cwd, limitSec, ctx);
  let retried = null;
  if (!res.success && !res.failure && isEnvCleanupFailure(res.full)) {
    retried = { reason: "EPERM/EBUSY temp-cleanup pattern", firstOutput: res.output.slice(-1500) };
    res = await runTest(testCmd, cwd, limitSec, ctx);
    retried.secondPassed = res.success;
  }
  const durationMs = Date.now() - started;
  const usualMs = usualDurationMs(cwd, testCmd);
  // A retried step ran twice — its duration says nothing about "slower than usual".
  const load = buildLoad({ lockWait: withMeasuredWait(parseLockWait(res.full), res.lockWaitMs), holderAtStart, cpu, durationMs: retried ? null : durationMs, usualMs });

  // Under proven load a red full run says little: every file below was green alone
  // when its run went red. Only the failing files get a second run; a real failure
  // fails again and the first result stands, nothing is hidden.
  let rerun = null;
  if (!res.success && !res.failure && load) {
    const names = parseFailingTests(res.full);
    const plan = rerunFailedCmd(cwd, testCmd, names);
    if (plan) {
      const second = await runTest(plan.cmd, cwd, limitSec, ctx);
      rerun = { reason: "red under machine load", failingTests: names, files: plan.files.length, passed: second.success };
      if (second.success) {
        res = second;
        load.note = `${load.note} ${names.length} test(s) in ${plan.files.length} file(s) went red in the full run and passed when run again alone.`;
      }
    }
  }

  const { full, lockWaitMs: _meter, ...stepRes } = res;
  const step = { step: "test", cmd: testCmd, ...stepRes, durationMs };
  if (retried) step.retried = retried;
  if (rerun) step.rerunFailed = rerun;
  const extra = { ...scopeExtra };
  if (preRun) extra.preRunWarning = preRun;
  if (load) extra.load = load;

  if (res.success) {
    // Record only when the tree did not move during the run.
    const after = key ? treeKey(cwd) : null;
    if (after && after.treeHash === key.treeHash) {
      recordResult(cwd, { treeHash: key.treeHash, testCmd, passed: true, durationMs: retried || rerun ? null : durationMs, source: "ship_build" });
    }
  } else if (!res.failure) {
    extra.failingTests = parseFailingTests(full);
    extra.failureKind = classifyFailure(full, extra.failingTests);
  }
  return { step, extra };
}

/** A CI-quota record (GitHub Actions minutes out, #752) is active for this repo's account. */
function ciQuotaExhausted(cwd) {
  try { return !!readRecord(quotaKey(cwd)); } catch { return false; }
}

function getBuildId(cwd) {
  try {
    return execSync(
      `"${process.execPath}" "${BUILD_ID_SCRIPT()}"`,
      { windowsHide: true, cwd, encoding: "utf8", timeout: 10_000 }
    ).trim();
  } catch (err) {
    console.error(`[ship_build] build-id computation failed: ${err.message}`);
    return "no-build-id";
  }
}

export async function handler(params, ctx = {}) {
  const cwd = params.cwd;
  if (!cwd) throw new Error("cwd is required — MCP server runs in the plugin directory, not the target repo");
  const { buildIdOnly } = params;
  const limitSec = params.stepTimeoutSec ?? DEFAULT_STEP_TIMEOUT_SEC;
  const progress = ctx.progress ?? null; // MCP progress heartbeat (cli.js -> server); null = none
  const gate = ctx.loadGate ?? loadGate;
  const startedAt = Date.now();

  if (buildIdOnly) {
    return { success: true, buildId: getBuildId(cwd), skipped: true };
  }

  // Auto-detect available scripts, then let explicit params override
  const detected = detectScripts(cwd);
  const buildCmd = params.buildCmd ?? detected.build;
  const lintCmd = params.lintCmd ?? detected.lint;
  const testCmd = params.testCmd ?? detected.test;

  const steps = [];
  let testExtra = {};

  // ── machine load ──────────────────────────────────────────────────────────
  // Every heavy step asks the load governor before it starts and waits while the machine is pressed; the
  // answer is asked for again before each step and when a step reaches its limit — the load changes while
  // a ship runs. All of it stays inside the call's ceiling. A caller that asks for a longer step limit than
  // the ceiling (ship_run's full-suite run, in-process) moves the ceiling with it.
  const waitBudgetMs = Math.max(0, (params.loadWaitSec ?? loadGate.DEFAULT_LOAD_WAIT_SEC) * 1000);
  const deadline = startedAt + Math.max(BUILD_CEILING_MS, limitSec * 1000 + waitBudgetMs) - CEILING_MARGIN_MS;
  const heavySteps = [buildCmd && "build", lintCmd && "lint", testCmd && "test"].filter(Boolean);
  /** The step limits still to come after `step`, so an earlier step never spends a later one's time. */
  const laterMs = (step) => Math.max(0, heavySteps.length - 1 - heavySteps.indexOf(step)) * limitSec * 1000;
  let waitLeftMs = waitBudgetMs;
  const loadWaits = [];
  const stretches = [];
  const loadWarnings = [];
  const admit = async (step, cmd) => {
    try {
      const room = Math.max(0, Math.min(waitLeftMs, deadline - Date.now() - limitSec * 1000 - laterMs(step)));
      const w = await gate.waitForLoad(cmd, { step, maxWaitMs: room, progress });
      if (!w || !(w.waitedMs > 0 || w.outcome === "timeout")) return;
      waitLeftMs = Math.max(0, waitLeftMs - (w.waitedMs || 0));
      loadWaits.push({ step, waitedMs: w.waitedMs || 0, outcome: w.outcome, ...(w.reason && { reason: w.reason }) });
      if (w.outcome === "timeout") {
        loadWarnings.push({ step, warning: `the machine was still under load after ${fmtDur(w.waitedMs || 0)} (${w.text || w.reason || "pressed"}) — ${step} started anyway` });
      }
    } catch { /* never hold a step back on a gate error */ }
  };
  const pressedNow = async () => {
    const load = gate.machinePressed();
    if (load !== null && load !== undefined) return load;
    // No governor on this machine: measure the CPU the way the test step's load note does.
    const cpu = await sampleCpu();
    return cpu && cpu.busyPct != null && cpu.busyPct >= BUSY_PCT
      ? { pressed: true, reason: `cpu:${cpu.busyPct}%`, text: `CPU ${cpu.busyPct}% busy` }
      : { pressed: false };
  };
  /** `timeoutHit` for a build its own time guard ended while the machine is pressed, else nothing (#1405). */
  const innerCeiling = async (r) => {
    if (!r.ownCeiling) return {};
    let load;
    try { load = await pressedNow(); } catch { return {}; }
    const stretched = stretches.find((s) => s.step === "build");
    if (!load.pressed && !stretched) return {};
    return {
      timeoutHit: {
        step: "build",
        limitSec,
        inner: true,
        reason: load.reason || stretched?.reason || "pressed",
        note: `the build's own time guard ended it ("${r.ownCeiling}") while the machine is under load: slow, not broken. A higher stepTimeoutSec alone does not move that guard: raise it in buildCmd (its env var), or let the project read DEVOPS_STEP_TIMEOUT_SEC.`,
      },
    };
  };
  const onLimit = (step) => async ({ limitMs }) => {
    const grant = Math.min(limitMs, deadline - Date.now() - laterMs(step));
    if (grant < MIN_STRETCH_MS) return 0;
    const load = await pressedNow();
    if (!load.pressed) return 0;
    const fromSec = Math.round(limitMs / 1000);
    const toSec = Math.round((limitMs + grant) / 1000);
    stretches.push({ step, fromSec, toSec, reason: load.reason || "pressed" });
    if (progress) progress(`${step}: reached the ${fromSec} s limit while the machine is under load (${load.text || load.reason}) — limit raised to ${toSec} s`);
    return grant;
  };
  const held = (pid) => { try { return gate.heldBack(pid); } catch { return null; } };
  const stepCtx = (step) => ({ label: step, progress, held, onLimit: onLimit(step), maxMs: deadline - Date.now() - laterMs(step) });
  /** Runs `fn` while the governor knows that the ship waits for this step. */
  const awaited = async (step, cmd, fn) => {
    let done = null;
    try { done = gate.holdForeground(step, cmd); } catch { /* the step runs without it */ }
    try { return await fn(); } finally { if (done) done(); }
  };
  /** loadWait / limitStretched for the result, on every exit. */
  const loadFields = () => ({
    ...(loadWaits.length ? { loadWait: { waitedMs: loadWaits.reduce((n, w) => n + w.waitedMs, 0), waits: loadWaits } } : {}),
    ...(stretches.length ? { limitStretched: stretches } : {}),
    ...(steps.some((s) => s.heldMs) ? { heldBack: steps.filter((s) => s.heldMs).map((s) => ({ step: s.step, heldMs: s.heldMs })) } : {}),
  });

  // Generator failures are non-fatal to the build, but MUST NOT be swallowed
  // silently — a stale index that never regenerates is exactly the F5 bug.
  // Capture each run() and surface a warning when a generator fails.
  const genWarnings = [];
  const runGenerator = async (label, cmd) => {
    const r = await run(cmd, cwd);
    if (!r.success) {
      genWarnings.push({ generator: label, error: (r.output || "").slice(-300) });
    }
    return r;
  };

  // Regenerate deep-knowledge INDEX.md (idempotent, skips if unchanged)
  // 1. Plugin's own deep-knowledge
  await runGenerator("dk-index:plugin", `"${process.execPath}" "${DK_INDEX_SCRIPT()}"`);
  // 2. Project's deep-knowledge (if it exists)
  const projectDk = join(cwd, "deep-knowledge");
  if (existsSync(projectDk)) {
    // DK_INDEX_SCRIPT is a lazy accessor — it MUST be CALLED. Interpolating the
    // bare function stringified its source into the command, so the project
    // deep-knowledge index never regenerated (F5). Match line above: DK_INDEX_SCRIPT().
    await runGenerator("dk-index:project", `"${process.execPath}" "${DK_INDEX_SCRIPT()}" "${projectDk}"`);
  }
  // 3. Project map (full codebase index)
  await runGenerator("project-map", `"${process.execPath}" "${PROJECT_MAP_SCRIPT()}" "${cwd}"`);
  // 4. README + architecture.html auto-marker sections (no-ops outside the
  //    plugin source repo, i.e. when cwd/plugins/devops is absent). Prefers the
  //    repo's own generator — see readmeSectionsScript().
  const readme = readmeSectionsScript(cwd);
  if (readme.script) {
    await runGenerator("readme-sections", `"${process.execPath}" "${readme.script}" "${cwd}"`);
  } else {
    genWarnings.push({ generator: "readme-sections", error: readme.skip });
  }

  // Build (skip if no build script detected/provided)
  if (buildCmd) {
    await admit("build", buildCmd);
    const buildResult = await awaited("build", buildCmd, () => run(buildCmd, cwd, limitSec, stepCtx("build")));
    steps.push({ step: "build", cmd: buildCmd, ...buildResult });
    if (!buildResult.success) {
      return { success: false, buildId: null, steps, failedAt: "build", ...timeoutNote("build", buildResult), ...(await innerCeiling(buildResult)), ...loadFields(), warnings: [...genWarnings, ...loadWarnings] };
    }
  }

  // Lint
  if (lintCmd) {
    await admit("lint", lintCmd);
    const lintResult = await awaited("lint", lintCmd, () => run(lintCmd, cwd, limitSec, stepCtx("lint")));
    steps.push({ step: "lint", cmd: lintCmd, ...lintResult });
    if (!lintResult.success) {
      return { success: false, buildId: null, steps, failedAt: "lint", ...timeoutNote("lint", lintResult), ...loadFields(), warnings: [...genWarnings, ...loadWarnings] };
    }
  }

  // Tests
  if (testCmd) {
    // Related-only locally needs the auto-detected command. An explicit testCmd runs as
    // given: equal to the detected script — or with no detected script, the repo's own
    // test command — it IS the full suite; any other command is a narrowed run that
    // never counts as the full suite (#1277).
    const ciInputs = () => ({
      ciSuite: params.ciSuite ?? null,
      workflowPresent: ciSuiteWorkflowPresent(cwd),
      githubOrigin: hasGithubOrigin(cwd),
      quotaExhausted: ciQuotaExhausted(cwd),
    });
    const narrowed = params.testCmd != null && !!detected.test && normalizeCmd(params.testCmd) !== normalizeCmd(detected.test);
    // A private repo with a CI suite tests here first. Asked only where the answer decides something.
    const ownMachine = () => {
      const i = ciInputs();
      return i.ciSuite === null && i.workflowPresent && i.githubOrigin && !i.quotaExhausted && localFirst(cwd);
    };
    let here = false;
    const planScope = params.testCmd == null
      ? () => { here = ownMachine(); return decideTestScope({ ...ciInputs(), localFirst: here, changed: changedVsBase(cwd), cwd }); }
      : narrowed ? () => decideNarrowedScope({ testCmd, ...ciInputs() }) : null;
    // A narrowed run never reuses a recorded green: it is no full-suite proof either way.
    const reuseGreen = narrowed ? false : params.reuseGreen;
    const suite = (reuse, scope) => awaited("test", testCmd, () => testStep(testCmd, cwd, limitSec, reuse, scope, { ...stepCtx("test"), admit }));
    let { step: testResult, extra } = await suite(reuseGreen, planScope);
    if (!testResult.success && here && isCloudSession()) {
      // A cloud container lacks things a suite may need (a desktop, Windows): red there is GitHub's to judge.
      const why = testResult.failure ? `stopped (${testResult.failure})` : `red (${(extra.failingTests || []).length} tests)`;
      loadWarnings.push({ step: "test", warning: `the full suite was ${why} in this cloud container — the CI \`suite\` check decides instead` });
      ({ step: testResult, extra } = await suite(false, () => decideTestScope({ ...ciInputs(), changed: changedVsBase(cwd), cwd })));
    }
    testExtra = extra;
    steps.push(testResult);
    if (!testResult.success) {
      return { success: false, buildId: null, steps, failedAt: "test", ...timeoutNote("test", testResult), ...testExtra, ...loadFields(), warnings: [...genWarnings, ...loadWarnings] };
    }
  }

  // What the repo's CI test jobs run beyond that, so that GitHub can leave them out (private repos only).
  let localCi = null;
  if (params.ciSuite !== true) {
    try {
      localCi = await runLocalCi({
        cwd,
        done: steps.filter((s) => s.success && !s.skipped && s.cmd && !(s.step === "test" && testExtra.testScope === "related")).map((s) => s.cmd),
        exec: async (cmd, dir, env) => {
          await admit("test", cmd);
          const left = Math.floor((deadline - Date.now()) / 1000);
          if (left < 30) return { success: false };
          const r = await awaited("ci", cmd, () => run(cmd, dir, Math.min(limitSec, left), { label: `ci: ${cmd}`, progress, held, onLimit: onLimit("test"), env }));
          steps.push({ step: "ci", cmd, success: r.success, ...(r.success ? {} : { optional: true, output: r.output.slice(-800) }) });
          return r;
        },
      });
    } catch (e) { loadWarnings.push({ step: "ci", warning: `the repo's CI jobs were not run here: ${String(e.message || e).split("\n")[0]}` }); }
  }

  // Build-ID
  const buildId = getBuildId(cwd);

  return {
    success: true,
    buildId,
    steps,
    detected: { build: !!buildCmd, lint: !!lintCmd, test: !!testCmd },
    ...testExtra,
    ...(localCi ? { localCi } : {}),
    ...loadFields(),
    warnings: [...genWarnings, ...loadWarnings],
  };
}
