import { test, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncLocalBranch } from "./git.js";

// Real git (git.test.js mocks it): the base's checkout holds an ignored file
// that the merged PR brings along.
let root;
let clone;
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (file, text) => { fs.mkdirSync(path.dirname(path.join(clone, file)), { recursive: true }); fs.writeFileSync(path.join(clone, file), text); };
const read = (file) => fs.readFileSync(path.join(clone, file), "utf8").replace(/\r\n/g, "\n"); // autocrlf

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sync-ignored-"));
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "clone");
  clone = path.join(root, "clone");
  put("a.txt", "a\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-qm", "base");
  put(".env.local", "from main\n");
  put("build/out.txt", "from main\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-qm", "main moves");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "reset", "-q", "--hard", "HEAD~1");
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), "\n.env.local\nbuild/\n");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

test.each([".env.local", "build/out.txt"])("%s is ignored here: not overwritten, the warning names it", (file) => {
  put(file, "SECRET\n");
  const before = git(clone, "rev-parse", "main");
  const r = syncLocalBranch("main", { cwd: clone });
  expect(r).toMatchObject({ updated: false, method: "merge-ff" });
  expect(r.warning).toContain(file);
  expect(git(clone, "rev-parse", "main")).toBe(before);
  expect(read(file)).toBe("SECRET\n");
});

test("nothing in the way: fast-forwarded", () => {
  expect(syncLocalBranch("main", { cwd: clone })).toMatchObject({ updated: true, method: "merge-ff" });
  expect(read(".env.local")).toBe("from main\n");
});
