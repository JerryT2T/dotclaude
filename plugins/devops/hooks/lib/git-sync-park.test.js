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
/** `onCall(args)` runs before each git call: another session at work in between. */
let onCall = () => {};
const parkNow = (overlap = ["a.txt"]) => park({
  run: (args, o) => { onCall(args); return gitRunner({ cwd: top, timeoutMs: 60_000, env: ENV })(args, o); },
  top, gitDir: path.join(top, ".git"), noHooks: [], source: "origin/main", overlap,
});

beforeEach(() => {
  onCall = () => {};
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
    const p = parkNow(["[ab].txt", "größe.txt"]);
    expect(p.ok).toBe(true);
    expect(git("-c", "core.quotepath=false", "show", "--name-only", "--format=", "HEAD").split("\n").sort()).toEqual(["[ab].txt", "größe.txt"].sort());
    expect(unpark(p, free)).toEqual({ ok: true, saved: [] });
    expect(git("rev-parse", "HEAD")).toBe(p.before);
    expect(git("-c", "core.quotepath=false", "status", "--porcelain")).toBe("?? .env.local\n?? [ab].txt\n?? größe.txt");
  });

  test.skipIf(process.platform === "win32")("a private file stays private", () => {
    put("key", "mine\n");
    fs.chmodSync(path.join(top, "key"), 0o600);
    const p = parkNow(["key"]);
    fs.unlinkSync(path.join(top, "key"));
    git("checkout", "--", "key"); // what an aborted merge does to it
    expect(unpark(p, free)).toEqual({ ok: true, saved: [] });
    expect(fs.statSync(path.join(top, "key")).mode & 0o777).toBe(0o600);
  });
});

describe("another session saves a parked file while the sync works", { timeout: 60_000 }, () => {
  const disk = () => fs.readFileSync(path.join(top, "a.txt"), "utf8");
  /** Save `text` right before the n-th git call from now on. */
  const saveBefore = (n, text) => {
    let i = 0;
    onCall = () => { if (++i === n) put("a.txt", text); };
    return () => { onCall = () => {}; return i; };
  };
  /** What an aborted merge does: the parked content is checked out again. */
  const checkout = () => { fs.unlinkSync(path.join(top, "a.txt")); git("checkout", "HEAD", "--", "a.txt"); };

  test("at any point of park(): the save is never replaced by an older version", () => {
    put("a.txt", "mine\n");
    const count = saveBefore(0, "");
    const first = parkNow();
    const calls = count();
    expect(unpark(first, free).ok).toBe(true);
    expect(calls).toBeGreaterThan(5);
    for (let n = 1; n <= calls; n++) {
      put("a.txt", "mine\n");
      const stop = saveBefore(n, "saved since\n");
      const p = parkNow();
      stop();
      if (!p.ok) { expect(disk()).toBe("saved since\n"); continue; }
      // Saved before staging: the commit has it. Saved after: only the disk has it, git refuses to merge over it.
      if (git("show", "HEAD:a.txt") === "saved since") checkout();
      const back = unpark(p, free);
      expect([n, disk()]).toEqual([n, "saved since\n"]);
      if (!back.ok) git("reset", "--quiet", "--mixed", p.before);
    }
  });

  test("at any point of unpark(): the save stays, and a finished unpark names it", () => {
    // Line endings the checkout does not give back: the case that writes bytes at all.
    git("config", "core.autocrlf", "input");
    const start = () => { put("a.txt", "mine\r\nmixed\n"); const p = parkNow(); checkout(); expect(disk()).toBe("mine\nmixed\n"); return p; };
    const p0 = start();
    const count = saveBefore(0, "");
    expect(unpark(p0, free)).toEqual({ ok: true, saved: [] });
    const calls = count();
    expect(disk()).toBe("mine\r\nmixed\n");
    let named = 0;
    for (let n = 1; n <= calls; n++) {
      const p = start();
      const stop = saveBefore(n, "saved since\n");
      const back = unpark(p, free);
      stop();
      expect([n, disk()]).toEqual([n, "saved since\n"]);
      if (back.ok) { expect(back.saved).toEqual(["a.txt"]); named++; }
      else { expect(git("rev-parse", "HEAD")).toBe(p.commit); git("reset", "--quiet", "--mixed", p.before); }
    }
    expect(named).toBeGreaterThan(0);
  });
});
