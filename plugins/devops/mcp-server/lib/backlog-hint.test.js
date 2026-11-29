import { describe, test, expect } from "vitest";
import { backlogHint } from "./backlog-hint.js";
import { buttonsFor } from "./card-widget.js";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const report = (o = {}) => ({ repos: [{ path: "C:/r/app", at: "2026-11-29T08:00:00Z", open: 18, avg30: 10.6, due: true, ...o }] });

describe("backlogHint", () => {
  test("point and prompt for a due repo, worktree by prefix", () => {
    expect(backlogHint("C:\\r\\app\\.claude\\worktrees\\x", "de", { report: report(), now: NOW }))
      .toEqual({ point: "Backlog: 18 offene Issues, Ø 30 Tage 11", prompt: "Backlog abarbeiten" });
    expect(backlogHint("C:/r/app", "en", { report: report(), now: NOW }).prompt).toBe("run the backlog");
  });
  test("null when not due, stale, another repo or no report", () => {
    expect(backlogHint("C:/r/app", "de", { report: report({ due: false }), now: NOW })).toBeNull();
    expect(backlogHint("C:/r/app", "de", { report: report({ at: "2026-11-25T08:00:00Z" }), now: NOW })).toBeNull();
    expect(backlogHint("C:/r/b", "de", { report: report(), now: NOW })).toBeNull();
    expect(backlogHint("C:/r/app", "de", { report: null, now: NOW })).toBeNull();
  });
});

describe("buttonsFor backlog", () => {
  test("adds the backlog button after the card's own buttons, never primary", () => {
    const b = buttonsFor("ship-successful-plain", "de", { backlog: "Backlog abarbeiten" });
    const last = b[b.length - 1];
    expect(last).toMatchObject({ label: "Backlog abarbeiten", icon: "list-check", prompt: "Backlog abarbeiten" });
    expect(last.primary).toBeUndefined();
  });
  test("no backlog, no button", () => {
    expect(buttonsFor("ship-successful-plain", "de", {}).some((x) => x.icon === "list-check")).toBe(false);
  });
});
