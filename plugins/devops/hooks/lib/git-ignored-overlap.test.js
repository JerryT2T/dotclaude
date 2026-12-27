import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "module";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { ignoredOverlap } = require("./git-ignored-overlap.js");
const { gitRunner } = require("./git-sync-recover.js");

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
};
let top;
const git = (...args) => execFileSync("git", args, { cwd: top, encoding: "utf8", env: ENV, windowsHide: true }).trimEnd();
const put = (file, text) => {
  fs.mkdirSync(path.dirname(path.join(top, file)), { recursive: true });
  fs.writeFileSync(path.join(top, file), text);
};
/** What a case-insensitive disk answers, on any disk. */
const foldedLstat = (abs, opts) => {
  let at = top;
  for (const part of path.relative(top, abs).split(path.sep)) {
    const hit = fs.readdirSync(at).find(n => n.toLowerCase() === part.toLowerCase());
    if (!hit) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    at = path.join(at, hit);
  }
  return fs.lstatSync(at, opts);
};
const check = (o = {}) => ignoredOverlap({
  run: gitRunner({ cwd: top, timeoutMs: 60_000, env: ENV }), top, head: "HEAD", source: "main", dirty: new Set(), ...o,
});

beforeAll(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), "git-ignored-"));
  git("init", "--quiet", "--initial-branch=main");
  git("config", "core.autocrlf", "true"); // the default of Git for Windows
  put("readme.md", "r\n");
  put("page/index.txt", "p\n");
  put(".gitignore", "*.local\n*.log\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
  git("branch", "feature");
  // main: one new file, a case-only rename, a tracked folder that becomes a file.
  git("mv", "readme.md", "tmp.md");
  git("mv", "tmp.md", "README.md");
  git("rm", "--quiet", "-r", "page");
  put("page", "now a file\n");
  put("Config.local", "from main\n");
  git("add", "-A", "-f");
  git("commit", "--quiet", "-m", "main moves");
  git("checkout", "--quiet", "feature");
});
afterAll(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));

describe("ignoredOverlap", { timeout: 60_000 }, () => {
  test("nothing local in the way: a tracked folder turning into a file is git's business", () => {
    expect(check()).toEqual({ blocked: [], identical: [] });
  });

  test("case-insensitive disk: an ignored file in other case blocks, the tracked file being renamed does not", () => {
    put("config.LOCAL", "mine\n");
    const r = check({ lstat: foldedLstat });
    // hash-object needs a real insensitive disk to open the other spelling; either way it is not "identical".
    expect(r).toEqual({ blocked: ["Config.local"], identical: [] });
    fs.unlinkSync(path.join(top, "config.LOCAL"));
  });

  test("an ignored file inside a tracked folder that main replaces by a file", () => {
    put("page/debug.log", "mine\n");
    expect(check()).toEqual({ blocked: ["page/debug.log"], identical: [] });
    fs.unlinkSync(path.join(top, "page/debug.log"));
  });

  test("same bytes are identical; a path the caller calls dirty is left to the caller", () => {
    put("Config.local", "from main\n");
    expect(check()).toEqual({ blocked: [], identical: ["Config.local"] });
    expect(check({ dirty: new Set(["Config.local"]) })).toEqual({ blocked: [], identical: [] });
    fs.unlinkSync(path.join(top, "Config.local"));
  });

  test("CRLF here, LF in the blob: the same content under autocrlf", () => {
    put("Config.local", "from main\r\n");
    expect(check()).toEqual({ blocked: [], identical: ["Config.local"] });
    fs.unlinkSync(path.join(top, "Config.local"));
  });

  test("an unreadable source is an error, never 'nothing in the way'", () => {
    expect(check({ source: "no-such-ref" })).toHaveProperty("error");
  });
});
