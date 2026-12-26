import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// The server process runs in the plugin's folder: a `gh` started without a
// project directory lists the issues of THAT repository.
const calls = vi.hoisted(() => []);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal()),
  execFile: (_bin, args, opts, cb) => {
    calls.push({ args, cwd: opts.cwd });
    cb(null, args.includes("issue") ? '[{"number":7,"title":"dark mode toggle","labels":[]}]' : "");
  },
}));

let handler, dir, saved;
beforeEach(async () => {
  calls.length = 0;
  saved = process.env.CLAUDE_PROJECT_DIR;
  delete process.env.CLAUDE_PROJECT_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "issues-cwd-"));
  const { z } = await import("zod");
  const { registerIssueTools } = await import("./server.js");
  registerIssueTools({ registerTool: (_n, _c, h) => { handler = h; } }, z);
});
afterEach(() => {
  if (saved !== undefined) process.env.CLAUDE_PROJECT_DIR = saved;
  fs.rmSync(dir, { recursive: true, force: true });
});

const ask = (cwd) => handler({ query: "dark mode toggle", max_results: 3, threshold: 0.25, cwd });

test("without cwd and CLAUDE_PROJECT_DIR no gh runs in the server's own folder", async () => {
  const r = await ask(undefined);
  expect(calls).toEqual([]);
  expect(r.isError).toBe(true);
  expect(r.content[0].text).toMatch(/pass `cwd`/);
});

test("a known project is matched in its own folder", async () => {
  const r = await ask(dir);
  expect(calls[0].cwd).toBe(dir);
  expect(JSON.parse(r.content[0].text).matches[0].number).toBe(7);
});
