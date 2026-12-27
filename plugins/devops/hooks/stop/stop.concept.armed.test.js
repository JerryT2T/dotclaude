import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { main } = require("./stop.concept.armed.js");
const { MARKER, openArtifactConcepts } = require("../lib/concept-armed.js");
const { sessionFile } = require("../lib/session-id.js");

// 2026-12-18: an "implement" submit on the audit artifact sat unread for 14 h —
// no session had armed the read-back check the record's `next` demanded.
const dirs = [];
const sessions = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  for (const s of sessions.splice(0)) fs.rmSync(sessionFile(MARKER, s), { force: true });
});

function project({ open = true, url = "https://claude.ai/artifact/PSQCR843phfF1A5ycAYEPx", updated = new Date().toISOString() } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "concept-armed-"));
  dirs.push(dir);
  const rec = path.join(dir, ".claude", "concepts", "report");
  fs.mkdirSync(rec, { recursive: true });
  fs.writeFileSync(path.join(rec, "artifact.json"), JSON.stringify({ open, url, updated_at: updated }));
  return dir;
}

function transcript(dir, tools = []) {
  const file = path.join(dir, "t.jsonl");
  const lines = [
    { type: "user", message: { role: "user", content: [{ type: "text", text: "ship" }] } },
    { type: "assistant", message: { role: "assistant", content: tools.map((name) => ({ type: "tool_use", name, input: {} })) } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

function stop(dir, tools, extra = {}) {
  const session_id = `concept-armed-${Math.random().toString(36).slice(2)}`;
  sessions.push(session_id);
  const input = { session_id, cwd: dir, transcript_path: transcript(dir, tools), ...extra };
  return { session_id, run: () => main(JSON.stringify(input)) };
}

describe("stop.concept.armed", () => {
  test("open page, no check armed → blocks once per session start", () => {
    const dir = project();
    const s = stop(dir, ["Bash"]);
    const out = s.run();
    expect(out.decision).toBe("block");
    expect(out.reason).toMatch(/concept-artifact\.js watch[\s\S]*CronCreate/);
    expect(out.reason).toContain("PSQCR843phfF1A5ycAYEPx");
    expect(s.run()).toBeNull(); // once
    fs.rmSync(sessionFile(MARKER, s.session_id)); // next session start (ss.concept.resume)
    expect(s.run().decision).toBe("block");
  });

  test("in a cloud container it asks for send_later, not for a cron or an agent", () => {
    process.env.CLAUDE_CODE_REMOTE = "true";
    try {
      const { reason } = stop(project(), ["Bash"]).run();
      expect(reason).toContain("send_later");
      expect(reason).not.toMatch(/CronCreate|concept-watcher/);
    } finally { delete process.env.CLAUDE_CODE_REMOTE; }
  });

  test("a turn that armed the check settles it", () => {
    const dir = project();
    for (const tool of ["CronCreate", "ScheduleWakeup", "mcp__hearthbot__send_later"]) {
      expect(stop(dir, [tool]).run()).toBeNull();
    }
  });

  test("silent without an open page, a closed or stale one, or on a loop re-entry", () => {
    expect(stop(project({ open: false }), []).run()).toBeNull();
    expect(stop(project({ updated: "2020-01-01T00:00:00Z" }), []).run()).toBeNull();
    expect(stop(project({ url: "https://example.com/x" }), []).run()).toBeNull();
    expect(stop(project(), [], { stop_hook_active: true }).run()).toBeNull();
  });

  test("openArtifactConcepts lists open records only", () => {
    expect(openArtifactConcepts(project())).toEqual([{ slug: "report", url: "https://claude.ai/artifact/PSQCR843phfF1A5ycAYEPx" }]);
    expect(openArtifactConcepts(path.join(os.tmpdir(), "no-such-dir-xyz"))).toEqual([]);
  });
});
