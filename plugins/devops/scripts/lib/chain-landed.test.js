import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { supersededByHead, treesOf } = require("./chain-landed.js");

let cwd;
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (file, text) => { fs.writeFileSync(path.join(cwd, file), text); git("add", "-A"); git("commit", "-q", "-m", text); return git("rev-parse", "HEAD"); };
const MISSING = "0123456789".repeat(4);
let base, sub, head, other;

beforeAll(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "chain-landed-"));
  git("init", "-q", "-b", "trunk");
  base = commit("a.txt", "base");
  git("checkout", "-q", "-b", "feature");
  sub = commit("b.txt", "sub");
  head = commit("b.txt", "final");
  git("checkout", "-q", "-b", "side", base);
  other = commit("c.txt", "other");
  git("checkout", "-q", "trunk");
  git("merge", "-q", "--squash", "feature");
  git("commit", "-q", "-m", "squash");
}, 60_000);
afterAll(() => fs.rmSync(cwd, { recursive: true, force: true }));

describe("chain-landed: trees of the merged PR heads", () => {
  test("one call answers for all heads, a commit this clone lacks is null", () => {
    const trees = treesOf([head, MISSING, other, base], cwd);
    expect(trees.get(head)).toBe(git("rev-parse", "trunk^{tree}"));
    expect(trees.get(MISSING)).toBeNull();
    expect(trees.get(other)).toBe(git("rev-parse", `${other}^{tree}`));
    expect(trees.get(base)).toBe(git("rev-parse", `${base}^{tree}`));
    expect(treesOf([], cwd).size).toBe(0);
  }, 30_000);

  test("supersededByHead: landed through the head whose tree is the base's, else not", () => {
    const ctx = (heads) => ({ cwd, baseRef: "trunk", heads });
    expect(supersededByHead(sub, ctx([MISSING, other, head]))).toBe(true);
    expect(supersededByHead(other, ctx([MISSING, head]))).toBe(false);
    expect(supersededByHead(sub, ctx([other]))).toBe(false);
    expect(supersededByHead(sub, ctx([]))).toBe(false);
  }, 30_000);
});
