import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { run, isOpen, read, SOURCES } = require("./task-queue.js");
let dir, file;
const T0 = 1_800_000_000_000;
const q = (args, now = T0) => run(args, { file, now });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "queue-")); file = path.join(dir, "d", "r.json"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("task-queue", () => {
  test("no run without an end", () => {
    expect(q(["init", "a"]).ok).toBe(false);
    expect(q(["init", "--max", "3", "a"]).ok).toBe(false);
    expect(q(["init", "--max", "500", "--hours", "2", "a"]).ok).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  test("tasks in order, then the reason it stops", () => {
    q(["init", "--max", "5", "--hours", "2", "a", "b"]);
    expect(q(["next"]).task).toMatchObject({ id: 1, text: "a" });
    q(["done", "1", "--result", "ok", "--commit", "abc"]);
    expect(q(["next"]).task.id).toBe(2);
    q(["done", "2", "--result", "ok"]);
    expect(q(["next"])).toMatchObject({ stop: "every task is through", done: 2 });
  });

  test("the number of tasks and the time are hard limits, also for added tasks", () => {
    q(["init", "--max", "1", "--hours", "1", "a", "b"]);
    q(["add", "c"]);
    expect(q(["next"], T0 + 3600000).stop).toBe("time is up");
    q(["next"]); q(["done", "1", "--result", "ok"]);
    expect(q(["next"]).stop).toMatch(/limit of 1/);
  });

  test("a container that died mid-task gives the task back once, then it is given up", () => {
    q(["init", "--max", "5", "--hours", "2", "a", "b"]);
    q(["next"]);
    expect(q(["next"])).toMatchObject({ resumed: true, task: { id: 1 } });
    expect(q(["next"])).toMatchObject({ resumed: false, task: { id: 2 } });
    expect(read(file).tasks[0].state).toBe("given-up");
  });

  test("an open list is not overwritten, a closed one is", () => {
    q(["init", "--max", "5", "--hours", "2", "a"]);
    expect(q(["init", "--max", "5", "--hours", "2", "z"]).ok).toBe(false);
    q(["end"]);
    expect(isOpen(read(file), T0)).toBe(false);
    expect(q(["init", "--max", "5", "--hours", "2", "z"]).ok).toBe(true);
  });
});

describe("task-queue in the cloud: the limits are the job", () => {
  const HOUR = 3600000;
  const RESET = new Date(T0 + 40 * HOUR).toISOString();
  /** A reader whose percent a test moves; `null` is a failed reading. */
  const meter = (pct, resetAt = RESET) => {
    const m = { pct, ages: [], read: (maxAge) => {
      m.ages.push(maxAge);
      if (m.pct === null) return { summary: { weekPct: null, reason: "no event" }, data: null };
      return { summary: { weekPct: m.pct, weekResetAt: resetAt, at: new Date(m.now || T0).toISOString() },
        data: { timestamp: new Date(m.now || T0).toISOString(), session: null, weekly: { pct: m.pct, resetInMinutes: (Date.parse(resetAt) - (m.now || T0)) / 60000 }, source: "cli" } };
    } };
    return m;
  };
  const go = (m, args, now = T0, o = {}) => { m.now = now; return run(args, { file, now, usage: m.read, ...o }); };

  test("the week is stated at the start, per round and at the end, and ends the run at the target", () => {
    const m = meter(54);
    expect(go(m, ["init", "--max", "50", "--hours", "8", "--until-week", "60", "a", "b"]).usage).toBe("week 54% (start 54%, +0 points, all sessions of the account), stops at 60%");
    m.pct = 57;
    expect(go(m, ["next"]).usage).toContain("week 57% (start 54%, +3 points");
    go(m, ["done", "1", "--result", "ok"]);
    m.pct = 60;
    const end = go(m, ["next"]);
    expect(end.stop).toBe("the week is at 60%, the target was 60%");
    expect(end.usage).toContain("+6 points");
    expect(m.ages.at(-1)).toBeLessThanOrEqual(60000);
  });

  test("an unknown week never stops the run and never reads as a number", () => {
    const m = meter(null);
    const start = go(m, ["init", "--max", "5", "--hours", "8", "--until-week", "60", "a"]);
    expect(start.usage).toBe("week unknown (no event)");
    expect(go(m, ["next"]).task.id).toBe(1);
    m.pct = 58;
    expect(go(m, ["status"]).usage).toContain("week 58% (start 58%");
    m.pct = null;
    expect(go(m, ["status"]).usage).toMatch(/week 58%.*last reading from .*: no event/);
  });

  test("the weekly reset ends a run with a target, not one without", () => {
    const m = meter(54, new Date(T0 + HOUR).toISOString());
    go(m, ["init", "--max", "5", "--hours", "8", "--until-week", "90", "a"]);
    m.pct = 1;
    expect(go(m, ["next"], T0 + 2 * HOUR).stop).toMatch(/week has reset/);
    go(m, ["end"]);
    go(m, ["init", "--max", "5", "--hours", "8", "a"]);
    expect(go(m, ["next"], T0 + 3 * HOUR).task.id).toBe(1);
  });

  test("auto leaves what the person needs; a week already past that gets the given tasks only", () => {
    const m = meter(20);
    go(m, ["init", "--max", "5", "--hours", "8", "--refill", "--until-week", "auto", "a"]);
    const target = read(file).untilWeek;
    expect(target).toBeGreaterThan(20);
    expect(target).toBeLessThanOrEqual(95);
    go(m, ["end"]);
    m.pct = 97;
    expect(go(m, ["init", "--max", "5", "--hours", "8", "--refill", "--until-week", "auto", "a"]).note).toMatch(/belongs to the person/);
    expect(go(m, ["next"]).task.id).toBe(1);
    go(m, ["done", "1", "--result", "ok"]);
    expect(go(m, ["next"]).stop).toBe("every task is through");
  });

  test("auto waits for the first reading", () => {
    const m = meter(null);
    go(m, ["init", "--max", "5", "--hours", "8", "--refill", "--until-week", "auto", "a"]);
    expect(read(file).untilWeek).toBe("auto");
    m.pct = 20;
    go(m, ["next"]);
    expect(read(file).untilWeek).toBeGreaterThan(20);
  });

  test("a bad target is refused", () => {
    for (const v of ["0", "101", "x"]) expect(q(["init", "--max", "3", "--hours", "2", "--until-week", v, "a"]).ok).toBe(false);
  });

  test("the sources are the generators of a burn", () => {
    expect([...SOURCES].sort()).toEqual([...require("./burn-plan.js").REFILL_GENERATORS].sort());
  });

  test("an empty list asks for the next round; the hard limits hold for found tasks", () => {
    q(["init", "--max", "3", "--hours", "2", "--refill", "a"]);
    q(["next"]); q(["done", "1", "--result", "ok"]);
    expect(q(["next"]).refill).toEqual({ round: 1, source: "intent", lastCall: false });
    expect(q(["next"]).refill.round).toBe(1); // asked twice is one round
    q(["add", "--none"]);
    expect(q(["next"]).refill).toMatchObject({ round: 2, source: "backlog" });
    q(["add", "b", "c", "d"]);
    for (const id of ["2", "3"]) { q(["next"]); q(["done", id, "--result", "ok"]); }
    expect(q(["next"]).stop).toMatch(/limit of 3/);
    expect(isOpen(read(file), T0)).toBe(false);
  });

  test("the end time ends a run that would refill", () => {
    q(["init", "--max", "3", "--hours", "2", "--refill"]);
    expect(q(["next"]).refill.source).toBe("intent");
    expect(q(["next"], T0 + 2 * HOUR).stop).toBe("time is up");
  });

  test("every source empty, then one last call, then the end; a find opens them again", () => {
    q(["init", "--max", "9", "--hours", "2", "--refill"]);
    const empty = () => SOURCES.map(() => { const { source } = q(["next"]).refill; q(["add", "--none"]); return source; });
    expect(empty()).toEqual(SOURCES);
    expect(q(["next"]).refill).toMatchObject({ source: "intent", lastCall: true });
    q(["add", "x"]); q(["next"]); q(["done", "1", "--result", "ok"]);
    expect(empty()).toEqual(SOURCES);
    q(["next"]); q(["add", "--none"]);
    expect(q(["next"]).stop).toMatch(/nothing left/);
  });

  test("one wake-up at a time, with a wakeId the hooks count once", () => {
    q(["init", "--max", "9", "--hours", "2", "a"]);
    const w = q(["wake"]);
    expect(w).toMatchObject({ arm: true, tool: "mcp__claude-code-remote__send_later", inMinutes: 30 });
    expect(require("../hooks/lib/cloud-wake.js").wakeIdOf(w.prompt, "machine")).toBe(read(file).wake.id);
    expect(require("../hooks/lib/batch-state.js").isMachinePrompt(w.prompt)).toBe(true);
    expect(q(["wake"]).arm).toBe(false);
    expect(q(["wake"], T0 + HOUR / 2).arm).toBe(true);
    expect(q(["wake"], T0 + 3 * HOUR)).toMatchObject({ arm: false, why: "the run is over: time is up" });
  });

  test("a refused wake-up is said, also when an earlier call of the session was refused", () => {
    q(["init", "--max", "9", "--hours", "2", "a"]);
    q(["wake"]);
    expect(q(["wake", "--refused"]).why).toMatch(/until the person writes/);
    expect(q(["status"]).wake).toMatch(/until the person writes/);
    expect(q(["wake"]).arm).toBe(false);
    q(["end"]);
    expect(run(["init", "--max", "9", "--hours", "2", "a"], { file, now: T0, refused: true }).wake).toMatch(/until the person writes/);
  });
});
