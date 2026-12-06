import { describe, test, expect } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Gate 5 through the real Stop hook: a background agent launched before this
// Claude Code process started (CLI update, app restart) died with the old
// process and never sends its notification. It must not count as running work.
// Unknown process start (no session record) keeps it — fail closed.
const STOP_HOOK = path.join(__dirname, "stop.flow.guard.js");
const SESSION = "process-start-e2e";
const AGENT_ID = "a75d674f7108dd6c8";
const LAUNCH = Date.parse("2026-12-01T15:23:00.000Z");
const AGENT_LAUNCH_TEXT =
  "Async agent launched successfully.\nagentId: " + AGENT_ID +
  " (internal ID - do not mention to user.)\nThe agent is working in the background.";

function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "process-start-"));
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  for (const d of ["-tmp", "-home"]) fs.mkdirSync(dir + d, { recursive: true });
  return dir;
}

function cleanup(dir) {
  for (const d of [dir, dir + "-tmp", dir + "-home"]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ } }
}

/** A card-less chat turn on a bare ⏳ title, after a background agent launch at LAUNCH. */
function transcript(dir) {
  const p = path.join(dir, "transcript.jsonl");
  const ts = new Date(LAUNCH).toISOString();
  const lines = [
    { type: "user", timestamp: ts, message: { role: "user", content: "start the builder" } },
    { type: "assistant", timestamp: ts, message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Agent", input: { subagent_type: "devops:builder", run_in_background: true, description: "Build", prompt: "x" } }] } },
    { type: "user", timestamp: ts, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: AGENT_LAUNCH_TEXT }] }] } },
    // The request copy written later: no timestamp, the launch replayed.
    { type: "api-request-blob", sessionId: SESSION, hash: "h", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: AGENT_LAUNCH_TEXT }] }] } },
    { type: "user", message: { role: "user", content: "kurze Frage" } },
    { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Ja." }] } },
    { type: "custom-title", customTitle: "⏳ Refactor", sessionId: SESSION },
  ];
  fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

function record(dir, startedAt) {
  const sessions = path.join(dir + "-home", ".claude", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  // This test process is the hook's parent and alive: records of dead pids are ignored.
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: SESSION, startedAt }));
}

function stop(dir, extra = {}) {
  const tmp = dir + "-tmp";
  const home = dir + "-home";
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STOP_HOOK], {
      cwd: dir,
      env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, HOME: home, USERPROFILE: home },
    });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", reject);
    child.on("close", () => resolve(out));
    child.stdin.end(JSON.stringify({ session_id: SESSION, cwd: dir, stop_hook_active: false, ...extra }));
  });
}

describe("stop.flow.guard — background work of an earlier process", () => {
  test("launched before the process started → not running: the bare ⏳ is Interrupted", async () => {
    const dir = project();
    try {
      record(dir, LAUNCH + 3 * 24 * 3600_000);
      expect(await stop(dir, { transcript_path: transcript(dir) })).toContain("👉 ➜ ⚡ Refactor");
    } finally {
      cleanup(dir);
    }
  });

  test("launched after the process started → still running: never Interrupted", async () => {
    const dir = project();
    try {
      record(dir, LAUNCH - 3600_000);
      expect(await stop(dir, { transcript_path: transcript(dir) })).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });

  test("no session record → kept as running: never Interrupted", async () => {
    const dir = project();
    try {
      expect(await stop(dir, { transcript_path: transcript(dir) })).not.toContain("➜ ⚡");
    } finally {
      cleanup(dir);
    }
  });
});
