import { describe, test, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(__dirname, "pre.mcp.health.js");
const TOOL = "mcp__plugin_devops_dotclaude__render_completion_card";

// Temp project with the plugin enabled (plugin-guard) and a private tmpdir, so
// no real server on this machine answers for the test. HOME points at the
// project too, so a real ~/.claude/plugins/.mcp-stale.json cannot interfere.
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-health-"));
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  fs.mkdirSync(path.join(dir, ".tmp"), { recursive: true });
  return dir;
}

function run(dir, toolName = TOOL, extraEnv = {}) {
  const tmp = path.join(dir, ".tmp");
  return spawnSync(process.execPath, [HOOK], {
    cwd: dir,
    input: JSON.stringify({ tool_name: toolName, session_id: "s", cwd: dir }),
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, HOME: dir, USERPROFILE: dir, ...extraEnv },
  });
}

const deadPid = () => 2147483632; // a freed pid can be reused at once on Windows; this one is never handed out

describe("pre.mcp.health — per-process heartbeats", () => {
  test("a live server of any session passes, even when the legacy file names a dead one", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    fs.writeFileSync(path.join(tmp, `dotclaude-mcp-dotclaude-${process.pid}.pid`), String(process.pid));
    fs.writeFileSync(path.join(tmp, "dotclaude-mcp-dotclaude.pid"), String(deadPid()));
    expect(run(dir).status).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("no heartbeat file at all passes (server never registered)", () => {
    const dir = project();
    expect(run(dir).status).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("only dead servers → blocks and removes every dead file", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    const pid = deadPid();
    const own = path.join(tmp, `dotclaude-mcp-dotclaude-${pid}.pid`);
    const legacy = path.join(tmp, "dotclaude-mcp-dotclaude.pid");
    fs.writeFileSync(own, String(pid));
    fs.writeFileSync(legacy, String(pid));
    const res = run(dir);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/MCP SERVER DOWN/);
    expect(fs.existsSync(own)).toBe(false);
    expect(fs.existsSync(legacy)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a lone dead per-process file with no legacy corroboration fails open (another session's leftover)", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    const pid = deadPid();
    const leftover = path.join(tmp, `dotclaude-mcp-dotclaude-${pid}.pid`);
    fs.writeFileSync(leftover, String(pid));
    // No legacy file at all — this is exactly the shape a hard-killed
    // NEWER-version server from a different session leaves behind while an
    // older, never-heartbeating completion server (pre-0.3.0 / #93) is still
    // alive and serving this session's calls.
    const res = run(dir);
    expect(res.status).toBe(0);
    expect(res.stderr).toMatch(/inconclusive/i);
    // Fails open without deleting evidence that may still matter elsewhere.
    expect(fs.existsSync(leftover)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a dead legacy file alone (no per-process file) still blocks as DOWN", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    const pid = deadPid();
    const legacy = path.join(tmp, "dotclaude-mcp-dotclaude.pid");
    fs.writeFileSync(legacy, String(pid));
    const res = run(dir);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/MCP SERVER DOWN/);
    // The exact recovery step for this tool: the offline card renderer.
    expect(res.stderr).toMatch(/mcp-server\/index\.js" --render-card <payload\.json>/);
    expect(res.stderr).toMatch(/new Claude Code session/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a ship tool of the single server names the offline ship CLI as recovery", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    fs.writeFileSync(path.join(tmp, "dotclaude-mcp-dotclaude.pid"), String(deadPid()));
    const res = run(dir, "mcp__plugin_devops_dotclaude__ship_build");
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/MCP SERVER DOWN — dotclaude\b/);
    expect(res.stderr).toMatch(/mcp-server\/ship\/cli\.js" ship_build <params\.json>/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a pre-merge tool prefix is no longer mapped to a legacy server", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    // The old tool prefix has no server mapping any more: the hook has nothing to check and passes.
    fs.writeFileSync(path.join(tmp, "dotclaude-mcp-dotclaude.pid"), String(deadPid()));
    fs.mkdirSync(path.join(tmp, "dotclaude-mcp-heartbeats"), { recursive: true });
    const res = run(dir, "mcp__plugin_devops_dotclaude-ship__ship_build");
    expect(res.status).toBe(0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// Stale-after-update sentinel (finding 14a): a shared, cross-session
// heartbeat state must not let one session's evidence permanently silence
// another session's stale block.
// ---------------------------------------------------------------------------

function writeSentinel(dir, mtime) {
  const pluginsDir = path.join(dir, ".claude", "plugins");
  fs.mkdirSync(pluginsDir, { recursive: true });
  const file = path.join(pluginsDir, ".mcp-stale.json");
  fs.writeFileSync(file, JSON.stringify({ plugins: [{ name: "devops", from: "0.1.0", to: "0.2.0" }] }));
  fs.utimesSync(file, mtime, mtime);
  return file;
}

// A plugin root whose files do not exist: the old version dir was really deleted.
const GONE = (dir) => ({ CLAUDE_PLUGIN_ROOT: path.join(dir, "no-such-version-dir") });

describe("pre.mcp.health — stale-after-update sentinel", () => {
  test("a respawned server passes but the shared sentinel is not deleted, so the block reappears once no live respawn is left", () => {
    const dir = project();
    const tmp = path.join(dir, ".tmp");
    const before = new Date(Date.now() - 60_000);
    const after = new Date(Date.now() + 60_000);
    const sentinel = writeSentinel(dir, before);
    const own = path.join(tmp, `dotclaude-mcp-dotclaude-${process.pid}.pid`);
    fs.writeFileSync(own, String(process.pid));
    fs.utimesSync(own, after, after);

    // A live server newer than the sentinel passes this call...
    const first = run(dir);
    expect(first.status).toBe(0);
    // ...and must NOT delete the sentinel out from under other sessions.
    expect(fs.existsSync(sentinel)).toBe(true);

    // Once that respawn is no longer live evidence (server now dead, no
    // other live PID exists), the very same sentinel blocks again.
    const pid = deadPid();
    fs.writeFileSync(own, String(pid));
    const second = run(dir, TOOL, GONE(dir));
    expect(second.status).toBe(2);
    expect(second.stderr).toMatch(/MCP SERVER STALE/);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a malformed sentinel is deleted and does not block", () => {
    const dir = project();
    const pluginsDir = path.join(dir, ".claude", "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const file = path.join(pluginsDir, ".mcp-stale.json");
    fs.writeFileSync(file, "{not json");
    const res = run(dir);
    expect(res.status).toBe(0);
    expect(fs.existsSync(file)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a sentinel naming only another plugin does not block and is kept", () => {
    const dir = project();
    const pluginsDir = path.join(dir, ".claude", "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const file = path.join(pluginsDir, ".mcp-stale.json");
    fs.writeFileSync(file, JSON.stringify({ plugins: [{ name: "local-llm", from: "0.1.0", to: "0.2.0" }] }));
    const res = run(dir);
    expect(res.status).toBe(0);
    expect(fs.existsSync(file)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("a sentinel with no `plugins` key counts as devops and blocks when no newer server is alive", () => {
    const dir = project();
    const pluginsDir = path.join(dir, ".claude", "plugins");
    fs.mkdirSync(pluginsDir, { recursive: true });
    const file = path.join(pluginsDir, ".mcp-stale.json");
    fs.writeFileSync(file, JSON.stringify({}));
    const res = run(dir, TOOL, GONE(dir));
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/MCP SERVER STALE/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("pre.mcp.health — update under a live session", () => {
  const FILES = [
    "mcp-server/index.js", "mcp-server/lib/heartbeat.js", "mcp-server/ship/server.js",
    "mcp-server/ship/tools/run.js", "mcp-server/ship/lib/test-results.js", "mcp-server/issues/server.js",
    "hooks/lib/ship-checkpoint.js", "hooks/lib/devops-optout.js",
  ];
  function oldRoot(dir) {
    const root = path.join(dir, "old-version");
    for (const f of FILES) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), "");
    }
    return root;
  }
  // The live server started before the update: its heartbeat is older than the sentinel.
  function liveServer(dir, root) {
    const own = path.join(dir, ".tmp", "dotclaude-mcp-heartbeats", `dotclaude-${process.pid}.pid`);
    fs.mkdirSync(path.dirname(own), { recursive: true });
    fs.writeFileSync(own, `${process.pid}
${process.ppid}
${root}`);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(own, old, old);
  }

  test("old version dir intact: call allowed, restart notice shown once", () => {
    const dir = project();
    const root = oldRoot(dir);
    liveServer(dir, root);
    writeSentinel(dir, new Date(Date.now() - 60_000));
    const env = { CLAUDE_PID: "4242" };
    const first = run(dir, TOOL, env);
    expect(first.status).toBe(0);
    expect(first.stderr).toMatch(/restart Claude Code/);
    expect(first.stdout).toMatch(/additionalContext/);
    const second = run(dir, TOOL, env);
    expect(second.status).toBe(0);
    expect(second.stderr).not.toMatch(/restart Claude Code/);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("old version dir really gone: blocks and names the missing files and the recovery", () => {
    const dir = project();
    const root = oldRoot(dir);
    liveServer(dir, root);
    writeSentinel(dir, new Date(Date.now() - 60_000));
    fs.rmSync(path.join(root, "mcp-server"), { recursive: true, force: true });
    const res = run(dir);
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/MCP SERVER STALE/);
    expect(res.stderr).toMatch(/files are gone/);
    expect(res.stderr).toMatch(/--render-card <payload\.json>/);
    expect(res.stderr).toMatch(/new Claude Code session/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
