import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askLoad, reserveLoad, waitForLoad, machinePressed, holdForeground, heldBack, readGovernor, DEFAULT_LOAD_WAIT_SEC } from "./load-gate.js";

const NOW = 1_800_000_000_000;
let home, saved;

beforeEach(() => {
  saved = process.env.DOTCLAUDE_GOVERNOR_HOME;
  home = mkdtempSync(join(tmpdir(), "load-gate-"));
  process.env.DOTCLAUDE_GOVERNOR_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.DOTCLAUDE_GOVERNOR_HOME;
  else process.env.DOTCLAUDE_GOVERNOR_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

/** A watcher state as the governor writes it: fresh heartbeat, nothing pressed, plenty of RAM. */
const state = (over = {}) => writeFileSync(join(home, "state.json"), JSON.stringify({
  heartbeat: NOW - 1000, pressure: { priority: [], over: [] }, sys: { freeMB: 20_000 }, kinds: { "npm test": { peakMB: 200 } }, jobs: [], ...over,
}));
const ask = (cmd, o = {}) => askLoad(cmd, { now: NOW, gov: readGovernor(), ...o });
const BUSY = { kind: "build", cmdKind: "vitest", cpuPct: 60 };

describe("askLoad — the governor's own admission, read from the watcher state", () => {
  test("fails open: no state, a stale state, the governor switched off", () => {
    expect(ask("npm run test")).toMatchObject({ decision: "allow", reason: "watcher-absent" });
    state({ heartbeat: NOW - 10 * 60_000, pressure: { priority: ["cpu", "ram"], over: [] } });
    expect(ask("npm run test")).toMatchObject({ decision: "allow", reason: "watcher-absent" });
    state({ sys: { freeMB: 100 } });
    writeFileSync(join(home, "config.json"), JSON.stringify({ enabled: false }));
    expect(ask("npm run test")).toMatchObject({ decision: "allow", reason: "governor-off" });
    expect(askLoad("npm run test", { now: NOW, gov: null })).toMatchObject({ decision: "allow", reason: "governor-off" });
  });

  test("a free machine admits, with the kind and the RAM the governor learned for it", () => {
    state();
    expect(ask("npm run test")).toEqual({ decision: "allow", reason: "slot", kind: "npm test", expectedMB: 200 });
  });

  test("RAM short → defer; a command the governor does not know as heavy always starts", () => {
    state({ sys: { freeMB: 2000 } });
    expect(ask("npm run test")).toMatchObject({ decision: "defer", reason: "ram", kind: "npm test" });
    expect(ask("node scripts/gen.js")).toMatchObject({ decision: "allow", reason: "light" });
  });

  test("an app with priority: one build or test at a time on the machine", () => {
    state({ pressure: { priority: ["cpu"], over: [] }, priorityBy: "game.exe", culprit: { cpu: { text: "CPU: game.exe has priority" } } });
    expect(ask("npm run test").decision).toBe("allow"); // the slot is free
    state({ pressure: { priority: ["cpu"], over: [] }, priorityBy: "game.exe", culprit: { cpu: { text: "CPU: game.exe has priority" } }, jobs: [BUSY] });
    expect(ask("npm run test")).toEqual({ decision: "defer", reason: "priority:game.exe", kind: "npm test", text: "CPU: game.exe has priority" });
  });

  test("the ship's own reservation of the step before does not hold up its next step; another one's does", () => {
    // Under a priority app builds and tests share one slot; a step admitted a moment ago holds it.
    state({ pressure: { priority: ["cpu"], over: [] }, priorityBy: "game.exe" });
    writeFileSync(join(home, "admitted.json"), JSON.stringify([{ at: NOW - 5000, kind: "npm lint", mb: 100, session: "ship-1" }]));
    expect(ask("npm run test", { session: "ship-1" }).decision).toBe("allow");
    expect(ask("npm run test", { session: "ship-2" })).toMatchObject({ decision: "defer", reason: "priority:game.exe" });
  });

  test("a resource over the 80 % budget: no build or test starts, whoever asks (the wait is the caller's)", () => {
    state({ pressure: { priority: [], over: ["cpu"] } });
    expect(ask("npm run test", { session: "ship-1" })).toMatchObject({ decision: "defer", reason: "budget:cpu" });
    state({ pressure: { priority: [], over: ["ram"] } });
    expect(ask("npm run test", { session: "ship-1" })).toMatchObject({ decision: "defer", reason: "budget:ram" });
  });
});

describe("reserveLoad", () => {
  test("records an admitted step so the next admission in the same seconds sees it", () => {
    state();
    const gov = readGovernor();
    expect(reserveLoad({ decision: "allow", reason: "slot", kind: "npm test", expectedMB: 200 }, { now: NOW, gov, session: "ship-1" })).toBe(true);
    expect(JSON.parse(readFileSync(join(home, "admitted.json"), "utf8"))).toEqual([{ at: NOW, kind: "npm test", mb: 200, session: "ship-1" }]);
  });
  test("nothing to reserve without a governor reading or for a light command", () => {
    const gov = readGovernor();
    expect(reserveLoad({ decision: "allow", reason: "watcher-absent", kind: "npm test" }, { now: NOW, gov })).toBe(false);
    expect(reserveLoad({ decision: "allow", reason: "light", kind: null }, { now: NOW, gov })).toBe(false);
    expect(reserveLoad(null, { now: NOW, gov })).toBe(false);
    expect(existsSync(join(home, "admitted.json"))).toBe(false);
  });
});

describe("waitForLoad — asks again until the machine is free, bounded", () => {
  /** A scripted clock and a scripted governor. */
  const world = (answers) => {
    let t = NOW;
    let i = 0;
    const DEFER = { decision: "defer", reason: "priority:game.exe", kind: "npm test", text: "CPU: game.exe has priority" };
    const ALLOW = { decision: "allow", reason: "slot", kind: "npm test", expectedMB: 200 };
    return {
      now: () => t,
      sleep: vi.fn(async (ms) => { t += ms; }),
      ask: vi.fn(() => ((answers[Math.min(i++, answers.length - 1)] === "defer") ? DEFER : ALLOW)),
      reserve: vi.fn(),
      progress: vi.fn(),
    };
  };

  test("a free machine: no wait, no progress line, the slot is reserved", async () => {
    const w = world(["allow"]);
    expect(await waitForLoad("npm run test", { step: "test", ...w })).toEqual({ outcome: "free", waitedMs: 0 });
    expect(w.sleep).not.toHaveBeenCalled();
    expect(w.progress).not.toHaveBeenCalled();
    expect(w.reserve).toHaveBeenCalledTimes(1);
  });

  test("pressed, then free: waits in 5 s steps, takes the first free moment, says why it waited", async () => {
    const w = world(["defer", "defer", "defer", "allow"]);
    const res = await waitForLoad("npm run test", { step: "test", ...w });
    expect(res).toEqual({ outcome: "waited", waitedMs: 15_000, reason: "priority:game.exe", text: "CPU: game.exe has priority" });
    expect(w.ask).toHaveBeenCalledTimes(4); // the load is read again on every round
    expect(w.reserve).toHaveBeenCalledTimes(1);
    expect(w.progress).toHaveBeenCalledTimes(1);
    expect(w.progress).toHaveBeenCalledWith("test: waiting for the machine 0s — CPU: game.exe has priority");
  });

  test("a progress line every 30 s while it waits", async () => {
    const w = world(["defer"]);
    await waitForLoad("npm run test", { step: "test", maxWaitMs: 70_000, ...w });
    expect(w.progress.mock.calls.map((c) => c[0])).toEqual([
      "test: waiting for the machine 0s — CPU: game.exe has priority",
      "test: waiting for the machine 30s — CPU: game.exe has priority",
      "test: waiting for the machine 1m00s — CPU: game.exe has priority",
    ]);
  });

  test("still pressed at the bound: timeout, nothing reserved — the caller starts the step anyway", async () => {
    const w = world(["defer"]);
    const res = await waitForLoad("npm run test", { step: "test", maxWaitMs: 12_000, ...w });
    expect(res).toEqual({ outcome: "timeout", waitedMs: 12_000, reason: "priority:game.exe", text: "CPU: game.exe has priority" });
    expect(w.reserve).not.toHaveBeenCalled();
    const none = world(["defer"]);
    expect(await waitForLoad("npm run test", { maxWaitMs: 0, ...none })).toMatchObject({ outcome: "timeout", waitedMs: 0 });
    expect(none.sleep).not.toHaveBeenCalled();
  });

  test("never throws: a broken reading counts as a free machine", async () => {
    const w = world(["allow"]);
    w.ask = () => { throw new Error("state unreadable"); };
    expect(await waitForLoad("npm run test", { ...w })).toMatchObject({ outcome: "free" });
  });

  test("the default bound is 10 minutes", () => {
    expect(DEFAULT_LOAD_WAIT_SEC).toBe(600);
  });
});

describe("machinePressed — asked when a step reaches its limit", () => {
  const pressed = () => machinePressed({ now: NOW, gov: readGovernor() });

  test("unknown without a fresh watcher state", () => {
    expect(pressed()).toBeNull();
    state({ heartbeat: NOW - 10 * 60_000 });
    expect(pressed()).toBeNull();
    expect(machinePressed({ now: NOW, gov: null })).toBeNull();
  });

  test("not pressed on a free machine", () => {
    state();
    expect(pressed()).toEqual({ pressed: false });
  });

  test("pressed by a priority app, by the 80 % budget, by short RAM — the GPU alone does not count", () => {
    state({ pressure: { priority: ["cpu", "gpu"], over: [] }, priorityBy: "game.exe", culprit: { cpu: { text: "CPU: game.exe has priority" } } });
    expect(pressed()).toEqual({ pressed: true, resources: ["cpu"], reason: "priority:game.exe", text: "CPU: game.exe has priority" });
    state({ pressure: { priority: [], over: ["disk"] } });
    expect(pressed()).toMatchObject({ pressed: true, resources: ["disk"], reason: "budget:disk" });
    state({ sys: { freeMB: 1500 } });
    expect(pressed()).toMatchObject({ pressed: true, resources: ["ram"], reason: "budget:ram" });
    state({ pressure: { priority: ["gpu"], over: ["gpu"] } });
    expect(pressed()).toEqual({ pressed: false });
  });
});

describe("a running step: awaited by this process, held back by the governor (#1503)", () => {
  test("the foreground record names this process as the parent and goes away again", () => {
    const done = holdForeground("test", "npm run test", { now: NOW });
    const file = join(home, "foreground", `ship-${process.pid}-test.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ ppid: process.pid, startedAt: NOW, kind: "npm test" });
    done();
    expect(existsSync(file)).toBe(false);
    expect(() => holdForeground("test", "npm test", { gov: null })()).not.toThrow();
  });

  test("heldBack reads the level of the step's own job only", () => {
    const at = (pid) => heldBack(pid, { now: NOW, gov: readGovernor() });
    expect(at(41)).toBeNull();
    state({ throttles: [{ jobId: "41@1000", level: 2, resources: ["cpu", "ram"], pids: [{ pid: 41 }, { pid: 42 }] }] });
    expect(at(41)).toEqual({ level: "paused", text: "CPU, RAM" });
    expect(at(42)).toMatchObject({ level: "paused" });
    expect(at(43)).toBeNull();
    state({ heartbeat: NOW - 10 * 60_000, throttles: [{ jobId: "41@1000", level: 1, resources: ["cpu"], pids: [] }] });
    expect(at(41)).toBeNull();
  });
});
