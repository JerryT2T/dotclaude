/**
 * burn-resume.js + the OS one-shot arming: nothing real is registered or
 * launched — scheduler spawn, claude spawn and the activity file are injected.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import ba from "./burn-activity.js";
import br from "./burn-resume.js";

const T0 = Date.parse("2026-12-20T20:00:00.000Z");
const MIN = 60_000;
let dir;
let file;
const opts = (min, extra = {}) => ({ now: T0 + min * MIN, file, alive: null, watcher: () => false, ...extra });
const record = () => JSON.parse(readFileSync(file, "utf8"));

/** Fake scheduler spawn: a registered set emulating Task Scheduler. */
function sched(platform = "win32") {
  const jobs = new Set();
  const calls = [];
  const run = (cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "powershell.exe") { jobs.add(/-TaskName '([^']+)'/.exec(args[3])[1]); return { status: 0, stdout: "", stderr: "" }; }
    if (args[0] === "/Query") return { status: jobs.has(args[2].replace("\\devops\\", "")) ? 0 : 1, stdout: "", stderr: "" };
    if (args[0] === "/Delete") { jobs.delete(args[1].replace("\\devops\\", "")); return { status: 0, stdout: "", stderr: "" }; }
    return { status: 1, stdout: "", stderr: "" };
  };
  return { io: { platform, run }, jobs, calls };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "burn-resume-"));
  file = join(dir, "burn-activity.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("arm-resume-os", () => {
  const at = new Date(T0 + 90 * MIN).toISOString();
  const arm = (session, s, min = 0) => ba.armResumeOs({ session, at, name: "burn-resume-testpc", command: ["node", "j.js"], io: s.io, ...opts(min) });

  test("registers the one-shot job, then records it", () => {
    const s = sched();
    const r = arm("A", s);
    expect(r).toMatchObject({ ok: true, armed: true, owner: true, name: "burn-resume-testpc" });
    expect(s.jobs.has("burn-resume-testpc")).toBe(true);
    const ps = s.calls.find((c) => c.cmd === "powershell.exe").args[3];
    expect(ps).toContain("-Once -At");
    expect(record().resumeTrigger.owner).toBe("A");
    expect(ba.resumeArmed({ ...opts(1), registered: (n) => s.jobs.has(n) })).toBe(true);
  });

  test("a second session reuses the owner and registers nothing", () => {
    const s = sched();
    arm("A", s);
    const before = s.calls.filter((c) => c.cmd === "powershell.exe").length;
    const r = arm("B", s, 5);
    expect(r).toMatchObject({ ok: true, owner: false, ownerSession: "A", reused: true });
    expect(s.calls.filter((c) => c.cmd === "powershell.exe").length).toBe(before);
  });

  test("an unsupported platform records nothing", () => {
    const s = sched("aix");
    const r = arm("A", s);
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/unsupported/);
    expect(() => record()).toThrow();
  });

  test("a reset more than 6 h away is refused before anything is registered", () => {
    const s = sched();
    const r = ba.armResumeOs({ session: "A", at: new Date(T0 + 7 * 60 * MIN).toISOString(), name: "burn-resume-testpc", command: ["n"], io: s.io, ...opts(0) });
    expect(r.ok).toBe(false);
    expect(s.jobs.size).toBe(0);
  });
});

describe("burn-resume script", () => {
  const NAME = "burn-resume-testpc";
  const okSpawn = (calls = []) => (cmd, args, o) => {
    calls.push({ cmd, args, o });
    const c = new EventEmitter();
    c.unref = () => {};
    setImmediate(() => c.emit("spawn"));
    return c;
  };
  const errSpawn = () => () => {
    const c = new EventEmitter();
    c.unref = () => {};
    setImmediate(() => c.emit("error", new Error("spawn ENOENT")));
    return c;
  };
  const resolve = () => ({ file: "C:\\bin\\claude.exe", shell: false });
  const base = (extra = {}) => ({ file, name: NAME, alive: null, resolve, env: {}, unregister: () => {}, ...extra });
  const armAt = (s, minutes = 60) => ba.armResumeOs({ session: "A", at: new Date(T0 + minutes * MIN).toISOString(), name: NAME, command: ["n"], io: s.io, ...opts(0) });
  const stallTwo = () => {
    const stateFile = join(dir, "BURN-STATE.json");
    writeFileSync(stateFile, "{}");
    ba.join({ session: "A", project: "/proj/a", state: stateFile, ...opts(0) });
    ba.join({ session: "B", project: "/proj/b", state: stateFile, ...opts(0) });
    ba.beat({ session: "A", status: "paused", ...opts(0) });
    ba.beat({ session: "B", status: "running", ...opts(115) });
  };

  test("nothing stalled: no launch, record and job are cleaned", async () => {
    const s = sched();
    armAt(s);
    const calls = [];
    const r = await br.run(base({ now: T0 + 70 * MIN, spawnFn: okSpawn(calls), unregister: (n) => s.jobs.delete(n) }));
    expect(r).toMatchObject({ ok: true, stalled: 0, launched: [], cleared: true });
    expect(calls).toEqual([]);
    expect(record().resumeTrigger).toBeUndefined();
    expect(s.jobs.size).toBe(0);
  });

  test("a stalled session is relaunched once, args as an array, no shell; a beating one is left alone", async () => {
    stallTwo();
    armAt(sched(), 117);
    const calls = [];
    const r = await br.run(base({ now: T0 + 120 * MIN, spawnFn: okSpawn(calls) }));
    expect(r.launched).toEqual(["/proj/a"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("C:\\bin\\claude.exe");
    expect(Array.isArray(calls[0].args)).toBe(true);
    expect(calls[0].args).toEqual(["-p", br.PROMPT]);
    expect(calls[0].o.shell).toBe(false);
    expect(calls[0].o.cwd).toBe("/proj/a");
  });

  test("a spawn that emits 'error' is not counted and keeps the trigger and the job", async () => {
    stallTwo();
    const s = sched();
    armAt(s, 117);
    const unreg = [];
    const r = await br.run(base({ now: T0 + 120 * MIN, spawnFn: errSpawn(), io: s.io, unregister: (n) => unreg.push(n) }));
    expect(r).toMatchObject({ stalled: 1, launched: [], cleared: false });
    expect(record().resumeTrigger.name).toBe(NAME);
    expect(unreg).toEqual([]);
  });

  test("one launch failing among several keeps the trigger and the job for the retry", async () => {
    stallTwo();
    ba.beat({ session: "B", status: "running", ...opts(0) });
    const s = sched();
    armAt(s, 117);
    const unreg = [];
    const ok = okSpawn();
    const spawnFn = (cmd, args, o) => (o.cwd === "/proj/b" ? errSpawn()() : ok(cmd, args, o));
    const r = await br.run(base({ now: T0 + 120 * MIN, spawnFn, io: s.io, unregister: (n) => unreg.push(n) }));
    expect(r).toMatchObject({ stalled: 2, launched: ["/proj/a"], cleared: false, kept: true });
    expect(record().resumeTrigger.name).toBe(NAME);
    expect(unreg).toEqual([]);
  });

  test("a failed launch gets a new one-shot fire time, at most three times", async () => {
    stallTwo();
    const s = sched();
    armAt(s, 117);
    const armed = () => s.calls.filter((c) => c.cmd === "powershell.exe").length;
    let now = T0 + 120 * MIN;
    for (let i = 1; i <= br.RETRY_MAX; i++) {
      const r = await br.run(base({ now, spawnFn: errSpawn(), io: s.io, command: ["n"] }));
      expect(r).toMatchObject({ kept: true, cleared: false });
      expect(armed()).toBe(1 + i);
      expect(Date.parse(record().resumeTrigger.fireAt)).toBe(now + 10 * MIN);
      // a retry is no resume after the next limit: the gate must not burn to 100 % on it
      expect(ba.resumeArmed({ now, file, registered: () => true })).toBe(false);
      now += 10 * MIN;
    }
    const last = await br.run(base({ now, spawnFn: errSpawn(), io: s.io, command: ["n"], unregister: (n) => s.jobs.delete(n) }));
    expect(last).toMatchObject({ launched: [], cleared: true });
    expect(record().resumeTrigger).toBeUndefined();
    expect(s.jobs.size).toBe(0);
  });

  test("a live but idle session is not relaunched", () => {
    stallTwo();
    expect(br.stalledSessions({ file, now: T0 + 120 * MIN, alive: new Set(["A"]) })).toEqual([]);
    expect(br.stalledSessions({ file, now: T0 + 120 * MIN, alive: new Set() })).toHaveLength(1);
  });

  test("an unparseable or missing heartbeat counts as unknown and is skipped", () => {
    stallTwo();
    const a = record();
    a.sessions.A.heartbeatAt = "garbage";
    delete a.sessions.B.heartbeatAt;
    writeFileSync(file, JSON.stringify(a));
    expect(br.stalledSessions({ file, now: T0 + 120 * MIN, alive: null })).toEqual([]);
  });

  test("without a matching trigger record nothing is relaunched; only its own job is removed", async () => {
    stallTwo();
    const calls = [];
    const unreg = [];
    const none = await br.run(base({ now: T0 + 120 * MIN, spawnFn: okSpawn(calls), unregister: (n) => unreg.push(n) }));
    expect(none.launched).toEqual([]);
    expect(unreg).toEqual([NAME]);
    // a trigger of another name, and one that fired long ago
    ba.armResume({ session: "A", name: "burn-resume-other", fireAt: new Date(T0 + 118 * MIN).toISOString(), registered: () => true, ...opts(100) });
    expect((await br.run(base({ now: T0 + 120 * MIN, spawnFn: okSpawn(calls) }))).launched).toEqual([]);
    const a = record();
    a.resumeTrigger = { owner: "A", name: NAME, fireAt: new Date(T0 - 5 * 60 * MIN).toISOString() };
    writeFileSync(file, JSON.stringify(a));
    expect((await br.run(base({ now: T0 + 120 * MIN, spawnFn: okSpawn(calls) }))).launched).toEqual([]);
    expect(calls).toEqual([]);
  });
});

describe("arm-resume-os races", () => {
  test("two arms with different --at leave one owner, one job, and a matching record", () => {
    const s = sched();
    const mk = (session, min) => ba.armResumeOs({ session, at: new Date(T0 + min * MIN).toISOString(), name: "burn-resume-testpc", command: ["n"], io: s.io, ...opts(0) });
    const r1 = mk("A", 60);
    const r2 = mk("B", 90);
    expect(r1.owner).toBe(true);
    expect(r2).toMatchObject({ owner: false, ownerSession: "A", reused: true });
    expect(record().resumeTrigger).toMatchObject({ owner: "A", fireAt: r1.fireAt });
    expect(s.jobs.size).toBe(1);
    expect(s.calls.filter((c) => c.cmd === "powershell.exe")).toHaveLength(1);
  });
});

describe("arm-resume-os CLI default", () => {
  test("windowResetIso reads the age-corrected reset from the usage snapshot", () => {
    const u = join(dir, "usage-live.json");
    writeFileSync(u, JSON.stringify({ timestamp: new Date(T0).toISOString(), session: { resetInMinutes: 100 } }));
    expect(ba.windowResetIso(T0 + 10 * MIN, u)).toBe(new Date(T0 + 100 * MIN).toISOString());
    expect(ba.windowResetIso(T0 + 200 * MIN, u)).toBeNull();
    expect(ba.windowResetIso(T0, join(dir, "missing.json"))).toBeNull();
  });
});
