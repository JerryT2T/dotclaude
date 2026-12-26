/**
 * burn-activity.js — one burn activity per machine: the PC question is asked
 * once, burn sessions share the account, non-burn sessions are told apart,
 * and a paused burn keeps the shutdown watcher waiting.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as pjoin } from "node:path";
import ba from "./burn-activity.js";

const T0 = Date.parse("2026-12-06T22:00:00.000Z");
const MIN = 60_000;
let dir;
let file;
const at = (min) => T0 + min * MIN;
const opts = (min, extra = {}) => ({ now: at(min), file, alive: null, watcher: () => false, ...extra });

beforeEach(() => {
  dir = mkdtempSync(pjoin(tmpdir(), "burn-activity-"));
  file = pjoin(dir, "burn-activity.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the PC question is asked once per activity", () => {
  test("the first session asks, a second one joining meanwhile does not", () => {
    const a = ba.join({ session: "A", ...opts(0) });
    expect(a).toMatchObject({ ok: true, fresh: true, pc: null, askPc: true, peers: 0 });
    const b = ba.join({ session: "B", ...opts(1) });
    expect(b).toMatchObject({ fresh: false, pc: null, askPc: false, askedBy: "A", peers: 1 });
    expect(b.id).toBe(a.id);
  });

  test("an asker that never recorded an answer loses its claim after a few minutes", () => {
    ba.join({ session: "A", ...opts(0) });
    expect(ba.join({ session: "B", ...opts(5) }).askPc).toBe(true);
  });

  test("the recorded answer is what every later session reads", () => {
    ba.join({ session: "A", ...opts(0) });
    expect(ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "A", ...opts(1) })).toMatchObject({ changed: true, pc: { choice: "on", by: "A", source: "answer" } });
    const b = ba.join({ session: "B", ...opts(30) });
    expect(b.askPc).toBe(false);
    expect(b.pc).toMatchObject({ choice: "on", source: "answer" });
  });

  test("no answer → the default is PC off; a later explicit answer replaces it, a later default never replaces an answer", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.pc({ set: "off", source: "default", session: "A", ...opts(2) });
    expect(ba.pc({ ...opts(3) }).pc).toMatchObject({ choice: "off", source: "default" });
    const answered = ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "B", ...opts(4) });
    expect(answered).toMatchObject({ changed: true, kept: false });
    const late = ba.pc({ set: "off", source: "default", session: "C", ...opts(5) });
    expect(late).toMatchObject({ changed: false, kept: true });
    expect(late.pc).toMatchObject({ choice: "on", by: "B" });
  });

  test("two words of the user: the later one counts — 'doch anlassen' is an answer too", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.pc({ set: "off", source: "answer", session: "A", ...opts(1) });
    expect(ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "B", ...opts(2) })).toMatchObject({ changed: true, pc: { choice: "on", by: "B" } });
    // a prompt's phrase is weaker than a given answer, and replaces an earlier phrase
    expect(ba.pc({ set: "off", source: "preset", session: "C", ...opts(3) }).pc.choice).toBe("on");
    ba.hardness({ set: "all", source: "preset", session: "A", ...opts(4) });
    expect(ba.hardness({ set: "expiring", source: "preset", session: "B", ...opts(5) }).hardness.choice).toBe("expiring");
    // a default never replaces a default
    const d = pjoin(dir, "d.json");
    ba.pc({ set: "off", source: "default", ...opts(0, { file: d }) });
    expect(ba.pc({ set: "on", source: "default", ...opts(1, { file: d }) }).pc.choice).toBe("off");
  });

  test("yesterday's activity decides nothing today: a decision recorded before the first join starts the new one", () => {
    // burn mode records what the prompt says BEFORE it joins. On the stale file
    // of last night that kept the old activity alive, and last night's answer
    // beat today's "PC anlassen" (redteam 5, 2026-12-06).
    const a = ba.join({ session: "A", ...opts(0) });
    ba.pc({ set: "off", source: "answer", session: "A", ...opts(1) });
    ba.hardness({ set: "all", source: "preset", session: "A", ...opts(1) });
    ba.leave({ session: "A", ...opts(60) });
    const next = 24 * 60;
    expect(ba.pc({ set: "on", source: "preset", session: "B", ...opts(next) })).toMatchObject({ changed: true, pc: { choice: "on", source: "preset" } });
    const b = ba.join({ session: "B", ...opts(next + 1) });
    expect(b).toMatchObject({ fresh: false, askPc: false, pc: { choice: "on" }, hardness: null });
    expect(b.id).not.toBe(a.id);
  });

  test("'PC anlassen' from the user stops a shutdown watcher that is already waiting; a default or 'ausmachen' stops nothing", () => {
    let stopped = 0;
    const stopWatcher = () => { stopped += 1; return true; };
    ba.join({ session: "A", ...opts(0) });
    expect(ba.pc({ set: "off", source: "default", session: "A", stopWatcher, ...opts(2) }).watcherCancelled).toBeUndefined();
    // the answer comes after the minute: the burn runs, the watcher is armed
    expect(ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "A", stopWatcher, ...opts(5) })).toMatchObject({ changed: true, watcherCancelled: true });
    expect(stopped).toBe(1);
    expect(ba.pc({ set: "on", source: "default", session: "B", stopWatcher, ...opts(6) }).watcherCancelled).toBeUndefined();
    expect(ba.pc({ set: "off", source: "answer", session: "A", stopWatcher, ...opts(7) }).watcherCancelled).toBeUndefined();
    expect(stopped).toBe(1);
    // a phrase that only implies the PC ("bin gleich wieder da") never stops a shutdown somebody ordered
    const p = pjoin(dir, "p.json");
    expect(ba.pc({ set: "on", source: "preset", session: "A", stopWatcher, ...opts(0, { file: p }) })).toMatchObject({ pc: { choice: "on" } });
    expect(ba.pc({ set: "on", source: "preset", session: "A", stopWatcher, ...opts(1, { file: p }) }).watcherCancelled).toBeUndefined();
    expect(stopped).toBe(1);
    // …while "PC anlassen" in a later prompt is the explicit word: it replaces an earlier answer and stops the watcher
    const e = pjoin(dir, "e.json");
    ba.pc({ set: "off", source: "answer", session: "A", stopWatcher, ...opts(0, { file: e }) });
    expect(ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "B", stopWatcher, ...opts(1, { file: e }) })).toMatchObject({ pc: { choice: "on", by: "B" }, kept: false, watcherCancelled: true });
    expect(stopped).toBe(2);
    // a test or dry run on its own file never touches the machine's watcher
    expect(ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "A", ...opts(8) }).watcherCancelled).toBe(false);
  });

  test("an 'on' answer without the user's words naming the PC is a preset and stops no watcher (2026-12-12)", () => {
    let stopped = 0;
    const stopWatcher = () => { stopped += 1; return true; };
    ba.join({ session: "A", ...opts(0) });
    // "mach die 100 % voll" was read as "PC anlassen" and cancelled the bedtime watcher
    const r = ba.pc({ set: "on", source: "answer", quote: "mach die 100% voll!", session: "A", stopWatcher, ...opts(1) });
    expect(r).toMatchObject({ pc: { choice: "on", source: "preset" }, downgraded: { from: "answer" } });
    expect(r.watcherCancelled).toBeUndefined();
    expect(ba.pc({ set: "on", source: "answer", session: "A", stopWatcher, ...opts(2) }).downgraded).toBeTruthy();
    expect(stopped).toBe(0);
    // the user's own word still counts — and picking option 2 of the question is one
    for (const quote of ["PC anlassen", "lass den PC an", "2", "der Rechner bleibt an", "keep the PC on"]) {
      const f = pjoin(dir, `q${stopped}.json`);
      expect(ba.pc({ set: "on", source: "answer", quote, session: "A", stopWatcher, ...opts(0, { file: f }) })).toMatchObject({ pc: { source: "answer" }, watcherCancelled: true });
    }
    expect(stopped).toBe(5);
    // "off" answers need no quote
    expect(ba.pc({ set: "off", source: "answer", session: "A", ...opts(3) }).downgraded).toBeUndefined();
  });

  test("while a shutdown watcher is armed, only the user's explicit word turns the PC decision to 'on'", () => {
    const watcher = () => true;
    ba.join({ session: "A", ...opts(0, { watcher }) });
    const r = ba.pc({ set: "on", source: "preset", session: "A", ...opts(1, { watcher }) });
    expect(r).toMatchObject({ kept: true, watcherKept: true, pc: { choice: "off" } });
    expect(ba.pc({ set: "on", source: "answer", quote: "mach alles leer", session: "A", ...opts(2, { watcher }) })).toMatchObject({ watcherKept: true, pc: { choice: "off" } });
    expect(ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "A", stopWatcher: () => true, ...opts(3, { watcher }) })).toMatchObject({ pc: { choice: "on", source: "answer" }, watcherCancelled: true });
    // with nothing recorded yet, the watcher's "off" is stored, so the next session does not ask again
    const w = pjoin(dir, "w.json");
    ba.pc({ set: "on", source: "preset", session: "A", ...opts(0, { file: w, watcher }) });
    expect(ba.join({ session: "B", ...opts(1, { file: w }) })).toMatchObject({ askPc: false, pc: { choice: "off", source: "watcher" } });
  });

  test("an armed shutdown watcher is a standing PC-off decision", () => {
    const a = ba.join({ session: "A", ...opts(0, { watcher: () => true }) });
    expect(a).toMatchObject({ askPc: false, pc: { choice: "off", source: "watcher" } });
  });

  test("bad values are refused", () => {
    expect(() => ba.pc({ set: "maybe", ...opts(0) })).toThrow(/off\|on/);
    expect(() => ba.pc({ set: "off", source: "guess", ...opts(0) })).toThrow(/source/);
    expect(() => ba.hardness({ set: "brutal", ...opts(0) })).toThrow(/expiring\|all/);
  });
});

describe("what counts as the same activity", () => {
  test("a burn started right after the last one ended still belongs to it", () => {
    const a = ba.join({ session: "A", ...opts(0) });
    ba.pc({ set: "off", source: "answer", session: "A", ...opts(1) });
    ba.leave({ session: "A", ...opts(60) });
    const b = ba.join({ session: "B", ...opts(80) });
    expect(b).toMatchObject({ fresh: false, askPc: false });
    expect(b.id).toBe(a.id);
  });

  test("the next evening is a new activity and asks again", () => {
    const a = ba.join({ session: "A", ...opts(0) });
    ba.pc({ set: "on", source: "answer", quote: "PC anlassen", session: "A", ...opts(1) });
    ba.leave({ session: "A", ...opts(60) });
    const b = ba.join({ session: "B", ...opts(24 * 60) });
    expect(b).toMatchObject({ fresh: true, pc: null, askPc: true });
    expect(b.id).not.toBe(a.id);
  });

  test("a session whose process is gone no longer keeps the activity alive", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.beat({ session: "A", status: "running", ...opts(10) });
    expect(ba.liveSessions(ba.read(file), at(20), new Set(["A"])).map((s) => s.id)).toEqual(["A"]);
    expect(ba.liveSessions(ba.read(file), at(20), new Set(["other"]))).toEqual([]);
  });

  test("a session that stopped beating is dropped; one waiting for its resume is kept", () => {
    expect(ba.sessionLive({ status: "running", heartbeatAt: new Date(at(0)).toISOString() }, at(110), null)).toBe(true);
    expect(ba.sessionLive({ status: "running", heartbeatAt: new Date(at(0)).toISOString() }, at(130), null)).toBe(false);
    // one long task calls no gate for hours: a session whose process exists and that was working stays counted
    const busy = { status: "running", lanesBusy: 1, heartbeatAt: new Date(at(0)).toISOString() };
    expect(ba.sessionLive(busy, at(130), new Set(["S"]), "S")).toBe(true);
    expect(ba.sessionLive(busy, at(ba.BEAT_BUSY_MS / 60000 + 1), new Set(["S"]), "S")).toBe(false);
    // not when its process is gone, unknown, or it had nothing in flight
    expect(ba.sessionLive(busy, at(130), new Set(["other"]), "S")).toBe(false);
    expect(ba.sessionLive(busy, at(130), null, "S")).toBe(false);
    expect(ba.sessionLive({ ...busy, lanesBusy: 0 }, at(130), new Set(["S"]), "S")).toBe(false);
    const paused = { status: "paused", heartbeatAt: new Date(at(0)).toISOString(), resumeAt: new Date(at(280)).toISOString() };
    expect(ba.sessionLive(paused, at(270), null)).toBe(true);
    expect(ba.sessionLive(paused, at(280 + 44), null)).toBe(true);
    expect(ba.sessionLive(paused, at(280 + 46 + 120), null)).toBe(false);
    expect(ba.sessionLive({ status: "finished", heartbeatAt: new Date(at(0)).toISOString() }, at(1), null)).toBe(false);
  });
});

describe("sharing the account between burn sessions", () => {
  test("beat reports how many burns run; a paused one does not count as running", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.join({ session: "B", ...opts(1) });
    expect(ba.beat({ session: "A", status: "running", lanes: 2, lanesBusy: 1, ...opts(2) })).toMatchObject({ sessions: 2, running: 2 });
    ba.beat({ session: "B", status: "paused", resumeAt: new Date(at(200)).toISOString(), ...opts(3) });
    expect(ba.beat({ session: "A", status: "running", ...opts(4) })).toMatchObject({ sessions: 2, running: 1 });
    ba.leave({ session: "B", ...opts(5) });
    expect(ba.beat({ session: "A", status: "running", ...opts(6) })).toMatchObject({ sessions: 1, running: 1 });
  });

  test("beat carries the activity's decisions and never throws", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.pc({ set: "off", source: "default", session: "A", ...opts(1) });
    ba.hardness({ set: "all", source: "answer", session: "A", ...opts(1) });
    expect(ba.beat({ session: "A", ...opts(2) })).toMatchObject({ pc: { choice: "off" }, hardness: { choice: "all" } });
    expect(ba.beat({ session: null, ...opts(2) })).toEqual({ sessions: 1, running: 1, peerBusyLanes: 0, pc: null, hardness: null });
    expect(ba.beat({ session: "A", now: at(3), file: pjoin(dir, "no", "such", "dir", "x.json"), alive: null }).sessions).toBe(1);
  });

  test("beat reports the busy lanes of the OTHER burn sessions — the shared window rate is measured per lane", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.join({ session: "B", ...opts(0) });
    ba.join({ session: "C", ...opts(0) });
    ba.beat({ session: "B", status: "running", lanes: 3, lanesBusy: 2, ...opts(1) });
    ba.beat({ session: "C", status: "running", lanes: 2, lanesBusy: 1, ...opts(1) });
    expect(ba.beat({ session: "A", status: "running", lanes: 2, lanesBusy: 2, ...opts(2) }).peerBusyLanes).toBe(3);
    // a paused burn spends nothing
    ba.beat({ session: "B", status: "paused", lanesBusy: 0, resumeAt: new Date(at(200)).toISOString(), ...opts(3) });
    expect(ba.beat({ session: "A", status: "running", ...opts(4) }).peerBusyLanes).toBe(1);
  });

  test("the file is written atomically and leaves no lock behind", () => {
    ba.join({ session: "A", ...opts(0) });
    expect(JSON.parse(readFileSync(file, "utf8")).sessions.A.status).toBe("running");
    expect(existsSync(`${file}.lock`)).toBe(false);
  });
});

describe("burn vs. everything else", () => {
  const check = (active) => () => ({ active, sessions: active.length });

  test("working sessions that are not registered burns are foreign", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.join({ session: "B", ...opts(0) });
    const active = [
      { id: "B", hostId: "", name: "other burn", why: "working" },
      { id: "x1", hostId: "B", name: "burn by host id", why: "working" },
      { id: "N", hostId: "", name: "normal work", why: "working" },
      { id: "P", hostId: "", name: "paused burn", why: "burn-pause" },
    ];
    expect(ba.foreignSessions({ session: "A", now: at(1), file, check: check(active), headless: () => new Set() })).toEqual({ count: 1, names: ["normal work"] });
  });

  test("only sessions that are actually working count: an open question, a waiting cron or a person at the PC do not", () => {
    ba.join({ session: "A", ...opts(0) });
    const active = [
      { id: "W", hostId: "", name: "working", why: "working" },
      { id: "T", hostId: "", name: "background tasks", why: "tasks" },
      { id: "Q", hostId: "", name: "open question", why: "question" },
      { id: "C", hostId: "", name: "one-shot cron", why: "cron" },
      { id: "R", hostId: "", name: "recent activity", why: "recent" },
    ];
    expect(ba.foreignSessions({ session: "A", now: at(1), file, check: check(active), headless: () => new Set() })).toEqual({ count: 2, names: ["working", "background tasks"] });
  });

  test("headless runs (scheduled tasks, claude -p) are nobody's work in progress", () => {
    ba.join({ session: "A", ...opts(0) });
    const active = [
      { id: "H", hostId: "", name: "nightly routine", why: "working" },
      { id: "N", hostId: "", name: "normal work", why: "working" },
    ];
    expect(ba.foreignSessions({ session: "A", now: at(1), file, check: check(active), headless: () => new Set(["H"]) })).toEqual({ count: 1, names: ["normal work"] });
  });

  test("a failing session check never blocks the burn", () => {
    expect(ba.foreignSessions({ session: "A", now: at(1), file, check: () => { throw new Error("boom"); } })).toEqual({ count: 0, names: [] });
  });
});

describe("the shutdown watcher waits for a burn that comes back", () => {
  test("a paused burn with a resume due is pending; a running or finished one is not", () => {
    ba.join({ session: "A", project: "P:/Projects/app", ...opts(0) });
    ba.join({ session: "B", ...opts(0) });
    ba.beat({ session: "A", status: "paused", resumeAt: new Date(at(180)).toISOString(), ...opts(5) });
    ba.beat({ session: "B", status: "running", ...opts(5) });
    const p = ba.pendingBurns({ now: at(60), file, alive: null });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ id: "A", name: "app", project: "app", why: "burn-pause" });
    expect(p[0].detail).toMatch(/^\d\d:\d\d$/);
  });

  test("an overdue resume (the app was closed) stops holding the PC", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.beat({ session: "A", status: "paused", resumeAt: new Date(at(180)).toISOString(), ...opts(5) });
    expect(ba.pendingBurns({ now: at(180 + 40), file, alive: null })).toHaveLength(1);
    expect(ba.pendingBurns({ now: at(180 + 50), file, alive: null })).toEqual([]);
  });

  test("a resumed burn clears its pending resume", () => {
    ba.join({ session: "A", ...opts(0) });
    ba.beat({ session: "A", status: "paused", resumeAt: new Date(at(180)).toISOString(), ...opts(5) });
    ba.beat({ session: "A", status: "running", resumeAt: null, ...opts(195) });
    expect(ba.pendingBurns({ now: at(196), file, alive: null })).toEqual([]);
  });

  test("status lists the live sessions and what is pending", () => {
    expect(ba.status({ now: at(0), file, alive: null })).toEqual({ ok: true, exists: false, live: false });
    ba.join({ session: "A", ...opts(0) });
    const s = ba.status({ now: at(1), file, alive: null });
    expect(s).toMatchObject({ exists: true, live: true, pc: null });
    expect(s.sessions.map((x) => x.id)).toEqual(["A"]);
  });
});

describe("the OS resume trigger (#1401)", () => {
  const T0 = Date.parse("2026-12-20T22:00:00Z");
  const fireAt = new Date(T0 + 5 * 3600000).toISOString();
  const reg = (v) => () => v;
  test("only a registered job counts; the first session owns it, a second one only reads it", () => {
    const file = pjoin(dir, "activity.json");
    expect(ba.resumeArmed({ now: T0, file, registered: reg(true) })).toBe(false);
    expect(() => ba.armResume({ session: "a", name: "burn-resume", fireAt, now: T0, file, registered: reg(false) })).not.toThrow();
    expect(ba.armResume({ session: "a", name: "burn-resume", fireAt, now: T0, file, registered: reg(false) }).armed).toBe(false);
    expect(ba.armResume({ session: "a", name: "burn-resume", fireAt, now: T0, file, registered: reg(true) })).toMatchObject({ armed: true, owner: true });
    expect(ba.armResume({ session: "b", name: "burn-resume-b", fireAt, now: T0 + 60000, file, registered: reg(true) })).toMatchObject({ armed: true, owner: false, ownerSession: "a", name: "burn-resume" });
    expect(ba.resumeArmed({ now: T0 + 1000, file, registered: reg(true) })).toBe(true);
    expect(ba.resumeArmed({ now: T0 + 1000, file, registered: reg(false) })).toBe(false);
    expect(ba.resumeArmed({ now: T0 + 7 * 3600000, file, registered: reg(true) })).toBe(false);
  });
  test("an unrelated job name, a far-future fire time and a spent trigger never arm it", () => {
    const file = pjoin(dir, "activity2.json");
    expect(ba.armResume({ session: "a", name: "home-backup", fireAt, now: T0, file, registered: reg(true) })).toMatchObject({ ok: false, armed: false });
    expect(ba.armResume({ session: "a", name: "burn-resume", fireAt: new Date(T0 + 30 * 3600000).toISOString(), now: T0, file, registered: reg(true) })).toMatchObject({ ok: false, armed: false });
    expect(ba.resumeArmed({ now: T0, file, registered: reg(true) })).toBe(false);
    ba.armResume({ session: "a", name: "burn-resume", fireAt, now: T0, file, registered: reg(true) });
    // fired: no 45-minute grace, the one-shot is spent
    expect(ba.resumeArmed({ now: T0 + 5 * 3600000 + 60000, file, registered: reg(true) })).toBe(false);
    // a spent trigger is replaced by the next session's arm
    const f2 = new Date(T0 + 10 * 3600000 + 4 * 3600000).toISOString();
    expect(ba.armResume({ session: "b", name: "burn-resume-b", fireAt: f2, now: T0 + 10 * 3600000, file, registered: reg(true) })).toMatchObject({ armed: true, owner: true, ownerSession: "b" });
  });
});

describe("quotesKeepOn — a negated phrase is no wish to keep the PC on", () => {
  test.each(["PC nicht anlassen", "bitte nicht an lassen", "er soll nicht anbleiben", "don't keep the pc on", "do not leave it on"])(
    "%s → false", (q) => expect(ba.quotesKeepOn(q)).toBe(false));
  test.each(["PC anlassen", "lass den PC an", "nicht ausschalten, anlassen", "don't shut down", "keep the pc on", "2"])(
    "%s → true", (q) => expect(ba.quotesKeepOn(q)).toBe(true));
});

test("windowResetIso: weekly null leaves the 5h window reset", () => {
  const f = pjoin(mkdtempSync(pjoin(tmpdir(), "burn-weekly-")), "usage-live.json");
  writeFileSync(f, JSON.stringify({ timestamp: new Date(T0).toISOString(), session: { pct: 1, resetInMinutes: 60 }, weekly: null }));
  expect(ba.windowResetIso(T0, f)).toBe(new Date(T0 + 60 * MIN).toISOString());
  rmSync(f);
});
