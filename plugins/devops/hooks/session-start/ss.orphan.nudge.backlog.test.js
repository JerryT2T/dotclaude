import { describe, test, expect } from "vitest";
import { backlogLine } from "./ss.orphan.nudge.js";

const NOW = Date.parse("2026-11-29T12:00:00Z");
const entry = (o = {}) => ({ path: "C:/r/app", at: "2026-11-29T08:00:00Z", open: 18, avg30: 10.6, due: true, ...o });
const report = (...repos) => ({ repos });

describe("ss.orphan.nudge backlog line", () => {
  test("German line for a due repo, worktree matched by prefix", () => {
    expect(backlogLine({ cwd: "C:\\r\\app\\.claude\\worktrees\\x", report: report(entry()), now: NOW }))
      .toBe("📋 Backlog: 18 offene Issues, Ø 30 Tage 11 → „Backlog abarbeiten“");
  });
  test("English line", () => {
    expect(backlogLine({ cwd: "C:/r/app", lang: "en", report: report(entry()), now: NOW }))
      .toBe('📋 Backlog: 18 open issues, 30-day mean 11 → "run the backlog"');
  });
  test("silent when not due, stale, unknown repo or no report", () => {
    expect(backlogLine({ cwd: "C:/r/app", report: report(entry({ due: false })), now: NOW })).toBeNull();
    expect(backlogLine({ cwd: "C:/r/app", report: report(entry({ at: "2026-11-25T08:00:00Z" })), now: NOW })).toBeNull();
    expect(backlogLine({ cwd: "C:/r/other", report: report(entry()), now: NOW })).toBeNull();
    expect(backlogLine({ cwd: "C:/r/app", report: null, now: NOW })).toBeNull();
  });
});
