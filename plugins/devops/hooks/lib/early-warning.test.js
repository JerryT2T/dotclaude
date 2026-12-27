import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";

// Real git repos on a loaded Windows machine: the default 5 s budget is too tight.
vi.setConfig({ testTimeout: 90000, hookTimeout: 90000 });
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const ew = require("./early-warning.js");

let root;
let origin;
let mine;
let theirs;
const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const cfg = (cwd) => {
  for (const [k, v] of [["core.autocrlf", "false"], ["user.email", "t@example.com"], ["user.name", "T"], ["commit.gpgsign", "false"]]) g(cwd, "config", k, v);
};
const lines = (n, edits = {}) => Array.from({ length: n }, (_, i) => edits[i + 1] || `line ${i + 1}`).join("\n") + "\n";
const commit = (cwd, file, text, msg) => {
  fs.writeFileSync(path.join(cwd, file), text);
  g(cwd, "add", "-A");
  g(cwd, "commit", "-q", "-m", msg);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "early-warn-"));
  origin = path.join(root, "origin.git");
  g(root, "init", "-q", "--bare", "-b", "main", origin);
  mine = path.join(root, "mine");
  theirs = path.join(root, "theirs");
  g(root, "clone", "-q", "-c", "core.autocrlf=false", origin, mine);
  cfg(mine);
  commit(mine, "ui.css", lines(40), "base");
  commit(mine, "other.txt", "x\n", "other");
  g(mine, "push", "-q", "origin", "main");
  g(root, "clone", "-q", "-c", "core.autocrlf=false", origin, theirs);
  cfg(theirs);
  g(theirs, "checkout", "-q", "-b", "alex/button");
  g(mine, "checkout", "-q", "-b", "me/button");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const ghPrs = (prs) => {
  const real = (cmd, args, timeout) => {
    if (cmd === "gh") return { ok: true, out: JSON.stringify(prs) };
    try { return { ok: true, out: execFileSync(cmd, args, { cwd: mine, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) }; } catch (e) { return { ok: false, out: e.stdout || "", status: e.status }; }
  };
  return real;
};

describe("parseRanges / regionsOverlap", () => {
  test("old-side ranges per file; an insertion is a one-line range", () => {
    const d = "+++ b/a.css\n@@ -10,3 +10,4 @@\n@@ -30,0 +31,2 @@\n+++ /dev/null\n@@ -1 +0,0 @@\n";
    expect(ew.parseRanges(d)).toEqual({ "a.css": [[10, 12], [30, 31]] });
  });

  test("toNewSide shifts past earlier hunks and widens a line the diff rewrote", () => {
    const hunks = [{ a: 0, al: 0, b: 1, bl: 5 }, { a: 20, al: 1, b: 25, bl: 3 }];
    expect(ew.toNewSide([10, 10], hunks)).toEqual([15, 15]);
    expect(ew.toNewSide([20, 20], hunks)).toEqual([25, 27]);
    expect(ew.toNewSide([30, 31], hunks)).toEqual([37, 38]);
  });

  test("intersections only", () => {
    expect(ew.regionsOverlap([[1, 5]], [[6, 9]])).toEqual([]);
    expect(ew.regionsOverlap([[1, 5]], [[5, 9]])).toEqual([[5, 5]]);
  });
});

describe("scan", () => {
  test("warns once per open PR whose hunks touch the same region, naming PR, author, file and lines", () => {
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "my button");
    commit(theirs, "ui.css", lines(40, { 11: "theirs 11", 10: "theirs 10" }), "their button");
    g(theirs, "push", "-q", "origin", "alex/button");

    const out = ew.scan(mine, { run: ghPrs([{ headRefName: "alex/button", number: 7, author: { login: "alex" } }]) });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("PR #7 (alex)");
    expect(out[0]).toContain("ui.css:10");
    expect(out[0]).toContain("would conflict");
  });

  test("no warning when the other branch touches a different region or file", () => {
    commit(mine, "ui.css", lines(40, { 5: "mine 5" }), "mine");
    commit(theirs, "ui.css", lines(40, { 35: "theirs 35" }), "theirs");
    commit(theirs, "new.txt", "n\n", "new");
    g(theirs, "push", "-q", "origin", "alex/button");
    expect(ew.scan(mine, { run: ghPrs([{ headRefName: "alex/button", number: 7, author: { login: "alex" } }]) })).toEqual([]);
  });

  test("without gh it falls back to the remote heads", () => {
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "mine");
    commit(theirs, "ui.css", lines(40, { 10: "theirs 10" }), "theirs");
    g(theirs, "push", "-q", "origin", "alex/button");
    const noGh = (cmd, args, t) => (cmd === "gh" ? { ok: false, out: "" } : ghPrs([])(cmd, args, t));
    const out = ew.scan(mine, { run: noGh });
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("branch alex/button");
  });

  test("silent without a remote, on main, and never pushes", () => {
    const lone = path.join(root, "lone");
    fs.mkdirSync(lone);
    g(lone, "init", "-q", "-b", "feat");
    expect(ew.scan(lone, {})).toEqual([]);
    g(mine, "checkout", "-q", "main");
    expect(ew.scan(mine, { run: ghPrs([]) })).toEqual([]);
    expect(g(origin, "branch", "--list")).not.toContain("me/button");
  });
});

describe("maybeStart / takeWarning", () => {
  let tmpdir;
  beforeEach(() => { tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), "early-warn-tmp-")); });
  afterEach(() => fs.rmSync(tmpdir, { recursive: true, force: true }));

  test("spawns once per 30-minute floor", () => {
    let spawned = 0;
    const spawn = () => { spawned++; return { unref() {} }; };
    expect(ew.maybeStart("C:/repo", { tmpdir, spawn })).toBe(true);
    expect(ew.maybeStart("C:/repo", { tmpdir, spawn })).toBe(false);
    expect(ew.maybeStart("C:/repo", { tmpdir, spawn, now: Date.now() + 31 * 60 * 1000 })).toBe(true);
    expect(spawned).toBe(2);
  });

  test("takeWarning consumes the result file", () => {
    fs.writeFileSync(ew.resultFile("C:/repo", tmpdir), "[early-warning] x\n");
    expect(ew.takeWarning("C:/repo", { tmpdir })).toBe("[early-warning] x");
    expect(ew.takeWarning("C:/repo", { tmpdir })).toBeNull();
  });

  test("a spawn failure is swallowed", () => {
    expect(ew.maybeStart("C:/repo", { tmpdir, spawn: () => { throw new Error("x"); } })).toBe(false);
  });
});

// Observed live: the branch was warned about files it never touched, because
// "own" was everything since the other branch forked, main's progress included.
describe("scan — only this branch's own, not yet landed changes count", () => {
  const scan = () => ew.scan(mine, { run: ghPrs([{ headRefName: "alex/button", number: 7, author: { login: "alex" } }]) });
  const theirPush = (file, text) => {
    commit(theirs, file, text, "their change");
    g(theirs, "push", "-q", "origin", "alex/button");
  };
  /** Commit straight onto origin/main, from their clone. */
  const onMain = (change) => {
    g(theirs, "checkout", "-q", "main");
    g(theirs, "pull", "-q", "origin", "main");
    change();
    g(theirs, "push", "-q", "origin", "main");
    g(theirs, "checkout", "-q", "alex/button");
    g(mine, "fetch", "-q", "origin");
  };
  const squash = () => onMain(() => {
    g(theirs, "merge", "-q", "--squash", "alex/button");
    g(theirs, "commit", "-q", "-m", "squash (#7)");
  });
  const mergeMain = () => g(mine, "merge", "-q", "--no-edit", "origin/main");

  test("the other branch was squash-merged and main merged into this one: silent", () => {
    theirPush("ui.css", lines(40, { 10: "theirs 10" }));
    squash();
    mergeMain();
    commit(mine, "other.txt", "mine\n", "mine");
    expect(scan()).toEqual([]);
  });

  test("a landed branch stays silent when this one, or main, edits those lines afterwards", () => {
    theirPush("ui.css", lines(40, { 10: "theirs 10" }));
    squash();
    mergeMain();
    commit(mine, "ui.css", lines(40, { 10: "mine on top" }), "mine");
    expect(scan()).toEqual([]);
    onMain(() => commit(theirs, "ui.css", lines(40, { 10: "main again" }), "main edits"));
    expect(scan()).toEqual([]);
  });

  test("a region only main changed is not this branch's", () => {
    theirPush("ui.css", lines(40, { 30: "theirs 30" }));
    onMain(() => commit(theirs, "ui.css", lines(40, { 30: "main 30" }), "main edits"));
    mergeMain();
    commit(mine, "ui.css", lines(40, { 5: "mine 5", 30: "main 30" }), "mine");
    expect(scan()).toEqual([]);
  });

  test("this branch's landed part no longer counts", () => {
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "mine, shipped");
    g(mine, "push", "-q", "origin", "me/button");
    onMain(() => {
      g(theirs, "fetch", "-q", "origin");
      g(theirs, "merge", "-q", "--squash", "origin/me/button");
      g(theirs, "commit", "-q", "-m", "squash mine");
    });
    commit(mine, "other.txt", "more\n", "still working");
    g(theirs, "checkout", "-q", "-B", "alex/button", "main");
    theirPush("ui.css", lines(40, { 10: "theirs on top" }));
    expect(scan()).toEqual([]);
  });

  test("a real overlap is still found, in current main's line numbers, after main moved the lines", () => {
    theirPush("ui.css", lines(40, { 10: "theirs 10" }));
    const shifted = (edits) => "a\nb\nc\nd\ne\n" + lines(40, edits);
    onMain(() => commit(theirs, "ui.css", shifted(), "main inserts on top"));
    mergeMain();
    commit(mine, "ui.css", shifted({ 10: "mine 10" }), "mine");
    const out = scan();
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("ui.css:15-15");
  });

  test("a branch stacked on this one is not a clash", () => {
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "mine");
    g(mine, "push", "-q", "origin", "me/button");
    g(theirs, "fetch", "-q", "origin");
    g(theirs, "checkout", "-q", "-B", "alex/button", "origin/me/button");
    theirPush("ui.css", lines(40, { 10: "mine 10", 20: "theirs 20" }));
    expect(scan()).toEqual([]);
  });

  test("a scan stays cheap: one fetch, and only base commits on the branch's files are compared", () => {
    theirPush("ui.css", lines(40, { 10: "theirs 10" }));
    onMain(() => { for (let i = 0; i < 12; i++) commit(theirs, "log.txt", `${i}\n`, `main ${i}`); });
    for (const b of ["b1", "b2", "b3"]) {
      g(theirs, "checkout", "-q", "-b", b, "main");
      commit(theirs, `${b}.txt`, "x\n", b);
      g(theirs, "push", "-q", "origin", b);
    }
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "mine");
    const prs = ["alex/button", "b1", "b2", "b3"].map((headRefName, i) => ({ headRefName, number: i + 1, author: null }));
    const calls = [];
    const real = ghPrs(prs);
    const out = ew.scan(mine, { run: (cmd, args, t) => { calls.push(args.filter((a) => !a.startsWith("--literal"))[0]); return real(cmd, args, t); } });
    expect(out).toHaveLength(1);
    expect(calls.filter((c) => c === "fetch")).toHaveLength(1);
    expect(calls.length).toBeLessThan(35);
  });

  test("a head that is gone from origin does not stop the others from being fetched", () => {
    theirPush("ui.css", lines(40, { 10: "theirs 10" }));
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "mine");
    const run = ghPrs([{ headRefName: "gone", number: 1, author: null }, { headRefName: "alex/button", number: 7, author: null }]);
    expect(ew.scan(mine, { run })).toHaveLength(1);
  });

  test("a pull request from a fork is not compared with the origin branch of the same name", () => {
    theirPush("ui.css", lines(40, { 10: "theirs 10" }));
    commit(mine, "ui.css", lines(40, { 10: "mine 10" }), "mine");
    expect(ew.scan(mine, { run: ghPrs([{ headRefName: "alex/button", number: 9, author: { login: "x" }, isCrossRepository: true }]) })).toEqual([]);
  });

  test("a branch without own commits asks neither gh nor the remote", () => {
    const asked = [];
    const real = ghPrs([]);
    ew.scan(mine, { run: (cmd, args, t) => { asked.push(cmd === "gh" ? "gh" : args[0]); return real(cmd, args, t); } });
    expect(asked.filter((a) => /^(gh|fetch|ls-remote)$/.test(a))).toEqual([]);
  });

  test("a file with an umlaut is compared under its own name", () => {
    expect(ew.scan(mine, { run: ghPrs([]) })).toEqual([]);
    commit(mine, "übersicht.css", lines(40, { 10: "mine 10" }), "mine");
    theirPush("übersicht.css", lines(40, { 10: "theirs 10" }));
    const out = ew.scan(mine, { run: ghPrs([{ headRefName: "alex/button", number: 7, author: null }]) });
    expect(JSON.stringify(out)).toContain("übersicht.css");
  });
});
