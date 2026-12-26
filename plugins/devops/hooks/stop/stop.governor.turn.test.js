import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const stop = require("./stop.governor.turn.js");
const prompt = require("../user-prompt-submit/prompt.governor.resume.js");
const T = require("../../scripts/governor/turn.js");
const { paths } = require("../../scripts/governor/config.js");
const adapters = require("../../scripts/governor/adapters");

// #1386: the hooks record whether the turn runs.
describe("governor turn flag", () => {
  let home;
  beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "govturn-")); process.env.DOTCLAUDE_GOVERNOR_HOME = home; });
  // The hooks are a no-op without an OS adapter (Windows only); the turn record itself is the same everywhere.
  beforeEach(() => { vi.spyOn(adapters, "hasAdapter").mockReturnValue(true); });
  afterEach(() => { vi.restoreAllMocks(); });

  test("without an adapter the hooks write nothing", () => {
    adapters.hasAdapter.mockReturnValue(false);
    prompt.main({ session_id: "s1", cwd: home, prompt: "go" });
    stop.main({ session_id: "s1" });
    expect(T.readTurn(paths(home), "s1")).toBeNull();
  });

  test("prompt marks running, stop marks idle with a timestamp, subagent stops are ignored", () => {
    const p = paths(home);
    prompt.main({ session_id: "s1", cwd: home, prompt: "go" });
    expect(T.readTurn(p, "s1")).toMatchObject({ turnRunning: true });
    stop.main({ session_id: "s1" });
    const t = T.readTurn(p, "s1");
    expect(t.turnRunning).toBe(false);
    expect(t.at).toBeGreaterThan(0);
    prompt.main({ session_id: "s1", cwd: home, prompt: "again" });
    stop.main({ session_id: "s1", agent_id: "sub" });
    expect(T.readTurn(p, "s1").turnRunning).toBe(true);
  });

  test("stop counts the background work still running", () => {
    const p = paths(home);
    const task = (id, status) => ({ id, type: "shell", status, command: "node pool.js", description: "Run tests" });
    stop.main({ session_id: "s1", background_tasks: [task("b1abc234", "running"), task("b2abc234", "completed")] });
    expect(T.readTurn(p, "s1")).toMatchObject({ turnRunning: false, pending: 1 });
    stop.main({ session_id: "s1", background_tasks: [] });
    expect(T.readTurn(p, "s1").pending).toBeUndefined();
  });
});
