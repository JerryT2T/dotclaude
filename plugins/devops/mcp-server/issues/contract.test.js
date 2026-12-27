import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { registerIssueTools } from "./server.js";
import { matchIssuesShape, resolveCwd } from "./matching.js";

describe("match_issues contract", () => {
  const schema = z.object(matchIssuesShape);

  test("rejects negative / out-of-range bounds", () => {
    expect(schema.safeParse({ query: "x", max_results: -1 }).success).toBe(false);
    expect(schema.safeParse({ query: "x", max_results: 0 }).success).toBe(false);
    expect(schema.safeParse({ query: "x", threshold: 2 }).success).toBe(false);
    expect(schema.safeParse({ query: "x", threshold: -0.1 }).success).toBe(false);
    expect(schema.parse({ query: "x" })).toMatchObject({ max_results: 3, threshold: 0.25 });
  });

  test("resolveCwd: explicit arg beats CLAUDE_PROJECT_DIR, none is undefined", () => {
    expect(resolveCwd("/a", { CLAUDE_PROJECT_DIR: "/b" })).toBe("/a");
    expect(resolveCwd(undefined, { CLAUDE_PROJECT_DIR: "/b" })).toBe("/b");
    expect(resolveCwd(" ", {})).toBeUndefined();
  });
});

describe("match_issues without an answer from GitHub", () => {
  test("says so instead of a plain empty list", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mi-nogh-"));
    const saved = process.env.PATH;
    let call;
    registerIssueTools({ registerTool: (_name, _spec, fn) => { call = fn; } }, z);
    process.env.PATH = dir; // no gh here
    try {
      const r = await call({ query: "crash on startup", max_results: 3, threshold: 0.25, cwd: dir });
      const out = JSON.parse(r.content[0].text);
      expect(out).toMatchObject({ matches: [], cached_issues: 0, cache_age_s: null });
      expect(out.fetch_error).toBeTruthy();
    } finally {
      process.env.PATH = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
