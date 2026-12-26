import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "module";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const require = createRequire(import.meta.url);
const { park, unpark } = require("./git-sync-park.js");
const { gitRunner } = require("./git-sync-recover.js");

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
};
const free = { isBusy: () => false };
let top;
const git = (...args) => execFileSync("git", args, { cwd: top, encoding: "utf8", env: ENV, windowsHide: true }).trimEnd();
const put = (file, text) => fs.writeFileSync(path.join(top, file), text);
const parkNow = (overlap = ["a.txt"], untracked = []) => park({
  run: gitRunner({ cwd: top, timeoutMs: 60_000, env: ENV }),
  top, gitDir: path.join(top, ".git"), noHooks: [], source: "origin/main", overlap, untracked,
});

beforeEach(() => {
  top = fs.mkdtempSync(path.join(os.tmpdir(), "git-sync-park-"));
  git("init", "--quiet", "--initial-branch=feature");
  git("config", "core.autocrlf", "false");
  put("a.txt", "a\n");
  put("b.txt", "b\n");
  git("add", "-A");
  git("commit", "--quiet", "-m", "base");
});
afterEach(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 3 }));

describe("unpark gives up without touching anything when the state is not its own", { timeout: 60_000 }, () => {
  const refused = (p, reason) => {
    const index = fs.readFileSync(path.join(top, ".git", "index"));
    const head = git("rev-parse", "HEAD");
    const r = unpark(p, free);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain(reason);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(fs.readFileSync(path.join(top, ".git", "index")).equals(index)).toBe(true);
    expect(git("show", `${p.commit}:a.txt`)).toBe("mine");
  };

  test("somebody holds index.lock — and keeps it", () => {
    put("a.txt", "mine\n");
    const p = parkNow();
    put(".git/index.lock", "theirs");
    refused(p, "index is locked");
    expect(fs.readFileSync(path.join(top, ".git", "index.lock"), "utf8")).toBe("theirs");
  });

  test("something was staged since", () => {
    put("a.txt", "mine\n");
    const p = parkNow();
    put("b.txt", "staged since\n");
    git("add", "b.txt");
    git("show", ":b.txt");
    put("b.txt", "b\n"); // the worktree matches the commit again, the index does not
    refused(p, "index changed meanwhile");
    expect(fs.existsSync(path.join(top, ".git", "index.lock"))).toBe(false);
  });

  test("a commit was made since", () => {
    put("a.txt", "mine\n");
    const p = parkNow();
    git("commit", "--quiet", "--allow-empty", "-m", "since");
    refused(p, "HEAD moved meanwhile");
  });

  test("another operation is in progress", () => {
    put("a.txt", "mine\n");
    const p = parkNow();
    expect(unpark(p, { isBusy: () => true })).toEqual({ ok: false, reason: "another git operation is in progress" });
    expect(git("rev-parse", "HEAD")).toBe(p.commit);
  });
});

describe("round trip", { timeout: 60_000 }, () => {
  test("names with glob characters and umlauts, nothing else is swept in", () => {
    put("[ab].txt", "mine\n");
    put("größe.txt", "mine\n");
    put(".env.local", "TOKEN=x\n");
    const p = parkNow(["[ab].txt", "größe.txt"], ["[ab].txt", "größe.txt"]);
    expect(p.ok).toBe(true);
    expect(git("-c", "core.quotepath=false", "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["[ab].txt", "größe.txt"].sort());
    expect(unpark(p, free)).toEqual({ ok: true });
    expect(git("rev-parse", "HEAD")).toBe(p.before);
    expect(git("-c", "core.quotepath=false", "status", "--porcelain")).toBe("?? .env.local\n?? [ab].txt\n?? größe.txt");
  });

  test.skipIf(process.platform === "win32")("a private file stays private", () => {
    put("key", "mine\n");
    fs.chmodSync(path.join(top, "key"), 0o600);
    const p = parkNow(["key"], ["key"]);
    fs.unlinkSync(path.join(top, "key"));
    git("checkout", "--", "key"); // what an aborted merge does to it
    expect(unpark(p, free)).toEqual({ ok: true });
    expect(fs.statSync(path.join(top, "key")).mode & 0o777).toBe(0o600);
  });
});
