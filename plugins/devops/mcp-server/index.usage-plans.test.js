import { describe, test, expect, vi, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// index.js boots an MCP server at import: same mock preamble as index.meter.test.js.
process.env.DEVOPS_COMPLETION_NO_USAGE = "1";
// An empty home: the credentials tier of the machine running the tests must not decide the plan.
const FAKE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "usage-plans-home-"));
process.env.USERPROFILE = FAKE_HOME;
process.env.HOME = FAKE_HOME;

vi.mock("./lib/ensure-deps.js", () => ({ ensureDeps: async () => {} }));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    registerTool() {}
    async connect() {}
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  const z = new Proxy({}, { get: () => () => node });
  return { z };
});

let renderUsageMeter, renderUsageMeterForCard, buildBudgetModel, renderBudgetLineMd, renderUsageLine, deltasOf, usagePlanId;
beforeAll(async () => {
  ({ renderUsageMeter, renderUsageMeterForCard, buildBudgetModel, renderBudgetLineMd, renderUsageLine, deltasOf, usagePlanId } = await import("./index.js"));
});

const snap = (plan, session, weekly, extra = {}) => ({ timestamp: new Date(Date.now() - 60_000).toISOString(), plan, session, weekly, ...extra });
const REAL5 = { pct: 42, resetInMinutes: 120 };
const IDLE5 = { pct: 0, resetInMinutes: null };
const WK = { pct: 50, resetInMinutes: 5000 };
const rows = (text) => text.split("\n").filter((l) => /^(5h|Wk|Fb)\s/.test(l)).map((l) => l.slice(0, 2));

describe("pace both ways (usage-pace-signal concept)", () => {
  test("a weekly window clearly behind the time shows from the second half, mint then green", () => {
    // 2 d left of 7: ~71 % of the week gone.
    const mint = buildBudgetModel(snap("Max", IDLE5, { pct: 58, resetInMinutes: 2880 }), 1, 1, "");
    expect(mint.bars.map((x) => [x.label, x.level])).toEqual([["Wk", "mint"]]);
    const green = buildBudgetModel(snap("Max", IDLE5, { pct: 20, resetInMinutes: 2880 }), 1, 1, "");
    expect(green.bars.map((x) => [x.label, x.level])).toEqual([["Wk", "green"]]);
    expect(green.warn).toBe(true);
    // First half of the week: low usage is no signal, the window stays hidden.
    expect(buildBudgetModel(snap("Max", IDLE5, { pct: 2, resetInMinutes: 8000 }), 1, 1, "").omitted).toBe(true);
  });
});

describe("5h row follows the usage data, never the plan name (U1, U3, #1217), every surface", () => {
  const SEEN = { fiveHourSeen: true };
  const LABELS = ["Free", "Pro", "Max", "Ultra", "Team", "Max Plan", "Unknown Tier", undefined];
  test.each(LABELS)("%s: a delivered window shows the row in meter and card", (plan) => {
    expect(rows(renderUsageMeter(snap(plan, REAL5, WK), 1, 1))).toEqual(["Wk", "5h"]);
    expect(rows(renderUsageMeterForCard(snap(plan, REAL5, WK), 1, 1, ""))).toEqual(["Wk", "5h"]);
    expect(buildBudgetModel(snap(plan, { pct: 60, resetInMinutes: 120 }, WK), 1, 1, "").bars.map((x) => x.label)).toContain("5h");
  });
  test.each(LABELS)("%s: idle snapshot, never seen a window: no 5h row anywhere", (plan) => {
    for (const session of [IDLE5, undefined]) {
      expect(rows(renderUsageMeter(snap(plan, session, WK), 1, 1))).toEqual(["Wk"]);
      expect(rows(renderUsageMeterForCard(snap(plan, session, WK), 1, 1, ""))).toEqual(["Wk"]);
    }
    const model = buildBudgetModel(snap(plan, IDLE5, { pct: 90, resetInMinutes: 600 }), 1, 1, "");
    expect(model.bars.map((x) => x.label)).toEqual(["Wk"]);
    expect(renderBudgetLineMd(model)).not.toMatch(/5h/);
  });
  test.each(LABELS)("%s: idle between two windows of an account that had one keeps the idle row", (plan) => {
    expect(rows(renderUsageMeter(snap(plan, IDLE5, WK, SEEN), 1, 1))).toEqual(["Wk", "5h"]);
    expect(rows(renderUsageMeterForCard(snap(plan, IDLE5, WK, SEEN), 1, 1, ""))).toEqual(["Wk", "5h"]);
  });
  test("the credentials tier no longer matters for the row", () => {
    fs.mkdirSync(path.join(FAKE_HOME, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(FAKE_HOME, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { rateLimitTier: "default_claude_max_20x" } }));
    try {
      expect(rows(renderUsageMeter(snap("Max Plan", IDLE5, WK), 1, 1))).toEqual(["Wk"]);
      expect(rows(renderUsageMeter(snap("Max Plan", IDLE5, WK, SEEN), 1, 1))).toEqual(["Wk", "5h"]);
    } finally {
      fs.rmSync(path.join(FAKE_HOME, ".claude", ".credentials.json"));
    }
  });
});

describe("Pro and Max output is byte-identical to before this change", () => {
  test("Pro, real data (pinned from the previous implementation)", () => {
    const d = snap("Pro", REAL5, WK);
    expect(renderUsageMeterForCard(d, 3, 1, "")).toBe("```\nWk  ━━━━━━━╏──────  50% +1%  · 3d 11h\n5h  ━━━━━━╏━──────  42% +3%  · 2h  0m\n```");
    expect(JSON.stringify(buildBudgetModel(d, 3, 1, ""))).toBe('{"omitted":true,"bars":[],"warn":false,"contextHealth":""}');
  });
  test("Max, real data (pinned from the previous implementation)", () => {
    const d = snap("Max", { pct: 85, resetInMinutes: 40 }, { pct: 90, resetInMinutes: 600 });
    expect(renderUsageMeterForCard(d, 3, 1, "")).toBe("```\nWk  ━━━━━━━━━━━━━╏  90% +1%  · 10h  0m\n5h  ━━━━━━━━━━━━╏─  85% +3%  · 0h 40m\n```");
    expect(JSON.stringify(buildBudgetModel(d, 3, 1, ""))).toBe(
      '{"omitted":false,"bars":[{"label":"Wk","pct":90,"elapsedPct":94.04761904761905,"level":"white","watermark":"10 h 0 m","tooltip":"90% verbraucht · Reset in 10 h 0 m"},{"label":"5h","pct":85,"elapsedPct":86.66666666666667,"level":"white","watermark":"0 h 40 m","tooltip":"85% verbraucht · Reset in 0 h 40 m"}],"warn":false,"contextHealth":""}',
    );
  });
  test("Pro / Max / Team idle 5h: meter row unchanged", () => {
    for (const plan of ["Pro", "Max", "Team"]) {
      expect(renderUsageMeterForCard(snap(plan, IDLE5, WK, { fiveHourSeen: true }), 3, 1, "")).toBe("```\nWk  ━━━━━━━╏──────  50% +1%  · 3d 11h\n5h  ╏─────────────   0% +3%  · —\n```");
    }
  });
});

describe("unknown reset (U6, U8)", () => {
  test("renderUsageLine: no Pace warning without a reset, still with one", () => {
    expect(renderUsageLine("5h", 90, 0, null, null)).not.toContain("Pace");
    expect(renderUsageLine("5h", 90, 0, null, 30)).toContain("Pace");
  });
  test.each(["Pro", "Max", "Team"])("%s: weekly reset null is not 100 percent elapsed, no pace, no bar on the card", (plan) => {
    const d = snap(plan, REAL5, { pct: 70, resetInMinutes: null });
    const meterWk = renderUsageMeter(d, 1, 1).split("\n").find((l) => l.startsWith("Wk"));
    expect(meterWk).toContain("70%");
    expect(meterWk).not.toContain("Pace");
    expect(buildBudgetModel(d, 1, 1, "").bars.map((b) => b.label)).toEqual([]);
  });
  test("a delivered 5h value without a reset gives a bar that is never marked as ahead of time", () => {
    const model = buildBudgetModel(snap("Pro", { pct: 80, resetInMinutes: null }, WK), 1, 1, "");
    const five = model.bars.find((b) => b.label === "5h");
    expect(five.level).toBe("white");
    expect(model.warn).toBe(false);
  });
});

describe("weekly-only snapshot (U7)", () => {
  test.each(["Pro", "Max", "Ultra", "Team", "Max Plan"])("%s: renders the week, no 5h row, no crash", (plan) => {
    const d = snap(plan, undefined, { pct: 90, resetInMinutes: 600 });
    expect(rows(renderUsageMeter(d, null, 1))).toEqual(["Wk"]);
    expect(rows(renderUsageMeterForCard(d, null, 1, ""))).toEqual(["Wk"]);
    expect(buildBudgetModel(d, null, 1, "")).not.toBe(null);
  });
  test("no window at all stays 'unavailable'", () => {
    expect(renderUsageMeter({ timestamp: new Date().toISOString() }, 1, 1)).toMatch(/unavailable/);
  });
});

describe("Fable bar (U11)", () => {
  const FB = (pct, reset = 5000) => ({ scoped: [{ name: "Fable", pct, resetInMinutes: reset }] });
  const ultra = (fb, wk = WK) => snap("Ultra", IDLE5, wk, fb);
  test("get_usage meter: an unused limit never shows, a used one does", () => {
    expect(rows(renderUsageMeter(ultra(FB(0)), 1, 1))).toEqual(["Wk"]);
    expect(rows(renderUsageMeter(ultra(FB(12)), 1, 1))).toEqual(["Wk", "Fb"]);
  });
  test("card: 0 percent never shows, however late the reset", () => {
    expect(buildBudgetModel(ultra(FB(0, 600), { pct: 50, resetInMinutes: 600 }), 1, 1, "").bars.map((b) => b.label)).toEqual(["Wk"]);
  });
  test("card: SAME rule as Wk - a used limit on pace stays hidden, ahead of pace or in the last 24 h it shows", () => {
    // 6000 min left: first half of the week, so a low percent is no behind-pace signal either.
    expect(buildBudgetModel(ultra(FB(5, 6000)), 1, 1, "").bars.map((b) => b.label)).toEqual([]);
    expect(buildBudgetModel(ultra(FB(70, 5000)), 1, 1, "").bars.map((b) => b.label)).toEqual(["Fb"]);
    expect(buildBudgetModel(ultra(FB(5, 600), { pct: 5, resetInMinutes: 600 }), 1, 1, "").bars.map((b) => b.label)).toEqual(["Wk", "Fb"]);
  });
  test("card terminal fallback follows the same rule", () => {
    expect(rows(renderUsageMeterForCard(ultra(FB(5, 6000)), 1, 1, ""))).toEqual(["Wk"]);
    expect(rows(renderUsageMeterForCard(ultra(FB(70, 5000)), 1, 1, ""))).toEqual(["Wk", "Fb"]);
  });
  test("a plan without a scoped limit has none: Pro and Max output has no Fb", () => {
    for (const plan of ["Pro", "Max", "Team"]) {
      expect(rows(renderUsageMeter(snap(plan, REAL5, WK), 1, 1))).toEqual(["Wk", "5h"]);
    }
  });
});

describe("deltas need a baseline value on both sides (R5)", () => {
  test("a weekly-only baseline gives no 5h delta, however big the window is now", () => {
    expect(deltasOf({ session: { pct: 62 }, weekly: { pct: 40 } }, { session: null, weekly: { pct: 38 } })).toEqual({ delta5h: null, deltaWk: 2 });
  });
  test("a weekly-only snapshot gives no 5h delta, and a missing weekly baseline no weekly delta", () => {
    expect(deltasOf({ session: null, weekly: { pct: 40 } }, { session: { pct: 30 }, weekly: { pct: 38 } })).toEqual({ delta5h: null, deltaWk: 2 });
    expect(deltasOf({ session: { pct: 30 }, weekly: { pct: 40 } }, { session: { pct: 20 }, weekly: null })).toEqual({ delta5h: 10, deltaWk: null });
  });
  test("known values still give a delta; a reset restarts from 0; 0 % is a value", () => {
    expect(deltasOf({ session: { pct: 30 }, weekly: { pct: 40 } }, { session: { pct: 20 }, weekly: { pct: 38 } })).toEqual({ delta5h: 10, deltaWk: 2 });
    expect(deltasOf({ session: { pct: 5 }, weekly: { pct: 40 } }, { session: { pct: 90 }, weekly: { pct: 40 } })).toEqual({ delta5h: 5, deltaWk: 0 });
    expect(deltasOf({ session: { pct: 12 }, weekly: { pct: 1 } }, { session: { pct: 0 }, weekly: { pct: 0 } })).toEqual({ delta5h: 12, deltaWk: 1 });
  });
  test("nothing at all gives null, not NaN", () => {
    expect(deltasOf(null, null)).toEqual({ delta5h: null, deltaWk: null });
  });
});

describe("plan lookup on the card side (R9)", () => {
  test("credentials first, then the snapshot label", () => {
    fs.mkdirSync(path.join(FAKE_HOME, ".claude"), { recursive: true });
    const f = path.join(FAKE_HOME, ".claude", ".credentials.json");
    fs.writeFileSync(f, JSON.stringify({ claudeAiOauth: { rateLimitTier: "default_claude_max_20x" } }));
    try {
      expect(usagePlanId({ plan: "Max" })).toBe("ultra");
      expect(rows(renderUsageMeter(snap("Max", IDLE5, WK), 1, 1))).toEqual(["Wk"]);
    } finally {
      fs.rmSync(f);
    }
    expect(usagePlanId({ plan: "Max" })).toBe("max");
    expect(usagePlanId({ plan: "Max Plan" })).toBe("unknown");
    expect(usagePlanId(null)).toBe("unknown");
  });
});

describe("used-up window is red unless the reset is near", () => {
  const FB = (pct, reset) => ({ scoped: [{ name: "Fable", pct, resetInMinutes: reset }] });
  const lv = (m) => Object.fromEntries(m.bars.map((b) => [b.label, b.level]));
  test("Fable 100 % with 16 h 35 m left is red, and shows", () => {
    expect(lv(buildBudgetModel(snap("Ultra", IDLE5, { pct: 63, resetInMinutes: 995 }, FB(100, 995)), 1, 1, ""))).toMatchObject({ Fb: "red" });
  });
  test("within 3 h of the reset the tolerance decides again", () => {
    expect(lv(buildBudgetModel(snap("Ultra", IDLE5, { pct: 63, resetInMinutes: 120 }, FB(100, 120)), 1, 1, "")).Fb).toBe("white");
  });
  test("5h at 100 % is red with 2 h left, white within the last hour", () => {
    expect(lv(buildBudgetModel(snap("Max", { pct: 100, resetInMinutes: 120 }, WK), 1, 1, ""))["5h"]).toBe("red");
    expect(lv(buildBudgetModel(snap("Max", { pct: 100, resetInMinutes: 30 }, WK), 1, 1, ""))["5h"]).toBe("white");
  });
});

describe("weekly: null — no Wk row, no weekly delta, never 0 %", () => {
  test("beside a real 5h window only that window shows", () => {
    const s = snap("Max", REAL5, null);
    expect(rows(renderUsageMeter(s, 1, null))).toEqual(["5h"]);
    expect(rows(renderUsageMeterForCard(s, 1, null, ""))).toEqual(["5h"]);
    expect(buildBudgetModel({ ...s, session: { pct: 70, resetInMinutes: 30 } }, 1, null, "").bars.map((x) => x.label)).toEqual(["5h"]);
    expect(deltasOf(s, { session: REAL5, weekly: WK }).deltaWk).toBeNull();
    expect(deltasOf(snap("Max", REAL5, WK), { session: REAL5, weekly: null }).deltaWk).toBeNull();
  });
  test("with nothing else to show it says unavailable, not an empty meter", () => {
    const s = snap("Ultra", IDLE5, null);
    expect(renderUsageMeter(s, null, null)).toContain("Usage data unavailable");
    expect(renderUsageMeterForCard(s, null, null, "")).toContain("Usage data unavailable");
  });
});
