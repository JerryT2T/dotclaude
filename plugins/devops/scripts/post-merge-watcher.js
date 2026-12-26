#!/usr/bin/env node
/**
 * @script post-merge-watcher
 * @version 0.2.0
 * @plugin devops
 * @description Background watcher that runs after ship_release succeeds.
 *   Waits for every GitHub Actions run on the merge commit, optionally probes
 *   a production URL (verify extension), and writes a status file the next
 *   session can surface. Best-effort PowerShell toast on failure.
 *
 * Usage:
 *   node post-merge-watcher.js \
 *     --cwd <repo-path> \
 *     --base <branch> \
 *     --merge-sha <sha> \
 *     --pr <number> \
 *     [--max-wait <seconds>]        # default 1800 (30 min)
 *     [--verify-config <path>]      # optional reference.md with verify: block
 *     [--state-dir <path>]          # default <main-repo>/.claude/.ship-watcher
 *     [--version <vX.Y.Z>]          # expands $VERSION placeholder in selectors
 *
 * State file: <state-dir>/<merge-sha>.json
 *   { status: "watching" | "complete",
 *     pr, base, mergeSha, startedAt, finishedAt,
 *     maxWaitSec, deadlineAt,        // latest instant this watcher can still be alive
 *     ci: { status, runId, runUrl, workflowName, conclusion,   // the deciding run
 *           runs: [{ runId, runUrl, workflowName, conclusion, status }] },
 *     verify: { status, mode, target, attempts, lastError } | null,
 *     overall: "pending" | "success" | "failed" | "timeout" | "inconclusive",
 *     acknowledged: false }
 *
 * `deadlineAt` is what lets ss.ship.verify tell "still working" from
 * "abandoned": this process is spawned detached, so a machine shutdown or a
 * killed session ends it without any of the terminal writes below ever
 * running. The signal/exit handlers cover graceful termination; `deadlineAt`
 * covers the rest.
 */

const { spawnSync, execFileSync } = require("node:child_process");
const { mkdirSync, writeFileSync, readFileSync, existsSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { isPassing, summarize } = require("./lib/ci-verdict");

const POLL_INITIAL_RUN_DETECT_MS = 5_000;
const POLL_INITIAL_RUN_DETECT_MAX_MS = 5 * 60_000;
const DEFAULT_MAX_WAIT_SEC = 1800;
const VERIFY_DEFAULT_TIMEOUT_SEC = 600;
const ABANDON_GRACE_MS = 5 * 60_000;
// GitHub does not register all workflows of a push at once.
const LATE_RUN_SETTLE_MS = 30_000;

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
    out[key] = val;
  }
  return out;
}

/**
 * Resolve the MAIN worktree root for `cwd`.
 *
 * For a worktree ship, `cwd` is the ephemeral worktree that ship_cleanup deletes
 * right after the merge — writing the watcher state there loses it (the next
 * session, rooted in the main repo, never finds it). `git rev-parse
 * --git-common-dir` returns the shared `.git` directory (e.g. `<main>/.git`)
 * from ANY worktree, so its parent is the main worktree root. Falls back to
 * `cwd` when git can't answer (not a repo, or the parent isn't a `.git` dir).
 *
 * @param {string} cwd
 * @returns {string}
 */
function resolveMainRepoRoot(cwd) {
  try {
    const commonDir = execFileSync(
      "git",
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    ).trim();
    // Only trust the parent when the common dir actually ends in `.git` — for an
    // unusual layout (bare repo, separate git dir) the parent is NOT the worktree
    // root, so fall back to cwd rather than write somewhere surprising.
    if (commonDir && /(^|[\\/])\.git$/.test(commonDir)) return dirname(commonDir);
  } catch { /* not a git repo, or git too old for --path-format */ }
  return cwd;
}

/**
 * Where the watcher writes its state file. An explicit `--state-dir` always
 * wins; otherwise default to the MAIN repo's `.claude/.ship-watcher` (NOT the
 * raw `cwd`, which may be a doomed worktree — F3).
 *
 * @param {{ stateDir?: string, cwd: string }} opts
 * @returns {string}
 */
function resolveStateDir({ stateDir, cwd }) {
  if (stateDir && typeof stateDir === "string") return stateDir;
  return join(resolveMainRepoRoot(cwd), ".claude", ".ship-watcher");
}

// windowsHide on every child spawn: the watcher normally runs with its own
// hidden console (Start-Process -WindowStyle Hidden), but if it is ever
// launched DETACHED (console-less), children would otherwise get a fresh
// visible console each — see scripts/git-sync.js git() for the measured case.
function gh(args, cwd, { timeout = 30_000, allowFail = false } = {}) {
  try {
    return execFileSync("gh", args, {
      cwd,
      encoding: "utf8",
      timeout,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }).trim();
  } catch (e) {
    if (allowFail) return null;
    throw e;
  }
}

function writeState(stateFile, data) {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(data, null, 2));
}

/**
 * The runs of the merge commit (and, without a full sha, of the base branch).
 * `--commit` needs all 40 characters; a squash sha not fetched yet cannot be
 * expanded, so the branch listing is the fallback. null when gh did not answer.
 */
function listRuns({ cwd, base, mergeSha }) {
  let sha = /^[0-9a-f]{40}$/i.test(mergeSha) ? mergeSha : null;
  if (!sha) {
    try {
      sha = execFileSync("git", ["rev-parse", `${mergeSha}^{commit}`], {
        cwd, encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
      }).trim();
    } catch { /* not fetched locally */ }
  }
  const raw = gh(
    ["run", "list", ...(sha ? ["--commit", sha] : ["--branch", base]), "--limit", "50",
      "--json", "databaseId,headSha,status,conclusion,workflowName,url,createdAt,event"],
    cwd,
    { allowFail: true },
  );
  if (!raw) return null;
  // A scheduled or manual run on the same commit says nothing about this merge.
  try { return JSON.parse(raw).filter((r) => !r.event || r.event === "push" || r.event === "workflow_run"); } catch { return null; }
}

function watchRun({ cwd, runId, maxWaitSec }) {
  try {
    execFileSync("gh", ["run", "watch", String(runId), "--exit-status", "--interval", "15"], {
      cwd,
      encoding: "utf8",
      timeout: maxWaitSec * 1000,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    return { ok: true };
  } catch (e) {
    const isTimeout = e.code === "ETIMEDOUT" || e.signal === "SIGTERM";
    return { ok: false, isTimeout, status: e.status };
  }
}

function getFinalRunStatus({ cwd, runId }) {
  const raw = gh(
    ["run", "view", String(runId), "--json", "status,conclusion,workflowName,url"],
    cwd,
    { allowFail: true },
  );
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

const defaultIo = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  list: listRuns,
  watch: watchRun,
  view: getFinalRunStatus,
};

/**
 * Wait for every run on the merge commit and judge them together. Runs that
 * register late (or are started by an earlier one) are picked up: the list is
 * read again until a settle pause brings nothing new. `maxWaitSec` is one
 * budget for all of them.
 *
 * @param {{cwd:string, base:string, mergeSha:string, maxWaitSec:number, onProgress?:Function}} o
 * @param {object} [io] injectable for tests
 * @returns {Promise<object|null>} the state file's `ci` block, null when no run appeared
 */
async function watchCi({ cwd, base, mergeSha, maxWaitSec, onProgress }, io = defaultIo) {
  const seen = new Map(); // databaseId -> entry
  const unseen = () => (io.list({ cwd, base, mergeSha }) || []).filter((r) =>
    r.headSha && (r.headSha === mergeSha || r.headSha.startsWith(mergeSha)) && !seen.has(r.databaseId));

  let pending = [];
  for (let waited = 0, pollMs = POLL_INITIAL_RUN_DETECT_MS; waited < POLL_INITIAL_RUN_DETECT_MAX_MS;) {
    pending = unseen();
    if (pending.length) break;
    await io.sleep(pollMs);
    waited += pollMs;
    pollMs = Math.min(pollMs * 1.5, 30_000);
  }
  if (!pending.length) return null;

  const deadline = io.now() + maxWaitSec * 1000;
  await io.sleep(LATE_RUN_SETTLE_MS);
  pending = [...pending, ...unseen().filter((r) => !pending.some((p) => p.databaseId === r.databaseId))];

  while (pending.length) {
    for (const r of pending) {
      seen.set(r.databaseId, { runId: r.databaseId, runUrl: r.url, workflowName: r.workflowName, conclusion: null, status: "watching" });
    }
    if (onProgress) onProgress(summarize([...seen.values()]));

    for (const r of pending) {
      const entry = seen.get(r.databaseId);
      const left = Math.ceil((deadline - io.now()) / 1000);
      const watch = left > 0 ? io.watch({ cwd, runId: r.databaseId, maxWaitSec: left }) : { ok: false, isTimeout: true };
      const final = io.view({ cwd, runId: r.databaseId });
      entry.conclusion = final?.conclusion || null;
      // The conclusion decides: `gh run watch --exit-status` also fails on a skipped run.
      if (final?.status === "completed") entry.status = isPassing(final.conclusion) ? "success" : "failed";
      else entry.status = watch.ok ? "success" : (watch.isTimeout ? "timeout" : "failed");
    }

    if (io.now() >= deadline) break;
    await io.sleep(LATE_RUN_SETTLE_MS);
    pending = unseen();
  }
  return summarize([...seen.values()]);
}

/**
 * The ship extension moved from `.claude/skills/ship/` to
 * `.claude/skills/do-ship/` (skill restructure PR 2). A `--verify-config`
 * pointing at the new dir that does not exist falls back to the old one, so a
 * consumer extension written before the rename keeps its post-merge verify.
 * @param {string|null} refPath
 * @param {(p:string)=>boolean} [exists]
 * @returns {string|null}
 */
function resolveVerifyConfigPath(refPath, exists = existsSync) {
  if (!refPath) return null;
  if (exists(refPath)) return refPath;
  const legacy = refPath.replace(/([\\/]\.claude[\\/]skills[\\/])do-ship([\\/])/, "$1ship$2");
  if (legacy !== refPath && exists(legacy)) return legacy;
  return refPath;
}

/**
 * Parse a verify: yaml block from a reference.md.
 * Looks for a fenced ```yaml block whose root key is `verify:`, falls back
 * to scanning the raw file body. Accepts only the documented keys; no nesting.
 */
function parseVerifyConfig(refPath) {
  if (!refPath || !existsSync(refPath)) return null;
  const text = readFileSync(refPath, "utf8");
  const fenceMatch = text.match(/```ya?ml\s*\n([\s\S]*?)\n```/i);
  const body = fenceMatch ? fenceMatch[1] : text;
  if (!/^\s*verify\s*:/m.test(body)) return null;

  const cfg = {};
  let inVerify = false;
  for (const line of body.split(/\r?\n/)) {
    if (/^verify\s*:/.test(line)) { inVerify = true; continue; }
    if (!inVerify) continue;
    if (/^\S/.test(line) && line.trim() !== "") break;
    const m = line.match(/^\s+([a-zA-Z_]+)\s*:\s*(.+?)\s*$/);
    if (!m) continue;
    let [, key, val] = m;
    val = val.replace(/^["']|["']$/g, "");
    if (/^\d+$/.test(val)) val = Number(val);
    cfg[key] = val;
  }
  if (Object.keys(cfg).length === 0) return null;
  cfg.mode = cfg.mode || "http";
  cfg.poll_interval_seconds = cfg.poll_interval_seconds || 15;
  cfg.timeout_seconds = cfg.timeout_seconds || 600;
  return cfg;
}

async function probeHttp({ url, expectedStatus, selector, expected, version }) {
  const expandedSelector = selector ? String(selector) : null;
  const expandedExpected = expected ? String(expected).replace(/\$VERSION/g, version || "") : null;
  try {
    const res = await fetch(url, { redirect: "follow" });
    if (expectedStatus && res.status !== expectedStatus) {
      return { ok: false, error: `HTTP ${res.status}, expected ${expectedStatus}` };
    }
    if (expandedSelector && expandedExpected) {
      const responseBody = await res.text();
      const re = new RegExp(expandedSelector);
      const m = responseBody.match(re);
      if (!m) return { ok: false, error: `Selector /${expandedSelector}/ not matched in response body` };
      const captured = m[1] || m[0];
      if (!captured.includes(expandedExpected)) {
        return { ok: false, error: `Selector match "${captured.slice(0, 80)}" does not contain expected "${expandedExpected}"` };
      }
    }
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message?.slice(0, 200) || "fetch failed" };
  }
}

async function runVerify({ config, version }) {
  if (!config) return null;
  const result = {
    status: "running",
    mode: config.mode,
    target: config.url || config.command,
    attempts: 0,
    lastError: null,
  };
  const startedAt = Date.now();
  const deadline = startedAt + config.timeout_seconds * 1000;
  const intervalMs = config.poll_interval_seconds * 1000;

  while (Date.now() < deadline) {
    result.attempts++;
    if (config.mode === "http") {
      const probe = await probeHttp({
        url: config.url,
        expectedStatus: config.expected_status,
        selector: config.selector,
        expected: config.expected,
        version,
      });
      if (probe.ok) {
        result.status = "success";
        return result;
      }
      result.lastError = probe.error;
    } else {
      const cmd = String(config.command || "");
      const res = spawnSync(cmd, { shell: true, encoding: "utf8", timeout: 30_000, windowsHide: true });
      if (res.status === 0) {
        result.status = "success";
        return result;
      }
      result.lastError = (res.stderr || res.stdout || `exit ${res.status}`).toString().slice(0, 200);
    }
    if (Date.now() + intervalMs >= deadline) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  result.status = "failed";
  return result;
}

function notifyToast(title, message) {
  if (process.platform !== "win32") return;
  const safe = (s) => String(s).replace(/'/g, "''");
  const ps =
    `Add-Type -AssemblyName System.Windows.Forms; ` +
    `$n = New-Object System.Windows.Forms.NotifyIcon; ` +
    `$n.Icon = [System.Drawing.SystemIcons]::Information; ` +
    `$n.Visible = $true; ` +
    `$n.ShowBalloonTip(8000, '${safe(title)}', '${safe(message)}', 'Info'); ` +
    `Start-Sleep -Seconds 9; ` +
    `$n.Dispose()`;
  try {
    spawnSync("powershell", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      timeout: 15_000,
      stdio: "ignore",
      detached: true,
      windowsHide: true,
    });
  } catch { /* best-effort */ }
}

// Module-scope handle to the in-flight state so the top-level fatal handler
// can mark it complete even when main() throws after the initial write.
let activeState = null;
let activeStateFile = null;

/**
 * Flip an in-flight state file to a terminal "inconclusive" result. Terminal
 * writes always set `status: "complete"`, so that doubles as the guard: a run
 * that already reached a verdict is never overwritten.
 *
 * @param {string} reason
 */
function markAbandoned(reason) {
  if (!activeState || !activeStateFile) return;
  if (activeState.status === "complete") return;
  try {
    activeState.status = "complete";
    activeState.overall = "inconclusive";
    activeState.resolution = "watcher-terminated";
    activeState.finishedAt = new Date().toISOString();
    activeState.abandonedAt = activeState.finishedAt;
    activeState.abandonReason = reason;
    writeState(activeStateFile, activeState);
  } catch { /* best-effort */ }
}

// Graceful termination (session teardown, Ctrl-C, logoff) still gets a verdict
// on disk. A hard kill or power loss cannot be caught here — that is what
// `deadlineAt` plus the reader's reconciliation are for.
// Only when run as the watcher process — a `require` (unit test) must not
// install process-wide handlers.
if (require.main === module) {
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) {
    try {
      process.on(sig, () => {
        markAbandoned(`received ${sig}`);
        process.exit(143);
      });
    } catch { /* signal not supported on this platform */ }
  }
  process.on("exit", () => markAbandoned("process exited before reaching a verdict"));
}

async function main() {
  const args = parseArgs(process.argv);
  const cwd = args.cwd;
  const base = args.base;
  const mergeSha = args["merge-sha"];

  if (!cwd || !base || !mergeSha) {
    console.error("Usage: post-merge-watcher.js --cwd <path> --base <branch> --merge-sha <sha> [--pr N] [--max-wait sec] [--verify-config path] [--version vX.Y.Z]");
    process.exit(2);
  }

  const pr = args.pr ? Number(args.pr) : null;
  const maxWaitSec = args["max-wait"] ? Number(args["max-wait"]) : DEFAULT_MAX_WAIT_SEC;
  const stateDir = resolveStateDir({ stateDir: args["state-dir"], cwd });
  const verifyConfigPath = resolveVerifyConfigPath(args["verify-config"] || null);
  const version = args.version || null;

  const stateFile = join(stateDir, `${mergeSha}.json`);
  const verifyConfig = parseVerifyConfig(verifyConfigPath);

  // Publish the watcher's own outside-limit so a reader can decide whether a
  // still-"watching" file means "working" or "died"; without it the reader is
  // left guessing with a constant that has nothing to do with this run.
  const startedAt = new Date();
  const verifyTimeoutSec = verifyConfig
    ? Number(verifyConfig.timeout_seconds) || VERIFY_DEFAULT_TIMEOUT_SEC
    : 0;
  const deadlineAt = new Date(
    startedAt.getTime() +
      POLL_INITIAL_RUN_DETECT_MAX_MS +
      maxWaitSec * 1000 +
      verifyTimeoutSec * 1000 +
      ABANDON_GRACE_MS,
  ).toISOString();

  const state = {
    status: "watching",
    pr,
    base,
    mergeSha,
    startedAt: startedAt.toISOString(),
    finishedAt: null,
    maxWaitSec,
    deadlineAt,
    ci: null,
    verify: null,
    overall: "pending",
    acknowledged: false,
    hasVerifyConfig: !!verifyConfig,
  };
  writeState(stateFile, state);
  activeState = state;
  activeStateFile = stateFile;

  // Phase 1: wait for every workflow run on our merge SHA
  const ci = await watchCi({
    cwd, base, mergeSha, maxWaitSec,
    onProgress: (progress) => {
      state.ci = progress;
      writeState(stateFile, state);
    },
  });

  if (!ci) {
    state.ci = { status: "no-run", note: "No GitHub Actions workflow triggered by this merge — repo may not have CI configured for push events." };
    if (!verifyConfig) {
      state.overall = "success";
      state.status = "complete";
      state.finishedAt = new Date().toISOString();
      writeState(stateFile, state);
      return;
    }
  } else {
    state.ci = ci;
    if (ci.status !== "success") {
      const isTimeout = ci.status === "timeout";
      state.overall = ci.status;
      state.status = "complete";
      state.finishedAt = new Date().toISOString();
      writeState(stateFile, state);
      const title = isTimeout ? "Ship Verify: CI Timeout" : "Ship Verify: CI Failed";
      const msg = `PR #${pr || "?"} on ${base}: ${ci.workflowName} (${ci.conclusion || ci.status}). ${ci.runUrl}`;
      notifyToast(title, msg);
      return;
    }
  }

  // Phase 2: verify (optional, per-project extension)
  if (verifyConfig) {
    state.verify = { status: "running", mode: verifyConfig.mode, target: verifyConfig.url || verifyConfig.command };
    writeState(stateFile, state);
    const verifyResult = await runVerify({ config: verifyConfig, version });
    state.verify = verifyResult;
    if (verifyResult.status !== "success") {
      state.overall = "failed";
      state.status = "complete";
      state.finishedAt = new Date().toISOString();
      writeState(stateFile, state);
      notifyToast(
        "Ship Verify: Deploy Probe Failed",
        `PR #${pr || "?"}: ${verifyResult.lastError || "verify failed"}. Target: ${verifyResult.target}`,
      );
      return;
    }
  }

  state.overall = "success";
  state.status = "complete";
  state.finishedAt = new Date().toISOString();
  writeState(stateFile, state);
}

if (require.main !== module) {
  module.exports = { resolveVerifyConfigPath, watchCi };
} else main().catch((e) => {
  console.error("post-merge-watcher fatal:", e.message);
  // Ensure the state file does not stay in "watching" forever — flip it to
  // a terminal failure so the SessionStart hook surfaces the crash instead of
  // pretending the job is still running.
  if (activeState && activeStateFile) {
    try {
      activeState.status = "complete";
      activeState.overall = "failed";
      activeState.finishedAt = new Date().toISOString();
      activeState.fatalError = e.message?.slice(0, 500) || "unknown fatal error";
      writeState(activeStateFile, activeState);
      notifyToast("Ship Verify: Watcher Crashed", `${activeState.fatalError}`);
    } catch { /* best-effort */ }
  }
  process.exit(1);
});
