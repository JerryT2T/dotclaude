/**
 * burn-guard.js — does a burn live? (#1440) Nothing real is registered or launched:
 * the scheduler spawn, the relaunch, the live sessions and the activity file are injected.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ba from "./burn-activity.js";
import bg from "./burn-guard.js";
import bp from "./burn-plan.js";

const NOW = Date.parse("2026-12-20T20:00:00.000Z");
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
let dir;
let project;
let file;
const stalled = () => join(project, bg.STALLED_FILE);

function burn(o = {}) {
  writeFileSync(join(project, "BURN-STATE.json"), JSON.stringify({
    status: "running", sessionId: "S1", heartbeatAt: ago(60), queue: [{ id: "a" }], inFlight: [{ id: "b" }],
    resume: { auto: "continue", autoArmed: true }, target: { pc: "on" }, ...o,
  }));
}
const who = (ids, cwds = []) => ({ ids: new Set(ids), cwds });
/** One look: no session has a process unless named. */
async function look(o = {}) {
  const calls = { launched: [], unregistered: [] };
  const res = await bg.run({
    file, now: NOW, alive: who([]), name: "burn-guard-testpc",
    launch: async (p) => { calls.launched.push(p); return true; },
    unregister: (n) => { calls.unregistered.push(n); return { ok: true }; }, ...o,
  });
  return { ...res, calls };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "burn-guard-"));
  project = join(dir, "repo");
  mkdirSync(project);
  file = join(dir, "burn-activity.json");
  writeFileSync(file, JSON.stringify({ version: 1, id: "x", sessions: { S1: { state: join(project, "BURN-STATE.json"), project, status: "running" } } }));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("burn guard", () => {
  test("a burn that beats is left alone, and the job stays for the next look", async () => {
    burn({ heartbeatAt: ago(2) });
    const r = await look();
    expect(r).toMatchObject({ open: 1, dead: [], removed: false });
    expect(r.calls).toEqual({ launched: [], unregistered: [] });
    expect(existsSync(stalled())).toBe(false);
  });

  test("a dead one: the note names the last heartbeat and the run is started again", async () => {
    burn();
    const r = await look();
    expect(r.calls.launched).toEqual([project]);
    expect(r.removed).toBe(false);
    const text = readFileSync(stalled(), "utf8");
    expect(text).toContain(ago(60));
    expect(text).toContain("Neustart 1 von 2");
  });

  test("an old heartbeat alone is no death: a live session, an unknown process list or a paused run", async () => {
    burn();
    expect((await look({ alive: who(["S1"]) })).dead).toEqual([]);
    expect((await look({ alive: null })).dead).toEqual([]);
    burn({ status: "paused" });
    expect((await look()).dead).toEqual([]);
    expect(existsSync(stalled())).toBe(false);
  });

  test("at most two starts while nothing lands; a heartbeat of the restarted run is no progress, a landed task is", async () => {
    burn();
    const starts = [];
    for (let i = 0; i < 4; i++) starts.push((await look()).calls.launched.length);
    expect(starts).toEqual([1, 1, 0, 0]);
    expect(readFileSync(stalled(), "utf8")).toContain("es wird keiner mehr versucht");
    burn({ heartbeatAt: ago(50), sessionId: "S2" });
    expect((await look()).calls.launched).toHaveLength(0);
    burn({ heartbeatAt: ago(50), done: [{ id: "z" }] });
    expect((await look()).calls.launched).toHaveLength(1);
  });

  test("a session open in the project: reported, no second conductor; one in a worktree below it does not count", async () => {
    burn();
    const r = await look({ alive: who(["S9"], [project.toUpperCase()]) });
    expect(r.calls.launched).toEqual([]);
    expect(readFileSync(stalled(), "utf8")).toContain("ist eine Claude-Session offen");
    expect((await look({ alive: who(["S9"], [join(project, ".claude", "worktrees", "x")]) })).calls.launched).toEqual([project]);
  });

  test("a used-up 5-hour window eats no start: the relaunch waits for its reset", async () => {
    const budgetAt = { sessionPct: 97, sessionResetAt: new Date(NOW + 30 * 60_000).toISOString() };
    burn({ budgetAt });
    expect((await look()).calls.launched).toEqual([]);
    expect(readFileSync(stalled(), "utf8")).toContain("sobald das 5h-Fenster zurück ist");
    expect((await look({ now: NOW + 31 * 60_000 })).calls.launched).toEqual([project]);
    // the last reading was lower, the first start failed: the second waits as well
    burn({ budgetAt: { ...budgetAt, sessionPct: 60 }, done: [{ id: "z" }] });
    expect((await look()).calls.launched).toEqual([project]);
    expect((await look()).calls.launched).toEqual([]);
  });

  test("a record of a running process that cannot be read: nobody is called dead", () => {
    const sessions = join(dir, "sessions");
    mkdirSync(sessions);
    const rec = join(sessions, `${process.pid}.json`);
    writeFileSync(rec, JSON.stringify({ pid: process.pid, sessionId: "S1", hostSessionId: "H1", cwd: project }));
    expect(bg.whoLives(sessions)).toEqual({ ids: new Set(["S1", "H1"]), cwds: [project] });
    writeFileSync(rec, '{"pid":');
    expect(bg.whoLives(sessions)).toBeNull();
    expect(bg.whoLives(join(dir, "nowhere"))).toBeNull();
  });

  test("another burn started a new activity: the dead one is still seen", async () => {
    burn();
    writeFileSync(file, JSON.stringify({ version: 1, id: "old", updatedAt: ago(60), sessions: { S1: { state: join(project, "BURN-STATE.json"), project, status: "running", heartbeatAt: ago(60) } } }));
    const other = join(dir, "other");
    mkdirSync(other);
    ba.join({ session: "S2", state: join(other, "BURN-STATE.json"), project: other, now: NOW, file, alive: new Set(["S2"]), watcher: () => false });
    expect(JSON.parse(readFileSync(file, "utf8")).id).not.toBe("old");
    expect((await look()).calls.launched).toEqual([project]);
  });

  test("a burn that starts while the job removes itself gets it back", async () => {
    burn({ status: "finished" });
    let armed = 0;
    const r = await look({ unregister: () => { burn({ heartbeatAt: ago(0) }); return { ok: true }; }, rearm: () => { armed += 1; return { armed: true }; } });
    expect([armed, r.removed]).toEqual([1, false]);
  });

  test("resume switched off or the PC going off: reported, never started", async () => {
    for (const o of [{ resume: { auto: "off" } }, { target: { pc: "off" } }]) {
      burn(o);
      const r = await look();
      expect(r.dead).toEqual([project]);
      expect(r.calls.launched).toEqual([]);
      expect(existsSync(stalled())).toBe(true);
    }
  });

  test("no open burn left: the job removes itself; a dry run touches nothing", async () => {
    burn({ status: "finished" });
    expect((await look({ dryRun: true })).calls.unregistered).toEqual([]);
    expect(await look()).toMatchObject({ open: 0, removed: true, calls: { unregistered: ["burn-guard-testpc"] } });
    burn();
    const dry = await look({ dryRun: true });
    expect(dry).toMatchObject({ dead: [project], launched: [] });
    expect(existsSync(stalled())).toBe(false);
  });
});

describe("arming", () => {
  const io = (platform, registered = false) => {
    const calls = [];
    return { calls, platform, run: (cmd, args, o) => { calls.push({ cmd, args, o }); return args[0] === "/Query" ? { status: registered ? 0 : 1, stdout: "", stderr: "" } : { status: 0, stdout: "", stderr: "" }; } };
  };
  const arm = (i) => bg.arm({ now: NOW, io: i, command: ["node", "j.js"], name: "burn-guard-testpc" });

  test("Windows: one repeating task; a second burn finds it there", () => {
    const first = io("win32");
    expect(arm(first)).toMatchObject({ armed: true, everyMin: 15 });
    const ps = first.calls.find((c) => c.cmd === "powershell.exe").args.at(-1);
    expect(ps).toContain("-RepetitionInterval (New-TimeSpan -Minutes 15)");
    const second = io("win32", true);
    expect(arm(second)).toMatchObject({ armed: true, reused: true });
    expect(second.calls.some((c) => c.cmd === "powershell.exe")).toBe(false);
  });

  test("elsewhere a cron line; an unsupported platform says so", () => {
    const l = io("linux");
    expect(arm(l).armed).toBe(true);
    expect(l.calls.at(-1).o.input).toMatch(/^\*\/15 \* \* \* \* .*# devops:burn-guard-testpc$/m);
    expect(arm(io("aix"))).toMatchObject({ armed: false, error: expect.stringMatching(/unsupported/) });
  });

  test("armed, the length of the run is no alarm any more; without it the old note stays", () => {
    const guard = { armed: true, everyMin: 15 };
    expect(bp.watchdogFor({ pc: "on", horizonAt: null }, NOW, guard)).toEqual({ action: "guard", hours: null, shutdownCapMin: null, everyMin: 15 });
    expect(bp.watchdogFor({ pc: "on", horizonAt: null }, NOW, { armed: false })).toMatchObject({ action: "notify", hours: 12 });
    expect(bp.watchdogFor({ pc: "off", horizonAt: new Date(NOW + 3600_000).toISOString() }, NOW, guard).action).toBe("shutdown");
  });

  test("a test or a dry run never reaches the machine's scheduler", () => {
    for (const k of ["VITEST", "DEVOPS_BURN_NOW", "DEVOPS_BURN_ACTIVITY", "DEVOPS_BURN_USAGE_FILE"]) expect(bg.isDryEnv({ [k]: "1" }), k).toBe(true);
    expect(bg.isDryEnv({})).toBe(false);
  });
});
