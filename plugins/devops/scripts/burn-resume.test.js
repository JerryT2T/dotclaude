/**
 * burn-resume.js + the OS one-shot arming: nothing real is registered or
 * launched — scheduler spawn, claude spawn and the activity file are injected.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  test("nothing stalled: no launch, record and job are cleaned", () => {
    const s = sched();
    ba.armResumeOs({ session: "A", at: new Date(T0 + 60 * MIN).toISOString(), name: "burn-resume-testpc", command: ["n"], io: s.io, ...opts(0) });
    const launched = [];
    const r = br.run({ file, now: T0 + 70 * MIN, spawnFn: (...a) => { launched.push(a); }, unregister: (n) => s.jobs.delete(n) });
    expect(r).toMatchObject({ ok: true, stalled: 0, launched: [], cleared: true });
    expect(launched).toEqual([]);
    expect(record().resumeTrigger).toBeUndefined();
    expect(s.jobs.size).toBe(0);
  });

  test("a stalled session is relaunched once in its project; a beating one is left alone", () => {
    const stateFile = join(dir, "BURN-STATE.json");
    writeFileSync(stateFile, "{}");
    ba.join({ session: "A", project: "/proj/a", state: stateFile, ...opts(0) });
    ba.join({ session: "B", project: "/proj/b", state: stateFile, ...opts(0) });
    ba.beat({ session: "A", status: "paused", ...opts(0) });
    ba.beat({ session: "B", status: "running", ...opts(115) });
    const calls = [];
    const r = br.run({ file, now: T0 + 120 * MIN, spawnFn: (cmd, args, o) => { calls.push({ cmd, args, cwd: o.cwd }); return { unref() {} }; }, unregister: () => {} });
    expect(r.launched).toEqual(["/proj/a"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ cmd: "claude", cwd: "/proj/a" });
    expect(calls[0].args[1]).toMatch(/^BURN_RESUME:/);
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
