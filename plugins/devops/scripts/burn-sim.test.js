/**
 * Scenario dry runs of whole burns (burn-sim.js) — the decision code of
 * burn-plan.js driven tick by tick against a synthetic account, no tokens.
 * Each scenario runs the first burn specification (`current`, followed
 * faithfully) and this implementation (`new`); the tests pin what the burn
 * is for: the limits are reached (every 5-hour window filled, the week
 * burned down to its keep, the queue refilled instead of the run ending),
 * no work is lost, no limit is hit during a drain, a manual nudge is asked,
 * an automatic resume follows the policy given up front.
 */
import { describe, test, expect } from "vitest";
import sim from "./burn-sim.js";

const results = Object.fromEntries(Object.keys(sim.SCENARIOS).map((n) => [n, sim.runScenario(n)]));
const cur = (n) => results[n].outcome.current;
const neu = (n) => results[n].outcome.new;

describe("invariants of the new burn — every scenario", () => {
  test.each(Object.keys(sim.SCENARIOS))("%s: no work lost, no limit hit during a drain, never below 0 %", (n) => {
    const o = neu(n);
    expect(o.lostWorkMin).toBe(0);
    expect(o.stopsDuringDrain).toBe(0);
    expect(o.minRemainingPct).toBeGreaterThan(0);
  });

  test.each(Object.keys(sim.SCENARIOS))("%s: a run that starts lands every core task or stops for a stated reason", (n) => {
    const o = neu(n);
    if (o.refused) return;
    const allCore = o.landedCore === o.coreTasks;
    expect(allCore || ["usage-unknown", "reserve", "window", "no-fit", "week-reset", "week-target", "horizon", "nothing-left"].includes(o.endReason)).toBe(true);
  });

  test("every scenario has a readable timeline", () => {
    for (const r of Object.values(results)) {
      expect(r.timeline.new.length).toBeGreaterThan(0);
      expect(sim.formatResult(r)).toMatch(new RegExp(`■ ${r.name}`));
    }
  });
});

describe("K3 — the 5-hour window", () => {
  test("current: hard stops, one one-shot resume, then stuck in the next window", () => {
    expect(cur("five-hour-window").hardStops).toBeGreaterThanOrEqual(2);
    expect(cur("five-hour-window").endReason).toBe("stuck after a hard stop");
  });

  test("new: fills the window, comes back after its reset and loses nothing — all core tasks land", () => {
    const o = neu("five-hour-window");
    // the window is a target now: the rest of it is used even when a task's projected run does not fit
    expect(o.windowPeaks[0]).toBeGreaterThanOrEqual(95);
    expect(o.hardStops).toBeLessThanOrEqual(1);
    expect(o.lostWorkMin).toBe(0);
    expect(o.landedCore).toBe(o.coreTasks);
    expect(o.resumes.every((r) => r.trigger === "auto" && r.applied === "continue")).toBe(true);
  });
});

describe("K2 — a hard stop keeps the work", () => {
  test("current: the in-flight work is discarded on resume", () => {
    expect(cur("weekly-stop-other-session").lostWorkMin).toBeGreaterThan(0);
    expect(cur("manual-resume-after-limit").lostWorkMin).toBeGreaterThan(0);
  });

  test("new: salvaged and continued with the agent's context", () => {
    expect(neu("weekly-stop-other-session").lostWorkMin).toBe(0);
    expect(neu("weekly-stop-other-session").rampMin).toBe(0);
  });

  test("new: when the agent cannot be continued, a fresh agent picks up the wip branch (re-read, not redo)", () => {
    const o = neu("agent-cannot-continue");
    expect(o.lostWorkMin).toBe(0);
    expect(o.rampMin).toBeGreaterThan(0);
    expect(o.rampMin).toBeLessThan(cur("agent-cannot-continue").lostWorkMin);
  });
});

describe("the user's requests — manual nudge asks, auto-resume follows the answer given up front", () => {
  test("manual 'weiter' after a limit: current burns on silently; new asks once and the default switches it off", () => {
    expect(cur("manual-resume-after-limit").questions).toBe(0);
    expect(cur("manual-resume-after-limit").burnActiveAtEnd).toBe(true);
    const o = neu("manual-resume-after-limit");
    expect(o.questions).toBe(1);
    expect(o.resumes).toEqual([expect.objectContaining({ trigger: "manual", requested: "off", applied: "off" })]);
    expect(o.burnActiveAtEnd).toBe(false);
    expect(o.spentPct).toBeLessThan(cur("manual-resume-after-limit").spentPct);
  });

  test("no filler starts after the burn was switched off", () => {
    const tl = results["manual-resume-after-limit"].timeline.new;
    const resumeAt = tl.findIndex((l) => /resume \(manual\)/.test(l));
    expect(resumeAt).toBeGreaterThan(-1);
    expect(tl.slice(resumeAt).some((l) => /spawn f\d/.test(l))).toBe(false);
  });

  test("a full window without auto-resume pauses (never ends); the user's later 'weiter' is asked", () => {
    expect(cur("window-pause-manual").hardStops).toBe(1);
    expect(cur("window-pause-manual").questions).toBe(0);
    const o = neu("window-pause-manual");
    expect(o.hardStops).toBe(0);
    expect(o.pauses).toBe(1);
    expect(o.questions).toBe(1);
    expect(o.resumes).toEqual([expect.objectContaining({ trigger: "manual", applied: "off" })]);
    expect(o.landedCore).toBe(o.coreTasks);
    // the rest of the window went to small tasks before the pause; after "off" none starts
    expect(o.windowPeaks[0]).toBeGreaterThanOrEqual(95);
    const tl = results["window-pause-manual"].timeline.new;
    const resumeAt = tl.findIndex((l) => /resume \(manual\)/.test(l));
    expect(tl.slice(resumeAt).some((l) => /spawn f\d/.test(l))).toBe(false);
  });

  test("auto-resume with the policy 'off': no question, burn off after the pause", () => {
    const o = neu("auto-resume-burn-off");
    expect(o.questions).toBe(0);
    expect(o.hardStops).toBe(0);
    expect(o.resumes).toEqual([expect.objectContaining({ trigger: "auto", applied: "off" })]);
    expect(o.burnActiveAtEnd).toBe(false);
  });

  test("auto-resume with the default policy: keeps burning, re-derived", () => {
    expect(neu("five-hour-window").burnActiveAtEnd).toBe(true);
  });

  test("a nudge after the weekly reset: the user asked to continue, the burn still goes off", () => {
    const o = neu("weekly-stop-other-session");
    expect(o.resumes).toEqual([expect.objectContaining({ requested: "continue", applied: "off", why: "week-reset" })]);
    expect(cur("weekly-stop-other-session").burnActiveAtEnd).toBe(true); // current burns the fresh week
  });
});

describe("H4 — reserve and blind usage", () => {
  test("current: four lanes overrun the fixed 5 % reserve and hit the limit during the drain", () => {
    expect(cur("multi-lane-drain").stopsDuringDrain).toBeGreaterThanOrEqual(1);
    expect(cur("multi-lane-drain").minRemainingPct).toBe(0);
  });

  test("new: the reserve covers every busy lane — no stop, all core landed", () => {
    const o = neu("multi-lane-drain");
    expect(o.hardStops).toBe(0);
    expect(o.landedCore).toBe(o.coreTasks);
  });

  test("current: a blind scraper runs the account into the weekly limit", () => {
    expect(cur("usage-blind").hardStops).toBe(1);
    expect(cur("usage-blind").minRemainingPct).toBe(0);
  });

  test("new: holds, works on carefully in blind mode, drains before the limit", () => {
    const o = neu("usage-blind");
    expect(o.hardStops).toBe(0);
    expect(o.endReason).toBe("usage-unknown");
    expect(o.landedCore).toBeGreaterThan(1);
    expect(o.minRemainingPct).toBeGreaterThan(5);
  });
});

describe("H1 reversed / M3 — a burn never refuses for being 'not worth it'; filler stays shallow", () => {
  test("tight-budget: the burn starts, spends down to the week's keep and stops there", () => {
    const o = neu("tight-budget");
    expect(o.refused).toBeNull();
    expect(o.endReason).toBe("week-target");
    expect(o.hardStops).toBe(0);
    expect(o.weeklyUsedAtEnd).toBeGreaterThanOrEqual(93);
    expect(o.weeklyUsedAtEnd).toBeLessThanOrEqual(95);
  });

  test("filler-heavy: same work landed, a fraction of the filler spend", () => {
    expect(neu("filler-heavy").landedFiller).toBe(cur("filler-heavy").landedFiller);
    expect(neu("filler-heavy").fillerSpentPct).toBeLessThan(cur("filler-heavy").fillerSpentPct / 2);
  });

  test("happy path: nothing to fix, nothing broken", () => {
    expect(neu("happy-path")).toMatchObject({ landedCore: 4, hardStops: 0, questions: 0, endReason: "queue-empty" });
  });
});

// The complaint this rework answers (2026-12-06): a burn that used a tenth of
// a 5-hour window, because it was over when its one-task queue was done.
describe("the limits are the job — a short prompt no longer ends the burn", () => {
  test("short-prompt: the old burn ends with the queue; the new one fills every window and comes back after each reset", () => {
    expect(cur("short-prompt")).toMatchObject({ endReason: "queue-empty", landedCore: 1 });
    expect(cur("short-prompt").spentPct).toBeLessThan(2);
    const o = neu("short-prompt");
    expect(o.windowPeaks.length).toBeGreaterThanOrEqual(3);
    for (const peak of o.windowPeaks) expect(peak).toBeGreaterThanOrEqual(95);
    expect(o.landedCore).toBe(1);
    expect(o.landedRefill).toBeGreaterThan(20);
    expect(o.spentPct).toBeGreaterThan(10 * cur("short-prompt").spentPct);
    expect(o.lostWorkMin).toBe(0);
    expect(o.questions).toBe(0);
    expect(o.resumes.length).toBeGreaterThanOrEqual(2);
    expect(o.resumes.every((r) => r.trigger === "auto" && r.applied === "continue")).toBe(true);
    // the keep is the person's own pace for the rest of the week — never touched
    expect(o.weeklyUsedAtEnd).toBeLessThanOrEqual(100 - o.keepPct);
  });

  test("the user's own task always starts first; found work follows it", () => {
    const tl = results["short-prompt"].timeline.new;
    const spawns = tl.filter((l) => / spawn /.test(l));
    expect(spawns[0]).toMatch(/spawn p0 /);
    expect(spawns[1]).toMatch(/spawn intent-r1-1 /);
  });

  test("short-prompt-pc-off: the night's windows are filled, the burn ends with the last one", () => {
    const o = neu("short-prompt-pc-off");
    expect(o.endReason).toBe("horizon");
    // The first reset is waited for; the second window ends at the horizon, so
    // once it is full the run finishes instead of pausing past its end (#1429).
    expect(o.windowPeaks).toHaveLength(1);
    expect(o.windowPeaks[0]).toBeGreaterThanOrEqual(95);
    expect(o.pauses).toBe(1);
    expect(o.hardStops).toBe(0);
  });

  test("no-window: the week is burned down to its keep within the night, by more than one lane", () => {
    const o = neu("no-window");
    expect(o.endReason).toBe("week-target");
    expect(o.maxLanes).toBeGreaterThan(1);
    expect(o.weeklyUsedAtEnd).toBeLessThanOrEqual(100 - o.keepPct + 0.5);
    expect(o.weeklyUsedAtEnd).toBeGreaterThanOrEqual(100 - o.keepPct - 2);
    expect(o.hardStops).toBe(0);
    expect(cur("no-window").spentPct).toBeLessThan(5);
  });

  test("everything: 'alles leer' goes down to the floor of the week without hitting the limit", () => {
    const o = neu("everything");
    expect(o.endReason).toBe("week-target");
    expect(o.keepPct).toBe(1);
    expect(o.weeklyUsedAtEnd).toBeGreaterThanOrEqual(97);
    expect(o.minRemainingPct).toBeGreaterThan(0);
    expect(o.hardStops).toBe(0);
  });

  test("nothing-left: when no source finds anything the burn ends and says so — it does not invent work", () => {
    const o = neu("nothing-left");
    expect(o.endReason).toBe("nothing-left");
    expect(o.landedRefill).toBe(3);
    // two rounds that found something, then each of the six sources once, then the
    // one wide last call to the user's goal — only its empty answer ends the burn
    expect(o.rounds).toBe(9);
  });

  test("other-session-first: the burn holds while only the working session's share is left, then goes on and fills the window", () => {
    const o = neu("other-session-first");
    expect(o.holds).toBeGreaterThan(0);
    const tl = results["other-session-first"].timeline.new;
    const holdAt = tl.findIndex((l) => /hold — a working session goes first/.test(l));
    expect(holdAt).toBeGreaterThan(-1);
    // nothing starts between the hold and the end of that session (02:30)
    const during = tl.slice(holdAt + 1).filter((l) => l < "02:30");
    expect(during.some((l) => / spawn /.test(l))).toBe(false);
    expect(tl.slice(holdAt + 1).some((l) => / spawn /.test(l))).toBe(true);
    expect(o.windowPeaks[0]).toBeGreaterThanOrEqual(95);
    expect(o.hardStops).toBe(0);
  });
});
