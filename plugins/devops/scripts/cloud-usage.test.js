import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const U = require("./cloud-usage.js");
const { readBudget, budgetLine, maybeRefreshUsage, REFRESH_MARKER } = require("../hooks/lib/budget.js");

const RESET = Math.round(Date.now() / 1000) + 2 * 86400;
/** The line the CLI printed on 2026-12-26, with the reset moved. */
const event = (over = {}) => JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: {
    status: "allowed", resetsAt: RESET, rateLimitType: "seven_day", overageStatus: "rejected", isUsingOverage: false,
    unifiedWindows: { seven_day: { utilization: 0.54, resetsAt: RESET, status: "allowed" } },
    usageScopes: { others: { "264d05e766ec": { utilization: 0.43, resets_at: RESET, at_limit: false } } }, ...over,
  },
});
const spawnOf = (result) => { const calls = []; const f = (...a) => { calls.push(a); return { status: 0, stdout: "", stderr: "", ...result }; }; f.calls = calls; return f; };

let home, file;
const live = () => JSON.parse(fs.readFileSync(file, "utf8"));
const put = (d) => fs.writeFileSync(file, JSON.stringify(d));
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-usage-")); fs.mkdirSync(path.join(home, ".claude")); file = path.join(home, ".claude", "usage-live.json"); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));
const refresh = (o) => U.refresh({ home, env: {}, ...o });

describe("the rate limit event", () => {
  test("the week is read, other scopes are not", () => {
    expect(U.parseRateLimits(`{"type":"system"}\nnot json rate_limit_event\n${event()}\n`)).toEqual({ seven_day: { used_percentage: 54, resets_at: RESET } });
  });
  test("a 5-hour window comes along when the account has one", () => {
    const w = { five_hour: { utilization: 0.2, resetsAt: RESET }, seven_day: { utilization: 1.03, resetsAt: RESET } };
    expect(U.parseRateLimits(event({ unifiedWindows: w }))).toMatchObject({ five_hour: { used_percentage: 20 }, seven_day: { used_percentage: 100 } });
  });
  test("an event without unifiedWindows counts only for the limit it names", () => {
    expect(U.parseRateLimits(event({ unifiedWindows: undefined, utilization: 0.3 })).seven_day.used_percentage).toBe(30);
    expect(U.parseRateLimits(event({ unifiedWindows: undefined, utilization: 0.3, rateLimitType: "seven_day_opus" }))).toBe(null);
  });
  test.each([undefined, null, "0.5", -1, 54, NaN])("utilization %s is no number", (utilization) => {
    expect(U.parseRateLimits(event({ unifiedWindows: { seven_day: { utilization } } }))).toBe(null);
  });
});

describe("one call", () => {
  test("no shell, hidden window, time limit, neutral folder, no session variables, but the sign-in", () => {
    const spawn = spawnOf({ stdout: event() });
    refresh({ spawn, env: { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "s", ANTHROPIC_API_KEY: "k", CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "p" } });
    const [bin, args, o] = spawn.calls[0];
    expect(bin).toBe("claude");
    expect(args).toEqual(U.ARGS);
    expect(o).toMatchObject({ shell: false, windowsHide: true, cwd: os.tmpdir() });
    expect(o.timeout).toBeGreaterThan(0);
    expect(o.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: "t", PATH: "p", [U.GUARD]: "1", DEVOPS_COMPLETION_NO_USAGE: "1" });
  });
  test("called from its own call it starts nothing", () => {
    const spawn = spawnOf({ stdout: event() });
    expect(refresh({ spawn, env: { [U.GUARD]: "1" } }).ok).toBe(false);
    expect(spawn.calls).toHaveLength(0);
  });
  test("a refused call that still names the week is a reading", () => {
    expect(refresh({ spawn: spawnOf({ status: 1, stdout: event({ unifiedWindows: { seven_day: { utilization: 1, resetsAt: RESET } } }) }) }).data.weekly.pct).toBe(100);
  });
});

describe("the stored reading", () => {
  test("has the shape the readers know, and the budget line says it", () => {
    refresh({ spawn: spawnOf({ stdout: event() }) });
    expect(live()).toMatchObject({ session: null, weekly: { pct: 54 }, plan: null, source: "cli" });
    const b = readBudget({ home, env: {} });
    expect(b).toMatchObject({ weeklyPct: 54, fiveApplies: false, cls: "free" });
    expect(budgetLine(b)).toBe("[budget] plan unknown · week 54% → free (the cloud reading names no plan: thresholds of Max)");
    expect(require("./burn-plan.js").normalizeUsage(live(), Date.now())).toMatchObject({ ok: true, weeklyUsed: 54, hasWindow: false });
  });
  test("a fresh one is reused, an old one and one from before the reset are not", () => {
    const spawn = spawnOf({ stdout: event() });
    refresh({ spawn });
    expect(refresh({ spawn })).toMatchObject({ ok: true, reused: true });
    expect(spawn.calls).toHaveLength(1);
    refresh({ spawn, force: true });
    expect(spawn.calls).toHaveLength(2);
    put({ ...live(), timestamp: ago(6) });
    refresh({ spawn });
    expect(spawn.calls).toHaveLength(3);
    put({ timestamp: ago(3), weekly: { pct: 99, resetInMinutes: 1 }, session: null });
    expect(refresh({ spawn }).data.weekly.pct).toBe(54);
  });
  test("a second caller waits for the first and does not call again; a dead holder is replaced", () => {
    const spawn = spawnOf({ stdout: event() });
    fs.writeFileSync(`${file}.cloud-lock`, "1");
    expect(refresh({ spawn, waitMs: 0 })).toMatchObject({ ok: false, reason: "another reading is still running" });
    expect(spawn.calls).toHaveLength(0);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(`${file}.cloud-lock`, old, old);
    expect(refresh({ spawn }).ok).toBe(true);
    expect(fs.existsSync(`${file}.cloud-lock`)).toBe(false);
  });
});

describe("a failed reading is unknown", () => {
  const FAILS = [
    [{ error: Object.assign(new Error("x"), { code: "ENOENT" }) }, "claude CLI not found"],
    [{ error: Object.assign(new Error("x"), { code: "ETIMEDOUT" }), status: null }, "claude CLI gave no answer in 30 s"],
    [{ status: 1, stdout: "Authentication error" }, "the claude CLI sent no rate limit event (exit 1)"],
    [{ stdout: event({ unifiedWindows: { five_hour: { utilization: 0.1, resetsAt: RESET } } }) }, "the claude CLI named no weekly window"],
  ];
  test.each(FAILS)("no earlier reading: no number, not free (%#)", (result, reason) => {
    const r = refresh({ spawn: spawnOf(result) });
    expect(r).toMatchObject({ ok: false, reason });
    expect(U.summary(r)).toEqual({ weekPct: null, reason });
    expect(live().weekly).toBe(null);
    const b = readBudget({ home, env: {} });
    expect(b).toMatchObject({ weeklyPct: null, fivePct: null, cls: "ask-before-parallel" });
    expect(budgetLine(b)).toContain(`usage unknown → ask-before-parallel (reading failed: ${reason})`);
  });
  test("the last real reading stays with its own time, marked; the next caller does not repeat the call at once", () => {
    const timestamp = ago(40);
    put({ timestamp, session: null, weekly: { pct: 54, resetInMinutes: 3000 }, plan: null, source: "cli" });
    const spawn = spawnOf({ status: 1 });
    expect(U.summary(refresh({ spawn })).weekPct).toBe(null);
    expect(live()).toMatchObject({ timestamp, weekly: { pct: 54 }, _cached: true, _ageMinutes: 40 });
    expect(refresh({ spawn }).ok).toBe(false);
    expect(spawn.calls).toHaveLength(1);
    put({ ...live(), _failedAt: ago(2) });
    refresh({ spawn: spawnOf({ stdout: event() }) });
    expect(live()._cached).toBeUndefined();
  });
});

describe("the detached budget refresh", () => {
  test("needs no Edge profile in the cloud, and one on the computer", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-usage-root-"));
    fs.mkdirSync(path.join(root, "scripts"));
    fs.writeFileSync(path.join(root, "scripts", "refresh-usage-headless.js"), "");
    const go = (env) => { fs.rmSync(REFRESH_MARKER, { force: true }); return maybeRefreshUsage(readBudget({ home, env }), { home, env, pluginRoot: root }); };
    expect(go({ CLAUDE_CODE_REMOTE: "true" })).toBe(true);
    expect(go({ CLAUDE_CODE_REMOTE: "true", DEVOPS_COMPLETION_NO_USAGE: "1" })).toBe(false);
    expect(go({})).toBe(false);
    fs.rmSync(REFRESH_MARKER, { force: true });
  });
});

describe.skipIf(process.platform === "win32")("with a fake claude on the PATH", () => {
  const run = (script, args, env) => {
    const bin = path.join(home, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\necho x >> "${home}/calls"\ncat <<'E'\n${event()}\nE\n`, { mode: 0o755 });
    return spawnSync(process.execPath, [path.join(__dirname, script), ...args], { encoding: "utf8", env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, ...env } });
  };
  test("refresh-usage-headless.js hands over in the cloud", () => {
    const r = run("refresh-usage-headless.js", ["--quiet", "--no-login"], { CLAUDE_CODE_REMOTE: "true" });
    expect([r.status, r.stdout]).toEqual([0, ""]);
    expect(live().weekly.pct).toBe(54);
    expect(JSON.parse(run("cloud-usage.js", ["--json"], { CLAUDE_CODE_REMOTE: "true" }).stdout)).toMatchObject({ ok: true, weekPct: 54 });
    expect(fs.readFileSync(path.join(home, "calls"), "utf8")).toBe("x\n");
  });
  test("on the computer no call is made", () => {
    expect(run("cloud-usage.js", [], {}).status).toBe(5);
    expect(run("refresh-usage-headless.js", ["--quiet", "--no-login"], {}).status).toBe(5);
    expect(fs.existsSync(path.join(home, "calls"))).toBe(false);
  });
});

describe("weekly: null", () => {
  test("is no reading: it is measured again, and a summary names no percent", () => {
    put({ timestamp: ago(1), session: { pct: 5, resetInMinutes: 100 }, weekly: null, plan: null });
    const spawn = spawnOf({ stdout: event() });
    expect(refresh({ spawn }).data.weekly.pct).toBe(54);
    expect(spawn.calls).toHaveLength(1);
    expect(U.summary({ ok: true, data: { timestamp: ago(0), session: null, weekly: null } })).toMatchObject({ weekPct: null });
  });
});
