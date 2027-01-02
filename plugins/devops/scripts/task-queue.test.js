import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { run, isOpen, read, sessionId, SOURCES } = require("./task-queue.js");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
let dir, file;
const T0 = 1_800_000_000_000;
const q = (args, now = T0) => run(args, { file, now });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "queue-")); file = path.join(dir, "d", "r.json"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("task-queue", () => {
  test("Windows: a lock being deleted answers EPERM, the next try has it", () => {
    const nodeFs = require("node:fs");
    const real = nodeFs.writeFileSync;
    let left = 2;
    const spy = vi.spyOn(nodeFs, "writeFileSync").mockImplementation((f, ...a) => {
      if (String(f).endsWith(".lock") && left-- > 0) throw Object.assign(new Error("EPERM: operation not permitted, open"), { code: "EPERM" });
      return real(f, ...a);
    });
    try { expect(q(["init", "--max", "3", "--hours", "2", "a"]).ok).toBe(true); } finally { spy.mockRestore(); }
    expect(read(file).tasks).toHaveLength(1);
  });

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
    q(["init", "--max", "5", "--hours", "8", "a", "b"]);
    q(["next"]);
    expect(q(["next"], T0 + 3600000 * 1.3)).toMatchObject({ resumed: true, task: { id: 1 } });
    expect(q(["next"], T0 + 3600000 * 2.6)).toMatchObject({ resumed: false, task: { id: 2 } });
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

  test("the week is stated at the start, per round and at the end; an upper limit stops after the running task and names the rest (#1491)", () => {
    const m = meter(54);
    expect(go(m, ["init", "--max", "50", "--hours", "8", "--until-week", "60", "--hard", "a", "b", "c"]).usage)
      .toBe("week 54% (start 54%, +0 points, all sessions of the account), upper limit 60%: stops there after the running task, own tasks included");
    m.pct = 57;
    expect(go(m, ["next"]).usage).toContain("week 57% (start 54%, +3 points");
    go(m, ["done", "1", "--result", "ok"]);
    m.pct = 60;
    const end = go(m, ["next"]);
    expect(end.stop).toBe("the week is at 60%, the limit was 60%");
    expect(end.leftOver).toEqual(["b", "c"]);
    expect(end.usage).toContain("+6 points");
    expect(m.ages.at(-1)).toBeLessThanOrEqual(60000);
  });

  test("at a plain target the person's own tasks are finished, a round's are not (#1491)", () => {
    const m = meter(54);
    expect(go(m, ["init", "--max", "50", "--hours", "8", "--refill", "--until-week", "60", "a"]).usage)
      .toContain("target 60%: nothing is added from there on, the own tasks are still finished");
    go(m, ["next"]);
    go(m, ["done", "1", "--result", "ok"]);
    expect(go(m, ["next"]).refill).toBeTruthy();
    go(m, ["add", "found one", "found two"]);
    go(m, ["add", "asked for later"]);
    m.pct = 61;
    expect(go(m, ["next"]).task.text).toBe("asked for later");
    go(m, ["done", "4", "--result", "ok"]);
    const end = go(m, ["next"]);
    expect(end.stop).toBe("the week is at 61%, the target was 60%");
    expect(end.leftOver).toEqual(["found one", "found two"]);
    expect(q(["init", "--max", "3", "--hours", "2", "--hard", "a"]).ok).toBe(false);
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
    expect(require("../hooks/lib/cloud-wake.js").wakeIdOf(w.prompt, "machine")).toBe(Object.values(read(file).wakes)[0].id);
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

describe("task-queue with several sessions on one repo", () => {
  const MIN = 60000;
  const as = (session, args, now = T0, o = {}) => run(args, { file, now, session, ...o });
  const init = (...tasks) => as("A", ["init", "--max", "9", "--hours", "8", ...tasks]);

  test("another live session gets the next open task, never the running one", () => {
    init("a", "b");
    expect(as("A", ["next"]).task.id).toBe(1);
    expect(as("B", ["next"], T0 + MIN)).toMatchObject({ resumed: false, task: { id: 2 } });
    expect(read(file).tasks[0]).toMatchObject({ session: "A", started: T0, tries: 1, state: "running" });
  });

  test("only foreign running tasks left: wait, not the end, and nothing is given up", () => {
    init("a");
    as("A", ["next"]);
    for (let i = 1; i < 5; i++) {
      const r = as("B", ["next"], T0 + i * MIN);
      expect(r.wait).toMatch(/another session/);
      expect(r.stop).toBeUndefined();
      expect(r.task).toBeUndefined();
    }
    expect(read(file).tasks[0]).toMatchObject({ state: "running", tries: 1 });
    expect(as("A", ["next"], T0 + 6 * MIN)).toMatchObject({ task: { id: 1 }, running: expect.any(String) });
  });

  test("a silent session loses its task after two hours, a sign of life keeps it", () => {
    init("a");
    as("A", ["next"]);
    as("A", ["status"], T0 + 100 * MIN);
    expect(as("B", ["next"], T0 + 150 * MIN).wait).toBeDefined();
    expect(as("B", ["next"], T0 + 221 * MIN)).toMatchObject({ resumed: true, task: { id: 1, session: "B" } });
  });

  test("a fail is not a break: each needs two of its own", () => {
    init("a");
    as("A", ["next"]);
    as("A", ["fail", "1", "--result", "no"]);
    as("A", ["next"]);
    expect(as("A", ["next", "--again"])).toMatchObject({ resumed: true, task: { id: 1 } });
  });

  test("the number of tasks holds while two sessions work", () => {
    as("A", ["init", "--max", "1", "--hours", "8", "a", "b"]);
    as("A", ["next"]);
    const r = as("B", ["next"]);
    expect(r.task).toBeUndefined();
    expect(r.wait).toBeDefined();
  });

  test("another session neither ends the run nor fails the task of a live one", () => {
    init("a", "b");
    as("A", ["next"]);
    expect(as("B", ["end"]).ok).toBe(false);
    expect(as("B", ["fail", "1", "--result", "x"]).ok).toBe(false);
    expect(read(file).ended).toBeUndefined();
    expect(as("B", ["end", "--force"]).ok).toBe(true);
  });

  test("the starter ends its run; a silent one can be ended by anybody", () => {
    init("a");
    expect(as("B", ["end"], T0 + 3 * 60 * MIN).ok).toBe(true);
    init("b");
    as("B", ["next"]);
    expect(as("A", ["end"]).ok).toBe(true);
  });

  test("a finished task is not opened again", () => {
    init("a");
    as("A", ["next"]);
    as("A", ["done", "1", "--result", "ok"]);
    expect(as("B", ["fail", "1", "--result", "x"]).ok).toBe(false);
    expect(read(file).tasks[0].state).toBe("done");
  });

  test("a late `done` for an old list does not hit the new one", () => {
    as("A", ["init", "--max", "9", "--hours", "1", "a"]);
    as("A", ["next"]);
    as("B", ["init", "--max", "9", "--hours", "1", "z"], T0 + 61 * MIN);
    expect(as("A", ["done", "1", "--result", "ok"], T0 + 62 * MIN).ok).toBe(false);
    expect(read(file).tasks[0].state).toBe("open");
  });

  test("a refill belongs to the session that was asked", () => {
    as("A", ["init", "--max", "9", "--hours", "8", "--refill"]);
    expect(as("A", ["next"]).refill.source).toBe("intent");
    expect(as("B", ["next"]).wait).toBeDefined();
    as("B", ["add", "--none"]);
    expect(as("A", ["next"]).refill).toMatchObject({ round: 1, source: "intent" });
    expect(as("B", ["next"], T0 + 121 * MIN).refill).toMatchObject({ round: 1, source: "intent" });
  });

  test("each session has its own wake-up, and a refusal of one is not the other's", () => {
    init("a", "b");
    expect(as("A", ["wake"]).arm).toBe(true);
    expect(as("B", ["wake"]).arm).toBe(true);
    as("B", ["wake", "--refused"]);
    expect(as("A", ["status"]).wake).toMatch(/^armed/);
    expect(as("B", ["status"]).wake).toMatch(/until the person writes/);
  });

  test("a list from before sessions were recorded keeps working", () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ version: 1, started: T0, deadline: T0 + 3600000, max: 5, wake: { id: "abc123", due: T0 + MIN },
      tasks: [{ id: 1, text: "a", state: "running", tries: 2 }, { id: 2, text: "b", state: "open", tries: 0 }] }));
    expect(as("A", ["status"]).wake).toMatch(/^armed/);
    expect(as("A", ["next"])).toMatchObject({ resumed: false, task: { id: 2 } }); // task 1 had broken off once already
    expect(read(file).tasks[0].state).toBe("given-up");
  });

  test("the session is the platform's, else Claude Code's, else the container", () => {
    expect(sessionId({ CLAUDE_CODE_REMOTE_SESSION_ID: "r", CLAUDE_CODE_SESSION_ID: "s" })).toBe("r");
    expect(sessionId({ CLAUDE_CODE_SESSION_ID: "s" })).toBe("s");
    expect(sessionId({})).toBe(os.hostname());
  });
});

describe("task-queue: its own task is still running", () => {
  const MIN = 60000;
  const as = (args, min = 0) => run(args, { file, now: T0 + min * MIN, session: "A" });
  const start = () => { as(["init", "--max", "9", "--hours", "8", "a", "b"]); as(["next"]); };

  test("a background agent at work over many wake-ups is never a new try", () => {
    start();
    for (let min = 30; min <= 180; min += 30) {
      // the order the wake-up asks for
      expect(as(["status"], min).ok).toBe(true);
      const { prompt } = as(["wake"], min);
      expect(prompt).toMatch(/`running`.*`next --again`/);
      const r = as(["next"], min);
      expect(r.running).toBe(`task 1 still running since ${new Date(T0).toISOString()}: check your agent; \`done 1\` or \`fail 1\` it, or \`next --again\` to restart it`);
      expect(r.resumed).toBeUndefined();
    }
    expect(read(file).tasks[0]).toMatchObject({ state: "running", tries: 1 });
    expect(read(file).tasks[1].state).toBe("open");
  });

  test("75 minutes without a sign of life is a break, also when `status` speaks first", () => {
    start();
    expect(as(["next"], 74).running).toBeDefined();
    as(["status"], 150);
    expect(as(["next"], 150)).toMatchObject({ resumed: true, task: { id: 1, tries: 2 } });
    expect(as(["next"], 151).running).toBeDefined(); // the new try is at work
  });

  test("`next --again` restarts it, and the second break gives it up", () => {
    start();
    expect(as(["next", "--again"], 1)).toMatchObject({ resumed: true, task: { id: 1 } });
    expect(as(["next", "--again"], 2)).toMatchObject({ resumed: false, task: { id: 2 } });
    expect(read(file).tasks[0]).toMatchObject({ state: "given-up", result: "broke off twice" });
  });

  test("burn.md tells what to do with `running`", () => {
    const md = fs.readFileSync(path.join(__dirname, "..", "skills", "do-run", "modes", "burn.md"), "utf8");
    const cloud = md.slice(md.indexOf("## Cloud"), md.indexOf("## Step 0.3"));
    expect(cloud).toContain("`running`");
    expect(cloud).toContain("`Q next --again`");
  });
});

describe("task-queue: a list file nobody can work with", () => {
  test.each(["{}", "[]", '{"tasks":5}', '{"tasks":[null]}', "{"])("%s reads as no list, and init starts over", (text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    for (const cmd of ["status", "next"]) expect(q([cmd])).toMatchObject({ ok: false, error: expect.stringMatching(/start with `init`/) });
    expect(q(["init", "--max", "1", "--hours", "1", "a"])).toMatchObject({ ok: true, of: 1 });
  });
});

describe("task-queue lock", () => {
  const quick = { lock: { staleMs: 100, waitMs: 1000 } };

  test("a lock left behind is taken over", () => {
    q(["init", "--max", "5", "--hours", "2", "a"]);
    fs.writeFileSync(`${file}.lock`, "dead");
    expect(run(["next"], { file, now: T0, ...quick }).task.id).toBe(1);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  test("the wait is bounded", () => {
    q(["init", "--max", "5", "--hours", "2", "a"]);
    fs.writeFileSync(`${file}.lock`, "held");
    expect(run(["next"], { file, now: T0, lock: { staleMs: 60000, waitMs: 100 } })).toMatchObject({ ok: false, error: expect.stringMatching(/busy/) });
  });

  /** Real processes that start on the same signal and call `run` in a loop. */
  const race = async (sessions, body) => {
    const go = path.join(dir, "go");
    const script = `const fs = require("fs"); const { run } = require(${JSON.stringify(require.resolve("./task-queue.js"))});
      const [file, go, session] = process.argv.slice(1); const call = (a) => run(a, { file, now: ${T0}, session }); const out = [];
      fs.writeFileSync(go + "." + session, "");
      while (!fs.existsSync(go)) {}
      ${body}
      process.stdout.write(JSON.stringify(out));`;
    const kids = sessions.map((s) => new Promise((resolve, reject) => {
      const c = spawn(process.execPath, ["-e", script, file, go, s]);
      let out = "", err = "";
      c.stdout.on("data", (d) => { out += d; });
      c.stderr.on("data", (d) => { err += d; });
      c.on("close", (code) => code ? reject(new Error(err)) : resolve(JSON.parse(out)));
    }));
    while (!sessions.every((s) => fs.existsSync(`${go}.${s}`))) await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(go, "");
    return Promise.all(kids);
  };

  test("two processes calling `next` at once never get the same task", async () => {
    q(["init", "--max", "50", "--hours", "2", ...Array.from({ length: 40 }, (_, i) => `t${i}`)]);
    const got = await race(["A", "B"], `for (;;) { const r = call(["next"]); if (!r.task) break; out.push(r.task.id); call(["done", String(r.task.id), "--result", "ok"]); }`);
    const all = got.flat();
    expect(all.length).toBe(new Set(all).size);
    expect(all.length).toBe(40);
    expect(read(file).tasks.every((t) => t.state === "done")).toBe(true);
  }, 60000);

  test("two processes adding at once lose nothing", async () => {
    q(["init", "--max", "50", "--hours", "2", "a"]);
    await race(["A", "B"], `for (let i = 0; i < 30; i++) out.push(call(["add", session + i]).ok);`);
    const ids = read(file).tasks.map((t) => t.id);
    expect(ids.length).toBe(61);
    expect(new Set(ids).size).toBe(61);
  }, 60000);
});
