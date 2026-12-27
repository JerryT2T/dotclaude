import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs, validate, checkState, run, isForeignBridge, reopenCommand, DEFAULTS, BYE_GRACE_MS } from "./concept-watch.js";

function stateFile(contents) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "concept-watch-"));
  const p = path.join(dir, "concept-active.json");
  if (contents !== undefined) {
    fs.writeFileSync(p, typeof contents === "string" ? contents : JSON.stringify(contents));
  }
  return p;
}

/** Drive run() with fake IO so no sockets, timers, or process.exit are involved.
 *  A virtual clock advances with every fake sleep, so `deadAfter` (wall-clock
 *  seconds) is testable. `stopAfter` ends an otherwise endless loop — the
 *  pulser never gives up on request failures any more — by reporting the
 *  state file gone from that poll on (STATE_GONE after `confirm` polls). */
function harness({ mode = "watch", port = 8883, state, responses = [], exists = true, grace = 60, interval, stopAfter = Infinity, confirm, beat, beats, spawnSuccessor, order, successor, ownerPid, ownerAlive, session, resumeConcept }) {
  const calls = [];
  let reason = null;
  let detail = "";
  let clock = 1_000_000;
  let polls = 0;
  const opts = {
    mode, port, state: state ?? "/fake/concept-active.json", ...DEFAULTS, grace,
    ...(interval === undefined ? {} : { interval }),
    ...(confirm === undefined ? {} : { confirm }),
    ...(successor === undefined ? {} : { successor }),
    ...(ownerPid === undefined ? {} : { ownerPid }),
    ...(session === undefined ? {} : { session }),
  };
  const p = run(opts, {
    ...(ownerAlive === undefined ? {} : { pidAlive: () => ownerAlive() }),
    resumeConcept: resumeConcept || (() => ({ ok: false, why: "test" })),
    cwd: () => "/repo",
    exists: () => (typeof exists === "function" ? exists() : exists),
    sleep: async (ms) => { calls.push({ sleep: ms }); clock += ms; },
    now: () => clock,
    // Beat file IO is faked: default is a fresh beat, so the pulser's orphan
    // check stays inert unless a test hands in `beat`.
    readBeat: () => (beat === undefined ? { ts: clock, woke_version: null } : (typeof beat === "function" ? beat(clock) : beat)),
    writeBeat: (_s, _p, b) => { if (beats) beats.push(b); },
    // `state` here is the verdict checkState should return, not a path.
    checkState: () => (++polls > stopAfter ? "gone" : (typeof state === "function" ? state(polls) : state)),
    request: async (_port, reqPath, method) => {
      calls.push({ reqPath: reqPath.replace(/\?.*$/, ""), query: reqPath.replace(/^[^?]*\??/, ""), method });
      const next = typeof responses === "function" ? responses() : responses.shift();
      return next ?? { ok: false, body: "" };
    },
    ...(spawnSuccessor ? { spawnSuccessor: () => { if (order) order.push("spawn"); spawnSuccessor(); } } : {}),
    emit: (r, d = "") => { if (order) order.push("emit"); reason = r; detail = d; return r; },
  });
  return { done: p.then(() => reason), detail: () => detail, calls, requests: () => calls.filter(c => c.reqPath) };
}

describe("parseArgs / validate", () => {
  test("parses the documented invocation", () => {
    const o = parseArgs(["--mode", "watch", "--port", "8883", "--state", "C:/p/.claude/concept-active.json"]);
    expect(o.mode).toBe("watch");
    expect(o.port).toBe(8883);
    expect(o.state).toBe("C:/p/.claude/concept-active.json");
    expect(o.interval).toBe(20);   // under the page's 90s HEARTBEAT_STALE_MS
  });

  test.each([
    ["bad mode", { mode: "poll", port: 8883, state: "/s" }],
    ["port 0", { mode: "watch", port: 0, state: "/s" }],
    ["port too high", { mode: "watch", port: 70000, state: "/s" }],
    ["no state path", { mode: "watch", port: 8883, state: "" }],
  ])("rejects %s", (_l, partial) => {
    expect(validate({ ...DEFAULTS, ...partial })).toBeTruthy();
  });

  test("accepts a valid set", () => {
    expect(validate({ ...DEFAULTS, mode: "pulse", port: 8883, state: "/s" })).toBeNull();
  });
});

// The inline shell loops this replaces used `grep -qE '"port"…\b'`, which is
// spacing-dependent, GNU-only, and could not tell 8883 from 88831.
describe("checkState — the guard the shell version got wrong", () => {
  test("matching port → ok, whatever the JSON spacing", () => {
    expect(checkState(stateFile('{"port":8883}'), 8883)).toBe("ok");
    expect(checkState(stateFile('{ "port" :   8883 }'), 8883)).toBe("ok");
  });

  test("a longer port is not a prefix match", () => {
    expect(checkState(stateFile({ port: 88831 }), 8883)).toBe("port-changed");
  });

  test("a different port → port-changed", () => {
    expect(checkState(stateFile({ port: 9001 }), 8883)).toBe("port-changed");
  });

  test("missing file → gone", () => {
    expect(checkState(stateFile(undefined), 8883)).toBe("gone");
  });

  test("a half-written file is NOT a dead concept", () => {
    // A state rewrite must not kill both watchers mid-flight.
    expect(checkState(stateFile("{not json"), 8883)).toBe("ok");
  });

  test("valid JSON without a numeric port → gone", () => {
    expect(checkState(stateFile({ slug: "x" }), 8883)).toBe("gone");
  });
});

describe("run — waker", () => {
  test("exits PENDING_SUBMISSION the moment a submission lands", async () => {
    const h = harness({
      state: "ok",
      responses: [
        { ok: true, body: '{"pending": false}' },
        { ok: true, body: '{"pending": true, "version": 3}' },
      ],
    });
    await expect(h.done).resolves.toBe("PENDING_SUBMISSION");
    expect(h.calls.filter(c => c.reqPath === "/pending")).toHaveLength(2);
  });

  test("polls /pending, never /decisions — only /pending acks the pickup", async () => {
    const h = harness({ state: "ok", responses: [{ ok: true, body: '{"pending": true}' }] });
    await h.done;
    expect(h.calls.every(c => !c.reqPath || c.reqPath === "/pending")).toBe(true);
  });

  test("gives up only after --dead-after seconds of CONTINUOUS failure, not after 4 misses", async () => {
    // 4 misses × 20 s is ~80 s: the bridge answered /heartbeat in 10–20 s on
    // a busy box (2026-09-20) and four such answers in a row are not a dead
    // process. SERVER_DEAD makes Claude relaunch the bridge, so it must mean
    // "gone", not "slow".
    const h = harness({ state: "ok", responses: () => ({ ok: false, body: "" }) });
    await expect(h.done).resolves.toBe("SERVER_DEAD");
    const polls = h.requests().filter(c => c.reqPath === "/pending").length;
    expect(polls).toBeGreaterThanOrEqual(DEFAULTS.deadAfter / DEFAULTS.interval);
    expect(polls).toBeGreaterThan(DEFAULTS.tolerate);
  });

  test("a failure streak is reset by one success — the dead-after clock too", async () => {
    const fail = { ok: false, body: "" };
    const ok = { ok: true, body: '{"pending": false}' };
    // 14 misses (280 s) → one answer → 14 more misses must NOT add up to 300 s.
    const seq = [...Array(14).fill(fail), ok, ...Array(14).fill(fail), { ok: true, body: '{"pending": true}' }];
    const h = harness({ state: "ok", responses: seq });
    await expect(h.done).resolves.toBe("PENDING_SUBMISSION");
  });

  test("--dead-after 0 restores the old 4-miss behaviour for a caller that wants it", async () => {
    const fail = { ok: false, body: "" };
    const calls = [];
    let reason = null;
    await run({ ...DEFAULTS, mode: "watch", port: 8883, state: "/s", deadAfter: 0 }, {
      exists: () => true, sleep: async () => {}, now: () => 0, checkState: () => "ok",
      request: async (_p, reqPath) => { calls.push(reqPath); return fail; },
      emit: (r) => { reason = r; return r; },
    });
    expect(reason).toBe("SERVER_DEAD");
    expect(calls).toHaveLength(DEFAULTS.tolerate);
  });

  test("malformed /pending JSON is treated as not-pending, not as a crash", async () => {
    const h = harness({
      state: "ok",
      responses: [{ ok: true, body: "<html>oops" }, { ok: true, body: '{"pending": true}' }],
    });
    await expect(h.done).resolves.toBe("PENDING_SUBMISSION");
  });
});

describe("run — pulser", () => {
  test("POSTs the heartbeat, never GETs anything", async () => {
    const beat = { ok: true, body: "{}" };
    const h = harness({ mode: "pulse", state: "ok", responses: [beat, beat, beat], stopAfter: 3 });
    await expect(h.done).resolves.toBe("STATE_GONE");
    const beats = h.requests();
    expect(beats.length).toBeGreaterThanOrEqual(3);
    expect(beats.every(c => c.reqPath === "/heartbeat" && c.method === "POST")).toBe(true);
  });

  test("keeps beating even while a submission IS pending", async () => {
    // The pulser/waker split exists for exactly this: if the pulser exited on
    // pending, nothing would keep `claude_ts` warm through a long `implement`
    // and the indicator would go red precisely during implementation.
    const pending = { ok: true, body: '{"pending": true}' };
    const h = harness({ mode: "pulse", state: "ok", responses: () => pending, stopAfter: 7 });
    await expect(h.done).resolves.toBe("STATE_GONE");
    expect(h.requests().filter(c => c.reqPath === "/heartbeat").length).toBeGreaterThanOrEqual(7);
  });

  test("NEVER exits SERVER_DEAD on request failures — it outlives a slow or restarted bridge", async () => {
    // 158 PULSER_EXIT reason=SERVER_DEAD lines in the transcripts, every one a
    // red indicator until someone re-armed the pulser by hand. The bridge is
    // relaunched on the same port off the waker's verdict; the pulser just
    // has to still be there when it comes back.
    const fail = { ok: false, body: "" };
    const beat = { ok: true, body: "{}" };
    const seq = [...Array(40).fill(fail), beat, beat];
    const h = harness({ mode: "pulse", state: "ok", responses: seq, stopAfter: 42 });
    await expect(h.done).resolves.toBe("STATE_GONE");
    expect(h.requests().length).toBeGreaterThanOrEqual(42);
    // 40 misses × 20 s = 800 s, well past the waker's 300 s dead-after.
    const slept = h.calls.filter(c => c.sleep !== undefined).reduce((a, c) => a + c.sleep, 0);
    expect(slept).toBeGreaterThan(DEFAULTS.deadAfter * 1000);
  });

  test("exits SERVER_DEAD on a long outage only while no waker is running", async () => {
    // Between a pickup and the waker's re-arm nobody else watches the bridge;
    // a bridge that died there stayed dead and silent for the whole round.
    const fail = { ok: false, body: "" };
    const h = harness({ mode: "pulse", state: "ok", responses: () => fail, beat: { ts: 0, woke_version: 1 } });
    await expect(h.done).resolves.toBe("SERVER_DEAD");
    const slept = h.calls.filter(c => c.sleep !== undefined).reduce((a, c) => a + c.sleep, 0);
    expect(slept).toBeGreaterThanOrEqual(DEFAULTS.deadAfter * 1000);
  });

  test("carries its id on every POST and yields to an OLDER sibling after 3 echoes", async () => {
    const older = `${1_000_000 - 5000}-111`;     // started before the harness clock
    const echo = (prev) => ({ ok: true, body: JSON.stringify({ ok: true, prev_pulser: prev }) });
    const h = harness({ mode: "pulse", state: "ok", responses: [echo(null), echo(older), echo(older), echo(older)] });
    await expect(h.done).resolves.toBe("DUPLICATE_PULSER");
    const posts = h.requests();
    expect(posts).toHaveLength(4);
    expect(posts.every(c => /^pulser=\d+-\d+$/.test(c.query))).toBe(true);
  });

  test("a YOUNGER sibling, a cron tick without an id, or its own echo never make it stop", async () => {
    const younger = `${1_000_000 + 5000}-222`;
    const echo = (prev) => ({ ok: true, body: JSON.stringify({ ok: true, prev_pulser: prev }) });
    const h = harness({
      mode: "pulse", state: "ok", stopAfter: 6,
      responses: [echo(younger), echo(younger), echo(younger), echo(null), echo(undefined), { ok: true, body: "{}" }],
    });
    await expect(h.done).resolves.toBe("STATE_GONE");
    expect(h.requests().length).toBeGreaterThanOrEqual(6);
  });

  test("an older sibling must be named on 3 CONSECUTIVE echoes — a tick in between resets", async () => {
    const older = `${1_000_000 - 5000}-111`;
    const echo = (prev) => ({ ok: true, body: JSON.stringify({ ok: true, prev_pulser: prev }) });
    const h = harness({
      mode: "pulse", state: "ok", stopAfter: 5,
      responses: [echo(older), echo(older), echo(null), echo(older), echo(older)],
    });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });
});

describe("run — lifecycle guards", () => {
  test("a vanished concept exits STATE_GONE", async () => {
    const h = harness({ state: "gone", responses: [{ ok: true, body: '{"pending": false}' }] });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });

  test("a superseded concept exits PORT_CHANGED", async () => {
    const h = harness({ state: "port-changed", responses: [{ ok: true, body: '{"pending": false}' }] });
    await expect(h.done).resolves.toBe("PORT_CHANGED");
  });

  test("a state file that does not exist YET is waited for, not fatal", async () => {
    // bridge-server.md launches the watchers in step 3 and writes the state
    // file in step 4. The shell version died on its first line.
    let attempts = 0;
    const h = harness({
      state: "ok",
      exists: () => ++attempts > 2,
      responses: [{ ok: true, body: '{"pending": true}' }],
    });
    await expect(h.done).resolves.toBe("PENDING_SUBMISSION");
    expect(attempts).toBeGreaterThan(2);
  });

  test("but a state file that never appears gives up — with its OWN reason", async () => {
    // Distinct from STATE_GONE on purpose: the action table answers STATE_GONE
    // with "do not re-launch, the session is over", which would be exactly
    // wrong for a live concept whose launch merely outran its setup.
    const h = harness({ state: "ok", exists: false, grace: 40, responses: [] });
    await expect(h.done).resolves.toBe("STATE_NEVER_APPEARED");
  });

  test.each([[0, 20], [10, 60], [70, 20]])(
    "the grace wait terminates for grace=%i interval=%i",
    async (grace, interval) => {
      // grace 0 must not hang, and interval > grace must not overshoot forever.
      const h = harness({ state: "ok", exists: false, grace, interval, responses: [] });
      await expect(h.done).resolves.toBe("STATE_NEVER_APPEARED");
      const slept = h.calls.filter(c => c.sleep !== undefined).reduce((a, c) => a + c.sleep, 0);
      expect(slept).toBeLessThanOrEqual(grace * 1000);
    }
  );

  test("run() rejects on an internal throw — the CLI turns that into a reason line", async () => {
    // The exit IS the wake, so an unhandled rejection would exit 1 with nothing
    // the reason → action table can key off. The CLI wraps run() in .catch().
    const boom = run(
      { ...DEFAULTS, mode: "watch", port: 8883, state: "/s" },
      {
        exists: () => true,
        checkState: () => { throw new Error("boom"); },
        sleep: async () => {},
        request: async () => ({ ok: true, body: "{}" }),
        emit: (r) => r,
      }
    );
    await expect(boom).rejects.toThrow("boom");
  });
});

describe("validate — the guards the shell version could not express", () => {
  test("a RELATIVE state path is rejected, not merely discouraged", () => {
    expect(validate({ ...DEFAULTS, mode: "watch", port: 8883, state: ".claude/concept-active.json" }))
      .toMatch(/ABSOLUTE/);
  });

  // A drive-letter path is absolute only on Windows; elsewhere it would resolve
  // against the cwd — the defect the guard exists for.
  test("absolute paths in both shapes are accepted", () => {
    const shapes = ["/home/u/proj/.claude/concept-active.json"];
    if (process.platform === "win32") shapes.push("C:/proj/.claude/concept-active.json");
    for (const p of shapes) {
      expect(validate({ ...DEFAULTS, mode: "watch", port: 8883, state: p })).toBeNull();
    }
  });

  test.each(["interval", "grace", "tolerate", "timeout"])("a non-numeric --%s is rejected", key => {
    const opts = { ...DEFAULTS, mode: "watch", port: 8883, state: "/s", [key]: NaN };
    expect(validate(opts)).toBeTruthy();
  });

  test("a zero timeout is rejected — it would disable the request deadline", () => {
    expect(validate({ ...DEFAULTS, mode: "watch", port: 8883, state: "/s", timeout: 0 })).toBeTruthy();
  });
});

describe("parseArgs — odd argv", () => {
  test.each([
    ["a trailing flag with no value", ["--mode", "watch", "--port", "8883", "--state"]],
    ["a flag whose value is another flag", ["--mode", "watch", "--port", "8883", "--state", "--interval"]],
  ])("%s leaves state empty and is rejected", (_l, argv) => {
    const o = parseArgs(argv);
    expect(o.state).toBe("");
    expect(validate(o)).toBeTruthy();
  });

  test("a repeated --port takes the last value", () => {
    expect(parseArgs(["--port", "1111", "--port", "2222"]).port).toBe(2222);
  });

  test.each([["-1"], ["8883.5"], ["abc"], ["99999"]])("--port %s is rejected", raw => {
    const o = parseArgs(["--mode", "watch", "--state", "/s", "--port", raw]);
    expect(validate(o)).toMatch(/port/);
  });

  test("prototype keys cannot be injected as options", () => {
    const o = parseArgs(["--toString", "5", "--constructor", "7"]);
    expect(Object.prototype.hasOwnProperty.call(o, "toString")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(o, "constructor")).toBe(false);
  });
});

// #363 — the waker owns the monitoring duty the per-minute cron used to carry.
describe("run — waker owns cleanup, liveness and the structured exit (#363)", () => {
  /** Like harness(), but with a clock, a reopen spy and a readable state. */
  function watcher({ responses = [], state = "ok", liveness = 180, html = "docs/concepts/x.html", exists } = {}) {
    const calls = [];
    let clock = 1_000_000;
    let exit = null;
    const opts = { mode: "watch", port: 8883, state: "/proj/.claude/concept-active.json", ...DEFAULTS, liveness };
    const p = run(opts, {
      exists: exists || (() => true),
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      checkState: () => (typeof state === "function" ? state() : state),
      readState: () => ({ port: 8883, html_path: html }),
      reopen: (url) => { calls.push({ reopen: url }); },
      request: async (_port, reqPath, method) => {
        calls.push({ reqPath: reqPath.replace(/\?.*$/, ""), method });
        return responses.shift() ?? { ok: false, body: "" };
      },
      emit: (reason, detail = "") => { exit = reason + detail; return reason; },
    });
    return { done: p.then(() => exit), calls, tick: (ms) => { clock += ms; } };
  }
  const idle = (browser_ts) => ({ ok: true, body: JSON.stringify({ pending: false, version: 0, action: "", browser_ts }) });

  test("PENDING_SUBMISSION carries version and action on the exit line", async () => {
    const w = watcher({ responses: [{ ok: true, body: '{"pending": true, "version": 7, "action": "implement", "browser_ts": 1}' }] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=7 action=implement");
  });

  test("an odd action value is dropped from the line rather than echoed", async () => {
    const w = watcher({ responses: [{ ok: true, body: '{"pending": true, "version": 2, "action": "x y; rm", "browser_ts": 1}' }] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=2");
  });

  test.each([["gone", "STATE_GONE"], ["port-changed", "PORT_CHANGED"], ["html-gone", "HTML_GONE"]])(
    "cleanup verdict %s, held for --confirm polls → POST /shutdown, then exit %s",
    async (verdict, reason) => {
      const w = watcher({ state: verdict, responses: [idle(1), idle(1)] });
      await expect(w.done).resolves.toBe(reason);
      // Two ordinary polls while the verdict is being confirmed, then the
      // shutdown — never the shutdown on the first sighting.
      expect(w.calls.filter(c => c.reqPath === "/pending")).toHaveLength(DEFAULTS.confirm - 1);
      expect(w.calls.at(-1)).toEqual({ reqPath: "/shutdown", method: "POST" });
    }
  );

  test("a cleanup verdict on ONE poll is a rewrite window, not the end of the concept", async () => {
    // Claude rewrites the state file (baseline capture) and the page (every
    // round) mid-session; on Windows tmp+rename / mv leave a moment where
    // existsSync says no. That moment used to shut a live bridge down —
    // journal: shutdown/restore pairs minutes apart, page red in between.
    const verdicts = ["gone", "ok", "html-gone", "html-gone", "ok", "gone", "port-changed", "gone", "ok"];
    const w = watcher({
      state: () => verdicts.shift() ?? "ok",
      responses: [...Array(9).fill(idle(1)), { ok: true, body: '{"pending": true, "version": 1, "browser_ts": 1}' }],
    });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=1");
    expect(w.calls.some(c => c.reqPath === "/shutdown")).toBe(false);
  });

  test("the pulser never shuts the bridge down — cleanup is the waker's job", async () => {
    const calls = [];
    let reason = null;
    await run({ mode: "pulse", port: 8883, state: "/proj/.claude/concept-active.json", ...DEFAULTS }, {
      exists: () => true, sleep: async () => {}, checkState: () => "gone", now: () => 5, readBeat: () => ({ ts: 5 }), writeBeat: () => {},
      request: async (_p, reqPath, method) => { calls.push({ reqPath: reqPath.replace(/\?.*$/, ""), method }); return { ok: true, body: "" }; },
      emit: (r) => { reason = r; return r; },
    });
    expect(reason).toBe("STATE_GONE");
    expect(calls.every(c => c.reqPath === "/heartbeat")).toBe(true);
  });

  test("polls /pending with its waker id; the OLDER waker yields to a younger one (DUPLICATE_WAKER)", async () => {
    // Two wakers = two wakes for one submission (seen: two PENDING_SUBMISSION
    // lines 4 s apart). The younger belongs to the session that re-armed, so
    // the OLDER one is the ghost — and it must not POST /shutdown on its way
    // out: the bridge is the younger one's now.
    const younger = `${1_000_000 + 5000}-222`;
    const echo = (prev) => ({ ok: true, body: JSON.stringify({ pending: false, browser_ts: 1, prev_waker: prev }) });
    const w = watcher({ responses: [echo(null), echo(younger), echo(younger), echo(younger)] });
    await expect(w.done).resolves.toBe("DUPLICATE_WAKER");
    expect(w.calls.some(c => c.reqPath === "/shutdown")).toBe(false);
    expect(w.calls.filter(c => c.reqPath === "/pending")).toHaveLength(4);
  });

  test("a waker never yields to an OLDER sibling, and a pending submission outranks the duplicate check", async () => {
    const older = `${1_000_000 - 5000}-111`;
    const younger = `${1_000_000 + 5000}-222`;
    const echo = (prev, pending = false) => ({ ok: true, body: JSON.stringify({ pending, version: 3, browser_ts: 1, prev_waker: prev }) });
    const w = watcher({ responses: [echo(older), echo(older), echo(older), echo(younger), echo(younger), echo(younger, true)] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=3");
  });

  test("checkState: a state file whose html_path is gone → html-gone (watch mode only)", () => {
    const p = stateFile({ port: 8883, html_path: "docs/concepts/gone.html" });
    expect(checkState(p, 8883, () => false)).toBe("html-gone");
    expect(checkState(p, 8883, () => true)).toBe("ok");
    expect(checkState(p, 8883)).toBe("ok");                       // no exists → the pulser's old verdict
    const root = path.dirname(path.dirname(p));
    let asked = "";
    checkState(p, 8883, (f) => { asked = f; return true; });
    expect(asked).toBe(path.join(root, "docs/concepts/gone.html"));   // resolved against the project root
  });

  test("silence alone never reopens, even against a server without a tab registry", async () => {
    const responses = [];
    for (let i = 0; i < 60; i++) responses.push(idle(0));   // 60 × 20 s = 20 min, no tab ever polled
    responses.push({ ok: true, body: '{"pending": true, "version": 1, "action": "iterate"}' });
    const w = watcher({ responses });
    await w.done;
    expect(w.calls.some(c => c.reopen)).toBe(false);
  });

  test("a tab that keeps polling is never re-opened", async () => {
    let t = 1_000_000;
    const live = () => ({ ok: true, body: JSON.stringify({ pending: false, browser_ts: (t += 20_000) }) });
    const w = watcher({ responses: [live(), live(), live(), live(), live(), live(), live(), live(), live(), live(), live(), live(), { ok: true, body: '{"pending": true}' }] });
    await w.done;
    expect(w.calls.some(c => c.reopen)).toBe(false);
  });

  test("--liveness 0 switches the reopen off — even after a /bye", async () => {
    const bye = { ok: true, body: JSON.stringify({ pending: false, browser_ts: 1_000_000, browser_tabs: 0, browser_bye_ts: 1_000_000 + 1_000 }) };
    const w = watcher({ liveness: 0, responses: [...Array(8).fill(bye), { ok: true, body: '{"pending": true}' }] });
    await w.done;
    expect(w.calls.some(c => c.reopen)).toBe(false);
  });

  test("validate: liveness must be 0 or positive; parseArgs reads --liveness", () => {
    const base = { mode: "watch", port: 8883, state: path.resolve("/x/concept-active.json"), ...DEFAULTS };
    expect(validate({ ...base, liveness: -1 })).toMatch(/liveness/);
    expect(validate({ ...base, liveness: 0 })).toBeNull();
    expect(parseArgs(["--mode", "watch", "--port", "8883", "--state", "/x/s.json", "--liveness", "90"]).liveness).toBe(90);
    expect(parseArgs([]).liveness).toBe(900);
  });
});

describe("run — liveness tells a hidden tab from a closed one (#397)", () => {
  function watcher({ responses = [], liveness = DEFAULTS.liveness, html = "docs/concepts/x.html" } = {}) {
    const calls = [];
    let clock = 1_000_000;
    let exit = null;
    const opts = { mode: "watch", port: 8883, state: "/proj/.claude/concept-active.json", ...DEFAULTS, liveness };
    const p = run(opts, {
      exists: () => true,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      checkState: () => "ok",
      readState: () => ({ port: 8883, html_path: html }),
      reopen: (url) => { calls.push({ reopen: url }); },
      request: async (_port, reqPath, method) => {
        calls.push({ reqPath: reqPath.replace(/\?.*$/, ""), method });
        const next = responses.shift();
        return typeof next === "function" ? next(clock) : (next ?? { ok: false, body: "" });
      },
      emit: (reason, detail = "") => { exit = reason + detail; return reason; },
    });
    return { done: p.then(() => exit), calls, reopens: () => calls.filter(c => c.reopen).length };
  }
  const T0 = 1_000_000;
  const pend = { ok: true, body: '{"pending": true, "version": 1}' };
  /** A /pending body from the #397 server: tabs registered + bye stamp. */
  const poll = (browser_ts, browser_tabs, browser_bye_ts = 0) =>
    ({ ok: true, body: JSON.stringify({ pending: false, version: 0, action: "", browser_ts, browser_tabs, browser_bye_ts }) });

  test("REGRESSION: a registered tab silent for 5+ minutes (background throttling) is NEVER re-opened", async () => {
    // browser_ts frozen at T0 while one tab stays registered — the reported
    // storm: 180 s of silence used to open a fresh tab every few minutes.
    const responses = [];
    for (let i = 0; i < 60; i++) responses.push(poll(T0, 1)); // 60 × 20 s = 20 min of silence
    responses.push(pend);
    const w = watcher({ responses });
    expect(await w.done).toMatch(/PENDING_SUBMISSION/);
    expect(w.reopens()).toBe(0);
  });

  test("the last tab says /bye → exactly one reopen, after BYE_GRACE_MS, not before", async () => {
    // Tab polled at T0, closed at T0+10 s (bye), nothing since.
    const bye = T0 + 10_000;
    const responses = [poll(T0, 1)];
    for (let i = 0; i < 12; i++) responses.push(poll(T0, 0, bye)); // t=T0+20 s … T0+240 s
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(1);
    const firstReopenIdx = w.calls.findIndex(c => c.reopen);
    const pendingPollsBefore = w.calls.slice(0, firstReopenIdx).filter(c => c.reqPath === "/pending").length;
    // bye+120 s = T0+130 s is first reached at poll 8 (t=T0+140 s) and needs a
    // second confirming closed poll: fired on poll 9 (t=T0+160 s), not earlier.
    expect(pendingPollsBefore).toBe(9);
  });

  test("a throttled tab that returns late (poll every ~100 s after a sibling's bye) never reopens", async () => {
    const bye = T0 + 10_000;
    const responses = [poll(T0, 1)];
    // Sibling/verification tab said bye; the registry shows 0 tabs and no poll
    // since, then the throttled tab polls again 100 s after the bye (< grace).
    for (let i = 0; i < 5; i++) responses.push(poll(T0, 0, bye));          // t up to T0+100 s
    for (let i = 0; i < 8; i++) responses.push(poll(T0 + 110_000, 1, bye)); // back, registered
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("a verification tab's bye with a real tab alive never reopens", async () => {
    const responses = [poll(T0, 1)];
    for (let i = 0; i < 20; i++) responses.push(poll(T0 + 5_000, 1, T0 + 30_000)); // bye newer than last poll, but a tab is registered
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("a single closed poll that flips back (late tab) does not count toward the confirmation", async () => {
    const bye = T0 + 10_000;
    const responses = [poll(T0, 1)];
    for (let i = 0; i < 7; i++) responses.push(poll(T0, 0, bye));          // up to t=T0+140 s: one closed verdict
    responses.push(poll(T0 + 150_000, 1, bye));                             // tab back
    for (let i = 0; i < 4; i++) responses.push(poll(T0 + 150_000, 1, bye));
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("a reload (bye immediately followed by the fresh load's poll) never reopens", async () => {
    // pagehide fires on reload too; the new document registers within a
    // second, so browser_ts advances past the bye and a tab is registered again.
    const responses = [
      poll(T0, 1),
      poll(T0 + 21_000, 1, T0 + 20_500),   // bye at 20.5 s, new tab polled at 21 s
      poll(T0 + 41_000, 1, T0 + 20_500),
      poll(T0 + 61_000, 1, T0 + 20_500),
      poll(T0 + 81_000, 1, T0 + 20_500),
      poll(T0 + 101_000, 1, T0 + 20_500),
      pend,
    ];
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("bye from one tab while another is still registered does not reopen", async () => {
    const responses = [];
    for (let i = 0; i < 12; i++) responses.push(poll(T0, 1, T0 + 5_000)); // 4 min: tab A said bye, tab B registered but throttled
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("REGRESSION: sleeping tabs dropped from the registry are never re-opened (duplicate tabs)", async () => {
    // Edge's Sleeping Tabs freeze a background tab, heartbeat Worker included;
    // after TAB_STALE_MS the server forgets it → browser_tabs 0, browser_ts
    // frozen, the last bye (a reload long ago) predates the last poll. The
    // old silence rule opened a fresh tab here every 15 min: 4 and 6 tabs for
    // two concepts after a few hours.
    const responses = [];
    for (let i = 0; i < 540; i++) responses.push(poll(T0, 0, T0 - 60_000)); // 540 × 20 s = 3 h
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("a new waker against the same closed page reopens it only after a bye that follows the last poll", async () => {
    // A waker restart (every submission, every session start) has no memory;
    // the bye stamp is what keeps the verdict from repeating: a tab that
    // registered after the reopen moved browser_ts past the bye.
    const responses = [];
    for (let i = 0; i < 10; i++) responses.push(poll(T0 + 90_000, 0, T0 + 1_000)); // reopened tab polled at +90 s, then slept
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(0);
  });

  test("after a reopen, a tab registering again re-arms; a later bye reopens once more", async () => {
    // Polls land every 20 s from T0: poll n is at T0 + 20 s × (n − 1).
    const bye1 = T0 + 1_000, bye2 = T0 + 235_000;
    const responses = [];
    for (let i = 0; i < 9; i++) responses.push(poll(T0, 0, bye1));                  // polls 1–9 → reopen #1 at poll 9 (T0+160 s)
    responses.push(poll(T0 + 170_000, 1, bye1), poll(T0 + 190_000, 1, bye1));       // the reopened tab is registered → re-arm
    for (let i = 0; i < 12; i++) responses.push(poll(T0 + 230_000, 0, bye2));       // closed again (bye at 235 s) → reopen #2 once
    responses.push(pend);
    const w = watcher({ responses });
    await w.done;
    expect(w.reopens()).toBe(2);
  });

  test("DEFAULTS.liveness stays 900 (on) and BYE_GRACE_MS 120 s", () => {
    expect(DEFAULTS.liveness).toBe(900);
    expect(BYE_GRACE_MS).toBe(120_000);
    expect(parseArgs([]).liveness).toBe(900);
  });
});


// #417 — a state file another session owns is not this watcher's to judge:
// it must never turn into STATE_GONE / PORT_CHANGED and never a /shutdown.
describe("checkState — a foreign owner's file is left alone (#417)", () => {
  test("port mismatch + different owner → ok (keep running)", () => {
    expect(checkState(stateFile({ port: 9001, owner: "bbbb2222" }), 8883, undefined, "aaaa1111")).toBe("ok");
  });

  test("port mismatch + same owner → port-changed (our own concept moved on)", () => {
    expect(checkState(stateFile({ port: 9001, owner: "aaaa1111" }), 8883, undefined, "aaaa1111")).toBe("port-changed");
  });

  test("no owner on either side → port-changed as before", () => {
    expect(checkState(stateFile({ port: 9001 }), 8883, undefined, "aaaa1111")).toBe("port-changed");
    expect(checkState(stateFile({ port: 9001, owner: "bbbb2222" }), 8883)).toBe("port-changed");
  });

  test("parseArgs reads --owner", () => {
    expect(parseArgs(["--mode", "pulse", "--port", "8883", "--state", "/s", "--owner", "aaaa1111"]).owner).toBe("aaaa1111");
  });
});

describe("run — a second concept in the same directory replaces the state file", () => {
  const root = path.join(os.tmpdir(), "two-proj");
  const page = (n) => path.join(root, "docs", "concepts", `${n}.html`);
  const file = (port, owner, n) => ({ port, owner, html_path: `docs/concepts/${n}.html` });
  function first(mode, answers) {
    let clock = 1_000_000, poll = 0;
    const reopened = [];
    let exit = null;
    const done = run({ mode, state: path.join(root, ".claude", "concept-active.json"), ...DEFAULTS, port: 8883, owner: "aaaa1111" }, {
      exists: () => true, sleep: async (ms) => { clock += ms; }, now: () => clock, checkState: () => "ok",
      readBeat: () => ({ ts: clock, woke_version: null }), writeBeat: () => {},
      // The first poll reads our own file, every later one the second concept's.
      readState: () => (poll === 0 ? file(8883, "aaaa1111", "a") : file(8884, "bbbb2222", "b")),
      reopen: (url) => reopened.push(url),
      request: async () => { const a = answers[poll++]; return a ? { ok: true, body: JSON.stringify({ html_path: page("a"), ...a(clock) }) } : { ok: true, body: JSON.stringify({ html_path: page("b") }) }; },
      emit: (reason, detail = "") => { exit = reason + detail; return reason; },
    }).then(() => exit);
    return { done, reopened, polls: () => poll };
  }
  const idle = () => ({ pending: false, version: 0, browser_tabs: 1 });

  test("the first concept's waker keeps watching and wakes for its submission", async () => {
    await expect(first("watch", [idle, idle, idle, () => ({ pending: true, version: 3, action: "iterate" })]).done)
      .resolves.toBe("PENDING_SUBMISSION version=3 action=iterate");
  });

  test("its pulser keeps beating until the bridge itself serves another page", async () => {
    const w = first("pulse", [idle, idle, idle]);
    await expect(w.done).resolves.toBe("FOREIGN_BRIDGE port=8883");
    expect(w.polls()).toBe(4);
  });

  test("a closed tab reopens the first concept's own page", async () => {
    const closed = () => ({ pending: false, version: 0, browser_tabs: 0, browser_ts: 1, browser_bye_ts: 2 });
    const w = first("watch", [idle, closed, closed, () => ({ pending: true, version: 1 })]);
    await w.done;
    expect(w.reopened).toEqual(["http://localhost:8883/docs/concepts/a.html"]);
  });
});

describe("run — a foreign bridge on a reused port (C1)", () => {
  const STATE = path.join(os.tmpdir(), "c1-proj", ".claude", "concept-active.json");
  const OURS = path.join(os.tmpdir(), "c1-proj", "docs", "concepts", "x.html");
  const THEIRS = path.join(os.tmpdir(), "other-proj", "docs", "concepts", "y.html");
  function watcher({ mode = "watch", responses = [], state = "ok" }) {
    const calls = [];
    let clock = 1_000_000;
    let exit = null;
    const opts = { mode, port: 8883, state: STATE, ...DEFAULTS, liveness: 0 };
    const p = run(opts, {
      exists: () => true,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      checkState: () => state,
      readState: () => ({ port: 8883, html_path: "docs/concepts/x.html" }),
      reopen: () => {},
      request: async (_port, reqPath, method) => {
        calls.push({ reqPath: reqPath.replace(/\?.*$/, ""), method });
        return responses.shift() ?? { ok: false, body: "" };
      },
      emit: (reason, detail = "") => { exit = reason + detail; return reason; },
    });
    return { done: p.then(() => exit), calls };
  }

  test("isForeignBridge: only positive evidence of a different concept counts", () => {
    expect(isForeignBridge(THEIRS, STATE, "docs/concepts/x.html")).toBe(true);
    expect(isForeignBridge(OURS, STATE, "docs/concepts/x.html")).toBe(false);
    expect(isForeignBridge(undefined, STATE, "docs/concepts/x.html")).toBe(false);   // older server
    expect(isForeignBridge(null, STATE, "docs/concepts/x.html")).toBe(false);
    expect(isForeignBridge(THEIRS, STATE, "")).toBe(false);                          // no html in state
  });

  test("waker: a foreign PENDING is not a wake — FOREIGN_BRIDGE, no /shutdown", async () => {
    const w = watcher({ responses: [{ ok: true, body: JSON.stringify({ pending: true, version: 5, html_path: THEIRS }) }] });
    await expect(w.done).resolves.toBe("FOREIGN_BRIDGE port=8883");
    expect(w.calls.some(c => c.reqPath === "/shutdown")).toBe(false);
  });

  test("waker: our own bridge still wakes PENDING_SUBMISSION", async () => {
    const w = watcher({ responses: [{ ok: true, body: JSON.stringify({ pending: true, version: 5, html_path: OURS }) }] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=5");
  });

  test("pulser: stops heartbeating a foreign bridge", async () => {
    const w = watcher({ mode: "pulse", responses: [{ ok: true, body: JSON.stringify({ ok: true, html_path: THEIRS }) }] });
    await expect(w.done).resolves.toBe("FOREIGN_BRIDGE port=8883");
    expect(w.calls.filter(c => c.reqPath === "/heartbeat")).toHaveLength(1);
  });

  test("waker cleanup exit skips /shutdown when /identity names another concept", async () => {
    const w = watcher({
      state: "port-changed",
      responses: [
        { ok: false, body: "" }, { ok: false, body: "" },
        { ok: true, body: JSON.stringify({ html_path: THEIRS }) },
      ],
    });
    await expect(w.done).resolves.toBe("PORT_CHANGED bridge=foreign");
    expect(w.calls.map(c => c.reqPath)).toContain("/identity");
    expect(w.calls.some(c => c.reqPath === "/shutdown")).toBe(false);
  });

  test("waker cleanup exit still shuts down our own bridge", async () => {
    const w = watcher({
      state: "html-gone",
      responses: [
        { ok: false, body: "" }, { ok: false, body: "" },
        { ok: true, body: JSON.stringify({ html_path: OURS }) },
      ],
    });
    await expect(w.done).resolves.toBe("HTML_GONE");
    expect(w.calls.some(c => c.reqPath === "/shutdown")).toBe(true);
  });
});

describe("pulser as the waker's safety net (no backstop cron)", () => {
  const pending = (v = 3) => ({ ok: true, body: JSON.stringify({ pending: true, version: v, action: "iterate" }) });
  const beatOk = { ok: true, body: "{}" };
  // pulser poll order per iteration: POST /heartbeat, then (stale beat) GET /pending
  test("stale beat + pending on two polls => WAKER_MISSING exit with version and action", async () => {
    const h = harness({ mode: "pulse", state: "ok", beat: () => null, responses: [beatOk, pending(), beatOk, pending()] });
    await expect(h.done).resolves.toBe("WAKER_MISSING");
    expect(h.requests().filter(c => c.reqPath === "/pending")).toHaveLength(2);
  });
  test("one pending poll alone does not wake (confirm = 2)", async () => {
    const h = harness({ mode: "pulse", state: "ok", beat: () => null, stopAfter: 2, confirm: 1,
      responses: [beatOk, pending(), beatOk, { ok: true, body: JSON.stringify({ pending: false }) }] });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });
  test("fresh waker beat => the pulser never polls /pending", async () => {
    const h = harness({ mode: "pulse", state: "ok", stopAfter: 3, confirm: 1, responses: () => beatOk });
    await h.done;
    expect(h.requests().some(c => c.reqPath === "/pending")).toBe(false);
  });
  test("waker already woke the session for this version => no second wake", async () => {
    const h = harness({ mode: "pulse", state: "ok", stopAfter: 3, confirm: 1,
      beat: () => ({ ts: 0, woke_version: 3 }),
      responses: () => pending(3) });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });
  test("a newer version than the one the waker woke for still wakes", async () => {
    const h = harness({ mode: "pulse", state: "ok", beat: () => ({ ts: 0, woke_version: 3 }),
      responses: [beatOk, pending(4), beatOk, pending(4)] });
    await expect(h.done).resolves.toBe("WAKER_MISSING");
  });
  test("waker stamps its beat every poll and records the version it woke for", async () => {
    const beats = [];
    const h = harness({ mode: "watch", state: "ok", beats, responses: [{ ok: true, body: JSON.stringify({ pending: true, version: 7, action: "iterate" }) }] });
    await expect(h.done).resolves.toBe("PENDING_SUBMISSION");
    expect(beats[0]).toMatchObject({ woke_version: null });
    expect(beats[beats.length - 1].woke_version).toBe(7);
  });

  test("WAKER_MISSING spawns one successor pulser before the emit, with woke_version in the beat", async () => {
    const order = [], beats = [];
    let spawned = 0;
    const h = harness({ mode: "pulse", state: "ok", beat: () => null, beats, order, spawnSuccessor: () => { spawned++; },
      responses: [beatOk, pending(7), beatOk, pending(7)] });
    await expect(h.done).resolves.toBe("WAKER_MISSING");
    expect(spawned).toBe(1);
    expect(order).toEqual(["spawn", "emit"]);
    expect(beats[beats.length - 1]).toMatchObject({ woke_version: 7 });
  });
  test("the successor sees the woken beat and does not re-emit the same version", async () => {
    const h = harness({ mode: "pulse", state: "ok", stopAfter: 4, confirm: 1,
      beat: () => ({ ts: 0, woke_version: 7 }), responses: () => pending(7) });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });
  test("a successor never emits WAKER_MISSING and never spawns another successor", async () => {
    let spawned = 0;
    const h = harness({ mode: "pulse", state: "ok", beat: () => null, successor: "1-1", spawnSuccessor: () => { spawned++; },
      stopAfter: 8, confirm: 1, responses: () => pending(7) });
    await expect(h.done).resolves.toBe("STATE_GONE");
    expect(spawned).toBe(0);
  });
  test("a successor yields at once to a sibling pulser, but not to its parent's echo", async () => {
    let n = 0;
    const h = harness({ mode: "pulse", state: "ok", successor: "1-1", stopAfter: 20, confirm: 1,
      responses: () => ({ ok: true, body: JSON.stringify({ pending: false, prev_pulser: ++n <= 2 ? "1-1" : "5-9" }) }) });
    await expect(h.done).resolves.toBe("DUPLICATE_PULSER");
    expect(n).toBe(3);
  });
  test("no successor is spawned when the pending version is not an integer", async () => {
    let spawned = 0;
    const noVersion = { ok: true, body: JSON.stringify({ pending: true, action: "iterate" }) };
    const h = harness({ mode: "pulse", state: "ok", beat: () => null, spawnSuccessor: () => { spawned++; },
      responses: [beatOk, noVersion, beatOk, noVersion] });
    await expect(h.done).resolves.toBe("WAKER_MISSING");
    expect(spawned).toBe(0);
  });
  test("parseArgs reads --successor <parentId>", () => {
    expect(parseArgs(["--mode", "pulse", "--successor", "12-34"]).successor).toBe("12-34");
    expect(parseArgs(["--mode", "pulse"]).successor).toBeUndefined();
  });
  test("a successor survives the predecessor's id echoed once and ends on STATE_GONE", async () => {
    let n = 0;
    const h = harness({ mode: "pulse", state: "ok", stopAfter: 6, confirm: 1,
      beat: () => ({ ts: 0, woke_version: 7 }),
      responses: () => ({ ok: true, body: JSON.stringify(++n <= 2 ? { pending: false, prev_pulser: "1-1" } : { pending: false }) }) });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });
  test("child process: claude_ts keeps advancing after the WAKER_MISSING exit line", async () => {
    const http = await import("node:http");
    const { spawn } = await import("node:child_process");
    let heartbeats = 0;
    const server = http.createServer((req, res) => {
      if (req.url.startsWith("/heartbeat")) heartbeats++;
      res.setHeader("content-type", "application/json");
      res.end(req.url.startsWith("/pending") ? JSON.stringify({ pending: true, version: 9, action: "review" }) : "{}");
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const state = stateFile({ port, html_path: "/x.html", owner: "t" });
    const script = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, "$1")), "concept-watch.js");
    const args = [script, "--mode", "pulse", "--port", String(port), "--state", state, "--interval", "0.2", "--timeout", "2"];
    let out = "";
    const child = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    child.stdout.on("data", d => { out += d; });
    await new Promise(r => child.on("exit", r));
    try {
      expect(out).toContain("PULSER_EXIT reason=WAKER_MISSING version=9 action=review");
      const atExit = heartbeats;
      await new Promise(r => setTimeout(r, 1500));
      expect(heartbeats).toBeGreaterThan(atExit + 2);
    } finally {
      fs.rmSync(state);   // successor ends on STATE_GONE
      await new Promise(r => setTimeout(r, 1200));
      server.close();
    }
  }, 20000);
});

describe("reopenCommand", () => {
  test("Windows re-opens minimized so the window does not take focus", () => {
    const { cmd, args, verbatim } = reopenCommand("http://localhost:1/x.html", "win32", { id: "edge", exe: "C:\\e\\msedge.exe" });
    expect(cmd).toBe("cmd.exe");
    expect(verbatim).toBe(true);
    expect(args).toEqual(["/c", "start", '""', "/min", "msedge", '"http://localhost:1/x.html"']);
  });
  test("the user's browser is the one re-opened; in-app re-opens nothing", () => {
    const chrome = { id: "chrome", exe: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" };
    expect(reopenCommand("u", "win32", chrome).args).toEqual(["/c", "start", '""', "/min", '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"', '"u"']);
    // #1293: macOS re-opens in the background (open -g), like /min on Windows.
    expect(reopenCommand("u", "darwin", chrome)).toEqual({ cmd: "open", args: ["-g", "-a", "Google Chrome", "u"], verbatim: false });
    expect(reopenCommand("u", "linux", { id: "firefox", exe: "/usr/bin/firefox" })).toEqual({ cmd: "/usr/bin/firefox", args: ["u"], verbatim: false });
    expect(reopenCommand("u", "win32", { id: "in-app", exe: "" })).toBe(null);
    // In-app only because no browser was found: the waker has no pane, the OS opener re-opens as before.
    expect(reopenCommand("u", "darwin", { id: "in-app", exe: "", fallback: true })).toEqual({ cmd: "open", args: ["u"], verbatim: false });
    expect(reopenCommand("u", "linux", { id: "in-app", exe: "", fallback: true })).toEqual({ cmd: "xdg-open", args: ["u"], verbatim: false });
  });
});

// A finalize keeps its submission pending until the close-out's /reset, which
// is ~15 minutes of follow-ups and ship later. A waker re-armed for that run
// used to exit PENDING_SUBMISSION for the SAME version on its first poll, so a
// "Nachbessern" sent meanwhile found nobody waiting.
describe("run — waker re-armed during a close-out (--hold-version)", () => {
  function watcher({ responses = [], holdVersion = 0 } = {}) {
    const calls = [];
    const beats = [];
    let clock = 1_000_000;
    let exit = null;
    const opts = { mode: "watch", port: 8883, state: "/proj/.claude/concept-active.json", ...DEFAULTS, holdVersion };
    const p = run(opts, {
      exists: () => true,
      sleep: async (ms) => { clock += ms; },
      now: () => clock,
      checkState: () => "ok",
      readState: () => ({ port: 8883, html_path: "docs/concepts/x.html" }),
      readBeat: () => null,
      writeBeat: (_s, _p, b) => { beats.push(b); },
      reopen: (url) => { calls.push({ reopen: url }); },
      request: async (_port, reqPath, method) => {
        calls.push({ reqPath: reqPath.replace(/\?.*$/, ""), method });
        const next = responses.shift();
        return typeof next === "function" ? next(clock) : (next ?? { ok: false, body: "" });
      },
      emit: (reason, detail = "") => { exit = reason + detail; return reason; },
    });
    return { done: p.then(() => exit), calls, beats, polls: () => calls.filter(c => c.reqPath === "/pending").length };
  }
  const pend = (version, action = "finalize", extra = {}) => ({ ok: true, body: JSON.stringify({ pending: true, version, action, browser_ts: 1, ...extra }) });
  const idle = { ok: true, body: JSON.stringify({ pending: false, version: 2, action: "", browser_ts: 1 }) };

  test("parseArgs reads --hold-version; validate rejects a negative or fractional one", () => {
    const o = parseArgs(["--mode", "watch", "--port", "8883", "--state", "/s/concept-active.json", "--hold-version", "2"]);
    expect(o.holdVersion).toBe(2);
    expect(validate(o)).toBeNull();
    expect(DEFAULTS.holdVersion).toBe(0);
    expect(validate({ ...o, holdVersion: -1 })).toBeTruthy();
    expect(validate({ ...o, holdVersion: 1.5 })).toBeTruthy();
  });

  test("without the hold a re-armed waker exits for the version being processed (the bug)", async () => {
    const w = watcher({ responses: [pend(2)] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=2 action=finalize");
    expect(w.polls()).toBe(1);
  });

  test("the held version does not wake; a newer submission does", async () => {
    const w = watcher({ holdVersion: 2, responses: [pend(2), pend(2), pend(2), pend(3, "refine")] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=3 action=refine");
    expect(w.polls()).toBe(4);
  });

  test("after the close-out's /reset it watches on like any waker", async () => {
    const w = watcher({ holdVersion: 2, responses: [pend(2), idle, idle, pend(3, "iterate")] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=3 action=iterate");
    expect(w.polls()).toBe(4);
  });

  test("the hold names ONE version: another pending version wakes at once", async () => {
    const w = watcher({ holdVersion: 5, responses: [pend(2)] });
    await expect(w.done).resolves.toBe("PENDING_SUBMISSION version=2 action=finalize");
  });

  test("the held version is stamped as woken, so the pulser's safety net stays quiet for it", async () => {
    const w = watcher({ holdVersion: 2, responses: [pend(2), pend(2), pend(3)] });
    await w.done;
    // First beat of the loop knows nothing yet; from the first held poll on it carries 2.
    expect(w.beats[0].woke_version).toBeNull();
    expect(w.beats.slice(1, -1).every(b => b.woke_version === 2)).toBe(true);
    expect(w.beats.at(-1).woke_version).toBe(3);
  });

  test("no page reopen while the close-out runs, even after the last tab said /bye", async () => {
    // Closed verdict on every poll: no tab registered, a /bye after the last
    // poll, older than BYE_GRACE_MS. Outside a hold this reopens the page once.
    const closed = (version) => (clock) => pend(version, "finalize", { browser_ts: 1, browser_tabs: 0, browser_bye_ts: clock - BYE_GRACE_MS - 1 });
    const held = watcher({ holdVersion: 2, responses: [closed(2), closed(2), closed(2), closed(2), pend(3)] });
    await held.done;
    expect(held.calls.filter(c => c.reopen)).toHaveLength(0);
  });

  test("an older waker still yields to a younger one while holding (no double watch)", async () => {
    const younger = `${1_000_000 + 5000}-222`;
    const echo = () => pend(2, "finalize", { prev_waker: younger });
    const w = watcher({ holdVersion: 2, responses: [pend(2), echo(), echo(), echo()] });
    await expect(w.done).resolves.toBe("DUPLICATE_WAKER");
  });
});

describe("run — owner liveness (#1246)", () => {
  test("pulser exits OWNER_GONE once the owning Claude pid is gone, without another heartbeat", async () => {
    let polls = 0;
    const beat = { ok: true, body: "{}" };
    const h = harness({ mode: "pulse", state: "ok", responses: () => beat, ownerPid: 4242, ownerAlive: () => ++polls <= 2 });
    await expect(h.done).resolves.toBe("OWNER_GONE");
    // Two heartbeats, then only the owner-gone mark (#1295) — no third heartbeat.
    expect(h.requests().map((c) => [c.method, c.reqPath])).toEqual([["POST", "/heartbeat"], ["POST", "/heartbeat"], ["POST", "/owner-gone"]]);
    expect(h.detail()).toBe("");
  });
  test("#1295: a dead owner with a submission already pending is not a silent OWNER_GONE", async () => {
    const gone = { ok: true, body: JSON.stringify({ ok: true, pending: true, version: 7, action: "implement" }) };
    for (const mode of ["watch", "pulse"]) {
      const h = harness({ mode, state: "ok", responses: [gone], ownerPid: 4242, ownerAlive: () => false });
      await expect(h.done).resolves.toBe("OWNER_GONE");
      expect(h.detail()).toBe(" pending=true version=7 action=implement");
      // The probe never stamps "picked up": no GET /pending, only the owner-gone mark.
      expect(h.requests().map((c) => [c.method, c.reqPath])).toEqual([["POST", "/owner-gone"]]);
    }
  });
  test("#1295: a dead owner with a pending submission resumes the owning session once (pulser and waker share one claim)", async () => {
    const gone = () => ({ ok: true, body: JSON.stringify({ ok: true, pending: true, version: 7, action: "implement" }) });
    const calls = [];
    let claimed = false;
    const resumeConcept = (a) => { calls.push(a); if (claimed) return { ok: false, why: "already-resumed" }; claimed = true; return { ok: true }; };
    const details = [];
    for (const mode of ["watch", "pulse"]) {
      const h = harness({ mode, state: "ok", responses: [gone()], ownerPid: 4242, ownerAlive: () => false, session: "sess-1", resumeConcept });
      await expect(h.done).resolves.toBe("OWNER_GONE");
      details.push(h.detail());
    }
    expect(calls).toEqual([
      { sessionId: "sess-1", cwd: "/repo", version: 7, action: "implement" },
      { sessionId: "sess-1", cwd: "/repo", version: 7, action: "implement" },
    ]);
    expect(details).toEqual([" pending=true version=7 action=implement resumed=true", " pending=true version=7 action=implement"]);
  });
  test("#1295: nothing pending never resumes", async () => {
    const calls = [];
    const h = harness({ mode: "watch", state: "ok", responses: [{ ok: true, body: JSON.stringify({ ok: true, pending: false, version: 3 }) }], ownerPid: 4242, ownerAlive: () => false, session: "sess-1", resumeConcept: (a) => { calls.push(a); return { ok: true }; } });
    await expect(h.done).resolves.toBe("OWNER_GONE");
    expect(calls).toEqual([]);
  });
  test("parseArgs reads --session", () => {
    expect(parseArgs(["--mode", "watch", "--session", "abc-1"]).session).toBe("abc-1");
  });
  test("#1295: nothing pending, or an older bridge without /owner-gone, stays a plain OWNER_GONE", async () => {
    for (const res of [{ ok: true, body: JSON.stringify({ ok: true, pending: false, version: 3 }) }, { ok: false, body: "" }]) {
      const h = harness({ mode: "watch", state: "ok", responses: [res], ownerPid: 4242, ownerAlive: () => false });
      await expect(h.done).resolves.toBe("OWNER_GONE");
      expect(h.detail()).toBe("");
    }
  });
  test("without an owner pid nothing changes", async () => {
    const beat = { ok: true, body: "{}" };
    const h = harness({ mode: "pulse", state: "ok", responses: () => beat, stopAfter: 4, ownerAlive: () => false });
    await expect(h.done).resolves.toBe("STATE_GONE");
  });
  test("parseArgs reads --owner-pid", () => {
    expect(parseArgs(["--mode", "pulse", "--owner-pid", "77"]).ownerPid).toBe(77);
  });
});

describe("run — waker relays a cleanup page to the gate (#1273)", () => {
  function gateHarness(responses, gateConfirm) {
    const reasons = [];
    const p = run({ mode: "watch", port: 8883, state: "/fake/concept-active.json", ...DEFAULTS, gateSession: "S-1" }, {
      exists: () => true, sleep: async () => {}, now: () => 1_000_000,
      readBeat: () => ({ ts: 1_000_000, woke_version: null }), writeBeat: () => {},
      checkState: () => "ok",
      request: async (_port, reqPath) => responses[reqPath.replace(/\?.*$/, "")] ?? { ok: false, body: "" },
      gateConfirm,
      emit: (r) => { reasons.push(r); return r; },
    });
    return p.then(() => reasons);
  }

  test("a submission hands the decisions to the gate for the named session before the wake", async () => {
    const seen = [];
    const reasons = await gateHarness({
      "/pending": { ok: true, body: '{"pending": true, "version": 2}' },
      "/decisions": { ok: true, body: '{"submitted": true, "decisions": [{"kind": "branch", "branch": "feat/x", "choice": "Entfernen"}]}' },
    }, (sid, payload) => seen.push([sid, payload.decisions[0].branch]));
    expect(reasons).toEqual(["PENDING_SUBMISSION"]);
    expect(seen).toEqual([["S-1", "feat/x"]]);
  });

  test("a payload without submitted:true is never relayed (an open page confirms nothing)", async () => {
    const seen = [];
    await gateHarness({
      "/pending": { ok: true, body: '{"pending": true, "version": 2}' },
      "/decisions": { ok: true, body: '{"submitted": false, "decisions": [{"kind": "branch", "branch": "feat/x", "choice": "Entfernen"}]}' },
    }, (sid, payload) => seen.push(sid));
    expect(seen).toEqual([]);
  });

  test("a failing /decisions or gate never blocks the wake", async () => {
    const reasons = await gateHarness({
      "/pending": { ok: true, body: '{"pending": true, "version": 2}' },
      "/decisions": { ok: true, body: '{"decisions": []}' },
    }, () => { throw new Error("boom"); });
    expect(reasons).toEqual(["PENDING_SUBMISSION"]);
  });
});
