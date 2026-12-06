import { describe, test, expect } from "vitest";
import { handler, schema } from "./open-pr.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// #1320: "branch + PR, review in the morning" without the ship pipeline: push, open or update the PR, nothing merged.

function seams({ branch = "feat/x", base = "main", existing = null, pushFails = false } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      git: {
        currentBranch: () => branch,
        detectDefaultBranch: () => base,
        gitTry: (args) => (args[0] === "remote" ? "https://github.com/o/r.git" : ""),
        gitArgs: (args) => { calls.push(["git", ...args]); if (pushFails) throw Object.assign(new Error("x"), { stderr: "rejected (non-fast-forward)" }); return ""; },
      },
      github: {
        findExistingPR: () => existing,
        createPR: (p) => { calls.push(["create", p]); return { number: 42, url: "https://github.com/o/r/pull/42" }; },
        markPRReady: (n, p) => { calls.push(["ready", n, p]); return { ok: true }; },
      },
      ghEdit: (args) => { calls.push(["edit", ...args]); },
    },
  };
}

describe("ship_open_pr", () => {
  test("pushes and opens a ready PR with title, body, assignees and reviewers; merges and tags nothing", async () => {
    const s = seams();
    const r = await handler({ cwd: "/r", title: "fix: a", body: "why", assignees: ["me"], reviewers: ["rev"] }, s.deps);
    expect(r).toMatchObject({ ok: true, branch: "feat/x", base: "main", pushed: true, merged: false, tagged: false, pr: { number: 42, existing: false, draft: false } });
    expect(s.calls[0]).toEqual(["git", "push", "-u", "origin", "feat/x"]);
    expect(s.calls[1]).toEqual(["create", { title: "fix: a", body: "why", base: "main", head: "feat/x", draft: false }]);
    expect(s.calls[2]).toEqual(["edit", "pr", "edit", "42", "--add-assignee", "me", "--add-reviewer", "rev"]);
    expect(s.calls.flat().join(" ")).not.toMatch(/merge|tag/);
  });

  test("an existing draft is marked ready and gets the new title and body", async () => {
    const s = seams({ existing: { number: 7, url: "u", isDraft: true } });
    const r = await handler({ cwd: "/r", title: "t", body: "b" }, s.deps);
    expect(r.pr).toMatchObject({ number: 7, existing: true, draft: false });
    expect(s.calls).toContainEqual(["ready", 7, { title: "t", body: "b" }]);
  });

  test("ready: false opens a draft", async () => {
    const s = seams();
    const r = await handler({ cwd: "/r", title: "t", ready: false }, s.deps);
    expect(r.pr.draft).toBe(true);
    expect(s.calls[1][1].draft).toBe(true);
  });

  test("refuses the default branch, main and master; a rejected push opens nothing", async () => {
    for (const branch of ["main", "master", "develop"]) {
      const s = seams({ branch, base: "develop" });
      const r = await handler({ cwd: "/r", title: "t" }, s.deps);
      expect(r.ok).toBe(false);
      expect(s.calls).toEqual([]);
    }
    const s = seams({ pushFails: true });
    const r = await handler({ cwd: "/r", title: "t" }, s.deps);
    expect(r).toMatchObject({ ok: false, pushed: false });
    expect(r.error).toMatch(/push rejected/);
    expect(s.calls.some((c) => c[0] === "create")).toBe(false);
  });

  test("a failing assignee edit is a warning, not a failure", async () => {
    const s = seams();
    s.deps.ghEdit = () => { throw new Error("no such user"); };
    const r = await handler({ cwd: "/r", title: "t", assignees: ["ghost"] }, s.deps);
    expect(r.ok).toBe(true);
    expect(r.warnings[0]).toMatch(/assignees\/reviewers not set/);
  });

  test("schema requires cwd and title", () => {
    expect(schema.safeParse({ title: "t" }).success).toBe(false);
    expect(schema.safeParse({ cwd: "/r" }).success).toBe(false);
  });

  test("the CLI and the server register the tool", () => {
    const src = (f) => fs.readFileSync(fileURLToPath(new URL(f, import.meta.url)), "utf8");
    expect(src("../cli.js")).toContain("ship_open_pr: [openPrSchema, openPrHandler]");
    expect(src("../server.js")).toContain('["ship_open_pr", "./tools/open-pr.js"');
  });
});
