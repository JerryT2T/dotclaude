import { describe, test, expect } from "vitest";
import {
  computeResumeDelayMinutes,
  isCacheFresh,
  parseBufferArg,
  toCronExpression,
  WINDOW_MAX_MIN,
  RESET_BUFFER_MIN,
  REFRESH_MAX_AGE_MIN,
} from "./autonomous-resume-schedule.js";

// Fixed "now" so age-correction is deterministic.
const NOW = Date.parse("2026-06-04T12:00:00.000Z");
const atNow = (resetInMinutes, ageMin = 0) => ({
  timestamp: new Date(NOW - ageMin * 60000).toISOString(),
  session: { pct: 30, resetInMinutes },
});

describe("computeResumeDelayMinutes — reset-window mapping", () => {
  test("mid window (180 min remaining) → 180 + buffer", () => {
    const r = computeResumeDelayMinutes(atNow(180), NOW);
    expect(r.delayMinutes).toBe(180 + RESET_BUFFER_MIN);
    expect(r.source).toBe("reset-window");
    expect(r.effectiveMin).toBe(180);
  });

  test("imminent reset (3 min remaining) → fires soon, NO floor", () => {
    const r = computeResumeDelayMinutes(atNow(3), NOW);
    expect(r.delayMinutes).toBe(3 + RESET_BUFFER_MIN); // 18 — not floored to 90+
    expect(r.source).toBe("reset-window");
  });

  test("full window (300 min) → 300 + buffer, not flagged capped", () => {
    const r = computeResumeDelayMinutes(atNow(300), NOW);
    expect(r.delayMinutes).toBe(WINDOW_MAX_MIN + RESET_BUFFER_MIN);
    expect(r.source).toBe("reset-window");
  });

  test("over-window estimate (>5h) → clamped to 5h + buffer, flagged capped", () => {
    const r = computeResumeDelayMinutes(atNow(600), NOW);
    expect(r.delayMinutes).toBe(WINDOW_MAX_MIN + RESET_BUFFER_MIN);
    expect(r.source).toBe("reset-window-capped");
  });
});

describe("computeResumeDelayMinutes — age correction", () => {
  test("200 min remaining but snapshot 60 min old → 140 + buffer", () => {
    const r = computeResumeDelayMinutes(atNow(200, 60), NOW);
    expect(r.delayMinutes).toBe(140 + RESET_BUFFER_MIN);
    expect(r.effectiveMin).toBe(140);
    expect(r.source).toBe("reset-window");
  });

  test("window already elapsed after age correction → fallback 5h", () => {
    // 30 min remaining at snapshot, but 45 min have passed → period reset.
    const r = computeResumeDelayMinutes(atNow(30, 45), NOW);
    expect(r.delayMinutes).toBe(WINDOW_MAX_MIN);
    expect(r.source).toBe("fallback-5h");
  });
});

describe("computeResumeDelayMinutes — fallback to flat 5h (no buffer)", () => {
  test.each([
    ["null usage", null],
    ["empty object", {}],
    ["missing session", { timestamp: new Date(NOW).toISOString() }],
    ["missing timestamp", { session: { resetInMinutes: 120 } }],
    ["non-numeric resetInMinutes", atNow("nope")],
    ["zero resetInMinutes", atNow(0)],
    ["negative resetInMinutes", atNow(-10)],
  ])("%s → fallback 5h", (_label, usage) => {
    const r = computeResumeDelayMinutes(usage, NOW);
    expect(r.delayMinutes).toBe(WINDOW_MAX_MIN);
    expect(r.source).toBe("fallback-5h");
  });

  test("stale snapshot (>5h old) → fallback 5h", () => {
    const r = computeResumeDelayMinutes(atNow(180, 6 * 60), NOW);
    expect(r.delayMinutes).toBe(WINDOW_MAX_MIN);
    expect(r.source).toBe("fallback-5h");
  });

  test("future-dated snapshot (clock skew) → fallback 5h", () => {
    const r = computeResumeDelayMinutes(atNow(180, -30), NOW);
    expect(r.delayMinutes).toBe(WINDOW_MAX_MIN);
    expect(r.source).toBe("fallback-5h");
  });

  test("fallback delay carries NO buffer (flat 5h == 300)", () => {
    const r = computeResumeDelayMinutes(null, NOW);
    expect(r.delayMinutes).toBe(300);
  });
});

describe("RESET_BUFFER_MIN — resume lands past the reset boundary", () => {
  test("buffer is 15 min (real remaining window + 15 for resume)", () => {
    expect(RESET_BUFFER_MIN).toBe(15);
  });

  test("delay = real remaining + 15, not a flat 5h", () => {
    const r = computeResumeDelayMinutes(atNow(120), NOW);
    expect(r.delayMinutes).toBe(135); // 120 remaining + 15 buffer
    expect(r.source).toBe("reset-window");
  });
});

describe("isCacheFresh — gate for the pre-schedule usage refresh", () => {
  test("fresh snapshot (0 min old) → no scrape needed", () => {
    expect(isCacheFresh(atNow(180, 0), NOW)).toBe(true);
  });

  test("exactly at the age boundary → still fresh", () => {
    expect(isCacheFresh(atNow(180, REFRESH_MAX_AGE_MIN), NOW)).toBe(true);
  });

  test("just past the age boundary → stale, must refresh", () => {
    expect(isCacheFresh(atNow(180, REFRESH_MAX_AGE_MIN + 1), NOW)).toBe(false);
  });

  test.each([
    ["null usage", null],
    ["empty object", {}],
    ["missing timestamp", { session: { resetInMinutes: 120 } }],
  ])("%s → not fresh (must refresh)", (_label, usage) => {
    expect(isCacheFresh(usage, NOW)).toBe(false);
  });

  test("future-dated snapshot (clock skew) → not fresh", () => {
    expect(isCacheFresh(atNow(180, -5), NOW)).toBe(false);
  });
});

describe("toCronExpression — local-time 5-field one-shot", () => {
  test("builds M H D Mo * from local time, month is 1-based", () => {
    // Construct a known LOCAL time to avoid TZ flakiness in assertions.
    const local = new Date(2026, 5, 4, 14, 26, 0); // 2026-06-04 14:26 local (month idx 5 = June)
    expect(toCronExpression(local.getTime())).toBe("26 14 4 6 *");
  });

  test("rolls into next day/month correctly via Date arithmetic", () => {
    const local = new Date(2026, 0, 31, 23, 55, 0); // Jan 31 23:55 local
    const fireAt = local.getTime() + 30 * 60000; // +30 min → Feb 1 00:25
    expect(toCronExpression(fireAt)).toBe("25 0 1 2 *");
  });
});

describe("--buffer — an interactive defer lands 5 min past the reset", () => {
  test("a custom buffer replaces the 15-min default", () => {
    expect(computeResumeDelayMinutes(atNow(42), NOW, 5).delayMinutes).toBe(47);
  });

  test("the flat-5h fallback ignores the buffer", () => {
    expect(computeResumeDelayMinutes(null, NOW, 5).delayMinutes).toBe(WINDOW_MAX_MIN);
  });

  test("parseBufferArg takes an integer 0-60, anything else keeps the default", () => {
    expect(parseBufferArg(["--buffer", "5"])).toBe(5);
    expect(parseBufferArg(["--buffer", "0"])).toBe(0);
    expect(parseBufferArg([])).toBe(RESET_BUFFER_MIN);
    expect(parseBufferArg(["--buffer"])).toBe(RESET_BUFFER_MIN);
    expect(parseBufferArg(["--buffer", "90"])).toBe(RESET_BUFFER_MIN);
    expect(parseBufferArg(["--buffer", "2.5"])).toBe(RESET_BUFFER_MIN);
  });
});

describe("computeResumeDelayMinutes — an exhausted week decides", () => {
  const snap = (week, session = { pct: 0, resetInMinutes: null }, ageMin = 0) => ({
    timestamp: new Date(NOW - ageMin * 60000).toISOString(),
    session,
    weekly: week,
  });

  test("verified Ultra at its weekly limit waits for the weekly reset", () => {
    const r = computeResumeDelayMinutes(snap({ pct: 100, resetInMinutes: 2600 }), NOW);
    expect(r).toMatchObject({ source: "reset-week", delayMinutes: 2615 });
  });

  test("Max with a full week ignores a soon 5 h reset", () => {
    const r = computeResumeDelayMinutes(snap({ pct: 99, resetInMinutes: 600 }, { pct: 40, resetInMinutes: 30 }), NOW);
    expect(r).toMatchObject({ source: "reset-week", delayMinutes: 615 });
  });

  test("the age of the snapshot is taken off the weekly reset, and the buffer applies", () => {
    const r = computeResumeDelayMinutes(snap({ pct: 100, resetInMinutes: 600 }, undefined, 100), NOW, 5);
    expect(r).toMatchObject({ source: "reset-week", delayMinutes: 505 });
  });

  test("a week with room leaves the 5 h behaviour unchanged", () => {
    const r = computeResumeDelayMinutes(snap({ pct: 97, resetInMinutes: 600 }, { pct: 90, resetInMinutes: 30 }), NOW);
    expect(r).toMatchObject({ source: "reset-window", delayMinutes: 45 });
  });

  test.each([
    ["Ultra with room in the week", { pct: 50, resetInMinutes: 600 }, undefined],
    ["unknown weekly reset", { pct: 100, resetInMinutes: null }, undefined],
    ["weekly reset already past", { pct: 100, resetInMinutes: 10 }, 20],
    ["stale snapshot", { pct: 100, resetInMinutes: 5000 }, 301],
  ])("%s → flat 5 h", (_label, week, age) => {
    const r = computeResumeDelayMinutes(snap(week, undefined, age || 0), NOW);
    expect(r).toMatchObject({ source: "fallback-5h", delayMinutes: 300 });
  });
});

test("weekly null: no weekly wait, the 5h window decides", () => {
  const usage = { timestamp: new Date(0).toISOString(), session: { pct: 100, resetInMinutes: 60 }, weekly: null };
  expect(computeResumeDelayMinutes(usage, 0).source).not.toBe("reset-week");
});
