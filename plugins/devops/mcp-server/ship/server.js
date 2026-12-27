/**
 * @module dotclaude-ship-tools
 * @version 0.5.0
 * @plugin devops
 * @description The ship pipeline tool group of the single devops MCP server
 *   (`dotclaude`, mcp-server/index.js). Registers:
 *   - ship_preflight    — pre-flight safety checks
 *   - ship_build        — build, lint, test, build-ID
 *   - ship_version_bump — bump + verify all version files
 *   - ship_release      — commit, push, PR, merge, tag, release
 *   - ship_promote      — re-tag a shipped version onto beta/stable
 *   - ship_cleanup      — delete branch, prune worktrees
 *   - ship_hygiene      — post-ship auto-clean of old leftovers + cleanup nudge
 *   - ship_run          — the whole pipeline in code, one call (M7)
 *   - ship_open_pr      — push + open/update a PR for review, nothing merged (#1320)
 *
 *   Until 0.3.0 this was its own server (`dotclaude-ship`). Now every call runs
 *   OUT of process: the server spawns the offline CLI (ship/cli.js — same
 *   handlers, same zod validation, same checkpoint record) through
 *   lib/run-child.js. The ship libs use ~54 synchronous git/gh/npm calls; in
 *   process they would freeze the shared server's event loop for a whole
 *   ship_build (up to 15 min) or CI watch (up to 10 min), and a crash in them
 *   would take the card tool down with it. Out of process the event loop stays
 *   free, a ship crash is one failed tool result, and a hung step is
 *   tree-killed at its timeout.
 *   When the client sends a progressToken, the server answers a long call with
 *   MCP progress notifications (lib/progress.js): the CLI reports its step as
 *   `[ship-progress]` stderr lines, a 30 s heartbeat covers a silent child.
 *
 *   In a cloud container, where Claude Code drops a tool call after 60 s, a long
 *   call answers `still-running` in time and the next one joins it (lib/call-limit.js).
 *
 *   Only the schemas are imported here (each tool module on its own — a broken
 *   module drops that one tool, not the server).
 */

import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { runChild } from "../lib/run-child.js";
import { ensureDeps } from "../lib/ensure-deps.js";
import { createProgressReporter, progressLineParser } from "./lib/progress.js";
import { callLimitMs, runWithinLimit } from "./lib/call-limit.js";

/** A child that died on a missing package: the node_modules link was gone when it started. */
export function missingPackage(stderr) {
  return /ERR_MODULE_NOT_FOUND/.test(String(stderr || "")) && /Cannot find package/.test(String(stderr || ""));
}

/**
 * Any module the child could not load (#1325): a package, or one of the plugin's own files when the
 * version directory was replaced or re-synced under this running server.
 */
export function moduleGone(stderr) {
  return /ERR_MODULE_NOT_FOUND/.test(String(stderr || ""));
}

/** The plain-words result once a child died on a missing module after the relink and retry. */
export const PLUGIN_SWAPPED_MESSAGE =
  "the devops plugin was updated or re-synced under this running session, so its ship tools can no longer " +
  "load their files. Restart the session (or reconnect the devops MCP server) and run the step again; the ship " +
  "checkpoint (.claude/.ship-checkpoint.json) still names the step to resume.";

/** #1325: set once a call ended on PLUGIN_SWAPPED_MESSAGE; later calls fail at once instead of again after a retry. */
let pluginSwapped = false;
/** Test hook: forget the swap. */
export function resetPluginSwapped() { pluginSwapped = false; }

/**
 * Relinks node_modules before a child starts. The claude.ai account copy is synced in place from `main`
 * (Desktop mirror under Claude-Data/…/rpm): that sync drops the node_modules link while this server keeps
 * running, so every fresh child (ship/cli.js imports zod) failed with ERR_MODULE_NOT_FOUND until the next
 * session start relinked it. Never exits the server: a relink that fails leaves the child's own error.
 */
async function relinkDeps(opts) {
  try {
    await (opts.ensureDeps || ensureDeps)({ timeoutMs: opts.depsTimeoutMs ?? 15_000, exit: () => {} });
  } catch { /* the child reports what is missing */ }
}

export const SHIP_CLI = fileURLToPath(new URL("./cli.js", import.meta.url));

const MIN = 60_000;
/** Hard ceilings per step — above the longest legitimate run (build 15 min; CI wait 30 min + 10 min suite registration + push/merge). */
export const SHIP_TIMEOUTS_MS = {
  ship_preflight: 10 * MIN,
  ship_build: 25 * MIN,
  ship_version_bump: 5 * MIN,
  ship_release: 55 * MIN,
  ship_promote: 20 * MIN,
  ship_cleanup: 10 * MIN,
  ship_hygiene: 10 * MIN,
  // turn wait + preflight + build + release + cleanup in one call (turn wait 40 + build 25 + release 55 + rest)
  ship_run: 130 * MIN,
  ship_open_pr: 5 * MIN,
};

const TOOLS = [
  ["ship_open_pr", "./tools/open-pr.js", "Ship Open PR",
    "Push the current feature branch and open (or update) its pull request for review: title, body, ready or draft, assignees, reviewers. " +
    "Never merges, never bumps, never tags. The sanctioned path when a run must only open a PR (\"branch + PR, review in the morning\"); " +
    "the ship-guard blocks a manual gh pr create. Refuses main/master and the default branch."],
  ["ship_preflight", "./tools/preflight.js", "Ship Pre-Flight",
    "Run pre-flight safety checks: clean tree, commits ahead, pushed, version consistency, worktree detection. " +
    "Returns structured check results. Call this FIRST in the ship pipeline."],
  ["ship_build", "./tools/build.js", "Ship Build",
    "Build the project, run lint and tests, compute build-ID. " +
    "Auto-detects available scripts from package.json — only runs what exists. " +
    "Returns success/failure with step details. Use buildIdOnly=true to skip build and only hash."],
  ["ship_version_bump", "./tools/version-bump.js", "Ship Version Bump",
    "Bump version in all project files (plugin.json/package.json, README, marketplace.json). " +
    "Verifies all files match after bump. CHANGELOG must be updated separately by Claude before calling this."],
  ["ship_release", "./tools/release.js", "Ship Release",
    "Commit, push, create PR, squash-merge, and create the alpha ring tag. " +
    "Handles the full git + GitHub flow deterministically. The GitHub Release is created later by ship_promote. Returns PR number, merge sha, tag status."],
  ["ship_promote", "./tools/promote.js", "Ship Promote",
    "Promote a shipped version to a higher channel (alpha→beta→stable) by re-tagging the SAME commit SHA. " +
    "Never rebuilds, never bumps versions — bit-identical ring promotion via annotated tags. " +
    "Idempotent: re-run after partial failure completes the missing steps. Used by do-ship's promotion steps (promotion-only, or Step 5d right after a ship when the user named beta/stable) — never by the ship pipeline's own build/release steps."],
  ["ship_cleanup", "./tools/cleanup.js", "Ship Cleanup",
    "Delete shipped feature branch (local + remote if lingering), prune worktrees and remotes. " +
    "IMPORTANT: If in a worktree, Claude must call ExitWorktree BEFORE this tool. " +
    "EXCEPTION: when keep:true is passed, the tool only clears the ship-in-progress sentinel " +
    "and leaves the worktree + branch intact — safe to call from inside the worktree."],
  ["ship_hygiene", "./tools/hygiene.js", "Ship Hygiene",
    "After a SUCCESSFUL ship (trigger 'ship') or promotion-only run (trigger 'promote'): " +
    "removes leftover branches/worktrees whose content provably landed — only after a ship: once one is older than the " +
    "age gate (default 3 days) everything removable older than 3 days, beyond the 5 newest removable ones always, and " +
    "the oldest kept worktree checkouts when they exceed 10 GB (branch kept) — and decides whether the card " +
    "suggests the cleanup page (more than 50 leftovers, at most weekly). Thresholds are user settings (devops-config). " +
    "Returns ready-made card lines: card.tests → the card's tests array, card.open ({ text, reply }) → its open array. " +
    "Never call it for a blocked ship or a queued ship (--queued)."],
  ["ship_run", "./tools/run.js", "Ship Run",
    "The whole ship pipeline in ONE deterministic call: preflight (early push) → conflict-free rebase → early CI-quota probe → build → CHANGELOG entry + version bump → release → cleanup → deferred hygiene. " +
    "Resumable via the ship checkpoint (never repeats a bump, PR or tag). Returns early only at decision points ({ ok:false, stage, needs, detail, resume }) — handle the need, then call it again with the same params. " +
    "Otherwise one final result with everything the completion card needs. Env DEVOPS_SHIP_RUN=0 disables it (manual pipeline)."],
];

function text(obj, isError) {
  const r = { content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] };
  if (isError) r.isError = true;
  return r;
}

/** The last top-level JSON value on stdout (the CLI prints exactly one). */
function parseResult(stdout) {
  const s = stdout.trim();
  try { return JSON.parse(s); } catch { /* fall through */ }
  const i = s.lastIndexOf("\n{");
  if (i !== -1) { try { return JSON.parse(s.slice(i + 1)); } catch { /* fall through */ } }
  return undefined;
}

/**
 * Run one ship tool out of process. Never throws.
 * @param {string} name tool name
 * @param {object} params zod-parsed params
 * @param {{ cliPath?: string, timeoutMs?: number, onProgress?: (msg: string) => void }} [opts]
 *   onProgress gets the CLI's `[ship-progress]` stderr lines (MCP progress heartbeat)
 */
export async function runShipTool(name, params, opts = {}) {
  const cli = opts.cliPath || SHIP_CLI;
  // #1268: a mid-session plugin update deletes the version this server runs from.
  if (!existsSync(cli)) {
    return text({
      error: true,
      message: `${name} cannot run: the devops plugin directory this session started from is gone ` +
        "(the plugin was updated or removed mid-session). Restart the session; the ship checkpoint " +
        "(.claude/.ship-checkpoint.json) still names the step to resume.",
    }, true);
  }
  if (pluginSwapped) return text({ error: true, message: `${name} cannot run: ${PLUGIN_SWAPPED_MESSAGE}` }, true);
  const timeoutMs = opts.timeoutMs || Number(process.env.DOTCLAUDE_SHIP_TIMEOUT_MS) || SHIP_TIMEOUTS_MS[name] || 10 * MIN;
  const run = opts.runChild || runChild;
  const start = () => run(process.execPath, [cli, name, "-"], {
    input: JSON.stringify(params || {}),
    cwd: process.cwd(),
    // The CLI skips its .ship-cli-last.json write on this path: that file is the
    // run-contract fallback for a Bash-invoked CLI, the MCP result counts itself.
    env: { ...process.env, DOTCLAUDE_SHIP_VIA_SERVER: "1" },
    timeoutMs,
    onStderr: opts.onProgress ? progressLineParser(opts.onProgress) : undefined,
  });
  await relinkDeps(opts);
  let r = await start();
  // The link can also vanish between the check and the child's imports (a sync mid-call): relink and run once more.
  // A child that dies on a missing package ran none of its handler, so the retry repeats no step.
  if (!r.timedOut && !r.error && r.code !== 0 && missingPackage(r.stderr)) {
    await relinkDeps(opts);
    r = await start();
  }
  if (r.timedOut) {
    return text({
      error: true,
      message: `${name} timed out after ${Math.round(timeoutMs / MIN)} min — its process tree was killed. ` +
        "The ship checkpoint (.claude/.ship-checkpoint.json) still names the step; re-run it.",
    }, true);
  }
  if (r.error) return text({ error: true, message: `${name} could not start: ${r.error}` }, true);
  // #1325: still a missing module after the relink and retry — the plugin was swapped under this server.
  // Say so in plain words once, and do not respawn a doomed child on every later call of this session.
  if (r.code !== 0 && moduleGone(r.stderr)) {
    pluginSwapped = true;
    return text({ error: true, message: `${name} cannot run: ${PLUGIN_SWAPPED_MESSAGE}` }, true);
  }
  const result = parseResult(r.stdout);
  if (r.code === 0 && result !== undefined) return text(result, false);
  if (result && result.error) return text(result, true);
  const why = (r.stderr || r.stdout || "").trim().slice(-2000) || `exit ${r.code}${r.signal ? ` (${r.signal})` : ""}`;
  return text({ error: true, message: `${name} failed: ${why}` }, true);
}

/**
 * Register the ship tools on a server. Each tool module is imported on its own
 * (schema only); a failing import is reported, the rest still register.
 * @returns {Promise<{ registered: string[], failed: Array<{ name: string, error: string }> }>}
 */
export async function registerShipTools(server, opts = {}) {
  const registered = [];
  const failed = [];
  const mods = await Promise.allSettled(TOOLS.map(([, file]) => import(file)));
  TOOLS.forEach(([name, , title, description], i) => {
    const m = mods[i];
    if (m.status !== "fulfilled" || !m.value.schema) {
      failed.push({ name, error: m.status === "rejected" ? String(m.reason && m.reason.message || m.reason) : "no schema export" });
      return;
    }
    server.registerTool(
      name,
      { title, description, inputSchema: m.value.schema },
      async (params, extra) => {
        // A long step must show life: without progress Claude Code drops the call after 30 min of silence.
        const progress = createProgressReporter(extra, name);
        try {
          const limitMs = callLimitMs();
          if (limitMs !== null) {
            return await runWithinLimit(name, params, (onProgress) => runShipTool(name, params, { ...opts, onProgress }), { limitMs, signal: extra?.signal });
          }
          return await runShipTool(name, params, { ...opts, ...(progress ? { onProgress: progress.note } : {}) });
        } finally {
          progress?.stop();
        }
      },
    );
    registered.push(name);
  });
  return { registered, failed };
}
