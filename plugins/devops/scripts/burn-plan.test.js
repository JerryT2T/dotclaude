/**
 * Unit tests for the deterministic core of `/do-run burn` (burn-plan.js).
 * The 2026-12-06 rework turned the limits into targets (a burn that used 10 %
 * of a 5-hour window was the complaint): the window is filled, the queue is
 * refilled, lanes are sized to reach the targets. Blocks that say "reversed"
 * pin where that rework deliberately undid an older rule.
 * The older blocks pin one finding each of the 2026-09-25 burn audit:
 *   H1 the uplift gate could never fire · H2 guessed constants without
 *   calibration · H3 the offer sat where burn helps least · H4 a fixed
 *   reserve and a blind gate · K3 the 5-hour window was not modelled ·
 *   M2/M3 depth spent on review passes and filler.
 */
import { describe, test, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import bp from "./burn-plan.js";
import projectThread from "../hooks/lib/project-thread.js";
import sessionId from "../hooks/lib/session-id.js";

const SCRIPT = path.resolve(import.meta.dirname, "burn-plan.js");

const NOW = Date.parse("2026-09-25T10:00:00.000Z");

/** A usage-live.json snapshot `ageMin` old. */
function raw({ weeklyUsed = 70, weeklyResetMin = 30 * 60, sessionUsed = 10, sessionResetMin = 200, plan = "Max 20x", ageMin = 0, cached = false } = {}) {
  return {
    timestamp: new Date(NOW - ageMin * 60000).toISOString(),
    plan,
    weekly: { pct: weeklyUsed, resetInMinutes: weeklyResetMin },
    session: { pct: sessionUsed, resetInMinutes: sessionResetMin },
    ...(cached ? { _cached: true, _failureReason: "scraper profile not logged in" } : {}),
  };
}
const usage = (o = {}, maxAge = 10) => bp.normalizeUsage(raw(o), NOW, maxAge);
const noWindowUsage = (o) => bp.normalizeUsage({ ...raw(o), session: undefined, plan: "Ultra" }, NOW, 10);
const task = (id, size = "M", priority = "P2", extra = {}) => ({ id, task: id, size, priority, ...extra });

function stateFor(plan, queue, u, extra = {}) {
  return { ...bp.newState({ slug: "t", integrationBranch: "burn/t", plan, queue, usage: u, nowMs: NOW, sessionId: "S1", ...extra }) };
}

/**
 * Ask for the next round with the queue untouched. A free lane takes a queued
 * task before a round is asked for, so the tests that look at the round itself
 * hide the queue for that one gate call.
 */
function asked(s, u, at = NOW) {
  const g = bp.gate({ ...s, queue: [] }, u, at, null);
  expect(g.decision).toBe("refill");
  return { ...g, state: { ...g.state, queue: s.queue } };
}

describe("normalizeUsage — a cached number is not a reading", () => {
  test("age-corrects the reset times", () => {
    const u = usage({ weeklyResetMin: 600, sessionResetMin: 100, ageMin: 1 }, 2);
    expect(u.ok).toBe(true);
    expect(u.weeklyRemaining).toBe(30);
    expect(u.weeklyResetMin).toBeCloseTo(599, 5);
    expect(u.sessionResetMin).toBeCloseTo(99, 5);
  });

  test("an unknown reset (null, idle 5-hour window — #1009) stays unknown, never 'now'", () => {
    const u = usage({ sessionUsed: 0, sessionResetMin: null });
    expect(u.ok).toBe(true);
    expect(u.sessionUsed).toBe(0);
    expect(u.sessionResetMin).toBeNull();
  });

  test("cache-served, stale, future-dated and empty snapshots are rejected", () => {
    expect(usage({ cached: true }).ok).toBe(false);
    expect(usage({ ageMin: 5 }, 2).ok).toBe(false);
    expect(usage({ ageMin: -5 }).ok).toBe(false);
    expect(bp.normalizeUsage(null, NOW).ok).toBe(false);
    expect(bp.normalizeUsage({ weekly: {} }, NOW).ok).toBe(false);
  });
});

describe("offer — Q4 shows the option where budget would expire unused (H3)", () => {
  test("a light week with two days left: offered", () => {
    const o = bp.offer(usage({ weeklyUsed: 15, weeklyResetMin: 45 * 60 }));
    expect(o.offer).toBe(true);
    expect(o.projectedUnusedPct).toBeGreaterThan(70);
  });

  test("85 % used with 60 h left — on pace to hit the limit: not offered", () => {
    expect(bp.offer(usage({ weeklyUsed: 85, weeklyResetMin: 60 * 60 })).offer).toBe(false);
  });

  test("the old > 80 % rule would have shown it here; the pace rule does not", () => {
    // 82 % used after 100 h → 0.82 %/h, 68 h left → the rest gets used anyway
    const o = bp.offer(usage({ weeklyUsed: 82, weeklyResetMin: 68 * 60 }));
    expect(o.offer).toBe(false);
    expect(o.reason).toBe("on-pace");
  });

  test("minutes before the reset: not offered; unknown usage: not offered", () => {
    expect(bp.offer(usage({ weeklyUsed: 20, weeklyResetMin: 30 })).offer).toBe(false);
    expect(bp.offer(usage({ cached: true })).offer).toBe(false);
  });
});

// #1261 — a thread is never asked about the budget: the do-run router showed
// "Budget verbrennen" in a thread because the offer had no thread condition.
describe("offer — never in a Claude Project thread (#1261)", () => {
  const light = () => usage({ weeklyUsed: 15, weeklyResetMin: 45 * 60 });

  test("the same light week that is offered outside a thread is refused inside one", () => {
    expect(bp.offer(light()).offer).toBe(true);
    expect(bp.offer(light(), { thread: true })).toEqual({ offer: false, reason: "project-thread" });
  });

  test("a thread needs no usage to be told no", () => {
    expect(bp.offer(null, { thread: true })).toEqual({ offer: false, reason: "project-thread" });
  });

  test("inThread: --thread says so; without it a session with no thread marker is none", () => {
    expect(bp.inThread({ thread: true })).toBe(true);
    expect(bp.inThread({ session: `vitest-burn-nothread-${process.pid}` })).toBe(false);
  });

  test("inThread: the session's sticky thread marker counts, for that session only", () => {
    const sid = `vitest-burn-thread-${process.pid}`;
    const file = sessionId.sessionFile(projectThread.THREAD_FLAG, sid);
    projectThread.markThread(sid);
    try {
      expect(bp.inThread({ session: sid })).toBe(true);
      expect(bp.inThread({ session: `${sid}-other` })).toBe(false);
    } finally {
      fs.rmSync(file, { force: true });
    }
  });

  test("as a command: `offer --thread` prints offer false with the reason and reads no usage", () => {
    const out = execFileSync(process.execPath, [SCRIPT, "offer", "--thread", "--no-refresh"], { encoding: "utf8", timeout: 30_000 });
    expect(JSON.parse(out)).toEqual({ offer: false, reason: "project-thread" });
  });
});

describe("calibrationFor — defaults scale by plan, measurements replace them (H2)", () => {
  test("Ultra uses the capacity and the samples measured under Max 20x", () => {
    const samples = { "Max 20x": { laneHourlyPct: [1, 2, 9], unitCostPct: [0.3, 0.1, 0.2] } };
    const cal = bp.calibrationFor(samples, "Ultra");
    expect(cal.source.laneHourly).toMatch(/measured/);
    expect(cal.laneHourlyPct).toBe(bp.calibrationFor(samples, "Max 20x").laneHourlyPct);
    expect(bp.recordCalibration(samples, "Ultra", { laneHourlyPct: 1, unitCostPct: 0.1 })["Max 20x"].unitCostPct).toHaveLength(4);
  });

  test("Pro costs 10× Ultra per task until measured", () => {
    const max = bp.calibrationFor(null, "Max 20x");
    const pro = bp.calibrationFor(null, "Pro");
    expect(pro.unitCostPct / max.unitCostPct).toBeCloseTo(10, 5);
    expect(max.source.unitCost).toBe("default");
  });

  test("three recorded runs switch to their median", () => {
    const cal = bp.calibrationFor({ "Max 20x": { laneHourlyPct: [1, 2, 9], unitCostPct: [0.3, 0.1, 0.2] } }, "Max 20x");
    expect(cal.laneHourlyPct).toBe(2);
    expect(cal.unitCostPct).toBe(0.2);
    expect(cal.source.laneHourly).toBe("measured (3)");
  });

  test("calibrationSamples + recordCalibration keep the last ten", () => {
    let c = null;
    for (let i = 0; i < 12; i++) c = bp.recordCalibration(c, "Max 20x", { laneHourlyPct: i + 1, unitCostPct: 0.1 });
    expect(c["Max 20x"].laneHourlyPct).toHaveLength(10);
    expect(c["Max 20x"].laneHourlyPct[0]).toBe(3);
  });

  test("a finished run yields a sample normalized to standard depth", () => {
    const u = usage();
    const plan = bp.derivePlan({ usage: u, queue: [task("p0", "L", "P0")] });
    let s = stateFor(plan, [task("p0", "L", "P0")], u);
    s = bp.claimTask(s, "p0", NOW);
    s = bp.landTask(s, "p0", { sha: "abc" }, NOW + 60 * 60000);
    const sample = bp.calibrationSamples(s, u.weeklyRemaining - 4, NOW + 60 * 60000);
    expect(sample.unitCostPct).toBeCloseTo(4 / (5 * 2.0), 5); // L weight 5 at max (2.0)
    expect(sample.laneHourlyPct).toBeCloseTo(4 / 2.0, 5);
    expect(bp.calibrationSamples(s, u.weeklyRemaining - 1, NOW + 60 * 60000)).toBeNull(); // < 2 % is noise
  });
});

describe("landTask — a merge that stays local says so", () => {
  test("pushed defaults to true; --pushed=false (session on main, no remote) is recorded", () => {
    const u = usage();
    const q = [task("p0", "M", "P0"), task("p1", "M", "P1")];
    const plan = bp.derivePlan({ usage: u, queue: q });
    let s = stateFor(plan, q, u);
    s = bp.claimTask(s, "p0", NOW);
    s = bp.claimTask(s, "p1", NOW);
    s = bp.landTask(s, "p0", { sha: "a1" }, NOW + 1);
    s = bp.landTask(s, "p1", { sha: "b2", pushed: false }, NOW + 2);
    expect(s.done.map((t) => [t.id, t.pushed])).toEqual([["p0", true], ["p1", false]]);
  });
});

describe("derivePlan — depth first, lanes to reach the targets, never 'not worth it'", () => {
  test("typical case: max depth, lanes sized by the 5-hour window, leftover reported honestly", () => {
    const p = bp.derivePlan({ usage: usage({ weeklyUsed: 85, weeklyResetMin: 30 * 60 }), queue: [task("p0", "M", "P0")] });
    expect(p.ok).toBe(true);
    expect(p.profile).toBe("max");
    // 89 % of the window to fill in 200 min at 30 %/h per lane → two lanes
    expect(p.lanes).toBe(2);
    expect(p.hasWindow).toBe(true);
    expect(p.uplift).toBeGreaterThanOrEqual(bp.UPLIFT_FLOOR);
    expect(p.leftoverPct).toBeGreaterThan(5); // the queue cannot use it all — says so
  });

  test("H1 reversed: a queue that spends the budget anyway is no reason to refuse — the uplift is only reported", () => {
    const queue = Array.from({ length: 9 }, (_, i) => task(`t${i}`, "L", i ? "P2" : "P0"));
    const p = bp.derivePlan({ usage: usage({ weeklyUsed: 88, weeklyResetMin: 20 * 60 }), queue });
    expect(p.ok).toBe(true);
    expect(p.uplift).toBeLessThan(bp.UPLIFT_FLOOR);
  });

  test("little spendable budget caps the depth at deep", () => {
    const p = bp.derivePlan({ usage: usage({ weeklyUsed: 86, weeklyResetMin: 20 * 60 }), queue: [task("p0", "S", "P0")] });
    expect(p.ok).toBe(true);
    expect(p.profile).toBe("deep");
  });

  test("the core queue fits at deep but not at max → deep (finish the user's tasks)", () => {
    // 10 L core tasks: standard 10 %, deep 15 %, max 20 % — spendable ≈ 17 %
    const queue = Array.from({ length: 10 }, (_, i) => task(`t${i}`, "L", i ? "P2" : "P0"));
    const p = bp.derivePlan({ usage: usage({ weeklyUsed: 78, weeklyResetMin: 30 * 60 }), queue });
    expect(p.ok).toBe(true);
    expect(p.profile).toBe("deep");
  });

  test("the keep comes from the target; the fixed reserve is only the fallback", () => {
    const u = usage({ weeklyUsed: 70 });
    const q = [task("p0", "M", "P0")];
    expect(bp.derivePlan({ usage: u, queue: q }).keepPct).toBe(bp.RESERVE_PCT);
    const p = bp.derivePlan({ usage: u, queue: q, target: { keepPct: 12, keepWhy: "pace", horizonAt: null, pc: "on", hardness: "expiring" } });
    expect(p).toMatchObject({ ok: true, keepPct: 12, keepWhy: "pace", spendablePct: 18 });
    const none = bp.derivePlan({ usage: u, queue: q, target: { keepPct: 30, keepWhy: "pace", horizonAt: null } });
    expect(none).toMatchObject({ ok: false, reason: "no-budget", keepPct: 30 });
  });

  test("with refill the whole burnable budget is the job, and an empty queue is a start", () => {
    const u = usage({ weeklyUsed: 40 });
    const p = bp.derivePlan({ usage: u, queue: [], refill: true });
    expect(p).toMatchObject({ ok: true, refill: true, tasks: 0, leftoverPct: 0 });
    expect(p.affordablePct).toBe(p.spendablePct);
  });

  test("filler never counts toward the uplift and never runs deeper than standard", () => {
    const queue = [task("p0", "M", "P0"), task("f1", "S", "P4", { source: "discovery" }), task("lint", "S", "P1", { mechanical: true })];
    const p = bp.derivePlan({ usage: usage(), queue });
    const cal = bp.calibrationFor(null, "Max 20x");
    expect(p.costStandardCorePct).toBeCloseTo(bp.taskCost("M", "standard", cal) + bp.taskCost("S", "standard", cal), 5);
    expect(bp.taskProfile(queue[1], "max")).toBe("standard");
    expect(bp.taskProfile(queue[2], "max")).toBe("standard");
    expect(bp.taskProfile(queue[0], "max")).toBe("max");
    // a task a refill round found is the burn's real work: it takes the run's depth
    expect(bp.taskProfile({ size: "S", priority: "P4", source: "refill" }, "max")).toBe("max");
  });

  test("refuses without usage, without tasks (refill off) and right before the reset", () => {
    expect(bp.derivePlan({ usage: usage({ cached: true }), queue: [task("p0")] }).reason).toBe("usage-unknown");
    expect(bp.derivePlan({ usage: usage(), queue: [] }).reason).toBe("empty-queue");
    expect(bp.derivePlan({ usage: usage({ weeklyResetMin: 20 }), queue: [task("p0")] }).reason).toBe("reset-imminent");
  });
});

describe("targets — how much of the week stays, and when the burn ends by itself", () => {
  const seen = (o) => bp.normalizeUsage({ ...raw(o), fiveHourSeen: true }, NOW, 10);
  const noWindow = (o) => bp.normalizeUsage({ ...raw(o), session: undefined, plan: "Ultra" }, NOW, 10);
  const at = (min) => new Date(NOW + min * 60000).toISOString();

  test("an account without a 5-hour window is told apart by the data, an idle window is still a window", () => {
    expect(usage().hasWindow).toBe(true);
    expect(noWindow().hasWindow).toBe(false);
    expect(noWindow()).toMatchObject({ sessionUsed: 0, sessionResetMin: null });
    expect(seen({ sessionUsed: 0, sessionResetMin: null }).hasWindow).toBe(true);
  });

  test("PC stays on → no horizon", () => {
    expect(bp.deriveHorizon({ usage: usage(), nowMs: NOW, pc: "on" })).toEqual({ horizonAt: null, why: "pc-on" });
  });

  test("PC off, window plan → the last window reset within eleven hours", () => {
    // this window resets in 200 min, the next one 300 min later (500); a third would end at 800 > 660
    expect(bp.deriveHorizon({ usage: usage({ sessionResetMin: 200 }), nowMs: NOW, pc: "off" })).toEqual({ horizonAt: at(500), why: "windows" });
    // an idle window starts with the first task: 300 + 300
    expect(bp.deriveHorizon({ usage: seen({ sessionUsed: 0, sessionResetMin: null }), nowMs: NOW, pc: "off" })).toEqual({ horizonAt: at(600), why: "windows" });
  });

  test("PC off, no window → tonight (eight hours)", () => {
    expect(bp.deriveHorizon({ usage: noWindow(), nowMs: NOW, pc: "off" })).toEqual({ horizonAt: at(bp.NIGHT_HOURS * 60), why: "night" });
  });

  test("never later than the weekly reset; an asked horizon overrides", () => {
    expect(bp.deriveHorizon({ usage: usage({ weeklyResetMin: 180 }), nowMs: NOW, pc: "off" })).toEqual({ horizonAt: at(180), why: "week-reset" });
    expect(bp.deriveHorizon({ usage: usage(), nowMs: NOW, pc: "on", horizon: 4 })).toEqual({ horizonAt: at(240), why: "asked" });
    expect(bp.deriveHorizon({ usage: usage({ weeklyResetMin: 900 }), nowMs: NOW, pc: "on", horizon: "reset" })).toEqual({ horizonAt: at(900), why: "week-reset" });
  });

  test("keep: 'everything' and a week that resets before the burn ends leave only the floor", () => {
    expect(bp.deriveKeep({ usage: usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60 }), nowMs: NOW, hardness: "all" })).toMatchObject({ keepPct: bp.WEEK_FLOOR_PCT, why: "all" });
    expect(bp.deriveKeep({ usage: usage({ weeklyUsed: 40, weeklyResetMin: 5 * 60 }), nowMs: NOW })).toMatchObject({ keepPct: bp.WEEK_FLOOR_PCT, why: "expires" });
    // #1400: a horizon clipped just before the reset still means the week expires.
    const sliver = new Date(NOW + 450 * 60000 - 46000).toISOString();
    expect(bp.deriveKeep({ usage: usage({ weeklyUsed: 74, weeklyResetMin: 450, hasWindow: false }), nowMs: NOW, horizonAt: sliver })).toMatchObject({ keepPct: bp.WEEK_FLOOR_PCT, why: "expires" });
    expect(bp.deriveKeep({ usage: usage({ weeklyUsed: 74, weeklyResetMin: 450 }), nowMs: NOW, horizonAt: new Date(NOW + 3600000).toISOString(), horizonWhy: "week-reset" })).toMatchObject({ keepPct: bp.WEEK_FLOOR_PCT, why: "expires" });
  });

  test("keep: the person's own pace over the hours after the burn — and no margin on top", () => {
    // 40 % in 100 h → 0.4 %/h; the burn takes the night (8 h), 60 h follow → 0.4 × 60 = 24 %.
    // A margin on top (it was 25 %) is budget that expires unused whenever the
    // pace holds: "zu vorsichtig", 2026-12-06.
    expect(bp.KEEP_PACE_FACTOR).toBe(1);
    const k = bp.deriveKeep({ usage: usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60 }), nowMs: NOW });
    expect(k).toMatchObject({ keepPct: 24, why: "pace", hoursAfter: 60 });
  });

  test("keep: what earlier burns spent this week is not the person's pace", () => {
    const k = bp.deriveKeep({ usage: usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60 }), nowMs: NOW, burnSpentPct: 30 });
    expect(k).toMatchObject({ keepPct: 6, why: "pace" });
  });

  test("keep: a light week keeps the minimum", () => {
    expect(bp.deriveKeep({ usage: usage({ weeklyUsed: 2, weeklyResetMin: 68 * 60 }), nowMs: NOW })).toMatchObject({ keepPct: bp.MIN_KEEP_PCT, why: "minimum" });
  });

  test("keep: without a 5-hour window an early week keeps an even share — nothing else would brake the burn", () => {
    const early = { weeklyUsed: 3, weeklyResetMin: 163 * 60 };
    const k = bp.deriveKeep({ usage: noWindow(early), nowMs: NOW });
    expect(k.why).toBe("even-share");
    expect(k.keepPct).toBeGreaterThan(80);
    // late in the week the share is gone and the pace decides
    const late = bp.deriveKeep({ usage: noWindow({ weeklyUsed: 30, weeklyResetMin: 20 * 60 }), nowMs: NOW });
    expect(late.priorPct).toBeLessThan(2);
    expect(late.why).not.toBe("even-share");
    // the same early week WITH a window: the window is the brake, no share
    expect(bp.deriveKeep({ usage: usage(early), nowMs: NOW }).priorPct).toBe(0);
  });

  test("deriveTarget carries both decisions and the reasons", () => {
    const t = bp.deriveTarget({ usage: usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60, sessionResetMin: 200 }), nowMs: NOW, pc: "off" });
    expect(t).toMatchObject({ pc: "off", hardness: "expiring", horizonAt: at(500), horizonWhy: "windows", keepWhy: "pace" });
    // the burn ends after 500 min, so more of the week follows it than after a plain night
    expect(t.keepPct).toBeCloseTo(0.4 * (68 - 500 / 60), 1);
    expect(bp.deriveTarget({ usage: usage(), nowMs: NOW, hardness: "all" })).toMatchObject({ pc: "on", hardness: "all", keepPct: bp.WEEK_FLOOR_PCT, horizonAt: null });
  });

  test("watchdog: PC off → shutdown after the horizon, with the cap the shutdown watcher waits; PC on → a note", () => {
    // the forced shutdown comes AFTER the watcher's cap (horizon + 2 h): lanes that
    // drain past the horizon are waited for, not killed (redteam 9, 2026-12-06)
    const dog = bp.watchdogFor({ pc: "off", horizonAt: at(500) }, NOW);
    expect(dog).toEqual({ action: "shutdown", hours: 10.8, shutdownCapMin: 620 });
    expect(dog.hours * 60).toBeGreaterThan(dog.shutdownCapMin);
    expect(bp.watchdogFor({ pc: "on", horizonAt: null }, NOW)).toEqual({ action: "notify", hours: 12, shutdownCapMin: null });
    expect(bp.watchdogFor({ pc: "on", horizonAt: at(240) }, NOW)).toMatchObject({ action: "notify", shutdownCapMin: null });
  });

  test("the start line names every decision the burn took for the user", () => {
    const u = usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60 });
    const t = bp.deriveTarget({ usage: u, nowMs: NOW, pc: "off" });
    const line = bp.startLine({ ok: true }, t, u);
    expect(line).toMatch(/^Burn: füllt jedes 5h-Fenster/);
    expect(line).toMatch(/Woche: 40 % verbraucht, der Burn geht bis \d+(\.\d)? %/);
    expect(line).toMatch(/„alles leer“ im Prompt hebt das auf/);
    expect(line).toMatch(/Ende spätestens .* · danach fährt der PC herunter\.$/);
    const all = bp.startLine({ ok: true }, bp.deriveTarget({ usage: noWindow(), nowMs: NOW, hardness: "all" }), noWindow());
    expect(all).toMatch(/kein 5h-Fenster/);
    expect(all).toMatch(/bis 99 % \(du hast „alles“ gesagt\)/);
    expect(all).not.toMatch(/hebt das auf/);
    expect(all).toMatch(/der PC bleibt an\.$/);
  });
});

describe("every end time the burn shows names its reason (#1429)", () => {
  const off = (u) => bp.deriveTarget({ usage: u, nowMs: NOW, pc: "off" });
  const line = (u, t = off(u)) => bp.startLine({ ok: true }, t, u);

  test("start line without a 5-hour window: a fixed night length, maybe before the week target", () => {
    expect(line(noWindowUsage())).toMatch(/Ende spätestens [^·]*\(feste 8 Stunden ab jetzt, weil der Plan kein 5h-Fenster hat und der PC ausgehen soll – auch wenn das Wochenziel dann noch nicht erreicht ist\)/);
  });

  test("start line: the other reasons", () => {
    expect(line(usage())).toMatch(/Ende spätestens [^·]*\(letzter 5h-Reset dieser Nacht\)/);
    expect(line(noWindowUsage({ weeklyResetMin: 180 }))).toMatch(/Ende spätestens [^·]*\(dann wird die Woche zurückgesetzt\)/);
    const asked = bp.deriveTarget({ usage: noWindowUsage(), nowMs: NOW, horizon: 4 });
    expect(line(noWindowUsage(), asked)).toMatch(/Ende spätestens [^·]*\(so lange, wie du gesagt hast\)/);
  });

  test("the report says why the burn's time was up", () => {
    const r = { endReason: "horizon", week: {}, window: {}, groups: [], open: {}, target: { horizonWhy: "night" } };
    expect(bp.formatReport(r)).toMatch(/Zeitfenster des Burns ist um \(feste 8 Stunden, weil der Plan kein 5h-Fenster hat\)/);
  });
});

describe("the question and the run take the same flags (#1429)", () => {
  const u = usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60 });
  let dir;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "burn-flags-"));
    fs.writeFileSync(path.join(dir, "usage.json"), JSON.stringify(raw({ weeklyUsed: 40, weeklyResetMin: 68 * 60 })));
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = (args) => JSON.parse(execFileSync(process.execPath, [SCRIPT, ...args, "--no-refresh", `--state=${path.join(dir, "BURN-STATE.json")}`], {
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, DEVOPS_BURN_USAGE_FILE: path.join(dir, "usage.json"), DEVOPS_BURN_CALIBRATION: path.join(dir, "cal.json"), DEVOPS_BURN_LEDGER: path.join(dir, "ledger.json"), DEVOPS_BURN_SOLO: "1", DEVOPS_BURN_NOW: String(NOW) },
  }));

  test.each([
    [["--horizon=4"]],
    [["--horizon=reset"]],
    [["--reserve=45"]],
    [["--week-target=95"]],
    [["--week-target=60", "--horizon=4"]],
  ])("brief and plan agree on end time and percentage with %j", (flags) => {
    const brief = cli(["brief", ...flags]);
    for (const [pc, shown] of [["off", brief.ifPcOff], ["on", brief.ifPcOn]]) {
      const { target } = cli(["plan", "--queue=[]", `--pc=${pc}`, ...flags]);
      expect(shown).toMatchObject({ keepPct: target.keepPct, keepWhy: target.keepWhy, horizonAt: target.horizonAt, horizonWhy: target.horizonWhy });
    }
  });

  test("a week target wins over a derived keep, higher or lower, also past --reserve's range", () => {
    for (const [goal, keep] of [[95, 5], [60, 40], [40, 60], [100, bp.WEEK_FLOOR_PCT]]) {
      const t = bp.deriveTarget({ usage: u, nowMs: NOW, weekTarget: goal });
      expect(t).toMatchObject({ keepPct: keep, keepToLimitPct: keep, keepWhy: "target", weekTargetPct: goal });
    }
    expect(cli(["plan", "--queue=[]", "--week-target=95", "--reserve=30", "--hardness=all"]).target).toMatchObject({ keepPct: 5, keepWhy: "target" });
    expect(() => cli(["brief", "--week-target=120"])).toThrow();
  });

  test("a run to the limit keeps a fixed --reserve, whether or not it raised the derived keep", () => {
    for (const reserve of [45, 10]) {
      const { target } = cli(["plan", "--queue=[]", `--reserve=${reserve}`]);
      expect(target.keepToLimitPct).toBeGreaterThanOrEqual(reserve);
      expect(target.reserveAskedPct).toBe(reserve);
    }
    const target = cli(["plan", "--queue=[]", "--reserve=45"]).target;
    const state = { status: "running", burn: { active: true }, events: [], queue: [], inFlight: [], done: [], lanes: 1, profile: "standard", plan: {}, target };
    const at55 = usage({ weeklyUsed: 55, weeklyResetMin: 68 * 60 });
    expect(bp.gate(state, at55, NOW, null, { env: { osResume: true } })).toMatchObject({ decision: "finish", reason: "week-target" });
  });

  test("a reserve below the derived keep survives a retarget", () => {
    const { target } = cli(["plan", "--queue=[]", "--reserve=10"]);
    const state = { status: "running", burn: { active: true }, plan: {}, events: [], target };
    const moved = bp.retarget(state, { pc: "off", usage: u, nowMs: NOW }).target;
    expect(moved.keepToLimitPct).toBeGreaterThanOrEqual(10);
    expect(moved.reserveAskedPct).toBe(10);
  });

  test("the week target survives a retarget, not a new week", () => {
    const state = { status: "running", burn: { active: true }, plan: {}, events: [], target: bp.deriveTarget({ usage: u, nowMs: NOW, weekTarget: 95 }) };
    expect(bp.retarget(state, { pc: "off", usage: u, nowMs: NOW }).target).toMatchObject({ keepPct: 5, weekTargetPct: 95 });
    const stale = { ...state, target: { ...state.target, stale: true } };
    expect(bp.retarget(stale, { pc: "off", usage: u, nowMs: NOW }).target.weekTargetPct).toBeUndefined();
  });

  test("the start line calls it the person's own target", () => {
    const line = bp.startLine({ ok: true }, bp.deriveTarget({ usage: u, nowMs: NOW, weekTarget: 90 }), u);
    expect(line).toMatch(/bis 90 % \(dein Wochenziel\)/);
    expect(line).not.toMatch(/hebt das auf/);
  });

  test("what the target means for the own tasks is said at the start; an upper limit leaves them over (#1491)", () => {
    const soft = bp.deriveTarget({ usage: u, nowMs: NOW, weekTarget: 90 });
    const hard = bp.deriveTarget({ usage: u, nowMs: NOW, weekTarget: 90, weekHard: true });
    expect(bp.startLine({ ok: true }, soft, u)).toContain("am Ziel endet das Auffüllen, deine eigenen Aufgaben werden noch fertig");
    expect(bp.startLine({ ok: true }, hard, u)).toContain("das ist die Obergrenze");
    expect(cli(["plan", "--queue=[]", "--week-target=90", "--week-hard"]).target).toMatchObject({ weekTargetPct: 90, weekHard: true });
    expect(() => cli(["plan", "--queue=[]", "--week-hard"])).toThrow();
    const at = (target) => ({ status: "running", burn: { active: true }, events: [], inFlight: [], done: [], lanes: 1, profile: "standard", plan: { remainingAtFirstStart: 60 }, target,
      queue: [{ ...task("a"), source: "user" }, { ...task("b"), source: "user" }] });
    const at90 = usage({ weeklyUsed: 90, weeklyResetMin: 68 * 60 });
    const built = bp.gate(at(soft), at90, NOW, null);
    expect(built).toMatchObject({ decision: "finish", reason: "week-target", leftover: { order: ["a", "b"] }, weekLine: "Woche 90 % (Start 40 %), Ziel 90 %" });
    const held = bp.gate(at(hard), at90, NOW, null);
    expect(held).toMatchObject({ decision: "finish", reason: "week-target", leftover: { order: [], held: ["a", "b"] } });
    const report = bp.formatReport(bp.buildReport(held.state, at90, NOW));
    expect(report).toContain("weil 90 % deine Obergrenze war");
    expect(report.match(/^ {2}• /gm)).toHaveLength(2);
    expect(bp.retarget({ ...at(hard) }, { pc: "off", usage: u, nowMs: NOW }).target.weekHard).toBe(true);
  });

  test("an unreadable usage is not a missing 5-hour window", () => {
    const bad = { ok: false, reason: "stale" };
    expect(bp.deriveHorizon({ usage: bad, nowMs: NOW, pc: "off" })).toEqual({ horizonAt: new Date(NOW + bp.NIGHT_HOURS * 3600000).toISOString(), why: "usage-unknown" });
    expect(bp.buildBrief({ usage: bad, joined: null, thread: false, now: NOW, discuss: false }).ifPcOff).toMatchObject({ horizonWhy: "usage-unknown", horizonHours: bp.NIGHT_HOURS });
  });
});

describe("what the question and the start line show is what the gate does (#1429)", () => {
  const u = usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60 });
  const running = (target, queue) => ({ status: "running", burn: { active: true }, events: [], queue, inFlight: [], done: [], lanes: 1, profile: "standard", plan: {}, target });
  const full = () => usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60, sessionUsed: 99, sessionResetMin: 30 });

  test("no pause past the shown end: the run finishes instead", () => {
    const target = { ...bp.deriveTarget({ usage: u, nowMs: NOW, pc: "off" }), horizonAt: new Date(NOW + 30 * 60000).toISOString() };
    expect(bp.gate(running(target, [task("a", "L")]), full(), NOW, null)).toMatchObject({ decision: "finish", reason: "horizon" });
    const later = { ...target, horizonAt: new Date(NOW + 6 * 3600000).toISOString() };
    expect(bp.gate(running(later, [task("a", "L")]), full(), NOW, null)).toMatchObject({ decision: "pause" });
    // a week reset inside the pause still resumes: the queued work goes on without the burn
    const week = { ...target, horizonWhy: "week-reset" };
    expect(bp.gate(running(week, [task("a", "L")]), full(), NOW, null)).toMatchObject({ decision: "pause" });
  });

  test("the start line names the run to the limit when it goes further", () => {
    const t = bp.deriveTarget({ usage: usage({ weeklyUsed: 20, weeklyResetMin: 20 * 60 }), nowMs: NOW, pc: "off" });
    expect(t.keepToLimitPct).toBeLessThan(t.keepPct);
    const limit = String(Math.round((100 - t.keepToLimitPct) * 10) / 10);
    expect(bp.startLine({ ok: true }, t, u)).toContain(`ohne andere Session und mit Neustart über das Betriebssystem bis ${limit} %`);
    const exact = bp.deriveTarget({ usage: u, nowMs: NOW, weekTarget: 90 });
    expect(bp.startLine({ ok: true }, exact, u)).not.toContain("Betriebssystem");
  });

  test("without an end time the week reset is named as the other end", () => {
    expect(bp.startLine({ ok: true }, bp.deriveTarget({ usage: u, nowMs: NOW }), u)).toContain("läuft, bis das Wochenziel erreicht ist oder die Woche zurückgesetzt wird");
  });

  test("brief hands over how far a run to the limit goes", () => {
    const b = bp.buildBrief({ usage: u, joined: null, thread: false, now: NOW, discuss: false });
    for (const [pc, shown] of [["off", b.ifPcOff], ["on", b.ifPcOn]]) {
      expect(shown.keepToLimitPct).toBe(bp.deriveTarget({ usage: u, nowMs: NOW, pc }).keepToLimitPct);
    }
  });
});

describe("laneTarget — as many lanes as the target needs in the time there is", () => {
  const cal = bp.calibrationFor(null, "Max 20x");
  const lanes = (u, extra = {}) => bp.laneTarget({ usage: u, keepPct: 5, horizonAt: null, nowMs: NOW, profile: "max", cal, ...extra });
  const noWindow = (o) => bp.normalizeUsage({ ...raw(o), session: undefined, plan: "Ultra" }, NOW, 10);

  test("window plan: what is left of the window, by its reset", () => {
    expect(lanes(usage({ sessionUsed: 10, sessionResetMin: 200 }))).toBe(2);
    expect(lanes(usage({ sessionUsed: 70, sessionResetMin: 200 }))).toBe(1);
    // half an hour for 89 % → every lane there is
    expect(lanes(usage({ sessionUsed: 10, sessionResetMin: 30 }))).toBe(bp.LANE_CAP);
  });

  test("a measured window rate replaces the estimate", () => {
    expect(lanes(usage({ sessionUsed: 10, sessionResetMin: 200 }), { windowRate: 12 })).toBe(3);
  });

  test("no window: what is burnable of the week, by tonight or the horizon", () => {
    // 45 % burnable in 8 h at 3 %/h per lane → 2 lanes
    expect(lanes(noWindow({ weeklyUsed: 50 }))).toBe(2);
    expect(lanes(noWindow({ weeklyUsed: 50 }), { horizonAt: new Date(NOW + 2 * 3600000).toISOString() })).toBe(bp.LANE_CAP);
    // estimates that proved too low need fewer lanes for the same spend
    expect(lanes(noWindow({ weeklyUsed: 50 }), { skew: 2 })).toBe(1);
  });

  test("no window: a measured weekly lane rate replaces the estimate — upward too (2026-12-13)", () => {
    // the estimate said 3 %/h per lane, the night measured 0.6: one lane left 5 points unburnt
    expect(lanes(noWindow({ weeklyUsed: 88 }), { keepPct: 1 })).toBe(1);
    expect(lanes(noWindow({ weeklyUsed: 88 }), { keepPct: 1, weekRate: 0.6 })).toBe(3);
    expect(lanes(noWindow({ weeklyUsed: 50 }), { weekRate: 12 })).toBe(1);
  });

  test("weekRatePerLane: week lost over the lane-hours in flight, once there is enough of both", () => {
    const H = 3600000;
    const start = NOW - 4 * H;
    const s = {
      plan: { remainingAtStart: 12, startedAt: new Date(start).toISOString() },
      done: [
        { claimedAt: new Date(start).toISOString(), landedAt: new Date(start + 2 * H).toISOString() },
        { claimedAt: new Date(start - H).toISOString(), landedAt: new Date(start + H).toISOString() },
      ],
      inFlight: [{ claimedAt: new Date(NOW - H).toISOString() }],
    };
    // 2 + 1 (clipped at the start) + 1 lane-hours, 2 points lost
    expect(bp.weekRatePerLane(s, { weeklyRemaining: 10 }, NOW)).toBeCloseTo(0.5, 5);
    expect(bp.weekRatePerLane(s, { weeklyRemaining: 12 }, NOW)).toBeNull();
    expect(bp.weekRatePerLane({ ...s, done: [], inFlight: [{ claimedAt: new Date(NOW - H).toISOString() }] }, { weeklyRemaining: 10 }, NOW)).toBeNull();
    expect(bp.weekRatePerLane({ done: [] }, { weeklyRemaining: 10 }, NOW)).toBeNull();
  });

  test("burn sessions share the account and never exceed the machine's lanes together", () => {
    const u = usage({ sessionUsed: 10, sessionResetMin: 30 });
    expect(lanes(u, { env: { burnSessions: 2 } })).toBe(Math.floor(bp.MACHINE_LANE_CAP / 2));
    expect(lanes(u, { env: { burnSessions: 6 } })).toBe(1);
    expect(lanes(usage({ sessionUsed: 10, sessionResetMin: 200 }), { env: { burnSessions: 2 } })).toBe(1);
  });

  test("a working non-burn session takes its share out of the window first", () => {
    expect(bp.foreignReserve({ foreign: 1 }, cal)).toEqual({ count: 1, windowPct: 22.5, weekPct: 2.25 });
    expect(bp.foreignReserve({ foreign: 4 }, cal).windowPct).toBe(bp.FOREIGN_WINDOW_CAP_PCT);
    expect(bp.foreignReserve({}, cal)).toEqual({ count: 0, windowPct: 0, weekPct: 0 });
    expect(lanes(usage({ sessionUsed: 10, sessionResetMin: 200 }), { env: { foreign: 1 } })).toBe(1);
  });
});

describe("profiles — M2: no PO review, no second QA", () => {
  test("deep and max add only a redteam pass", () => {
    expect(bp.PROFILES.deep.passes).toEqual(["redteam"]);
    expect(bp.PROFILES.max.passes).toEqual(["redteam"]);
    expect(bp.PROFILES.standard.passes).toEqual([]);
  });

  test("max upgrades qa to opus; deep upgrades only the implementers", () => {
    expect(bp.modelOverrides("max")).toMatchObject({ core: "opus", frontend: "opus", qax: "opus" });
    expect(bp.modelOverrides("deep").qax).toBeUndefined();
    expect(bp.modelOverrides("standard")).toEqual({});
  });
});

describe("gate — the decision before every spawn", () => {
  const u0 = usage({ weeklyUsed: 70, weeklyResetMin: 30 * 60, sessionUsed: 10 });
  const queue = [task("p0", "M", "P0"), task("i1", "L"), task("i2", "M")];
  const plan = bp.derivePlan({ usage: u0, queue });
  const fresh = (o) => bp.normalizeUsage(raw(o), NOW, bp.USAGE_FRESH_MIN);

  test("spawn claims the head task: it is in flight before the agent starts", () => {
    const s = stateFor(plan, queue, u0);
    const g = bp.gate(s, fresh({}), NOW, null);
    expect(g.decision).toBe("spawn");
    expect(g.task).toMatchObject({ id: "p0", generator: "prompt" });
    expect(g.state.inFlight.map((t) => t.id)).toEqual(["p0"]);
    expect(g.state.queue.map((t) => t.id)).toEqual(["i1", "i2"]);
    expect(g.lanes).toBe(2);
    expect(g.foreground).toBe(false);
    expect(g.passes).toEqual(["redteam"]);
  });

  test("on one lane the task runs in the foreground", () => {
    const g = bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 70 }), NOW, null);
    expect(g.decision).toBe("spawn");
    expect(g.adjusted).toEqual({ lanes: 1, from: 2 });
    expect(g.foreground).toBe(true);
  });

  test("peek decides without claiming", () => {
    const s = stateFor(plan, queue, u0);
    const g = bp.gate(s, fresh({}), NOW, null, { claim: false });
    expect(g.decision).toBe("spawn");
    expect(g.state.inFlight).toHaveLength(0);
  });

  test("lanes full → wait", () => {
    let s = bp.claimTask(stateFor(plan, queue, u0), "p0", NOW);
    s = bp.claimTask(s, "i1", NOW);
    const g = bp.gate(s, fresh({}), NOW, null);
    expect(g.decision).toBe("wait");
    expect(g.reason).toBe("lanes-full");
  });

  test("a game holding priority caps the burn at one lane (2026-12-13)", () => {
    const busy = { env: { pcBusy: "priority:wardogsclient-win64-shipping.exe" } };
    const s = bp.claimTask(stateFor(plan, queue, u0), "p0", NOW);
    expect(s.lanes).toBe(2);
    const g = bp.gate(s, fresh({}), NOW, null, busy);
    expect(g.decision).toBe("wait");
    expect(g.reason).toBe("pc-busy");
    expect(g.pcBusy).toBe("priority:wardogsclient-win64-shipping.exe");
    // with no lane in flight the one allowed lane still runs
    expect(bp.gate(stateFor(plan, queue, u0), fresh({}), NOW, null, busy).decision).toBe("spawn");
  });

  test("governorBusy reads priority, then RAM, and ignores a stale watcher", () => {
    const fs = require("fs"), os = require("os"), path = require("path");
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "gov-")), "state.json");
    const put = (o) => fs.writeFileSync(f, JSON.stringify({ heartbeat: NOW - 1000, ...o }));
    put({ pressure: { priority: ["cpu"], over: [] }, priorityBy: "game.exe" });
    expect(bp.governorBusy(NOW, f)).toBe("priority:game.exe");
    put({ pressure: { priority: [], over: ["ram"] } });
    expect(bp.governorBusy(NOW, f)).toBe("ram");
    put({ pressure: { priority: [], over: ["cpu"] } });
    expect(bp.governorBusy(NOW, f)).toBe(null);
    put({ heartbeat: NOW - 10 * 60000, pressure: { priority: ["cpu"], over: [] }, priorityBy: "game.exe" });
    expect(bp.governorBusy(NOW, f)).toBe(null);
    expect(bp.governorBusy(NOW, f + ".missing")).toBe(null);
  });

  test("H4: unreadable usage holds twice, then goes blind — one lane, half the budget, 1.5× estimates", () => {
    let s = stateFor(plan, queue, u0);
    const blind = fresh({ cached: true });
    let g = bp.gate(s, blind, NOW, null);
    expect(g.decision).toBe("hold");
    expect(g.retryMin).toBe(1);
    g = bp.gate(g.state, blind, NOW, null);
    expect(g.decision).toBe("hold");
    g = bp.gate(g.state, blind, NOW, null);
    expect(g.decision).toBe("spawn");
    expect(g.blind).toBe(true);
    // a second lane is never opened blind
    const g2 = bp.gate(g.state, blind, NOW, null);
    expect(g2.decision).toBe("wait");
    expect(g2.reason).toBe("blind-lane-busy");
  });

  test("blind mode ends in a drain when its allowance is used up", () => {
    const tight = usage({ weeklyUsed: 92, weeklyResetMin: 30 * 60 });
    const p = { ...plan, profile: "max", lanes: 1 };
    let s = stateFor(p, [task("a", "L", "P0"), task("b", "L")], tight);
    s.holds = bp.HOLD_LIMIT - 1;
    const g = bp.gate(s, fresh({ cached: true }), NOW, null);
    // allowance = 0.5 × (8 − 5) = 1.5 %; one L at max costs 2 % × 1.5 → no fit
    expect(g.decision).toBe("finish");
    expect(g.reason).toBe("usage-unknown");
  });

  test("blind between two rounds: the burn waits for the round that is out and asks the next one for small tasks — it does not end", () => {
    const blind = fresh({ cached: true });
    let s = stateFor(plan, [], u0, { refill: true });
    s.holds = bp.HOLD_LIMIT - 1;
    const g = bp.gate(s, blind, NOW, null);
    expect(g).toMatchObject({ decision: "refill", reason: "queue-short", sizeHint: "S", blind: true, generator: "intent" });
    expect(g.state.blind.estSpentPct).toBeGreaterThan(0);
    const g2 = bp.gate(g.state, blind, NOW, null);
    expect(g2).toMatchObject({ decision: "wait", reason: "refill-pending", blind: true });
    // without room for a round and one result inside the blind allowance it ends
    const tight = usage({ weeklyUsed: 94, weeklyResetMin: 30 * 60 });
    let t = stateFor({ ...plan, lanes: 1 }, [], tight, { refill: true });
    t.holds = bp.HOLD_LIMIT - 1;
    expect(bp.gate(t, blind, NOW, null)).toMatchObject({ decision: "finish", reason: "usage-unknown" });
  });

  test("a fresh reading ends blind mode", () => {
    let s = stateFor(plan, queue, u0);
    s.holds = bp.HOLD_LIMIT - 1;
    s = bp.gate(s, fresh({ cached: true }), NOW, null).state;
    expect(s.blind).toBeTruthy();
    s.inFlight = [];
    const g = bp.gate(s, fresh({}), NOW, null);
    expect(g.state.blind).toBeUndefined();
    expect(g.state.events.some((e) => e.type === "blind-end")).toBe(true);
  });

  test("the week's keep ends the burn: 'week-target' for a burn, 'reserve' once the burn is off", () => {
    const s = stateFor(plan, queue, u0);
    const g = bp.gate(s, fresh({ weeklyUsed: 96 }), NOW, null);
    expect(g.decision).toBe("finish");
    expect(g.reason).toBe("week-target");
    expect(g.state.drained).toBe(true);
    const off = bp.gate(bp.burnOff(s, "test", NOW), fresh({ weeklyUsed: 96 }), NOW, null);
    expect(off.reason).toBe("reserve");
  });

  test("the derived keep is the line, not the fixed reserve", () => {
    const target = { pc: "on", hardness: "expiring", keepPct: 12, keepWhy: "pace", horizonAt: null };
    const s = stateFor(bp.derivePlan({ usage: u0, queue, target }), queue, u0, { target });
    expect(bp.gate(s, fresh({ weeklyUsed: 87 }), NOW, null).decision).toBe("spawn");
    expect(bp.gate(s, fresh({ weeklyUsed: 88 }), NOW, null)).toMatchObject({ decision: "finish", reason: "week-target" });
    // 'everything': down to the floor
    const all = { ...target, hardness: "all", keepPct: bp.WEEK_FLOOR_PCT, keepWhy: "all" };
    const one = [task("s", "S", "P0")];
    const sAll = stateFor(bp.derivePlan({ usage: u0, queue: one, target: all }), one, u0, { target: all });
    expect(bp.gate(sAll, fresh({ weeklyUsed: 98 }), NOW, null).decision).toBe("spawn");
    expect(bp.gate(sAll, fresh({ weeklyUsed: 99 }), NOW, null).reason).toBe("week-target");
  });

  test("tasks in flight are counted in full against what is left", () => {
    // 7.5 % left, keep 5: one L at max in flight takes 2 of the 2.5 → another L does not fit, an S does
    let s = stateFor(plan, [task("a", "L", "P0"), task("b", "L"), task("c", "S")], u0);
    s = bp.claimTask(s, "a", NOW);
    const g = bp.gate(s, fresh({ weeklyUsed: 92.5 }), NOW, null);
    expect(g.decision).toBe("spawn");
    expect(g.task.id).toBe("c");
    expect(g.budgetLeftPct).toBe(0.5);
  });

  test("a week that reset since the start drains (the burned budget is gone)", () => {
    const s = stateFor(plan, queue, u0);
    const later = NOW + 31 * 60 * 60000;
    const g = bp.gate(s, bp.normalizeUsage(raw({ weeklyUsed: 2, ageMin: -31 * 60 }), later, 2), later, null);
    expect(g.reason).toBe("week-reset");
    // Whoever calls the gate first says it to the user, also while lanes still land (#1439).
    expect(g.userLine).toMatch(/Der Burn ist vorbei/);
    const busy = bp.gate(bp.claimTask(s, "p0", NOW), { ok: false }, later, null);
    expect(busy).toMatchObject({ decision: "wait", drainReason: "week-reset", userLine: g.userLine });
    expect(bp.gate(s, u0, NOW, null)).not.toHaveProperty("userLine");
  });

  test("a drain names what stays in the queue: the user's order apart from found work (#1441)", () => {
    const q = [task("o1", "S", "P0"), { ...task("o2", "S"), source: "refill", generator: "intent" }, { ...task("f1", "S"), source: "refill", generator: "polish" }];
    const s = stateFor(plan, q, u0);
    const later = NOW + 31 * 60 * 60000;
    const usage = bp.normalizeUsage(raw({ weeklyUsed: 2, ageMin: -31 * 60 }), later, 2);
    const g = bp.gate(s, usage, later, null);
    expect(g).toMatchObject({ decision: "finish", reason: "week-reset", leftover: { order: ["o1", "o2"], proposals: ["f1"] } });
    // asked again, and after the last lane came back: the same answer
    expect(bp.gate(g.state, usage, later, null).leftover).toEqual(g.leftover);
    expect(bp.gate({ ...s, queue: [] }, usage, later, null)).not.toHaveProperty("leftover");
  });

  test("the horizon ends the burn without a reading; a run with the burn off has none", () => {
    const target = { pc: "off", hardness: "expiring", keepPct: 5, keepWhy: "minimum", horizonAt: new Date(NOW + 60 * 60000).toISOString() };
    const s = stateFor(plan, queue, u0, { target });
    expect(bp.gate(s, fresh({}), NOW + 59 * 60000, null).decision).toBe("spawn");
    const late = NOW + 61 * 60000;
    expect(bp.gate(s, { ok: false, reason: "stale" }, late, null)).toMatchObject({ decision: "finish", reason: "horizon" });
    // a task still running lands first
    const busy = bp.gate(bp.claimTask(s, "p0", NOW), { ok: false }, late, null);
    expect(busy).toMatchObject({ decision: "wait", reason: "draining", drainReason: "horizon" });
    const lateUsage = bp.normalizeUsage({ ...raw({}), timestamp: new Date(late).toISOString() }, late, 2);
    expect(bp.gate(bp.burnOff(s, "test", NOW), lateUsage, late, null).decision).toBe("spawn");
  });

  // The window is a target (K3 reversed): the first version stopped starting
  // work at 80–85 % and left the rest of every window unused.
  describe("the 5-hour window is filled, not avoided", () => {
    test("a task whose whole projected run fits starts", () => {
      const s = stateFor(plan, [task("big", "L", "P0"), task("small", "S")], u0);
      const g = bp.gate(s, fresh({ sessionUsed: 80 }), NOW, null);
      // default rate: 3 %/h weekly × 10 → 30 %/h per lane; L = 40 min → +20 %, S = 8 min → +4 %
      expect(g.decision).toBe("spawn");
      expect(g.task.id).toBe("small");
      expect(g.windowProjectedPct).toBe(84);
      expect(g.windowOverrun).toBeUndefined();
    });

    test("no projected run fits, the window is below the small-task line → the smallest task starts anyway", () => {
      const s = stateFor(plan, [task("big", "L", "P0"), task("mid", "M")], u0);
      const g = bp.gate(s, fresh({ sessionUsed: 90 }), NOW, null);
      expect(g.decision).toBe("spawn");
      expect(g.task.id).toBe("mid");
      expect(g.windowOverrun).toBe(true);
    });

    test("…a small one before a bigger one, whatever the priority", () => {
      const s = stateFor(plan, [task("mid", "M", "P0"), task("small", "S", "P4")], u0);
      // measured: 63 %/h per lane — even the small task (8 min) projects past the target
      s.readings = [
        { at: new Date(NOW - 60 * 60000).toISOString(), weeklyRemaining: 30, sessionUsed: 30, lanesBusy: 1 },
        { at: new Date(NOW - 60000).toISOString(), weeklyRemaining: 29, sessionUsed: 89, lanesBusy: 1 },
      ];
      const g = bp.gate(s, fresh({ sessionUsed: 93 }), NOW, null);
      expect(g.decision).toBe("spawn");
      expect(g.task.id).toBe("small");
      expect(g.windowOverrun).toBe(true);
      expect(g.windowProjectedPct).toBeGreaterThan(bp.WINDOW_TARGET_PCT);
    });

    test("…with refill on, a round for small tasks is asked for instead of starting a big one", () => {
      const s = stateFor(plan, [task("big", "L", "P0")], u0, { refill: true });
      const g = bp.gate(s, fresh({ sessionUsed: 90 }), NOW, null);
      expect(g).toMatchObject({ decision: "refill", reason: "window-rest", sizeHint: "S" });
    });

    test("from the small-task line on nothing new starts: the run pauses until the reset, it does not end", () => {
      const s = stateFor(plan, [task("big", "L", "P0"), task("small", "S")], u0);
      const g = bp.gate(s, fresh({ sessionUsed: 96 }), NOW, null);
      expect(g.decision).toBe("pause");
      expect(g.reason).toBe("window");
      expect(g.state.status).toBe("paused");
      expect(g.state.drained).toBe(false);
      expect(Date.parse(g.resumeAt) - NOW).toBe((200 + bp.RESUME_BUFFER_MIN) * 60000);
      // no auto-resume armed → no cron: the user's own "weiter" resumes (and is asked)
      expect(g.resumeCron).toBeNull();
      expect(g.resumeCronRetry).toBeNull();
    });

    test("…with auto-resume armed it names the cron to arm, and a second one in case the first still hits the limit", () => {
      const s = stateFor(plan, [task("big", "L", "P0")], u0, { autoArmed: true });
      const g = bp.gate(s, fresh({ sessionUsed: 96, sessionResetMin: 90 }), NOW, null);
      expect(g.decision).toBe("pause");
      expect(Date.parse(g.resumeAt) - NOW).toBe((90 + bp.RESUME_BUFFER_MIN) * 60000);
      expect(g.resumeCron).toBe(bp.toCronExpression(NOW + (90 + bp.RESUME_BUFFER_MIN) * 60000));
      expect(g.resumeCronRetry).toBe(bp.toCronExpression(NOW + (90 + bp.RESUME_BUFFER_MIN + bp.RESUME_RETRY_MIN) * 60000));
    });

    test("…while a lane is busy the gate waits instead of pausing", () => {
      let s = stateFor(plan, [task("a", "S", "P0"), task("big", "L")], u0, { autoArmed: true });
      s = bp.claimTask(s, "a", NOW);
      const g = bp.gate(s, fresh({ sessionUsed: 96 }), NOW, null);
      expect(g.decision).toBe("wait");
      expect(g.state.status).toBe("running");
    });

    test("…a window this fresh takes any task (no infinite wait for a huge one)", () => {
      const s = stateFor(plan, [task("big", "L", "P0")], u0);
      const g = bp.gate(s, fresh({ sessionUsed: 3 }), NOW, null);
      expect(g.decision).toBe("spawn");
    });

    test("an account without a window is never paused by one", () => {
      const nw = (o) => bp.normalizeUsage({ ...raw(o), session: undefined, plan: "Ultra" }, NOW, bp.USAGE_FRESH_MIN);
      const s = stateFor(bp.derivePlan({ usage: nw({}), queue }), queue, nw({}), { autoArmed: true });
      const g = bp.gate(s, nw({}), NOW, null);
      expect(g.decision).toBe("spawn");
      expect(g.windowProjectedPct).toBeNull();
      expect(g.rearmResumeCron).toBeNull();
    });
  });

  test("the window rate is measured from readings once there are some", () => {
    const s = stateFor(plan, queue, u0);
    s.readings = [
      { at: new Date(NOW - 60 * 60000).toISOString(), weeklyRemaining: 30, sessionUsed: 10, lanesBusy: 1 },
      { at: new Date(NOW).toISOString(), weeklyRemaining: 29, sessionUsed: 22, lanesBusy: 1 },
    ];
    const r = bp.sessionRatePerLane(s, "max", bp.calibrationFor(null, "Max 20x"));
    expect(r.source).toBe("measured");
    expect(r.rate).toBeCloseTo(12, 5);
  });

  test("…and the lanes of other burn sessions count as busy lanes of that rate", () => {
    const s = stateFor(plan, queue, u0);
    const g = bp.gate(s, fresh({}), NOW, null, { env: { burnSessions: 2, peerBusyLanes: 2 } });
    expect(g.state.readings[g.state.readings.length - 1].lanesBusy).toBe(2);
  });

  test("two tasks on the same file never run at once", () => {
    let s = stateFor({ ...plan, lanes: 2 }, [task("a", "S", "P0", { files: ["x.js"] }), task("b", "S", "P2", { files: ["x.js"] })], u0);
    s = bp.claimTask(s, "a", NOW);
    const g = bp.gate(s, fresh({}), NOW, null);
    expect(g.decision).toBe("wait");
    expect(g.reason).toBe("file-conflict");
  });

  test("a new 5-hour window asks for a re-armed resume cron, with its retry", () => {
    const s = stateFor(plan, queue, u0, { autoArmed: true });
    const g = bp.gate(s, fresh({ sessionResetMin: 120 }), NOW, null);
    expect(g.rearmResumeCron).toBeTruthy();
    expect(g.rearmResumeCron.retryCron).toBe(bp.toCronExpression(NOW + (120 + bp.RESUME_BUFFER_MIN + bp.RESUME_RETRY_MIN) * 60000));
    s.resume.cronFor = g.rearmResumeCron.windowResetAt;
    const g2 = bp.gate(s, fresh({ sessionResetMin: 120 }), NOW, null);
    expect(g2.rearmResumeCron).toBeNull();
  });

  test("burn off: standard profile, no overrides, fixed reserve, one lane that is never re-sized", () => {
    const s = bp.burnOff(stateFor(plan, queue, u0), "test", NOW);
    const g = bp.gate(s, fresh({}), NOW, null);
    expect(g.taskProfile).toBe("standard");
    expect(g.models).toEqual({});
    expect(g.passes).toEqual([]);
    expect(g.lanes).toBe(1);
    expect(g.adjusted).toBeNull();
  });

  test("finished and paused runs never spawn — and a paused one is a wait, never a reason to finish", () => {
    const s = stateFor(plan, queue, u0);
    expect(bp.gate(bp.finishState(s, "COMPLETED", NOW), fresh({}), NOW, null)).toMatchObject({ decision: "stop", reason: "finished" });
    // A round or a QA run that reports after the pause gates again. "stop" there
    // was read as "leave the loop → state finish": the night ended at the first
    // full window (redteam 1, 2026-12-06).
    const resumeAtMs = NOW + 3 * 3600000;
    const g = bp.gate(bp.pauseState(s, { reason: "window", resumeAtMs }, NOW), fresh({}), NOW, null);
    expect(g).toMatchObject({ decision: "wait", reason: "paused", resumeAt: new Date(resumeAtMs).toISOString() });
    expect(g.state.status).toBe("paused");
  });
});

describe("lanes — re-sized at every gate call to reach the target", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 10 });
  const queue = Array.from({ length: 8 }, (_, i) => task(`t${i}`, "M", i ? "P2" : "P0"));
  const plan = bp.derivePlan({ usage: u0, queue });
  const fresh = (o) => bp.normalizeUsage(raw({ weeklyUsed: 40, ...o }), NOW, bp.USAGE_FRESH_MIN);

  test("a window that is filling drops lanes, little time for much room adds them", () => {
    const s = stateFor(plan, queue, u0);
    expect(s.lanes).toBe(2);
    const down = bp.gate(s, fresh({ sessionUsed: 70 }), NOW, null);
    expect(down.adjusted).toEqual({ lanes: 1, from: 2 });
    expect(down.state.events.some((e) => e.type === "lanes" && e.to === 1)).toBe(true);
    const up = bp.gate(s, fresh({ sessionUsed: 10, sessionResetMin: 60 }), NOW, null);
    expect(up.adjusted).toEqual({ lanes: 4, from: 2 });
    expect(up.foreground).toBe(false);
  });

  test("a second burn session halves the share; together they stay under the machine's lanes", () => {
    const s = stateFor(plan, queue, u0);
    const g = bp.gate(s, fresh({ sessionUsed: 10, sessionResetMin: 60 }), NOW, null, { env: { burnSessions: 2 } });
    expect(g.lanes).toBe(2);
    const many = bp.gate(s, fresh({ sessionUsed: 10, sessionResetMin: 10 }), NOW, null, { env: { burnSessions: 2 } });
    expect(many.lanes).toBe(Math.floor(bp.MACHINE_LANE_CAP / 2));
  });

  test("the lane cap of the run holds", () => {
    const capped = bp.derivePlan({ usage: u0, queue, laneCap: 1 });
    const g = bp.gate(stateFor(capped, queue, u0), fresh({ sessionUsed: 10, sessionResetMin: 30 }), NOW, null);
    expect(g.lanes).toBe(1);
    expect(g.adjusted).toBeNull();
  });
});

describe("other sessions — non-burn work goes first, the burn holds only at the line", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 10 });
  const queue = [task("p0", "S", "P0"), task("i1", "S"), task("i2", "S")];
  const plan = bp.derivePlan({ usage: u0, queue });
  const fresh = (o) => bp.normalizeUsage(raw({ weeklyUsed: 40, ...o }), NOW, bp.USAGE_FRESH_MIN);
  const foreign = { env: { foreign: 1 } };

  test("with room in the window the burn keeps going beside a working session", () => {
    const g = bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 30 }), NOW, null, foreign);
    expect(g.decision).toBe("spawn");
    expect(g.foreign).toBe(1);
  });

  test("at the share kept for that session the burn holds — it does not pause until the reset", () => {
    // one working session keeps 22.5 % of the window: the burn's line is 76.5 %
    const g = bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 80 }), NOW, null, foreign);
    expect(g).toMatchObject({ decision: "hold", reason: "foreign-priority", retryMin: bp.FOREIGN_HOLD_MIN });
    expect(g.retryCron).toBe(bp.toCronExpression(NOW + (bp.FOREIGN_HOLD_MIN + 1) * 60000));
    expect(g.state.status).toBe("running");
    // the same window without that session: the burn goes on
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 80 }), NOW, null).decision).toBe("spawn");
  });

  test("a window that is really full pauses whoever else works", () => {
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 98 }), NOW, null, foreign).decision).toBe("pause");
  });

  // #1401: to the limit only with a pre-armed OS resume trigger and no working session.
  test("to the limit: an armed OS resume trigger and no working session lift the 97/99 caps", () => {
    const armed = { env: { osResume: true } };
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 98 }), NOW, null).decision).toBe("pause");
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 98 }), NOW, null, armed).decision).toBe("spawn");
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 99.5 }), NOW, null, armed).decision).toBe("spawn");
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 100 }), NOW, null, armed).decision).toBe("pause");
  });

  test("to the limit: a working session brings the old caps back even with the trigger armed", () => {
    const both = { env: { osResume: true, foreign: 1 } };
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ sessionUsed: 98 }), NOW, null, both).decision).toBe("pause");
    expect(bp.toLimitOk(true, { count: 1 }, { osResume: true })).toBe(false);
    expect(bp.toLimitOk(true, { count: 0 }, {})).toBe(false);
    expect(bp.toLimitOk(true, { count: 0 }, { osResume: true })).toBe(true);
  });

  test("to the limit: the week keeps the pace need only, not the fixed 5 %", () => {
    const k = bp.deriveKeep({ usage: usage({ weeklyUsed: 2, weeklyResetMin: 68 * 60 }), nowMs: NOW });
    expect(k).toMatchObject({ keepPct: bp.MIN_KEEP_PCT, why: "minimum" });
    expect(k.keepToLimitPct).toBeLessThan(bp.MIN_KEEP_PCT);
    expect(k.keepToLimitPct).toBeGreaterThanOrEqual(bp.WEEK_FLOOR_PCT);
  });

  test("the week's last percent is theirs too: hold while only their share stands in the way", () => {
    // keep 5, their share 2.25: at 7.4 % left the burn has 0.15 % — an S at max costs 0.4 %
    const g = bp.gate(stateFor(plan, queue, u0), fresh({ weeklyUsed: 92.6 }), NOW, null, foreign);
    expect(g).toMatchObject({ decision: "hold", reason: "foreign-priority" });
    expect(bp.gate(stateFor(plan, queue, u0), fresh({ weeklyUsed: 92.6 }), NOW, null).decision).toBe("spawn");
  });

  test("a run with the burn switched off is a normal session and yields to nobody", () => {
    const s = bp.burnOff(stateFor(plan, queue, u0), "test", NOW);
    const g = bp.gate(s, fresh({ sessionUsed: 80 }), NOW, null, foreign);
    expect(g.decision).toBe("spawn");
    expect(g.foreign).toBeUndefined();
  });
});

describe("refill — the queue is only the start, the limits are the job", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 10 });
  const fresh = (o) => bp.normalizeUsage(raw({ weeklyUsed: 40, ...o }), NOW, bp.USAGE_FRESH_MIN);
  const start = (queue = [task("p0", "M", "P0")]) => stateFor(bp.derivePlan({ usage: u0, queue, refill: true }), queue, u0, { refill: true });
  const found = (n, tag = "") => Array.from({ length: n }, (_, i) => ({ task: `found ${tag}${i}`, size: "S", files: [`f${tag}${i}.js`] }));

  test("the friend's case: a one-task prompt does not end the burn — the next round is asked for before the lanes run dry", () => {
    // the user's task starts first: a free lane never waits for a round
    const g = bp.gate(start(), fresh({}), NOW, null);
    expect(g.decision).toBe("spawn");
    expect(g.task.id).toBe("p0");
    // then the round is asked for, while the task runs
    const g2 = bp.gate(g.state, fresh({}), NOW, null);
    expect(g2).toMatchObject({ decision: "refill", reason: "queue-short", generator: "intent", round: 1, qaFirst: false });
    expect(["L", "M", "S"]).toContain(g2.sizeHint);
    expect(g2.state.refill.pending).toMatchObject({ generator: "intent", round: 0 });
    const g3 = bp.gate(g2.state, fresh({}), NOW, null);
    expect(g3).toMatchObject({ decision: "wait", reason: "refill-pending" });
    // the same run without refill ends when its queue is done
    const plain = stateFor(bp.derivePlan({ usage: u0, queue: [task("p0", "M", "P0")] }), [], u0);
    expect(bp.gate(plain, fresh({}), NOW, null)).toMatchObject({ decision: "finish", reason: "queue-empty" });
  });

  test("enqueue: found tasks are refill work, never ahead of the user's prompt, alone when they name no files, never twice", () => {
    const g = asked(start(), fresh({}));
    const r = bp.enqueueTasks(g.state, [
      { task: "Add tests for the parser", size: "S", files: ["a.js"] },
      { task: "  P0 " },
      { task: "Rework the cache", size: "L", priority: "P0" },
      { task: "" },
    ], {}, NOW);
    expect(r.added.map((t) => t.id)).toEqual(["intent-r1-1", "intent-r1-3"]);
    expect(r.added[0]).toMatchObject({ source: "refill", generator: "intent", round: 0, priority: "P2" });
    expect(r.added[0].exclusive).toBeUndefined();
    expect(r.added[1]).toMatchObject({ priority: "P1", exclusive: true });
    expect(r.dropped.map((d) => d.why)).toEqual(["duplicate", "no-text"]);
    expect(r.state.queue.map((t) => t.id)).toEqual(["p0", "intent-r1-3", "intent-r1-1"]);
    expect(r.state.refill).toMatchObject({ pending: null, emptyStreak: 0, round: 1 });
    expect(r.state.refill.history).toEqual([expect.objectContaining({ round: 0, generator: "intent", added: 2 })]);
    expect(() => bp.enqueueTasks(g.state, [], { generator: "magic" }, NOW)).toThrow(/--generator/);
  });

  test("a decision that belongs to the user is written down as a proposal, never queued", () => {
    const g = asked(start([]), fresh({}));
    const r = bp.enqueueTasks(g.state, [
      { task: "Add tests for the parser", size: "S", files: ["a.js"], why: "a.js:10 has no test" },
      { proposal: true, task: "Switch the cache to Redis", options: ["keep in-memory", "Redis"], why: "cache.js:4" },
      { proposal: true, task: "switch the cache to redis!" },
      { proposal: true },
    ], {}, NOW);
    expect(r.added.map((t) => t.task)).toEqual(["Add tests for the parser"]);
    expect(r.added[0].why).toBe("a.js:10 has no test");
    expect(r.proposed).toEqual([expect.objectContaining({ text: "Switch the cache to Redis", options: ["keep in-memory", "Redis"], generator: "intent" })]);
    expect(r.dropped.map((d) => d.why)).toEqual(["duplicate", "no-text"]);
    expect(r.state.queue).toHaveLength(1);
    const report = bp.buildReport(r.state, fresh({}), NOW);
    expect(report.proposals).toHaveLength(1);
    expect(bp.formatReport(report)).toMatch(/Vorschläge — deine Entscheidung, nichts davon ist gebaut:\n {2}• Switch the cache to Redis \(keep in-memory \| Redis\)/);
    // a round that only proposes found no work: it counts as empty
    const only = bp.enqueueTasks(asked(start([]), fresh({})).state, [{ proposal: true, task: "Drop the legacy export" }], {}, NOW);
    expect(only.state.refill.emptyStreak).toBe(1);
    expect(only.state.proposals).toHaveLength(1);
  });

  test("a task that names no files runs alone", () => {
    let s = start([task("a", "S", "P0", { files: ["a.js"] })]);
    s = bp.enqueueTasks(asked(s, fresh({})).state, [{ task: "sweep", size: "S" }, { task: "b", size: "S", files: ["b.js"] }], {}, NOW).state;
    const g1 = bp.gate(s, fresh({}), NOW, null);
    expect(g1.task.id).toBe("a");
    // beside a, the task with files starts; the sweep (no files) does not
    const g2 = bp.gate(g1.state, fresh({}), NOW, null);
    expect(g2.task.id).toBe("intent-r1-2");
    expect(g2.state.queue.map((t) => t.id)).toEqual(["intent-r1-1"]);
    // once the lanes are empty the sweep starts, and nothing starts beside it
    let cur = bp.landTask(bp.landTask(g2.state, "a", {}, NOW), "intent-r1-2", {}, NOW);
    cur = { ...cur, refill: { ...cur.refill, pending: { generator: "backlog", round: 1, at: new Date(NOW).toISOString() } } };
    const alone = bp.gate(cur, fresh({}), NOW, null);
    expect(alone.task.id).toBe("intent-r1-1");
    const more = bp.enqueueTasks(alone.state, [{ task: "c", size: "S", files: ["c.js"] }], {}, NOW).state;
    expect(bp.gate(more, fresh({}), NOW, null).decision).not.toBe("spawn");
  });

  test("the ladder: the user's intent comes back after every other source", () => {
    let s = start([]);
    const seenGen = [];
    for (let i = 0; i < bp.REFILL_LADDER.length; i++) {
      const g = bp.gate(s, fresh({}), NOW, null);
      expect(g.decision).toBe("refill");
      seenGen.push(g.generator);
      s = bp.enqueueTasks(g.state, found(2, `r${i}-`), {}, NOW).state;
      for (const t of [...s.queue]) s = bp.landTask(bp.claimTask(s, t.id, NOW), t.id, {}, NOW);
    }
    expect(seenGen).toEqual(["intent", "backlog", "intent", "audit", "harden", "intent", "sessions", "polish"]);
    expect(bp.gate(s, fresh({}), NOW, null).generator).toBe("intent");
  });

  test("every source came back empty → one wide last call to the user's goal, and only then 'nothing-left'", () => {
    let s = start([]);
    const asked = [];
    for (let i = 0; i < 20; i++) {
      const g = bp.gate(s, fresh({}), NOW, null);
      if (g.decision !== "refill") break;
      asked.push(g.lastCall ? `${g.generator}!` : g.generator);
      s = bp.enqueueTasks(g.state, [], {}, NOW).state;
    }
    // a dry source is not asked twice — except the last call
    expect(asked).toEqual(["intent", "backlog", "audit", "harden", "sessions", "polish", "intent!"]);
    expect(s.refill.emptyStreak).toBe(bp.REFILL_GENERATORS.length + 1);
    expect(s.refill.lastCall).toBe("empty");
    expect(bp.nextGenerator(s)).toBeNull();
    expect(bp.gate(s, fresh({}), NOW, null)).toMatchObject({ decision: "finish", reason: "nothing-left" });
  });

  test("a last call that finds something opens every source again — and the next dry spell gets its own", () => {
    let s = start([]);
    let g;
    for (let i = 0; i < 6; i++) s = bp.enqueueTasks(bp.gate(s, fresh({}), NOW, null).state, [], {}, NOW).state;
    g = bp.gate(s, fresh({}), NOW, null);
    expect(g).toMatchObject({ decision: "refill", generator: "intent", lastCall: true });
    expect(g.state.refill.pending).toMatchObject({ lastCall: true });
    s = bp.enqueueTasks(g.state, found(1), {}, NOW).state;
    expect(s.refill).toMatchObject({ emptySince: [], lastCall: null });
    expect(s.refill.history.at(-1)).toMatchObject({ lastCall: true, added: 1 });
    expect(bp.nextGenerator(s).lastCall).toBeUndefined();
  });

  test("a last call cut off by a limit is asked again, on a stale round and on a resume", () => {
    let s = start([]);
    for (let i = 0; i < 6; i++) s = bp.enqueueTasks(bp.gate(s, fresh({}), NOW, null).state, [], {}, NOW).state;
    const out = bp.gate(s, fresh({}), NOW, null).state;
    expect(out.refill.lastCall).toBe("asked");
    const later = NOW + (bp.REFILL_STALE_MIN + 1) * 60000;
    const u = bp.normalizeUsage({ ...raw({ weeklyUsed: 40 }), timestamp: new Date(later).toISOString() }, later, 2);
    expect(bp.gate(out, u, later, null)).toMatchObject({ decision: "refill", generator: "intent", lastCall: true });
    const resumed = bp.applyResume(bp.pauseState(out, { reason: "window" }, NOW), { trigger: "auto", choice: "continue", usage: fresh({}), nowMs: NOW }).state;
    expect(resumed.refill).toMatchObject({ pending: null, lastCall: null });
  });

  test("one round that finds something opens every source again", () => {
    let s = start([]);
    for (let i = 0; i < 5; i++) s = bp.enqueueTasks(bp.gate(s, fresh({}), NOW, null).state, [], {}, NOW).state;
    expect(s.refill.emptySince).toHaveLength(5);
    s = bp.enqueueTasks(bp.gate(s, fresh({}), NOW, null).state, found(1), {}, NOW).state;
    expect(s.refill).toMatchObject({ emptyStreak: 0, emptySince: [] });
  });

  test("a round that never reports back (its agent died at a limit) is given up after an hour — and its source is asked again, not written off", () => {
    const g = bp.gate(start([]), fresh({}), NOW, null);
    // before that hour the gate waits for it
    expect(bp.gate(g.state, fresh({}), NOW + 60000, null)).toMatchObject({ decision: "wait", reason: "refill-pending" });
    const later = NOW + (bp.REFILL_STALE_MIN + 1) * 60000;
    const u = bp.normalizeUsage({ ...raw({ weeklyUsed: 40 }), timestamp: new Date(later).toISOString() }, later, 2);
    const g2 = bp.gate(g.state, u, later, null);
    expect(g2).toMatchObject({ decision: "refill", generator: "backlog", round: 2 });
    // no evidence that the source is empty: a night of limit stops must not end the burn
    expect(g2.state.refill).toMatchObject({ emptyStreak: 0, emptySince: [] });
    expect(g2.state.refill.history[0]).toMatchObject({ generator: "intent", added: 0, stale: true });
  });

  test("a source whose tasks mostly fail gets no further rounds", () => {
    const s = start([]);
    s.done.push({ id: "b1", task: "b1", size: "S", generator: "backlog", source: "refill" });
    s.failed.push({ id: "b2", task: "b2", size: "S", generator: "backlog", source: "refill" }, { id: "b3", task: "b3", size: "S", generator: "backlog", source: "refill" });
    expect([...bp.benchedGenerators(s)]).toEqual(["backlog"]);
    expect(bp.nextGenerator(s).ladder).not.toContain("backlog");
    s.refill.round = 1;
    const g = bp.gate(s, fresh({}), NOW, null);
    expect(g.generator).not.toBe("backlog");
    expect(g.benched).toEqual(["backlog"]);
    // the user's own prompt is never benched, however it went
    s.failed.push(...["x", "y", "z"].map((id) => ({ id, task: id, size: "S", source: "prompt" })));
    expect([...bp.benchedGenerators(s)]).toEqual(["backlog"]);
  });

  test("every few landed tasks the next round starts with a full QA run", () => {
    let s = start([]);
    s = bp.enqueueTasks(bp.gate(s, fresh({}), NOW, null).state, found(bp.QA_EVERY), {}, NOW).state;
    for (const t of [...s.queue]) s = bp.landTask(bp.claimTask(s, t.id, NOW), t.id, {}, NOW);
    expect(bp.gate(s, fresh({}), NOW, null, { claim: false }).qaFirst).toBe(true);
    s = bp.recordQa(s, "green", NOW);
    expect(s.refill).toMatchObject({ landedSinceQa: 0, lastQa: { result: "green" } });
    expect(bp.gate(s, fresh({}), NOW, null, { claim: false }).qaFirst).toBe(false);
  });

  test("a round needs room for itself and one result; without it the week target is reached", () => {
    // keep 5: at 5.3 % left a round (0.2 %) plus a result does not fit
    const g = bp.gate(start([]), fresh({ weeklyUsed: 94.7 }), NOW, null);
    expect(g).toMatchObject({ decision: "finish", reason: "week-target" });
  });

  test("switching the burn off drops what the rounds found and asks for no more; switching it on again asks again", () => {
    let s = start();
    s = bp.enqueueTasks(asked(s, fresh({})).state, found(2), {}, NOW).state;
    const off = bp.burnOff(s, "user", NOW);
    expect(off.queue.map((t) => t.id)).toEqual(["p0"]);
    expect(off.skipped).toHaveLength(2);
    expect(off.refill).toMatchObject({ enabled: false, wasEnabled: true });
    const g = bp.gate({ ...off, queue: [] }, fresh({}), NOW, null);
    expect(g).toMatchObject({ decision: "finish", reason: "queue-empty" });
    const on = bp.applyResume(bp.pauseState(off, { reason: "window" }, NOW), { trigger: "manual", choice: "continue", usage: u0, nowMs: NOW + 1 });
    expect(on.applied).toBe("continue");
    expect(on.state.refill.enabled).toBe(true);
    expect(on.state.refill.wasEnabled).toBeUndefined();
  });

  test("a wait with nothing in flight names the cron that looks again — nothing else would", () => {
    const g1 = bp.gate(start([]), fresh({}), NOW, null);
    expect(g1.decision).toBe("refill");
    // the round is out, no lane works: if its answer never lands, only a cron calls the gate again
    const g2 = bp.gate(g1.state, fresh({}), NOW, null);
    expect(g2).toMatchObject({ decision: "wait", reason: "refill-pending", inFlight: 0 });
    expect(g2.retryCron).toBe(bp.toCronExpression(NOW + (bp.REFILL_STALE_MIN + 1) * 60000));
    // an unreadable usage: hold, and the cron for the retry
    const hold = bp.gate(start([]), { ok: false, reason: "stale" }, NOW, null);
    expect(hold).toMatchObject({ decision: "hold", reason: "usage-unknown" });
    expect(hold.retryCron).toBe(bp.toCronExpression(NOW + 2 * 60000));
    // with a lane working, its landing is the next gate call: no cron
    const busy = bp.gate(start(), fresh({}), NOW, null);
    expect(busy.decision).toBe("spawn");
    expect(bp.gate(busy.state, { ok: false, reason: "stale" }, NOW, null).retryCron).toBeUndefined();
  });

  test("a requeued refill task stays a refill task", () => {
    let s = start([]);
    s = bp.enqueueTasks(bp.gate(s, fresh({}), NOW, null).state, [{ task: "sweep", size: "S" }], {}, NOW).state;
    s = bp.requeueTask(bp.claimTask(s, "intent-r1-1", NOW), "intent-r1-1", { note: "after a hard stop" }, NOW);
    expect(s.queue[0]).toMatchObject({ source: "refill", generator: "intent", round: 0, exclusive: true, requeues: 1 });
  });
});

describe("costSkew — estimates that prove too low are corrected upward, never downward", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60 });
  const cal = bp.calibrationFor(null, "Max 20x");
  const landed = () => {
    const q = [task("a", "L", "P0"), task("b", "L"), task("c", "L"), task("d", "S")];
    let s = stateFor(bp.derivePlan({ usage: u0, queue: q }), q, u0);
    for (const id of ["a", "b"]) s = bp.landTask(bp.claimTask(s, id, NOW), id, {}, NOW + 1);
    return s; // two L at max: 4 % estimated
  };

  test("observed ÷ estimated, capped, and only once enough was estimated", () => {
    expect(bp.costSkew(landed(), { weeklyRemaining: 52 }, cal)).toBe(2);
    expect(bp.costSkew(landed(), { weeklyRemaining: 30 }, cal)).toBe(3);
    expect(bp.costSkew(landed(), { weeklyRemaining: 58 }, cal)).toBe(1);
    const q = [task("a", "S", "P0")];
    let s = stateFor(bp.derivePlan({ usage: u0, queue: q }), q, u0);
    s = bp.landTask(bp.claimTask(s, "a", NOW), "a", {}, NOW + 1);
    expect(bp.costSkew(s, { weeklyRemaining: 50 }, cal)).toBe(1);
  });

  test("the gate fits tasks with the corrected cost", () => {
    const fresh = (o) => bp.normalizeUsage(raw(o), NOW, bp.USAGE_FRESH_MIN);
    // 8.5 % left, keep 5 → 3.5 %; the run's estimates were off by 3× (capped): an L (2 % → 6 %) no longer fits, the S does
    const g = bp.gate(landed(), fresh({ weeklyUsed: 91.5 }), NOW + 2, null);
    expect(g.decision).toBe("spawn");
    expect(g.task.id).toBe("d");
  });
});

describe("applyResume — continue, switch off, end", () => {
  const u0 = usage({ weeklyUsed: 60, weeklyResetMin: 30 * 60 });
  const queue = [task("p0", "L", "P0"), task("i1", "M"), task("f1", "S", "P4", { source: "discovery" })];
  const base = () => bp.pauseState(stateFor(bp.derivePlan({ usage: u0, queue }), queue, u0), { reason: "window" }, NOW);

  test("off: standard depth on one lane, filler dropped, run continues", () => {
    const r = bp.applyResume(base(), { trigger: "manual", choice: "off", usage: u0, nowMs: NOW + 1 });
    expect(r.applied).toBe("off");
    expect(r.state.burn.active).toBe(false);
    expect(r.state.profile).toBe("standard");
    expect(r.state.lanes).toBe(1);
    expect(r.state.queue.map((t) => t.id)).toEqual(["p0", "i1"]);
    expect(r.state.skipped.map((t) => t.id)).toEqual(["f1"]);
    expect(r.state.status).toBe("running");
  });

  test("continue: plan re-derived from the CURRENT usage", () => {
    const later = usage({ weeklyUsed: 88, weeklyResetMin: 20 * 60 });
    const r = bp.applyResume(base(), { trigger: "auto", choice: "continue", usage: later, nowMs: NOW + 1 });
    expect(r.applied).toBe("continue");
    expect(r.state.burn.active).toBe(true);
    expect(r.state.plan.remainingAtStart).toBe(12);
    expect(r.state.profile).toBe("deep"); // < 10 % spendable now
  });

  test("continue after the weekly reset turns the burn off", () => {
    const s = base();
    const later = NOW + 31 * 60 * 60000;
    const r = bp.applyResume(s, { trigger: "manual", choice: "continue", usage: bp.normalizeUsage(raw({ weeklyUsed: 1, ageMin: -31 * 60 }), later, 10), nowMs: later });
    expect(r.applied).toBe("off");
    expect(r.why).toBe("week-reset");
    expect(Date.parse(r.state.weekResetAt)).toBeGreaterThan(later);
  });

  test("continue without a burnable budget falls back to off, with the reason", () => {
    const r = bp.applyResume(base(), { trigger: "auto", choice: "continue", usage: usage({ weeklyUsed: 97 }), nowMs: NOW + 1 });
    expect(r.applied).toBe("off");
    expect(r.why).toBe("no-budget");
  });

  test("a finished run stays finished: a leftover resume cron brings nothing back", () => {
    const done = bp.finishState(base(), "COMPLETED", NOW);
    for (const choice of ["continue", "off", "end"]) {
      const r = bp.applyResume(done, { trigger: "auto", choice, usage: u0, nowMs: NOW + 1 });
      expect(r, choice).toMatchObject({ applied: "none", why: "finished" });
      expect(r.state, choice).toEqual(done);
    }
  });

  test("a burn that was switched off is not switched on again by a cron — only by the user", () => {
    const off = bp.applyResume(base(), { trigger: "manual", choice: "off", usage: u0, nowMs: NOW + 1 }).state;
    const auto = bp.applyResume(bp.pauseState(off, { reason: "window" }, NOW + 2), { trigger: "auto", choice: "continue", usage: u0, nowMs: NOW + 3 });
    expect(auto).toMatchObject({ applied: "off", why: "burn-off" });
    expect(auto.state.burn.active).toBe(false);
    const manual = bp.applyResume(bp.pauseState(off, { reason: "window" }, NOW + 2), { trigger: "manual", choice: "continue", usage: u0, nowMs: NOW + 3 });
    expect(manual.applied).toBe("continue");
    expect(manual.state.burn.active).toBe(true);
  });

  test("one failed usage reading at the resume does not switch the burn off — the gate's hold takes it from there", () => {
    const before = base();
    const r = bp.applyResume(before, { trigger: "auto", choice: "continue", usage: { ok: false, reason: "cached" }, nowMs: NOW + 1 });
    expect(r).toMatchObject({ applied: "continue", why: "usage-unknown" });
    expect(r.state.burn.active).toBe(true);
    expect(r.state.status).toBe("running");
    // nothing was dropped and the plan is the one the run had
    expect(r.state.queue.map((t) => t.id)).toEqual(["p0", "i1", "f1"]);
    expect(r.state).toMatchObject({ profile: before.profile, lanes: before.lanes });
    expect(r.state.plan).toEqual(before.plan);
    // the same for a weekly reset minutes away: what is left expires, so it is burned
    const soon = bp.applyResume(before, { trigger: "auto", choice: "continue", usage: usage({ weeklyUsed: 60, weeklyResetMin: 20 }), nowMs: NOW + 1 });
    expect(soon).toMatchObject({ applied: "continue", why: "reset-imminent" });
  });

  test("end drains", () => {
    const r = bp.applyResume(base(), { trigger: "manual", choice: "end", usage: u0, nowMs: NOW + 1 });
    expect(r.state.drained).toBe(true);
    expect(r.state.drainReason).toBe("user-ended");
  });

  test("records the resume so the hook stays quiet afterwards", () => {
    const r = bp.applyResume(base(), { trigger: "manual", choice: "off", usage: u0, nowMs: NOW + 1, sessionId: "S9" });
    expect(r.state.lastResume).toMatchObject({ trigger: "manual", requested: "off", applied: "off" });
    expect(r.state.sessionId).toBe("S9");
  });
});

describe("state transitions", () => {
  const u0 = usage();
  const queue = [task("p0", "M", "P0"), task("i1", "M")];
  const s0 = () => stateFor(bp.derivePlan({ usage: u0, queue }), queue, u0);

  test("claim → land", () => {
    let s = bp.claimTask(s0(), "p0", NOW, { agent: "core", agentId: "A1", branch: "burn/t-core-1" });
    s = bp.landTask(s, "p0", { sha: "abc1234" }, NOW + 1);
    expect(s.done[0]).toMatchObject({ id: "p0", sha: "abc1234", pushed: true, agentId: "A1" });
  });

  test("requeue keeps the wip branch and the priority order", () => {
    let s = bp.claimTask(s0(), "p0", NOW, { branch: "burn/t-core-1" });
    s = bp.requeueTask(s, "p0", { branch: "burn/t-core-1", note: "after a hard stop" }, NOW + 1);
    expect(s.queue.map((t) => t.id)).toEqual(["p0", "i1"]);
    expect(s.queue[0]).toMatchObject({ branch: "burn/t-core-1", requeues: 1 });
  });

  test("requeue with excluded stamps the queue item, its event, and the next spawn's task", () => {
    let s = bp.claimTask(s0(), "p0", NOW, { branch: "burn/t-core-1" });
    s = bp.requeueTask(s, "p0", { branch: "burn/t-core-1", excluded: [".env"] }, NOW + 1);
    expect(s.queue[0]).toMatchObject({ id: "p0", excluded: [".env"] });
    expect(s.events[s.events.length - 1]).toMatchObject({ type: "requeue", excluded: [".env"] });
    const g = bp.gate(s, u0, NOW + 2, null);
    expect(g.task).toMatchObject({ id: "p0", excluded: [".env"] });
  });

  test("requeue without excluded (or an empty list) adds no excluded field", () => {
    let s = bp.claimTask(s0(), "p0", NOW, { branch: "burn/t-core-1" });
    let r = bp.requeueTask(s, "p0", { branch: "burn/t-core-1" }, NOW + 1);
    expect(r.queue[0]).not.toHaveProperty("excluded");
    s = bp.claimTask(s0(), "p0", NOW, { branch: "burn/t-core-1" });
    r = bp.requeueTask(s, "p0", { branch: "burn/t-core-1", excluded: [] }, NOW + 1);
    expect(r.queue[0]).not.toHaveProperty("excluded");
  });

  test("events are capped and every transition beats the heartbeat", () => {
    let s = s0();
    for (let i = 0; i < 250; i++) s = bp.setResumePolicy(s, { auto: i % 2 ? "off" : "continue" }, NOW + i);
    expect(s.events.length).toBeLessThanOrEqual(200);
    expect(s.heartbeatAt).toBe(new Date(NOW + 249).toISOString());
  });
});

describe("classifyInFlight — resume actions (K2)", () => {
  const base = { id: "t", branch: "b", worktree: "w", worktreeExists: true, commitsAhead: 0, dirty: false, wip: false, agentId: null, sessionId: null };

  test("a dirty worktree is salvaged, never ignored", () => {
    const c = bp.classifyInFlight({ ...base, dirty: true });
    expect(c.salvage).toBe(true);
    expect(c.action).toBe("requeue-with-branch");
  });

  test("same session and a known agent → continue it with its context", () => {
    expect(bp.classifyInFlight({ ...base, dirty: true, agentId: "A1", sessionId: "S1" }, { sessionId: "S1" }).action).toBe("continue-agent");
    expect(bp.classifyInFlight({ ...base, agentId: "A1", sessionId: "S1" }, { sessionId: "S2" }).action).toBe("requeue");
  });

  test("finished commits merge; wip commits requeue on their branch; nothing requeues", () => {
    expect(bp.classifyInFlight({ ...base, commitsAhead: 2 }).action).toBe("merge");
    expect(bp.classifyInFlight({ ...base, commitsAhead: 2, wip: true }).action).toBe("requeue-with-branch");
    expect(bp.classifyInFlight(base).action).toBe("requeue");
  });
});

describe("2026-09-26 audit — blind mode keeps the checks that need no reading (AUD-C019)", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 20, sessionResetMin: 120 });
  const q = [task("p0", "M", "P0"), task("i1"), task("i2")];
  const p = bp.derivePlan({ usage: u0, queue: q, plan: "Max 20x" });
  const blind = { ok: false, reason: "cached: scraper profile not logged in" };

  test("the weekly reset ends the burn even while usage is unreadable", () => {
    const s = stateFor(p, q, u0);
    const after = Date.parse(s.weekResetAt) + 10 * 60000;
    const g = bp.gate(s, blind, after, null);
    expect(g.decision).toBe("finish");
    expect(g.reason).toBe("week-reset");
    expect(g.state.inFlight).toHaveLength(0);
  });

  test("a window the last reading saw at 97 % pauses until its reset instead of spawning blind", () => {
    const t1 = NOW + 50 * 60000;
    let s = stateFor(p, q, u0);
    // the last good reading: window at 97 %, 70 min to its reset
    s = bp.gate(s, bp.normalizeUsage({ ...raw({ weeklyUsed: 43, sessionUsed: 97, sessionResetMin: 70 }), timestamp: new Date(t1).toISOString() }, t1, 2), t1, null, { claim: false }).state;
    s.status = "running";
    delete s.pause;
    expect(s.budgetAt.sessionResetAt).toBe(new Date(t1 + 70 * 60000).toISOString());
    s.holds = bp.HOLD_LIMIT - 1;
    const g = bp.gate(s, blind, t1 + 5 * 60000, null);
    expect(g.decision).toBe("pause");
    expect(g.reason).toBe("window");
    expect(g.blind).toBe(true);
    expect(Date.parse(g.resumeAt)).toBe(t1 + (70 + bp.RESUME_BUFFER_MIN) * 60000);
    // after that window's reset the blind gate may spawn again (capped)
    s.holds = bp.HOLD_LIMIT - 1;
    const g2 = bp.gate(s, blind, t1 + 75 * 60000, null);
    expect(g2.decision).toBe("spawn");
    expect(g2.blind).toBe(true);
  });

  test("an empty queue behind a full window pauses until the reset too — an unreadable usage is not the end of the run", () => {
    const t1 = NOW + 50 * 60000;
    let s = stateFor(bp.derivePlan({ usage: u0, queue: [], plan: "Max 20x", refill: true }), [], u0, { refill: true });
    // the last good reading: window at 90 %, 70 min to its reset — a blind round would overrun the cap
    s = bp.gate(s, bp.normalizeUsage({ ...raw({ weeklyUsed: 43, sessionUsed: 90, sessionResetMin: 70 }), timestamp: new Date(t1).toISOString() }, t1, 2), t1, null, { claim: false }).state;
    s.status = "running";
    delete s.pause;
    s.holds = bp.HOLD_LIMIT - 1;
    const g = bp.gate(s, blind, t1 + 5 * 60000, null);
    // was: finish 'usage-unknown' — a permanent end, although the window resets in an hour (redteam 8)
    expect(g).toMatchObject({ decision: "pause", reason: "window", blind: true });
    expect(Date.parse(g.resumeAt)).toBe(t1 + (70 + bp.RESUME_BUFFER_MIN) * 60000);
  });

  test("2026-09-26 finding 11: blind spend accumulates across tasks in the same window, so the third of three (each alone fits) pauses", () => {
    const q5 = [task("p0", "S", "P0"), task("p1", "S", "P0"), task("p2", "S", "P0"), task("p3", "S", "P0")];
    const p5 = bp.derivePlan({ usage: u0, queue: q5, plan: "Max 20x" });
    const t1 = NOW + 50 * 60000;
    let s = stateFor(p5, q5, u0);
    // last good reading: window at 78 %, 250 min to its reset — plenty of
    // room for any one small task, not for three in a row.
    s = bp.gate(s, bp.normalizeUsage({ ...raw({ weeklyUsed: 43, sessionUsed: 78, sessionResetMin: 250 }), timestamp: new Date(t1).toISOString() }, t1, 2), t1, null, { claim: false }).state;
    s.status = "running";
    delete s.pause;

    const decisions = [];
    for (let i = 0; i < 3; i++) {
      s.holds = bp.HOLD_LIMIT - 1;
      const g = bp.gate(s, blind, t1 + (i + 1) * 60000, null);
      decisions.push(g.decision);
      s = g.state;
      if (g.decision === "spawn") s = bp.landTask(s, g.task.id, {}, t1 + (i + 1) * 60000 + 30000);
      else break;
    }
    expect(decisions).toEqual(["spawn", "spawn", "pause"]);
  });

  test("finding: a fresh (< FRESH_WINDOW_PCT) last reading still enforces the window cap via the running blind total, and a reset restarts the total exactly once", () => {
    const q20 = Array.from({ length: 20 }, (_, i) => task(`t${i}`, "S", "P0"));
    const p20 = bp.derivePlan({ usage: u0, queue: q20, plan: "Max 20x" });
    const t1 = NOW + 50 * 60000;
    let s = stateFor(p20, q20, u0);
    // last good reading: window nearly empty (5 %, under FRESH_WINDOW_PCT),
    // 250 min to its reset — the old bug let every blind task through
    // forever because the shortcut only ever looked at the stale 5 %.
    s = bp.gate(s, bp.normalizeUsage({ ...raw({ weeklyUsed: 43, sessionUsed: 5, sessionResetMin: 250 }), timestamp: new Date(t1).toISOString() }, t1, 2), t1, null, { claim: false }).state;
    s.status = "running";
    delete s.pause;

    let spawns = 0;
    let last;
    for (let i = 0; i < 20; i++) {
      s.holds = bp.HOLD_LIMIT - 1;
      const g = bp.gate(s, blind, t1 + (i + 1) * 60000, null);
      last = g;
      s = g.state;
      if (g.decision !== "spawn") break;
      spawns++;
      s = bp.landTask(s, g.task.id, {}, t1 + (i + 1) * 60000 + 30000);
    }
    // the cap now bites well before the queue runs out
    expect(spawns).toBeGreaterThan(0);
    expect(spawns).toBeLessThan(20);
    expect(last.decision).toBe("pause");
    const windowResetAt = s.blind.windowResetAt;

    // simulate the window's own reset (no sighted reading arrives — still blind)
    s.status = "running";
    delete s.pause;
    const winResetMs = t1 + 250 * 60000;
    let g2 = bp.gate(s, blind, winResetMs + 10 * 60000, null);
    expect(g2.decision).toBe("spawn");
    expect(g2.state.blind.windowSpentPct).toBeLessThan(s.blind.windowSpentPct);
    expect(g2.state.blind.windowResetAt).not.toBe(windowResetAt);
    s = bp.landTask(g2.state, g2.task.id, {}, winResetMs + 11 * 60000);
    const spentAfterFirst = s.blind.windowSpentPct;
    const resetAtAfterFirst = s.blind.windowResetAt;

    // the next call in the SAME new window must accumulate, not zero again
    const g3 = bp.gate(s, blind, winResetMs + 12 * 60000, null);
    expect(g3.state.blind.windowResetAt).toBe(resetAtAfterFirst);
    expect(g3.state.blind.windowSpentPct).toBeGreaterThan(spentAfterFirst);
  });
});

describe("2026-09-26 audit — strict parsing (AUD-C049/C050)", () => {
  test("parseResumeAuto: continue|on → continue, off → off, absent → continue, else error", () => {
    expect(bp.parseResumeAuto(undefined)).toBe("continue");
    expect(bp.parseResumeAuto("on")).toBe("continue");
    expect(bp.parseResumeAuto("Continue")).toBe("continue");
    expect(bp.parseResumeAuto("off")).toBe("off");
    for (const bad of ["of", "no", "false", "", true]) expect(() => bp.parseResumeAuto(bad)).toThrow(/continue\|on\|off/);
    expect(() => bp.setResumePolicy({ resume: {}, events: [] }, { auto: "aus" }, NOW)).toThrow();
  });

  test("parseNumberOpt: absent → fallback, out of range / not a number → error", () => {
    const o = { min: 1, max: 16, integer: true };
    expect(bp.parseNumberOpt("lane-cap", undefined, 4, o)).toBe(4);
    expect(bp.parseNumberOpt("lane-cap", "3", 4, o)).toBe(3);
    for (const bad of ["0", "17", "2.5", "x", "", true]) expect(() => bp.parseNumberOpt("lane-cap", bad, 4, o)).toThrow(/--lane-cap/);
  });
});

describe("2026-09-26 audit — burn docs (AUD-C024, AUD-C054)", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const root = path.join(__dirname, "..");
  const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
  const burnDocs = ["burn-scheduler.md", "composite-prompt.md"].map((f) => read("skills", "do-run", "modes", "burn", "deep-knowledge", f));

  test("sub-branches are dash-joined <parent>-<role>, never slash-nested", () => {
    const orch = read("deep-knowledge", "agent-orchestration.md");
    expect(orch).toMatch(/dash-joined `<parent>-<role>`/);
    for (const text of [orch, ...burnDocs]) {
      expect(text).not.toMatch(/<parent[-_a-z]*>\/<role>|\{slug\}\/\{?role|<slug>\/<role>/);
    }
    expect(burnDocs[0]).toMatch(/burn\/<slug>-<role>-<n>/);
  });

  test("the composite prompt pushes only when the repo has a remote", () => {
    const composite = burnDocs[1];
    expect(composite).toMatch(/Push nur, wenn das Repo ein Remote hat/);
    expect(composite).toMatch(/--pushed=false/);
  });
});

describe("applyResume — the run's own targets survive a pause", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60 });
  const target = { pc: "off", hardness: "expiring", keepPct: 12, keepWhy: "pace", horizonAt: new Date(NOW + 8 * 3600000).toISOString() };

  test("continue keeps the keep and the horizon that were decided at the start", () => {
    const q = [task("p0", "L", "P0")];
    const s = bp.pauseState(stateFor(bp.derivePlan({ usage: u0, queue: q, target, refill: true }), q, u0, { target, refill: true }), { reason: "window" }, NOW);
    const r = bp.applyResume(s, { trigger: "auto", choice: "continue", usage: usage({ weeklyUsed: 60, weeklyResetMin: 25 * 60 }), nowMs: NOW + 5 * 3600000 });
    expect(r.applied).toBe("continue");
    expect(r.plan).toMatchObject({ keepPct: 12, horizonAt: target.horizonAt, refill: true });
    expect(r.state.target).toEqual(target);
    expect(r.state.plan.remainingAtStart).toBe(40);
    expect(r.state.plan.remainingAtFirstStart).toBe(60);
  });

  test("continue with an empty queue stays a burn when refill is on — the next round fills it", () => {
    let s = stateFor(bp.derivePlan({ usage: u0, queue: [], refill: true }), [], u0, { refill: true });
    s = bp.gate(s, bp.normalizeUsage(raw({ weeklyUsed: 40 }), NOW, 2), NOW, null).state; // a round is out
    expect(s.refill.pending).toBeTruthy();
    const r = bp.applyResume(bp.pauseState(s, { reason: "window" }, NOW), { trigger: "auto", choice: "continue", usage: u0, nowMs: NOW + 1 });
    expect(r.applied).toBe("continue");
    expect(r.state.burn.active).toBe(true);
    // the round that was out when the limit hit will not report back
    expect(r.state.refill.pending).toBeNull();
    // the same resume without refill has nothing to burn on
    const plain = bp.pauseState(stateFor(bp.derivePlan({ usage: u0, queue: [task("p0")] }), [], u0), { reason: "window" }, NOW);
    expect(bp.applyResume(plain, { trigger: "auto", choice: "continue", usage: u0, nowMs: NOW + 1 })).toMatchObject({ applied: "off", why: "empty-queue" });
  });

  test("continue below the run's keep falls back to off", () => {
    const q = [task("p0", "L", "P0")];
    const s = bp.pauseState(stateFor(bp.derivePlan({ usage: u0, queue: q, target }), q, u0, { target }), { reason: "window" }, NOW);
    const r = bp.applyResume(s, { trigger: "auto", choice: "continue", usage: usage({ weeklyUsed: 89 }), nowMs: NOW + 1 });
    expect(r).toMatchObject({ applied: "off", why: "no-budget" });
  });

  test("after a weekly reset the burn is off and stays off; switched on again by the user it gets this week's targets, not last week's", () => {
    const q = [task("p0", "L", "P0")];
    const s = bp.pauseState(stateFor(bp.derivePlan({ usage: u0, queue: q, target, refill: true }), q, u0, { target, refill: true }), { reason: "window" }, NOW);
    const later = NOW + 31 * 3600000;
    const newWeek = (min) => bp.normalizeUsage({ ...raw({ weeklyUsed: 2, weeklyResetMin: 167 * 60 - min, sessionUsed: 5 }), timestamp: new Date(later + min * 60000).toISOString() }, later + min * 60000, 10);
    const rolled = bp.applyResume(s, { trigger: "auto", choice: "continue", usage: newWeek(0), nowMs: later });
    expect(rolled).toMatchObject({ applied: "off", why: "week-reset" });
    expect(rolled.state.target.stale).toBe(true);
    // the next pause in the new week: the cron does not bring the old burn back …
    const paused = bp.pauseState(rolled.state, { reason: "window" }, later + 60000);
    expect(bp.applyResume(paused, { trigger: "auto", choice: "continue", usage: newWeek(2), nowMs: later + 120000 })).toMatchObject({ applied: "off", why: "burn-off" });
    // … and the user's own "Burn fortsetzen" starts from this week's numbers
    const on = bp.applyResume(paused, { trigger: "manual", choice: "continue", usage: newWeek(2), nowMs: later + 120000 });
    expect(on.applied).toBe("continue");
    expect(on.state.target.stale).toBeUndefined();
    expect(on.state.target.pc).toBe("off");
    expect(Date.parse(on.state.target.horizonAt)).toBeGreaterThan(later);
    expect(on.state.target.keepPct).not.toBe(12);
    expect(on.state.plan.remainingAtFirstStart).toBe(98);
  });
});

describe("report — what the burn did, by where the work came from", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 10 });
  const fresh = (o) => bp.normalizeUsage(raw({ weeklyUsed: 40, ...o }), NOW, bp.USAGE_FRESH_MIN);

  function finished() {
    const q = [task("p0", "M", "P0")];
    const target = { pc: "on", hardness: "expiring", keepPct: 5, keepWhy: "minimum", horizonAt: null };
    let s = stateFor(bp.derivePlan({ usage: u0, queue: q, refill: true, target }), q, u0, { refill: true, target });
    s = asked(s, fresh({})).state; // round 1: intent
    s = bp.enqueueTasks(s, [{ task: "Follow-up on the prompt", size: "S", files: ["a.js"] }], {}, NOW).state;
    for (const id of ["p0", "intent-r1-1"]) s = bp.landTask(bp.claimTask(s, id, NOW), id, { sha: "abcdef1234" }, NOW + 60000);
    s = bp.gate(s, fresh({ sessionUsed: 60 }), NOW + 120000, null).state; // round 2: backlog
    s = bp.enqueueTasks(s, [], {}, NOW + 120000).state;
    s = bp.gate(s, fresh({ sessionUsed: 60 }), NOW + 180000, null).state; // round 3: intent
    s = bp.enqueueTasks(s, [{ task: "Dead code sweep", size: "S" }], { generator: "audit" }, NOW + 180000).state;
    const audit = s.queue[0].id;
    s = bp.failTask(bp.claimTask(s, audit, NOW), audit, { reason: "tests red" }, NOW + 240000);
    s.drained = true;
    s.drainReason = "week-target";
    return bp.finishState(s, "COMPLETED", NOW + 2 * 3600000);
  }

  test("groups landed and failed work: the user's goal first, upkeep after", () => {
    const r = bp.buildReport(finished(), usage({ weeklyUsed: 93 }), NOW + 2 * 3600000);
    expect(r).toMatchObject({ ok: true, result: "COMPLETED", endReason: "week-target", hours: 2 });
    expect(r.week).toMatchObject({ remainingAtStartPct: 60, remainingNowPct: 7, spentPct: 53, keepPct: 5, keepWhy: "minimum" });
    expect(r.window.peakPct).toBe(60);
    expect(r.groups.map((g) => [g.generator, g.group, g.landed.length, g.failed.length])).toEqual([
      ["intent", "core", 1, 0],
      ["prompt", "core", 1, 0],
      ["audit", "upkeep", 0, 1],
    ]);
    expect(r.rounds.map((x) => [x.round, x.generator, x.added])).toEqual([[1, "intent", 1], [2, "backlog", 0]]);
    expect(r.stats).toMatchObject({ prompt: { landed: 1, failed: 0 }, audit: { landed: 0, failed: 1 } });
  });

  test("the text names the spend, the reason it ended and every task", () => {
    const text = bp.formatReport(bp.buildReport(finished(), usage({ weeklyUsed: 93 }), NOW + 2 * 3600000));
    expect(text).toMatch(/^Burn: COMPLETED · Wochenziel erreicht.* · 2 h$/m);
    expect(text).toMatch(/Woche: 40 % → 93 % verbraucht \(\+53 %\), stehen bleiben 5 %/);
    expect(text).toMatch(/5h-Fenster: Spitze 60 %/);
    expect(text).toMatch(/Dein Auftrag und was daraus folgte:[\s\S]*✓ p0 \(abcdef1\)[\s\S]*Pflege, die der Burn selbst gefunden hat:[\s\S]*✗ Dead code sweep — tests red/);
  });

  test("a running burn reports as still running, from its last reading when usage is unreadable", () => {
    const q = [task("p0", "M", "P0")];
    const s = bp.gate(stateFor(bp.derivePlan({ usage: u0, queue: q }), q, u0), fresh({ weeklyUsed: 45 }), NOW, null).state;
    const r = bp.buildReport(s, { ok: false }, NOW + 3600000);
    expect(r).toMatchObject({ endReason: null, result: null, open: { queue: 0, inFlight: 1 } });
    expect(r.week.spentPct).toBe(5);
    expect(bp.formatReport(r)).toMatch(/läuft noch/);
  });
});

describe("brief — everything the one question needs, and the start when nobody answers", () => {
  const prev = process.env.DEVOPS_BURN_LEDGER;
  const u = usage({ weeklyUsed: 40, weeklyResetMin: 68 * 60, sessionResetMin: 200 });
  const brief = (o = {}) => {
    process.env.DEVOPS_BURN_LEDGER = path.join(import.meta.dirname, "no-such-dir", "burn-ledger.json");
    try {
      return bp.buildBrief({ usage: u, joined: null, thread: false, now: NOW + 20_000, discuss: false, ...o });
    } finally {
      if (prev === undefined) delete process.env.DEVOPS_BURN_LEDGER;
      else process.env.DEVOPS_BURN_LEDGER = prev;
    }
  };

  test("another session is asking this minute: do not ask, and say that the answer is still out", () => {
    const b = brief({ joined: { askPc: false, pc: null, askedBy: "A", peers: 1, id: "ba-1" } });
    expect(b).toMatchObject({ askPc: false, pc: null, pcPending: true, askedBy: "A" });
    expect(brief({ joined: { askPc: false, pc: { choice: "off", source: "answer" }, askedBy: null, peers: 1, id: "ba-1" } })).toMatchObject({ pc: "off", pcPending: false });
    expect(brief().pcPending).toBe(false);
  });

  test("first session of the evening: ask the PC question, with the autostart a good minute out", () => {
    const b = brief();
    expect(b).toMatchObject({ ok: true, askPc: true, pc: null, peers: 0, thread: false });
    const fireIn = (NOW + 120_000) - (NOW + 20_000);
    expect(fireIn).toBeGreaterThanOrEqual(bp.AUTOSTART_MIN_SEC * 1000);
    expect(b.autostart.cron).toBe(bp.toCronExpression(NOW + 120_000));
    expect(b.autostart.prompt).toMatch(/^BURN_AUTOSTART:/);
    // both answers, previewed: off ends with the night's windows, on has no end of its own
    expect(b.ifPcOff.horizonAt).toBe(new Date(NOW + 20_000 + 500 * 60000).toISOString());
    expect(b.ifPcOn.horizonAt).toBeNull();
    expect(b.ifPcOn).toMatchObject({ keepPct: 24, keepWhy: "pace", burnablePct: 36 });
    expect(b.usage).toMatchObject({ weeklyUsedPct: 40, hasWindow: true, windowUsedPct: 10 });
  });

  test("a later session of the same activity is not asked again and reads the answer", () => {
    const b = brief({ joined: { id: "act1", askPc: false, pc: { choice: "off", source: "answer" }, hardness: { choice: "all" }, askedBy: "A", peers: 1 } });
    expect(b).toMatchObject({ askPc: false, pc: "off", pcSource: "answer", askedBy: "A", peers: 1, activity: "act1" });
    // the activity's "everything" is in the preview
    expect(b.ifPcOff).toMatchObject({ keepPct: bp.WEEK_FLOOR_PCT, keepWhy: "all" });
  });

  test("every clock time comes with why it is one and how long it is (#1429)", () => {
    const b = brief({ usage: noWindowUsage({ weeklyUsed: 40 }) });
    expect(b.ifPcOff).toMatchObject({ horizonWhy: "night", horizonHours: bp.NIGHT_HOURS });
    expect(b.ifPcOn).toMatchObject({ horizonWhy: "pc-on", horizonHours: null });
    expect(brief().ifPcOff).toMatchObject({ horizonWhy: "windows", horizonHours: 8.3 });
  });

  test("a thread is never asked; 'talk first' moves the autostart ten minutes out", () => {
    expect(brief({ thread: true }).askPc).toBe(false);
    expect(brief({ discuss: true }).autostart.cron).toBe(bp.toCronExpression(NOW + bp.DISCUSS_MIN * 60000));
  });

  test("unreadable usage still yields a brief", () => {
    const b = brief({ usage: { ok: false, reason: "stale (12 min)" } });
    expect(b.usage).toEqual({ unknown: true, reason: "stale (12 min)" });
    expect(b.ifPcOff.burnablePct).toBeNull();
    expect(b.askPc).toBe(true);
  });
});

describe("ledger — what earlier burns spent this week is not the person's pace", () => {
  const week = NOW + 30 * 3600000;
  const entry = (spentPct, weekMs = week) => ({ weekResetAt: new Date(weekMs).toISOString(), spentPct, at: new Date(NOW).toISOString(), slug: "t" });

  test("two burn sessions of one night saw the same stretch of the week go by: it counts once", () => {
    // Each run records first − now, the other session's spend included. Summed,
    // tonight's 30 % looked like 56 % of burn — and the person's own pace like
    // nothing, so the next burn kept only the minimum (redteam 12, 2026-12-06).
    const span = (fromPct, toPct) => ({ ...entry(fromPct - toPct), fromPct, toPct });
    let l = bp.ledgerAdd(null, span(80, 50));   // session A
    l = bp.ledgerAdd(l, span(78, 52));          // session B, same night, inside A's stretch
    expect(bp.ledgerSpent(l, week)).toBe(30);
    l = bp.ledgerAdd(l, span(55, 45));          // overlaps the end of A: 5 more
    l = bp.ledgerAdd(l, span(40, 30));          // the next night: 10 more
    l = bp.ledgerAdd(l, entry(5));              // an entry of an older ledger counts as it is
    expect(bp.ledgerSpent(l, week)).toBe(50);
  });

  test("sums the runs of the same week only", () => {
    let l = bp.ledgerAdd(null, entry(20));
    l = bp.ledgerAdd(l, entry(15, week + 60 * 60000)); // the reset time drifts by minutes between readings
    l = bp.ledgerAdd(l, entry(40, week - 7 * 24 * 3600000)); // last week
    expect(bp.ledgerSpent(l, week)).toBe(35);
    expect(bp.ledgerSpent(l, NaN)).toBe(0);
    expect(bp.ledgerSpent(null, week)).toBe(0);
    expect(bp.ledgerSpent({ runs: [{ weekResetAt: "x", spentPct: 5 }, entry(-3)] }, week)).toBe(0);
  });

  test("keeps a bounded history", () => {
    let l = null;
    for (let i = 0; i < 80; i++) l = bp.ledgerAdd(l, entry(1));
    expect(l.runs).toHaveLength(60);
    expect(l.version).toBe(1);
  });
});

describe("solo mode — a dry run on a synthetic usage file never registers on the real machine", () => {
  const keys = ["DEVOPS_BURN_SOLO", "DEVOPS_BURN_USAGE_FILE", "DEVOPS_BURN_ACTIVITY"];
  const withEnv = (env, fn) => {
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) delete process.env[k];
    Object.assign(process.env, env);
    try { return fn(); } finally {
      for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    }
  };

  test("on with the switch, or with a usage file and no activity file of its own", () => {
    expect(withEnv({}, () => bp.soloMode())).toBe(false);
    expect(withEnv({ DEVOPS_BURN_SOLO: "1" }, () => bp.soloMode())).toBe(true);
    expect(withEnv({ DEVOPS_BURN_USAGE_FILE: "u.json" }, () => bp.soloMode())).toBe(true);
    expect(withEnv({ DEVOPS_BURN_USAGE_FILE: "u.json", DEVOPS_BURN_ACTIVITY: "a.json" }, () => bp.soloMode())).toBe(false);
  });
});

describe("retarget — the PC answer belongs to the evening, a running burn follows it", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 50 * 60, sessionUsed: 10 });
  const run = (pc, extra = {}) => {
    const target = { ...bp.deriveTarget({ usage: u0, nowMs: NOW, pc }), priorBurnPct: 0, ...extra };
    return stateFor(bp.derivePlan({ usage: u0, queue: [], refill: true, target }), [], u0, { refill: true, target });
  };

  test("another session's 'PC ausmachen' gives a run that started with the PC on its horizon", () => {
    const s = run("on");
    expect(s.target.horizonAt).toBeNull();
    const moved = bp.retarget(s, { pc: "off", usage: u0, nowMs: NOW });
    expect(moved.target).toMatchObject({ pc: "off", horizonWhy: "windows", hardness: "expiring" });
    expect(Date.parse(moved.target.horizonAt)).toBeGreaterThan(NOW);
    expect(moved.events.at(-1)).toMatchObject({ type: "retarget", pc: "off" });
    // past that horizon the gate ends the run instead of burning into the shutdown
    const later = Date.parse(moved.target.horizonAt) + 60000;
    expect(bp.gate(moved, bp.normalizeUsage(raw({ weeklyUsed: 60 }), later, 10), later, null)).toMatchObject({ decision: "finish", reason: "horizon" });
  });

  test("and back: the PC stays on after all, the horizon goes", () => {
    const moved = bp.retarget(run("off"), { pc: "on", usage: u0, nowMs: NOW });
    expect(moved.target).toMatchObject({ pc: "on", horizonAt: null });
  });

  test("nothing changes for the same answer, an unreadable usage, a burn switched off or a finished run", () => {
    const s = run("on");
    expect(bp.retarget(s, { pc: "on", usage: u0, nowMs: NOW })).toBeNull();
    expect(bp.retarget(s, { pc: "off", usage: { ok: false }, nowMs: NOW })).toBeNull();
    expect(bp.retarget(s, { pc: "maybe", usage: u0, nowMs: NOW })).toBeNull();
    expect(bp.retarget(bp.finishState(s, "COMPLETED", NOW), { pc: "off", usage: u0, nowMs: NOW })).toBeNull();
  });

  test("a run that only finishes (burn off, draining) still follows the PC decision — the watcher and the watchdog depend on it", () => {
    const off = bp.retarget(bp.burnOff(run("off"), "user", NOW), { pc: "on", usage: { ok: false }, nowMs: NOW });
    expect(off.target.pc).toBe("on");
    expect(bp.watchdogFor(off.target, NOW).action).toBe("notify");
    const draining = { ...run("on"), drained: true, drainReason: "week-target" };
    expect(bp.retarget(draining, { pc: "off", usage: u0, nowMs: NOW }).target).toMatchObject({ pc: "off", horizonAt: null });
  });

  test("a --pc given to this run is not moved by the evening's answer", () => {
    expect(bp.retarget(run("on", { pcFixed: true }), { pc: "off", usage: u0, nowMs: NOW })).toBeNull();
    const prev = process.env.DEVOPS_BURN_SOLO;
    process.env.DEVOPS_BURN_SOLO = "1";
    try {
      expect(bp.targetFor({ pc: "on" }, u0, NOW, { pc: "on", reservePct: 5 }).pcFixed).toBe(true);
      expect(bp.targetFor({}, u0, NOW, { reservePct: 5 }).pcFixed).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.DEVOPS_BURN_SOLO;
      else process.env.DEVOPS_BURN_SOLO = prev;
    }
  });

  test("what the user set for this run stays: 'alles leer' and a fixed reserve", () => {
    const all = bp.retarget(run("on", { hardness: "all", keepPct: 1, keepWhy: "all" }), { pc: "off", usage: u0, nowMs: NOW });
    expect(all.target).toMatchObject({ hardness: "all", keepWhy: "all" });
    const fixed = bp.retarget(run("on", { keepPct: 40, keepWhy: "reserve" }), { pc: "off", usage: u0, nowMs: NOW });
    expect(fixed.target).toMatchObject({ keepPct: 40, keepWhy: "reserve" });
  });
});

// 2026-12-06, third review of the rework: ends that are not ends, and ends that do not hold.
describe("third review — a run that was ended stays ended, a run that can go on does", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 10 });
  const at = (ms, o = {}) => bp.normalizeUsage({ ...raw({ weeklyUsed: 40, ...o }), timestamp: new Date(ms).toISOString() }, ms, 2);
  const start = (queue = [task("p0", "L", "P0"), task("i1", "M")]) => stateFor(bp.derivePlan({ usage: u0, queue, refill: true }), queue, u0, { refill: true });
  const found = (n) => Array.from({ length: n }, (_, i) => ({ task: `found ${i}`, size: "S", files: [`f${i}.js`] }));
  const unreadable = { ok: false, reason: "cached: scraper profile not logged in" };

  test("a run the user ended is not brought back by a cron — only by the user", () => {
    const ended = bp.applyResume(bp.pauseState(start(), { reason: "window" }, NOW), { trigger: "manual", choice: "end", usage: u0, nowMs: NOW + 1 }).state;
    expect(ended).toMatchObject({ drained: true, drainReason: "user-ended" });
    for (const choice of ["continue", "off"]) {
      const r = bp.applyResume(bp.pauseState(ended, { reason: "window" }, NOW + 2), { trigger: "auto", choice, usage: u0, nowMs: NOW + 3 });
      expect(r, choice).toMatchObject({ applied: "end", why: "drained" });
      expect(r.state, choice).toMatchObject({ drained: true, drainReason: "user-ended", status: "draining" });
      // nothing new starts: the gate closes the run
      expect(bp.gate(r.state, u0, NOW + 4, null).decision, choice).toBe("finish");
    }
    // a horizon or a used-up week holds against a cron the same way
    const timeUp = bp.enterDrain(start(), "horizon", NOW);
    expect(bp.applyResume(timeUp, { trigger: "auto", choice: "continue", usage: u0, nowMs: NOW + 1 }).state).toMatchObject({ drained: true, drainReason: "horizon" });
    // the user's own "Burn fortsetzen" is their word
    const back = bp.applyResume(ended, { trigger: "manual", choice: "continue", usage: u0, nowMs: NOW + 5 });
    expect(back).toMatchObject({ applied: "continue" });
    expect(back.state).toMatchObject({ drained: false, status: "running" });
  });

  test("rounds that keep getting lost do not go on all night: the ladder runs out and the run ends", () => {
    let s = start([]);
    let t = NOW;
    let rounds = 0;
    let g = bp.gate(s, at(t), t, null);
    while (g.decision === "refill" && rounds < 30) {
      rounds += 1;
      t += (bp.REFILL_STALE_MIN + 1) * 60000;
      g = bp.gate(g.state, at(t), t, null);
    }
    expect(g).toMatchObject({ decision: "finish", reason: "nothing-left" });
    expect(rounds).toBeLessThanOrEqual(10);
    // one lost round alone is still no evidence — an answer in between starts the count again
    let one = bp.gate(start([]), at(NOW), NOW, null).state;
    const later = NOW + (bp.REFILL_STALE_MIN + 1) * 60000;
    one = bp.gate(one, at(later), later, null).state;
    expect(one.refill).toMatchObject({ staleStreak: 1, emptySince: [] });
    one = bp.enqueueTasks(one, found(1), {}, later).state;
    expect(one.refill.staleStreak).toBe(0);
  });

  test("a late report of a round that was given up does not close the round asked after it", () => {
    const g = bp.gate(start([]), at(NOW), NOW, null);
    expect(g).toMatchObject({ decision: "refill", generator: "intent", round: 1 });
    // a report that names another round: its tasks count, the open round stays open
    const late = bp.enqueueTasks(g.state, found(1), { generator: "intent", askedRound: 7 }, NOW);
    expect(late.added).toHaveLength(1);
    expect(late.state.refill.pending).toMatchObject({ generator: "intent", round: 0 });
    // an empty late report is no "this source is empty" either
    const lateEmpty = bp.enqueueTasks(g.state, [], { generator: "intent", askedRound: "7" }, NOW).state;
    expect(lateEmpty.refill).toMatchObject({ emptySince: [], emptyStreak: 0 });
    expect(lateEmpty.refill.pending).not.toBeNull();
    // the round's own answer closes it — with the number, and without one (older callers)
    expect(bp.enqueueTasks(g.state, [], { generator: "intent", askedRound: "1" }, NOW).state.refill).toMatchObject({ pending: null, emptySince: ["intent"] });
    expect(bp.enqueueTasks(g.state, [], {}, NOW).state.refill.pending).toBeNull();
  });

  test("tasks that arrive while the run winds down for want of work bring it back; an ended run stays ended", () => {
    const dry = bp.enterDrain({ ...start([]), inFlight: [{ ...task("x1", "S"), files: ["x.js"] }] }, "nothing-left", NOW);
    const back = bp.enqueueTasks(dry, found(2), { generator: "intent" }, NOW).state;
    expect(back).toMatchObject({ drained: false, drainReason: null, status: "running" });
    const ended = bp.enterDrain({ ...start([]), inFlight: [{ ...task("x1", "S"), files: ["x.js"] }] }, "user-ended", NOW);
    expect(bp.enqueueTasks(ended, found(2), { generator: "intent" }, NOW).state).toMatchObject({ drained: true, drainReason: "user-ended" });
  });

  test("a plan without a 5-hour window has no window to wait for — also while the usage is unreadable", () => {
    const noWindow = (ms) => bp.normalizeUsage({ ...raw({ weeklyUsed: 40 }), session: undefined, plan: "Ultra", timestamp: new Date(ms).toISOString() }, ms, 2);
    const q = [task("a", "S"), task("b", "S"), task("c", "S")];
    let s = stateFor(bp.derivePlan({ usage: noWindow(NOW), queue: q, refill: true }), q, noWindow(NOW), { refill: true });
    s = bp.gate(s, noWindow(NOW), NOW, null, { claim: false }).state;
    expect(s.budgetAt.hasWindow).toBe(false);
    // hours of blind work later the estimated "window" spend is far past any window's size
    s.holds = bp.HOLD_LIMIT;
    s.blind = { since: new Date(NOW).toISOString(), lastKnownRemainingPct: s.budgetAt.remainingPct, estSpentPct: 0, windowSpentPct: 400 };
    const g = bp.gate(s, unreadable, NOW + 60 * 60000, null);
    expect(g).toMatchObject({ decision: "spawn", blind: true });
    expect(g.state.status).not.toBe("paused");
  });

  test("a burn switched on again without a reading gets its depth and targets at the first one", () => {
    const off = bp.applyResume(bp.pauseState(start(), { reason: "window" }, NOW), { trigger: "manual", choice: "off", usage: u0, nowMs: NOW + 1 }).state;
    expect(off.profile).toBe("standard");
    const on = bp.applyResume(off, { trigger: "manual", choice: "continue", usage: unreadable, nowMs: NOW + 2 });
    expect(on).toMatchObject({ applied: "continue", why: "usage-unknown" });
    expect(on.state).toMatchObject({ replan: true, burn: { active: true }, profile: "standard" });
    const want = bp.derivePlan({ usage: u0, queue: [...on.state.queue], refill: true });
    expect(want.profile).not.toBe("standard");
    const g = bp.gate(on.state, at(NOW + 3), NOW + 3, null, { claim: false });
    expect(g.state.replan).toBeUndefined();
    expect(g.state.profile).toBe(want.profile);
    // and it asks its sources again: what they said while the burn was off is no answer
    const dry = { ...off, refill: { ...off.refill, emptySince: ["intent", "backlog"], lastCall: "empty" } };
    expect(bp.applyResume(dry, { trigger: "manual", choice: "continue", usage: u0, nowMs: NOW + 2 }).state.refill).toMatchObject({ emptySince: [], lastCall: null });
  });

  test("a full window is waited out when the queue no longer fits the week but small tasks would", () => {
    const q = [task("big", "L")];
    const s = start(q);
    // 0.7 % above the reserve: no L fits, a round of small tasks does — after the reset
    const tight = bp.normalizeUsage(raw({ weeklyUsed: 100 - bp.RESERVE_PCT - 0.7, sessionUsed: 96, sessionResetMin: 40 }), NOW, 2);
    const g = bp.gate(s, tight, NOW, null);
    expect(g).toMatchObject({ decision: "pause", reason: "window" });
    // after the reset the burn is still on and asks for that round
    const after = NOW + 50 * 60000;
    const reset = bp.normalizeUsage({ ...raw({ weeklyUsed: 100 - bp.RESERVE_PCT - 0.7, sessionUsed: 0, sessionResetMin: 300 }), timestamp: new Date(after).toISOString() }, after, 2);
    const r = bp.applyResume(g.state, { trigger: "auto", choice: "continue", usage: reset, nowMs: after });
    expect(r).toMatchObject({ applied: "continue" });
    expect(bp.gate(r.state, reset, after, null)).toMatchObject({ decision: "refill", sizeHint: "S" });
    // without a refill there is nothing to wait for: the week's target is reached
    const plain = stateFor(bp.derivePlan({ usage: u0, queue: q }), q, u0);
    expect(bp.gate(plain, tight, NOW, null)).toMatchObject({ decision: "finish", reason: "week-target" });
  });
});

test("normalizeUsage: weekly null is no reading, never an unused week", () => {
  expect(bp.normalizeUsage({ ...raw(), weekly: null }, NOW, 10)).toEqual({ ok: false, reason: "no-data" });
});

describe("2026-12-26 audit — wrong stops, no stops and wrong estimates on the PC", () => {
  const u0 = usage({ weeklyUsed: 40, weeklyResetMin: 30 * 60, sessionUsed: 20, sessionResetMin: 120 });
  const q = [task("p0", "M", "P0"), task("i1")];
  const p = bp.derivePlan({ usage: u0, queue: q, plan: "Max 20x" });
  const blind = { ok: false, reason: "no-data" };

  test("a sample after a resume counts only the work since that resume", () => {
    let s = stateFor(p, [task("old", "L"), task("new", "L")], u0);
    s = bp.landTask(bp.claimTask(s, "old", NOW), "old", {}, NOW + 60 * 60000);
    const at = NOW + 5 * 3600000;
    s = bp.applyResume(bp.pauseState(s, { reason: "window" }, NOW + 61 * 60000), { trigger: "auto", choice: "continue", usage: usage({ weeklyUsed: 50 }), nowMs: at }).state;
    s = bp.landTask(bp.claimTask(s, "new", at), "new", {}, at + 60 * 60000);
    const depth = bp.PROFILES[s.done[1].profile].depthFactor;
    const sample = bp.calibrationSamples(s, 46, at + 60 * 60000);
    expect(sample.unitCostPct).toBeCloseTo(4 / (5 * depth), 5);
    expect(sample.laneHourlyPct).toBeCloseTo(4 / depth, 5);
  });

  test("hours the person asked for do not start again when the PC answer changes", () => {
    const target = bp.deriveTarget({ usage: u0, nowMs: NOW, pc: "on", horizon: 3 });
    const s = stateFor(p, q, u0, { target });
    const moved = bp.retarget(s, { pc: "off", usage: usage({ weeklyUsed: 50 }), nowMs: NOW + 2 * 3600000 });
    expect(moved.target).toMatchObject({ pc: "off", horizonAt: target.horizonAt, horizonWhy: "asked", horizonAsked: 3 });
  });

  test("a plan without a 5-hour window never pauses for one when the first gate is blind", () => {
    const u = noWindowUsage({ weeklyUsed: 20, weeklyResetMin: 30 * 60 });
    const many = Array.from({ length: 12 }, (_, i) => task(`t${i}`, "L", "P1"));
    let s = stateFor(bp.derivePlan({ usage: u, queue: many }), many, u);
    let g;
    for (let i = 0; i < 40; i++) {
      g = bp.gate(s, blind, NOW + i * 60000, null);
      s = g.state;
      if (g.decision === "spawn") s = bp.landTask(s, g.task.id, {}, NOW + i * 60000);
      if (!["hold", "spawn"].includes(g.decision)) break;
    }
    expect(g.decision).not.toBe("pause");
  });

  test("a run whose burn is off goes on after the weekly reset", () => {
    const later = NOW + 31 * 3600000;
    const u = bp.normalizeUsage({ ...raw({ weeklyUsed: 2, weeklyResetMin: 167 * 60 }), timestamp: new Date(later).toISOString() }, later, 2);
    const off = bp.burnOff(stateFor(p, q, u0), "user", NOW);
    const g = bp.gate(off, u, later, null);
    expect(g.decision).toBe("spawn");
    expect(Date.parse(g.state.weekResetAt)).toBeGreaterThan(later);
    // the same when the resume after the reset could not read the usage
    const r = bp.applyResume(bp.pauseState(stateFor(p, q, u0), { reason: "window" }, NOW), { trigger: "auto", choice: "continue", usage: blind, nowMs: later });
    expect(r).toMatchObject({ applied: "off", why: "week-reset" });
    expect(bp.gate(r.state, u, later, null).decision).toBe("spawn");
    expect(bp.gate(r.state, blind, later, null).decision).toBe("hold");
  });

  test("a run that crossed the weekly reset leaves no spend in the new week's ledger", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "burn-ledger-"));
    const at = (f) => path.join(dir, f);
    const env = { ...process.env, DEVOPS_BURN_USAGE_FILE: at("usage.json"), DEVOPS_BURN_CALIBRATION: at("cal.json"), DEVOPS_BURN_LEDGER: at("ledger.json"), DEVOPS_BURN_SOLO: "1", DEVOPS_BURN_NOW: String(NOW) };
    fs.writeFileSync(at("usage.json"), JSON.stringify(raw({ weeklyUsed: 50, weeklyResetMin: 100 * 60 })));
    const finish = (target) => {
      const s = { ...stateFor(p, q, u0, { target }), weekResetAt: new Date(NOW + 100 * 3600000).toISOString() };
      fs.writeFileSync(at("BURN-STATE.json"), JSON.stringify(s));
      execFileSync(process.execPath, [SCRIPT, "state", "finish", "--no-refresh", `--state=${at("BURN-STATE.json")}`], { env, timeout: 30_000 });
      return fs.existsSync(at("ledger.json"));
    };
    const target = bp.deriveTarget({ usage: u0, nowMs: NOW });
    expect(finish({ ...target, stale: true })).toBe(false);
    expect(finish(target)).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
