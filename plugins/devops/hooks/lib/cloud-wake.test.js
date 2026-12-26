import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const W = require("./cloud-wake.js");
const now = new Date(2026, 11, 26, 14, 26, 30);

describe("cloud-wake", () => {
  test("reads one-shot cron expressions", () => {
    expect(W.minutesUntil("29 14 26 12 *", now)).toBe(3);
    expect(W.minutesUntil("*/5 * * * *", now)).toBe(4);
    expect(W.minutesUntil("0-10 15 * * *", now)).toBe(34);
    expect(W.minutesUntil("26 19 26 12 *", now)).toBe(Infinity);
    expect(W.minutesUntil("nonsense", now)).toBe(Infinity);
  });

  test("the 3-minute start gate stays allowed", () => {
    expect(W.judge({ tool: "CronCreate", input: { recurring: false, cron: "29 14 26 12 *", prompt: "AUTONOMOUS_AUTOSTART: x" }, now })).toBeNull();
    expect(W.judge({ tool: "ScheduleWakeup", input: { delaySeconds: 300 }, now })).toBeNull();
    expect(W.judge({ tool: "ScheduleWakeup", input: { stop: true }, now })).toBeNull();
  });

  test("a promised continuation is refused, the person's own timer gets a note", () => {
    const far = { recurring: false, cron: "26 19 26 12 *" };
    expect(W.judge({ tool: "CronCreate", input: { ...far, prompt: "AUTONOMOUS_RESUME: x" }, now, wakeId: "abc1234567" }).block).toContain("wakeId=abc1234567");
    expect(W.judge({ tool: "CronCreate", input: { ...far, prompt: "BURN_TICK: x" }, now }).block).toBeTruthy();
    expect(W.judge({ tool: "CronCreate", input: { cron: "*/5 * * * *", prompt: "check the deploy" }, now }).context).toContain("send_later");
  });

  test("a refused send_later changes the way that is named", () => {
    const sid = `cw-${Math.random().toString(36).slice(2)}`;
    W.markSendLaterRefused(sid);
    const r = W.judge({ tool: "CronCreate", input: { recurring: false, cron: "26 19 26 12 *", prompt: "AUTONOMOUS_RESUME: x" }, sessionId: sid, now });
    expect(r.block).toContain("already refused");
    expect(r.block).not.toContain("ToolSearch");
  });

  test("a wake counts once; the person's words never carry one", () => {
    const sid = `cw-${Math.random().toString(36).slice(2)}`;
    expect(W.claimWake(sid, "abc1234567")).toBe(true);
    expect(W.claimWake(sid, "abc1234567")).toBe(false);
    expect(W.claimWake(`${sid}b`, "abc1234567")).toBe(true);
    expect(W.wakeIdOf("AUTONOMOUS_RESUME: x wakeId=abc1234567", "machine")).toBe("abc1234567");
    expect(W.wakeIdOf("what is wakeId=abc1234567?", "person")).toBe("");
  });
});
