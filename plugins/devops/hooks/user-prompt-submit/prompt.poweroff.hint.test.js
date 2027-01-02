import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const HOOK = require.resolve("./prompt.poweroff.hint.js");
const HOUR = 3_600_000;
let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), "poweroff-hint-")); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const timer = (sessionId, fireAt) => fs.writeFileSync(path.join(tmp, "owner.json"), JSON.stringify({ sessionId, fireAt }));
const watchdog = (n, over = {}) => fs.writeFileSync(path.join(tmp, `claude-autonomous-watchdog-ClaudeAutonomousWatchdog-${n}.json`), JSON.stringify({
  taskName: `ClaudeAutonomousWatchdog-${n}`, flagPath: path.join(tmp, "AUTONOMOUS-DONE.flag"), fireAt: new Date(Date.now() + 8 * HOUR).toISOString(), action: "shutdown", sessionId: "s1", ...over,
}));
const say = (prompt, session_id = "s1") => spawnSync(process.execPath, [HOOK], {
  input: JSON.stringify({ session_id, prompt, cwd: tmp, hook_event_name: "UserPromptSubmit" }), encoding: "utf8",
  env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, AUTONOMOUS_SHUTDOWN_MARKER: path.join(tmp, "owner.json") },
}).stdout;

describe("prompt.poweroff.hint", () => {
  test("the person comes back: both armed power-offs with their cancel commands, once per arming", () => {
    timer("s1", Date.now() + 3 * HOUR);
    watchdog(111);
    const out = say("bin wieder da, wie weit bist du?");
    expect(out).toContain("[power-off]");
    expect(out).toMatch(/autonomous-shutdown-timer\.js.{1,4} cancel/);
    expect(out).toMatch(/autonomous-watchdog\.js.{1,4} unregister ClaudeAutonomousWatchdog-111/);
    expect(say("und jetzt?")).toBe("");
    watchdog(222); // armed again
    const again = say("weiter");
    expect(again).toContain("ClaudeAutonomousWatchdog-222");
    expect(again).not.toContain("ClaudeAutonomousWatchdog-111");
  });

  test("crons, notifications and notes of other sessions are not the person, and use up nothing", () => {
    timer("s1", Date.now() + 3 * HOUR);
    for (const p of [
      "AUTONOMOUS_RESUME: token-window reset reached.",
      "BURN_RESUME: token-window reset reached",
      "<task-notification><task-id>x</task-id></task-notification>",
      '<wake reason="mention">\n<project id="chan_1" type="project">\n<message trigger="true" from="agent" trust="member" id="cmsg_1">hi</message>\n</project>\n</wake>',
    ]) expect(say(p)).toBe("");
    expect(say("hallo")).toContain("[power-off]");
  });

  test("another session's power-off, a past one, a report-only watchdog and none at all stay silent", () => {
    expect(say("hallo")).toBe("");
    timer("s2", Date.now() + 3 * HOUR);
    watchdog(1, { sessionId: "s2" });
    watchdog(2, { action: "notify" });
    watchdog(3, { fireAt: new Date(Date.now() - HOUR).toISOString() });
    expect(say("hallo")).toBe("");
    timer("s1", Date.now() - 1000);
    expect(say("hallo")).toBe("");
  });

  test("a watchdog past its time that waits for the run is still named, until its script or its grace is gone (#1487)", () => {
    const scriptPath = path.join(tmp, "claude-autonomous-watchdog-4.ps1");
    fs.writeFileSync(scriptPath, "");
    const due = Date.now() - Math.min(HOUR, os.uptime() * 500); // after the boot
    watchdog(4, { fireAt: new Date(due).toISOString(), scriptPath });
    expect(say("lass den PC an")).toMatch(/waits while the run still works.*unregister ClaudeAutonomousWatchdog-4/s);
    fs.unlinkSync(scriptPath);
    expect(say("lass den PC an", "s1")).toBe("");
    watchdog(5, { fireAt: new Date(Date.now() - 9 * HOUR).toISOString(), scriptPath: path.join(tmp, "x.ps1") });
    fs.writeFileSync(path.join(tmp, "x.ps1"), "");
    expect(say("hallo")).toBe("");
  });
});
