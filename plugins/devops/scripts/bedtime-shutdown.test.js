import { describe, test, expect } from "vitest";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const bed = require("./bedtime-shutdown.js");

const NOW = Date.parse("2026-11-22T01:00:00Z");
const MIN = 60_000;
const base = { now: NOW, capAt: NOW + 600 * MIN, quietSince: 0, active: [] };

describe("step", () => {
  test("an active session keeps the watcher waiting and resets the quiet window", () => {
    expect(bed.step({ ...base, quietSince: NOW - 3 * MIN, active: [{ name: "A" }] })).toEqual({ phase: "waiting", quietSince: 0 });
  });
  test("the quiet window starts at the first empty poll and must pass in full", () => {
    expect(bed.step(base)).toEqual({ phase: "waiting", quietSince: NOW });
    expect(bed.step({ ...base, quietSince: NOW - 3 * MIN })).toEqual({ phase: "waiting", quietSince: NOW - 3 * MIN });
  });
  test("quiet long enough → presence first, then the busy check, then the shutdown", () => {
    const quiet = { ...base, quietSince: NOW - bed.QUIET_MS };
    expect(bed.step(quiet).need).toBe("presence");
    expect(bed.step({ ...quiet, idleSec: 900 }).need).toBe("busy");
    expect(bed.step({ ...quiet, idleSec: 900, busy: [] }).phase).toBe("shutdown");
  });
  test("somebody at the PC is never shut down; an unreadable idle time counts as away", () => {
    const quiet = { ...base, quietSince: NOW - 10 * MIN };
    expect(bed.step({ ...quiet, idleSec: 30 })).toEqual({ phase: "person", quietSince: NOW - 10 * MIN });
    expect(bed.step({ ...quiet, idleSec: null }).need).toBe("busy");
  });
  test("a long-running job keeps the PC on and is named", () => {
    const quiet = { ...base, quietSince: NOW - 10 * MIN, idleSec: 900 };
    expect(bed.step({ ...quiet, busy: [{ why: "process", name: "ffmpeg.exe" }] })).toEqual({ phase: "busy-job", quietSince: NOW - 10 * MIN, note: "ffmpeg.exe" });
  });
  test("at the cap the watcher stands down — it never shuts down over a working session", () => {
    expect(bed.step({ ...base, now: base.capAt, active: [{ name: "A" }] })).toMatchObject({ phase: "expired", note: "sessions" });
    expect(bed.step({ ...base, now: base.capAt, quietSince: NOW }).phase).toBe("expired");
  });
});

describe("isArmed", () => {
  const alive = () => true;
  test("a live phase with a fresh update and a live pid is armed", () => {
    expect(bed.isArmed({ phase: "waiting", pid: 5, updatedAt: NOW - MIN }, NOW, alive)).toBe(true);
    expect(bed.isArmed({ phase: "person", pid: 5, updatedAt: NOW - MIN }, NOW, alive)).toBe(true);
  });
  test("a stale update, a dead pid or a final phase is not", () => {
    expect(bed.isArmed({ phase: "waiting", pid: 5, updatedAt: NOW - bed.STALE_MS - 1 }, NOW, alive)).toBe(false);
    expect(bed.isArmed({ phase: "waiting", pid: 5, updatedAt: NOW }, NOW, () => false)).toBe(false);
    expect(bed.isArmed({ phase: "cancelled", pid: 5, updatedAt: NOW }, NOW, alive)).toBe(false);
    expect(bed.isArmed(null, NOW, alive)).toBe(false);
  });
});

describe("abortWanted", () => {
  const pending = { phase: "shutdown", shutdownAt: NOW + 40_000 };
  const ours = { sessionId: "bedtime", fireAt: NOW + 40_000 };
  test("a shutdown the state names is aborted", () => {
    expect(bed.abortWanted(pending, null, NOW, false)).toBe(true);
    expect(bed.abortWanted({ phase: "shutdown", shutdownAt: NOW - 60_000 }, null, NOW, false)).toBe(false);
  });
  test("a watcher stopped between placing the shutdown and writing its state is covered by the owner marker", () => {
    expect(bed.abortWanted({ phase: "waiting" }, ours, NOW, true)).toBe(true);
  });
  test("a foreign pending shutdown (a do-run fail-safe) is never aborted by a cancel", () => {
    expect(bed.abortWanted({ phase: "waiting" }, { sessionId: "1a97f0e8", fireAt: NOW + 3_600_000 }, NOW, true)).toBe(false);
    expect(bed.abortWanted({ phase: "waiting" }, null, NOW, true)).toBe(false);
    // our own marker, but no watcher of ours was stopped by this cancel
    expect(bed.abortWanted({ phase: "expired" }, ours, NOW, false)).toBe(false);
  });
});

describe("start plumbing", () => {
  test("--exclude takes plain session ids only, each once", () => {
    expect(bed.excludeFrom(["start", "--exclude", "5ff58f19-4714", "--exclude", "local_x", "--exclude", "5ff58f19-4714"])).toEqual(["5ff58f19-4714", "local_x"]);
    expect(bed.excludeFrom(["start", "--exclude", "a b"])).toEqual([]);
    expect(bed.excludeFrom(["start", "--exclude"])).toEqual([]);
  });
  test("the WMI launch is hidden, names its working directory and survives quotes in a path", () => {
    const cmd = [`C:\\Program Files\\nodejs\\node.exe`, `C:\\it's here\\bedtime-shutdown.js`, "run"].map(bed.quoteWinArg).join(" ");
    const ps = bed.cimLaunchScript(cmd, "C:\\Users\\o'neil");
    expect(ps).toContain("Win32_Process");
    expect(ps).toContain("ShowWindow = [uint16]0");
    expect(ps).toContain(`CommandLine = '"C:\\Program Files\\nodejs\\node.exe" "C:\\it''s here\\bedtime-shutdown.js" "run"'`);
    expect(ps).toContain("CurrentDirectory = 'C:\\Users\\o''neil'");
    expect(ps).toContain("if ($r.ReturnValue -ne 0) { exit 3 }");
  });
  test("the watcher leaves the excluded sessions out of every check and says so in its state", async () => {
    const written = [];
    let t = NOW;
    const state = await bed.run({ capMin: 1, exclude: ["wedged"] }, {
      now: () => t, sleep: async (ms) => { t += ms; }, write: (s) => written.push({ ...s }), cancelled: () => false,
      check: () => ({ active: [{ name: "A", why: "working", detail: "" }] }),
    });
    expect(written[0]).toMatchObject({ claimed: true, exclude: ["wedged"] });
    expect(state.phase).toBe("expired");
  });
});

describe("run", () => {
  /** Drives the loop with a scripted sequence of polls; time moves only through sleep. */
  const drive = async (polls, extra = {}) => {
    let t = NOW;
    let i = 0;
    const written = [];
    const calls = { idle: 0, human: 0, busy: 0, shutdown: 0, ask: 0 };
    const state = await bed.run({ capMin: extra.capMin || 600, handover: extra.handover }, {
      ask: () => { calls.ask++; return extra.answer; },
      now: () => t,
      sleep: async (ms) => { t += ms; },
      check: () => ({ active: polls[Math.min(i++, polls.length - 1)] }),
      idleSec: () => { calls.idle++; return extra.idleSec ? extra.idleSec(t - NOW) : 3600; },
      human: (ms, cursor) => { calls.human++; const from = t - NOW; t += ms; return extra.human ? extra.human(from, cursor) : { by: "mouse", cursor: "" }; },
      busy: () => { calls.busy++; return extra.busy ? extra.busy(t - NOW) : []; },
      shutdown: (now) => { calls.shutdown++; return extra.shutdownFails ? { ok: false, error: "boom" } : { ok: true, shutdownAt: now + 60_000 }; },
      write: (s) => written.push({ ...s }),
      explicit: () => (extra.explicitAfter !== undefined ? t - NOW >= extra.explicitAfter : false),
      cancelled: () => (extra.cancelAfter ? t - NOW >= extra.cancelAfter : false),
    });
    return { state, written, calls, elapsed: t - NOW };
  };

  test("waits for the last session, then the quiet window, then shuts down once", async () => {
    const a = [{ name: "A", why: "working", detail: "" }];
    const { state, calls, elapsed, written } = await drive([a, a, a, []]);
    expect(state.phase).toBe("shutdown");
    expect(state.shutdownAt).toBeGreaterThan(NOW);
    expect(calls.shutdown).toBe(1);
    // 3 busy polls (90 s), then 4 min of quiet
    expect(elapsed).toBe(90_000 + bed.QUIET_MS);
    expect(written[0]).toMatchObject({ phase: "waiting", active: [] }); // the claim before the first poll
    expect(written[1].active).toEqual([{ name: "A", project: "", why: "working", detail: "" }]);
  });

  test("a session that starts working again during the quiet window restarts it", async () => {
    const a = [{ name: "A", why: "working", detail: "" }];
    const polls = [[], [], [], a, []];
    const { state, elapsed } = await drive(polls);
    expect(state.phase).toBe("shutdown");
    expect(elapsed).toBe(4 * 30_000 + bed.QUIET_MS);
  });

  test("the person at the PC holds the shutdown; the idle time is not asked again before they can be away", async () => {
    // input 30 s ago at the first look, then never again
    const { state, calls } = await drive([[]], { idleSec: (ms) => 30 + Math.max(0, (ms - bed.QUIET_MS) / 1000) });
    expect(state.phase).toBe("shutdown");
    expect(calls.idle).toBe(2);
  });

  // 2026-12-29: an untouched HOTAS reset Windows' idle time every 0.1 s, all night; the PC stayed on.
  test("device noise is not a person: the PC powers off after the away time without human input", async () => {
    const { state, elapsed } = await drive([[]], { idleSec: () => 0, human: () => ({ by: "", cursor: "5,5" }) });
    expect(state).toMatchObject({ phase: "shutdown", inputNoise: true });
    expect(elapsed).toBeGreaterThanOrEqual(bed.QUIET_MS + bed.AWAY_MS);
    expect(elapsed).toBeLessThan(bed.QUIET_MS + bed.AWAY_MS + 2 * MIN);
  });

  test("a person heard between the noise restarts the away time", async () => {
    const at = bed.QUIET_MS + 3 * MIN;
    const { state, elapsed } = await drive([[]], { idleSec: () => 0, human: (ms) => ({ by: ms >= at && ms < at + MIN ? "keyboard" : "", cursor: "5,5" }) });
    expect(state.phase).toBe("shutdown");
    expect(elapsed).toBeGreaterThanOrEqual(at + bed.AWAY_MS);
  });

  test("a person who keeps using the PC, or listening that fails, never leads to a shutdown", async () => {
    for (const human of [() => ({ by: "joystick", cursor: "" }), () => null]) {
      const { state, calls } = await drive([[]], { capMin: 60, idleSec: () => 0, human });
      expect(state.phase).toBe("expired");
      expect(calls.shutdown).toBe(0);
    }
  });

  // #1487: a power-off a watchdog handed over is nobody's order; coming back ends it.
  describe("after a hand-over", () => {
    const work = [{ name: "A", why: "working", detail: "" }];
    const back = { handover: true, idleSec: () => 5 };

    test("a person who is back is asked once; no answer leaves no armed shutdown, also while a session works", async () => {
      for (const polls of [[work], [[]]]) {
        const { state, calls } = await drive(polls, { ...back, answer: "stay" });
        expect(state).toMatchObject({ phase: "cancelled", note: "returned" });
        expect(calls).toMatchObject({ ask: 1, shutdown: 0 });
        expect(bed.isArmed(state, state.updatedAt, () => true)).toBe(false);
      }
    });

    test("somebody who comes back later is noticed within minutes", async () => {
      const { state, elapsed } = await drive([work], { handover: true, answer: "stay", idleSec: (ms) => (ms >= 60 * MIN ? 5 : 3600) });
      expect(state.note).toBe("returned");
      expect(elapsed).toBeLessThan(60 * MIN + bed.RETURN_POLL_MS + 2 * MIN);
    });

    test("'switch off' makes it their own plan: asked once, off when they are gone", async () => {
      const { state, calls } = await drive([[]], { handover: true, answer: "off", idleSec: (ms) => (ms < 10 * MIN ? 5 : 3600) });
      expect(state.phase).toBe("shutdown");
      expect(calls.ask).toBe(1);
    });

    test("the person asks for the power-off themself: no question any more, off when they are gone", async () => {
      const { state, calls } = await drive([work, work, work, []], { handover: true, answer: "stay", explicitAfter: 0, idleSec: (ms) => (ms < 10 * MIN ? 5 : 3600) });
      expect(state.phase).toBe("shutdown");
      expect(calls.ask).toBe(0);
    });

    test("device noise is nobody: no question, the PC goes off", async () => {
      const { state, calls } = await drive([[]], { handover: true, answer: "stay", idleSec: () => 0, human: () => ({ by: "", cursor: "5,5" }) });
      expect(state.phase).toBe("shutdown");
      expect(calls.ask).toBe(0);
    });

    test("a bedtime order of the person's own never asks", async () => {
      const { calls } = await drive([work], { capMin: 30, idleSec: () => 5, answer: "stay" });
      expect(calls.ask).toBe(0);
    });

    test("the window preselects no, closes by itself and stays below the time a reader calls the watcher dead", () => {
      expect(bed.askScript()).toContain(`, ${bed.ASK_SEC}, `);
      expect(bed.askScript()).toContain("4 + 32 + 256 + 4096");
      expect(bed.ASK_SEC * 1000 + bed.POLL_MS).toBeLessThan(bed.STALE_MS);
    });
  });

  test("silent windows with work in between do not add up", async () => {
    const a = [{ name: "A", why: "working", detail: "" }];
    // quiet from the start, a session works for 3 min in the middle of the silence, quiet again
    const polls = [...Array(12).fill([]), ...Array(6).fill(a), []];
    const { state, elapsed } = await drive(polls, { idleSec: () => 0, human: () => ({ by: "", cursor: "5,5" }) });
    expect(state.phase).toBe("shutdown");
    expect(elapsed).toBeGreaterThanOrEqual(18 * 30_000 + bed.QUIET_MS + bed.AWAY_MS);
  });

  test("a busy job holds it and is re-checked only every few minutes; the cap leaves the PC on", async () => {
    const { state, calls } = await drive([[]], { capMin: 30, busy: () => [{ why: "process", name: "render.exe" }] });
    expect(state.phase).toBe("expired");
    expect(calls.shutdown).toBe(0);
    expect(calls.busy).toBeLessThanOrEqual(7);
  });

  test("a failed shutdown call is reported, a cancel stops the loop without one", async () => {
    expect((await drive([[]], { shutdownFails: true })).state).toMatchObject({ phase: "failed", note: "boom" });
    const c = await drive([[{ name: "A", why: "working", detail: "" }]], { cancelAfter: 2 * MIN });
    expect(c.calls.shutdown).toBe(0);
    expect(c.elapsed).toBe(2 * MIN);
  });

  test("a failing session check never reads as quiet", async () => {
    let t = NOW;
    let n = 0;
    const state = await bed.run({ capMin: 10 }, {
      now: () => t, sleep: async (ms) => { t += ms; }, write: () => {}, cancelled: () => false,
      check: () => { n++; throw new Error("fs"); },
      idleSec: () => 3600, busy: () => [], shutdown: () => ({ ok: true, shutdownAt: 0 }),
    });
    expect(n).toBeGreaterThan(5);
    expect(state.phase).toBe("expired");
  });
});

describe("person", () => {
  test("input within the away time means somebody is there; an unreadable idle time does not", () => {
    expect(bed.person(20)).toMatchObject({ here: true });
    expect(bed.person(bed.AWAY_MS / 1000)).toMatchObject({ here: false });
    expect(bed.person(null)).toMatchObject({ here: false });
  });
});

describe("extendCap", () => {
  const cur = { phase: "waiting", capAt: NOW + 60 * MIN };

  test("a longer cap that was handed over counts as extended", () => {
    const written = [];
    const r = bed.extendCap(cur, NOW + 600 * MIN, (file, text) => written.push([file, JSON.parse(text)]));
    expect(r).toMatchObject({ ok: true, already: true, extended: true, capAt: NOW + 600 * MIN });
    expect(written).toEqual([[bed.extendPath(), { capAt: NOW + 600 * MIN }]]);
  });

  test("the person's own order is handed over with the cap", () => {
    let text = "";
    bed.extendCap({ ...cur, handover: true }, NOW + 60 * MIN, (_f, t) => { text = t; }, true);
    expect(JSON.parse(text)).toEqual({ capAt: NOW + 60 * MIN, explicit: true });
  });

  test("a hand-over that could not be written is not reported as extended: the watcher keeps its old cap", () => {
    const r = bed.extendCap(cur, NOW + 600 * MIN, () => { throw new Error("EACCES"); });
    expect(r).toMatchObject({ ok: true, already: true, extended: false, capAt: NOW + 60 * MIN });
    expect(r.extendError).toMatch(/EACCES/);
  });
});
