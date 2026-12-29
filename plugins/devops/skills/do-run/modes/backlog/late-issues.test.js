import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { lateIssues, MAX_LATE_ROUNDS } = require("./late-issues.js");
const backlog = readFileSync(join(__dirname, "..", "backlog.md"), "utf8").replace(/\r\n/g, "\n");

const SINCE = "2026-12-29T10:00:00Z";
const issue = (number, createdAt = "2026-12-29T10:30:00Z", extra = {}) => ({ number, title: `t${number}`, createdAt, author: { login: "Owner" }, labels: [], assignees: [], ...extra });
const look = (issues, extra = {}) => lateIssues(issues, { since: SINCE, trusted: ["owner"], queued: [1], me: "owner", round: 1, ...extra });

describe("issues that arrive during a backlog run (#1442)", () => {
  it("a trusted issue created since the queue was built is late, oldest first; older and queued ones are not", () => {
    const res = look([issue(9), issue(7), issue(1), issue(2, "2026-12-29T09:59:00Z")]);
    expect(res.late.map((i) => i.number)).toEqual([7, 9]);
    expect(res.skipped).toEqual([]);
  });

  it("the gates of the start hold: untrusted author, no author, in progress elsewhere", () => {
    const res = look([issue(5, undefined, { author: { login: "stranger" } }), issue(6, undefined, { author: null }), issue(7, undefined, { labels: [{ name: "in progress" }] })]);
    expect(res.late).toEqual([]);
    expect(res.skipped.map((s) => [s.number, s.why])).toEqual([[5, "untrusted author stranger"], [6, "untrusted author unknown"], [7, "label in progress"]]);
  });

  it("the run ends: past the last round nothing is taken in, it is only named", () => {
    expect(look([issue(7)], { round: MAX_LATE_ROUNDS })).toMatchObject({ late: [{ number: 7 }], lastRound: true });
    expect(look([issue(7)], { round: MAX_LATE_ROUNDS + 1 })).toMatchObject({ late: [], skipped: [{ number: 7, why: "arrived after the last look" }] });
  });

  it("CLI: a missing list, start, author list or round is an error, never an empty result", () => {
    const run = (args, input) => spawnSync(process.execPath, [join(__dirname, "late-issues.js"), ...args], { input, encoding: "utf8", windowsHide: true });
    const good = ["--since", SINCE, "--trusted", "owner", "--round", "1", "--queued", "#1,2"];
    const ok = run(good, JSON.stringify([issue(1), issue(8)]));
    expect(ok.status).toBe(0);
    expect(JSON.parse(ok.stdout).late.map((i) => i.number)).toEqual([8]);
    for (const [args, input] of [[good, ""], [good.slice(2), "[]"], [["--since", SINCE, "--round", "1"], "[]"], [good.slice(0, 4), "[]"]]) {
      const bad = run(args, input);
      expect(bad.status).toBe(1);
      expect(JSON.parse(bad.stdout).error).toBeTruthy();
    }
  });

  it("backlog.md looks before the last ship, in both lanes, and names the bound", () => {
    expect(backlog).toContain("### Late issues");
    expect(backlog).toContain("late-issues.js");
    expect(backlog.indexOf("### Late issues")).toBeLessThan(backlog.indexOf("## Step 5"));
    expect(backlog).toContain(`at most ${MAX_LATE_ROUNDS === 2 ? "two" : MAX_LATE_ROUNDS} looks`);
    expect(backlog).toMatch(/issues fetched <ISO time>/);
  });
});
