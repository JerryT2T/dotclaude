import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const { backlogMetric } = createRequire(import.meta.url)("./backlog-metric.js");

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-29T12:00:00Z");
const ago = (d) => new Date(NOW - d * DAY).toISOString();
const openN = (n, d) => Array.from({ length: n }, () => ({ createdAt: ago(d) }));

describe("backlogMetric", () => {
  test("a steady backlog is not due", () => {
    const r = backlogMetric({ open: openN(10, 60), closed: [], now: NOW });
    expect(r.open).toBe(10);
    expect(r.avg30).toBe(10);
    expect(r.due).toBe(false);
  });

  test("a pile-up of the last days against a steady month is due", () => {
    const r = backlogMetric({ open: [...openN(10, 60), ...openN(8, 2)], closed: [], now: NOW });
    expect(r.open).toBe(18);
    expect(r.avg30).toBeLessThan(12);
    expect(r.due).toBe(true);
  });

  test("closed issues count as open on the days before they closed", () => {
    // 10 issues were open the whole month and closed yesterday: the month's norm was ~10, now 0
    const closed = Array.from({ length: 10 }, () => ({ createdAt: ago(60), closedAt: ago(1) }));
    const r = backlogMetric({ open: [], closed, now: NOW });
    expect(r.avg30).toBeGreaterThan(9);
    expect(r.closed30).toBe(10);
    expect(r.due).toBe(false);
  });

  test("a small jump stays quiet: the absolute floor of 5", () => {
    const r = backlogMetric({ open: [...openN(2, 60), ...openN(3, 1)], closed: [], now: NOW });
    expect(r.open).toBe(5);
    expect(r.due).toBe(false);
  });

  test("a big backlog needs the ratio, not only 5 more", () => {
    const r = backlogMetric({ open: [...openN(100, 60), ...openN(6, 1)], closed: [], now: NOW });
    expect(r.due).toBe(false);
  });

  test("a young repo without a week of history has no norm yet", () => {
    const r = backlogMetric({ open: openN(20, 3), closed: [], now: NOW });
    expect(r.days).toBe(3);
    expect(r.due).toBe(false);
  });

  test("no issues at all", () => {
    expect(backlogMetric({ now: NOW })).toMatchObject({ open: 0, avg30: 0, due: false });
  });
});
