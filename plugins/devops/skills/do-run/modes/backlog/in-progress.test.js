import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const require = createRequire(import.meta.url);
const { inProgressReason, filterInProgress } = require("./in-progress.js");
const backlog = readFileSync(join(__dirname, "..", "..", "modes", "backlog.md"), "utf8");

describe("backlog run skips issues already worked elsewhere (E1)", () => {
  it("board status In Progress, an in-progress label or a foreign assignee mark an issue as taken", () => {
    expect(inProgressReason({ projectItems: [{ status: { name: "In Progress" } }] })).toBe("board status In Progress");
    expect(inProgressReason({ projectItems: [{ status: "in progress" }] })).toBe("board status In Progress");
    expect(inProgressReason({ labels: [{ name: "In-Progress" }] })).toBe("label in progress");
    expect(inProgressReason({ assignees: [{ login: "alice" }] }, "bob")).toBe("assigned to alice");
  });

  it("Todo, unlabelled, unassigned and own-assigned issues stay in the queue", () => {
    const issues = [
      { number: 1, projectItems: [{ status: { name: "Todo" } }] },
      { number: 2, labels: [{ name: "bug" }], assignees: [] },
      { number: 3, assignees: [{ login: "Bob" }] },
      { number: 4, projectItems: [{ status: { name: "In Progress" } }], title: "busy" },
    ];
    const { queue, skipped } = filterInProgress(issues, { me: "bob" });
    expect(queue.map((i) => i.number)).toEqual([1, 2, 3]);
    expect(skipped).toEqual([{ number: 4, title: "busy", why: "board status In Progress" }]);
  });

  it("bad input never throws", () => {
    expect(filterInProgress(null)).toEqual({ queue: [], skipped: [] });
    expect(inProgressReason(null)).toBeNull();
  });

  it("backlog.md wires the filter into queue building and the per-issue loop", () => {
    expect(backlog).toContain("backlog/in-progress.js");
    expect(backlog).toMatch(/already in progress elsewhere/);
  });

  it("a failed gh call upstream is an error, never an empty queue", () => {
    const cli = (input) => spawnSync(process.execPath, [require.resolve("./in-progress.js"), "--me", "bob"], { input, encoding: "utf8" });
    for (const input of ["", "HTTP 403: GraphQL is not available", '{"message":"Not Found"}']) {
      const r = cli(input);
      expect(r.status).toBe(1);
      expect(JSON.parse(r.stdout)).not.toHaveProperty("queue");
    }
    expect(JSON.parse(cli("[]").stdout)).toEqual({ queue: [], skipped: [] });
  });

  it("every issue fetch of the run asks for more than gh's 30", () => {
    const trust = readFileSync(join(__dirname, "..", "..", "..", "..", "deep-knowledge", "issue-trust.md"), "utf8");
    const fetches = [backlog, trust].flatMap((t) => t.replace(/\\\n\s*/g, "").match(/gh issue list [^`\n]*--json[^`\n]*/g) || []);
    expect(fetches.length).toBeGreaterThanOrEqual(3);
    for (const c of fetches.filter((x) => x.includes("--state open"))) expect(c).toContain("--limit 1000");
    expect(backlog).toMatch(/milestones\?state=open&per_page=100" --paginate/);
  });
});
