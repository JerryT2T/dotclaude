// Command building for the A/B runner: the `claude -p` argv, the --settings
// JSON that disables the installed plugin, binary resolution on Windows, and
// materialising a variant from a git ref. Flags verified against
// `claude --help` on CLI 2.1.175: -p, --output-format stream-json, --verbose,
// --plugin-dir, --settings, --allowedTools, --no-session-persistence, --model.
// There is no --max-turns flag in that help output, so a case's max_turns is
// recorded but not enforced (the per-run timeout bounds the run instead).

"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

// Key format of `enabledPlugins` in ~/.claude/settings.json: <plugin>@<marketplace>.
const INSTALLED_PLUGIN_KEY = "devops@dotclaude";
// The account-synced copy (claude.ai > Plugins) loads under its own key and
// ignores a `false` on the marketplace key (measured 2026-12-21, CLI 2.1.332).
const SYNCED_PLUGIN_KEY = "devops@synced";

// `deny` = permission deny rules; unlike --allowedTools they also hold under
// a user's `defaultMode: bypassPermissions`, so a case can watch a command
// being attempted without it touching the real machine.
function buildSettings({ disable = [INSTALLED_PLUGIN_KEY, SYNCED_PLUGIN_KEY], deny = [] } = {}) {
  const enabledPlugins = {};
  for (const key of disable) enabledPlugins[key] = false;
  // A model on Windows reaches the same command through either shell: a `Bash(…)` deny alone let
  // a run start the real plugin update from PowerShell (2026-12-22).
  deny = [...new Set(deny.flatMap((d) => (/^Bash\b/.test(d) ? [d, d.replace(/^Bash/, "PowerShell")] : [d])))];
  return deny.length ? { enabledPlugins, permissions: { deny } } : { enabledPlugins };
}

function buildClaudeArgs({ prompt, pluginDir, allowedTools = [], settings = buildSettings(), model = null, clean = false, mcpConfig = null }) {
  if (!prompt) throw new Error("buildClaudeArgs: prompt is required");
  if (!pluginDir) throw new Error("buildClaudeArgs: pluginDir is required");
  const args = [
    "-p", prompt,
    "--output-format", "stream-json",
    "--verbose",
    "--no-session-persistence",
    "--plugin-dir", pluginDir,
    "--settings", JSON.stringify(settings),
  ];
  // Without the user's settings the plugin's own tools (completion card) would be
  // refused, and the model then works around the refusal.
  const allowed = clean ? [...allowedTools, "mcp__plugin_devops_dotclaude"] : allowedTools;
  if (allowed.length) args.push("--allowedTools", allowed.join(","));
  if (model) args.push("--model", model);
  if (mcpConfig) args.push("--mcp-config", JSON.stringify(mcpConfig));
  // Leaves the user's own settings, output style and plugins out of the run.
  if (clean) args.push("--setting-sources", "project,local", "--permission-mode", "acceptEdits");
  return args;
}

function quoteForDisplay(arg) {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `'${String(arg).replace(/'/g, "'\\''")}'`;
}

function formatCommand(bin, args) {
  return [bin, ...args].map(quoteForDisplay).join(" ");
}

// shell:false cannot launch an npm `.cmd` shim, so on Windows resolve the
// real claude.exe the shim points to. CLAUDE_BIN overrides everything.
function resolveClaudeBin(env = process.env, platform = process.platform) {
  if (env.CLAUDE_BIN) return env.CLAUDE_BIN;
  if (platform !== "win32") return "claude";
  for (const dir of (env.PATH || env.Path || "").split(path.delimiter).filter(Boolean)) {
    const exe = path.join(dir, "claude.exe");
    if (fs.existsSync(exe)) return exe;
    const shim = path.join(dir, "claude.cmd");
    if (fs.existsSync(shim)) {
      const m = fs.readFileSync(shim, "utf8").match(/"%dp0%\\([^"]+\.exe)"/);
      if (m) {
        const target = path.join(dir, ...m[1].split("\\"));
        if (fs.existsSync(target)) return target;
      }
    }
  }
  return "claude";
}

// On Windows a bare `bash` can resolve to WSL; prefer Git Bash next to git.
function resolveBash(env = process.env, platform = process.platform) {
  if (env.EVAL_BASH) return env.EVAL_BASH;
  if (platform !== "win32") return "bash";
  try {
    const execPath = execFileSync("git", ["--exec-path"], { windowsHide: true, encoding: "utf8" }).trim();
    const candidate = path.join(execPath, "..", "..", "..", "bin", "bash.exe");
    if (fs.existsSync(candidate)) return candidate;
  } catch { /* no git on PATH: fall back to whatever bash resolves to */ }
  return "bash";
}

// Unlink every node_modules link under mcpServerDir (top level and one level
// down — the ship/issues servers). unlink removes the link, not its target.
function unlinkJunctions(mcpServerDir) {
  const candidates = [path.join(mcpServerDir, "node_modules")];
  try {
    for (const e of fs.readdirSync(mcpServerDir, { withFileTypes: true })) {
      if (e.isDirectory()) candidates.push(path.join(mcpServerDir, e.name, "node_modules"));
    }
  } catch { /* no mcp-server dir in this ref */ }
  for (const p of candidates) {
    try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p); } catch { /* absent */ }
  }
}

// Check out <ref> into a detached temp worktree and return its plugin dir.
// Call the returned cleanup() when done (`git worktree remove --force`).
function materializeRef(ref, { repoRoot, subdir = path.join("plugins", "devops") } = {}) {
  const root = repoRoot || execFileSync("git", ["rev-parse", "--show-toplevel"], { windowsHide: true, encoding: "utf8" }).trim();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-variant-"));
  fs.rmdirSync(dir);
  const gitRoot = (args) => execFileSync("git", ["-C", root, ...args], { windowsHide: true, stdio: "pipe" });
  let done = false;
  // Idempotent: runs from the normal path, SIGINT and the process-exit path.
  // Also reclaims a registration a failed/interrupted `worktree add` left
  // "locked initializing" (unlock, remove, prune).
  const remove = () => {
    if (done) return;
    done = true;
    try { unlinkJunctions(path.join(dir, subdir, "mcp-server")); } catch { /* none */ }
    try { gitRoot(["worktree", "unlock", dir]); } catch { /* not locked / not registered */ }
    try { gitRoot(["worktree", "remove", "--force", dir]); } catch { /* best effort */ }
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
    try { gitRoot(["worktree", "prune"]); } catch { /* best effort */ }
  };
  let sha;
  try {
    gitRoot(["worktree", "add", "--detach", dir, ref]);
    sha = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { windowsHide: true, encoding: "utf8" }).trim();
  } catch (err) {
    remove();
    throw err;
  }
  return {
    pluginDir: path.join(dir, subdir),
    sha,
    cleanup: () => {
      if (done) return;
      // The variant's SessionStart (ss.mcp.deps) junctions node_modules into
      // its mcp-server dirs; `worktree remove --force` would delete through
      // them into the shared plugin-data install. Drop the links first.
      remove();
    },
  };
}

module.exports = {
  INSTALLED_PLUGIN_KEY, SYNCED_PLUGIN_KEY, buildSettings, buildClaudeArgs, formatCommand, quoteForDisplay,
  resolveClaudeBin, resolveBash, materializeRef, unlinkJunctions,
};
