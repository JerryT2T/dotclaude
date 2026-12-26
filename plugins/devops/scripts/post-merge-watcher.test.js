import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";

// The ship extension dir was renamed ship → do-ship (skill restructure PR 2).
// /do-ship passes `--verify-config <cwd>/.claude/skills/do-ship/reference.md`;
// a consumer that still has only the old `ship/` dir must keep its verify.
const require = createRequire(import.meta.url);
const { resolveVerifyConfigPath, watchCi } = require("./post-merge-watcher.js");

describe("resolveVerifyConfigPath (extension fallback)", () => {
  test("the new do-ship path wins when it exists", () => {
    const p = "/repo/.claude/skills/do-ship/reference.md";
    expect(resolveVerifyConfigPath(p, () => true)).toBe(p);
  });

  test("falls back to the pre-PR-2 ship dir (posix)", () => {
    const p = "/repo/.claude/skills/do-ship/reference.md";
    const exists = (x) => x === "/repo/.claude/skills/ship/reference.md";
    expect(resolveVerifyConfigPath(p, exists)).toBe("/repo/.claude/skills/ship/reference.md");
  });

  test("falls back to the pre-PR-2 ship dir (windows separators)", () => {
    const p = "C:\\repo\\.claude\\skills\\do-ship\\reference.md";
    const exists = (x) => x === "C:\\repo\\.claude\\skills\\ship\\reference.md";
    expect(resolveVerifyConfigPath(p, exists)).toBe("C:\\repo\\.claude\\skills\\ship\\reference.md");
  });

  test("neither exists → the given path is kept (parse returns null later)", () => {
    const p = "/repo/.claude/skills/do-ship/reference.md";
    expect(resolveVerifyConfigPath(p, () => false)).toBe(p);
  });

  test("no path → null", () => {
    expect(resolveVerifyConfigPath(null)).toBeNull();
  });
});

// Two workflows on one merge commit: the verdict covers all of them, not the
// first `gh run list` happens to name.
describe("watchCi — every run on the merge commit counts", () => {
  const SHA = "a".repeat(40);
  const run = (id, name, conclusion = "success") => ({ databaseId: id, headSha: SHA, workflowName: name, url: `u/${id}`, conclusion });

  /** Fake gh: `lists` is what successive `run list` calls return (last one repeats). */
  function harness(lists, { timeouts = [], maxWaitSec = 1800 } = {}) {
    let clock = 0;
    let listed = 0;
    const watched = [];
    const all = () => lists.flat();
    const io = {
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      list: () => lists[Math.min(listed++, lists.length - 1)],
      watch: ({ runId }) => {
        watched.push(runId);
        if (timeouts.includes(runId)) return { ok: false, isTimeout: true };
        return { ok: all().find((r) => r.databaseId === runId).conclusion === "success" };
      },
      view: ({ runId }) => {
        const r = all().find((x) => x.databaseId === runId);
        return timeouts.includes(runId) ? { status: "in_progress", conclusion: "" } : { status: "completed", conclusion: r.conclusion };
      },
    };
    return { watched, done: watchCi({ cwd: ".", base: "main", mergeSha: SHA, maxWaitSec }, io) };
  }

  test("a second workflow that fails makes the result failed and is the one named", async () => {
    const h = harness([[run(1, "CI"), run(2, "Deploy", "failure")]]);
    const ci = await h.done;
    expect(h.watched).toEqual([1, 2]);
    expect(ci).toMatchObject({ status: "failed", runId: 2, workflowName: "Deploy", conclusion: "failure", runUrl: "u/2" });
    expect(ci.runs.map((r) => r.status)).toEqual(["success", "failed"]);
  });

  test("a workflow that starts late is watched too", async () => {
    const a = run(1, "CI");
    const h = harness([[a], [a, run(2, "Deploy", "failure")]]);
    expect((await h.done).status).toBe("failed");
    expect(h.watched).toEqual([1, 2]);
  });

  test("skipped and neutral are not failures, though gh run watch exits non-zero", async () => {
    const ci = await harness([[run(1, "CI"), run(2, "Docs", "skipped"), run(3, "Lint", "neutral")]]).done;
    expect(ci).toMatchObject({ status: "success", workflowName: "CI, Docs, Lint", conclusion: "success" });
  });

  test("cancelled is not success", async () => {
    expect((await harness([[run(1, "CI"), run(2, "Deploy", "cancelled")]]).done).status).toBe("failed");
  });

  test("a run that outlives the budget is a timeout; a failure still outranks it", async () => {
    expect((await harness([[run(1, "CI"), run(2, "Slow")]], { timeouts: [2] }).done)).toMatchObject({ status: "timeout", runId: 2 });
    expect((await harness([[run(1, "Slow"), run(2, "CI", "failure")]], { timeouts: [1] }).done)).toMatchObject({ status: "failed", runId: 2 });
  });

  test("runs of other commits are ignored; no run at all is null", async () => {
    const other = { ...run(9, "CI", "failure"), headSha: "b".repeat(40) };
    expect(await harness([[other]]).done).toBeNull();
    expect((await harness([[other, run(1, "CI")]]).done).status).toBe("success");
  });
});
