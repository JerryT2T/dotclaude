import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, utimesSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const lock = require("./full-suite-lock.js");
const { main: guard } = require("../pre-tool-use/pre.test.fullguard.js");
const { main: release } = require("../post-tool-use/post.test.release.js");

let dir, file;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "fsl-")); file = path.join(dir, "full-suite.lock"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const A = { sessionId: "a", toolUseId: "t1", cwd: "/a" };
const B = { sessionId: "b", toolUseId: "t2", cwd: "/b" };
const NOW = 1_000_000_000_000;

describe("full-suite-lock", () => {
  test("first run takes it, a second session is blocked with holder info", () => {
    expect(lock.acquire(A, { file, now: NOW })).toEqual({ ok: true });
    const r = lock.acquire(B, { file, now: NOW + 5 * 60_000 });
    expect(r.ok).toBe(false);
    expect(r.holder.sessionId).toBe("a");
    const msg = lock.blockMessage(r.holder, NOW + 5 * 60_000);
    expect(msg).toMatch(/session a in \/a/);
    expect(msg).toMatch(/~5 min/);
    expect(msg).toMatch(/npx vitest run <paths>/);
  });
  test("same session may re-run", () => {
    lock.acquire(A, { file, now: NOW });
    expect(lock.acquire({ ...A, toolUseId: "t9" }, { file, now: NOW + 1000 })).toEqual({ ok: true });
  });
  test("a stale holder is taken over", () => {
    lock.acquire(A, { file, now: NOW });
    expect(lock.acquire(B, { file, now: NOW + lock.LOCK_TTL_MS + 1 })).toEqual({ ok: true });
    expect(lock.acquire(A, { file, now: NOW + lock.LOCK_TTL_MS + 2 }).ok).toBe(false);
  });
  test("release only by the holding tool call; then others may run", () => {
    lock.acquire(A, { file, now: NOW });
    expect(lock.release(B, { file })).toBe(false);
    expect(lock.release({ ...A, toolUseId: "other" }, { file })).toBe(false);
    expect(lock.release(A, { file })).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(lock.acquire(B, { file, now: NOW })).toEqual({ ok: true });
  });
  const age = (f, ms) => { const t = (Date.now() - ms) / 1000; utimesSync(f, t, t); };
  test("an old corrupt lock file is taken over", () => {
    writeFileSync(file, "{nope");
    age(file, lock.PARTIAL_GRACE_MS + 10_000);
    expect(lock.acquire(A, { file })).toEqual({ ok: true });
    expect(JSON.parse(readFileSync(file, "utf8")).sessionId).toBe("a");
  });
  test("a fresh empty lock file (write in flight) counts as held", () => {
    writeFileSync(file, "");
    const r = lock.acquire(A, { file });
    expect(r.ok).toBe(false);
    expect(lock.blockMessage(r.holder)).toMatch(/holds its lock/);
    expect(readFileSync(file, "utf8")).toBe("");
  });
  test("an old empty lock file is taken over", () => {
    writeFileSync(file, "");
    age(file, lock.PARTIAL_GRACE_MS + 10_000);
    expect(lock.acquire(A, { file })).toEqual({ ok: true });
  });
  test("two waiters on the same stale lock: exactly one wins", () => {
    lock.acquire(A, { file, now: NOW });
    const staleRaw = readFileSync(file, "utf8");
    const later = NOW + lock.LOCK_TTL_MS + 1;
    // B judged it stale and takes over first.
    expect(lock.acquire(B, { file, now: later })).toEqual({ ok: true });
    // C judged the same stale content before B acted, then takes over late.
    const C = { sessionId: "c", toolUseId: "t3", cwd: "/c" };
    const entryC = JSON.stringify({ ...C, startedAt: later, pid: 0 });
    const r = lock._takeOver(file, staleRaw, entryC, { ...C, startedAt: later });
    expect(r.ok).toBe(false);
    expect(r.holder.sessionId).toBe("b");
    expect(JSON.parse(readFileSync(file, "utf8")).sessionId).toBe("b");
    expect(readdirSync(dir)).toEqual(["full-suite.lock"]);
  });
  test("the lock never leaves temp files behind", () => {
    lock.acquire(A, { file, now: NOW });
    lock.acquire({ ...A, toolUseId: "t9" }, { file, now: NOW + 1 });
    lock.acquire(B, { file, now: NOW + lock.LOCK_TTL_MS + 5 });
    expect(readdirSync(dir)).toEqual(["full-suite.lock"]);
  });
});

describe("fullguard + release wiring", () => {
  const hook = (sid, tid, command = "npm test", extra = {}) => ({ tool_name: "Bash", session_id: sid, tool_use_id: tid, cwd: "/x", tool_input: { command, ...extra } });
  const mk = () => ({ acquire: (w) => lock.acquire(w, { file }), release: (w) => lock.release(w, { file }), blockMessage: lock.blockMessage });
  const deps = () => ({ isActive: () => false, lock: mk() });

  test("second session blocked, filtered run and bypass pass, release frees it", () => {
    expect(guard(hook("a", "t1"), deps())).toBeNull();
    const r = guard(hook("b", "t2"), deps());
    expect(r.block).toMatch(/of this project holds its lock/);
    expect(guard(hook("b", "t3", "npx vitest run a.test.js"), deps())).toBeNull();
    expect(guard(hook("b", "t4", "DEVOPS_ALLOW_FULL_SUITE=1 npm test"), deps())).toBeNull();
    release(hook("a", "t1"), { lock: mk() });
    expect(guard(hook("b", "t2"), deps())).toBeNull();
  });
  test("a background run is not released by PostToolUse", () => {
    expect(guard(hook("a", "t1", "npm test", { run_in_background: true }), deps())).toBeNull();
    release(hook("a", "t1", "npm test", { run_in_background: true }), { lock: mk() });
    expect(guard(hook("b", "t2"), deps()).block).toMatch(/holds its lock/);
  });
});

describe("one lock per project, not per machine", () => {
  const fs = require("node:fs");
  const { execFileSync } = require("node:child_process");
  let home, saved;
  const repo = (name) => {
    const d = path.join(dir, name);
    fs.mkdirSync(d, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: d, windowsHide: true });
    return d;
  };
  beforeEach(() => {
    saved = process.env.DOTCLAUDE_GOVERNOR_HOME;
    home = path.join(dir, "governor");
    process.env.DOTCLAUDE_GOVERNOR_HOME = home;
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DOTCLAUDE_GOVERNOR_HOME;
    else process.env.DOTCLAUDE_GOVERNOR_HOME = saved;
  });

  test("a full run in one repo does not block another repo; the same repo is blocked from any subfolder", () => {
    const one = repo("one");
    const two = repo("two");
    fs.mkdirSync(path.join(one, "src", "deep"), { recursive: true });
    expect(lock.acquire({ sessionId: "a", toolUseId: "t1", cwd: one }, { now: NOW })).toEqual({ ok: true });
    expect(lock.acquire({ sessionId: "b", toolUseId: "t2", cwd: two }, { now: NOW })).toEqual({ ok: true });
    const again = lock.acquire({ sessionId: "c", toolUseId: "t3", cwd: path.join(one, "src", "deep") }, { now: NOW + 1000 });
    expect(again.ok).toBe(false);
    expect(again.holder.sessionId).toBe("a");
    expect(lock.lockFile(one)).toBe(lock.lockFile(path.join(one, "src", "deep")));
    expect(lock.lockFile(one)).not.toBe(lock.lockFile(two));
    expect(path.dirname(lock.lockFile(one))).toBe(path.join(home, "full-suite"));
  });

  test("a linked worktree shares its clone's lock", () => {
    const main = repo("main");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: main, windowsHide: true });
    const wt = path.join(dir, "wt");
    execFileSync("git", ["worktree", "add", "-q", wt, "-b", "side"], { cwd: main, windowsHide: true });
    expect(lock.lockFile(wt)).toBe(lock.lockFile(main));
  });

  test("outside a work tree the directory is the project", () => {
    const a = path.join(dir, "plain-a");
    const b = path.join(dir, "plain-b");
    fs.mkdirSync(a); fs.mkdirSync(b);
    expect(lock.lockFile(a)).not.toBe(lock.lockFile(b));
    expect(lock.projectKey(a).name).toBe("plain-a");
  });

  test("release finds the tool call's lock without knowing the cwd it was taken in", () => {
    const one = repo("one");
    const two = repo("two");
    lock.acquire({ sessionId: "a", toolUseId: "t1", cwd: one }, { now: NOW });
    lock.acquire({ sessionId: "b", toolUseId: "t2", cwd: two }, { now: NOW });
    expect(lock.release({ sessionId: "a", toolUseId: "t1" })).toBe(true);
    expect(existsSync(lock.lockFile(one))).toBe(false);
    expect(existsSync(lock.lockFile(two))).toBe(true); // another call's lock stays
    expect(lock.release({ sessionId: "a", toolUseId: "t1" })).toBe(false);
  });

  test("the hooks key the lock by the hook's cwd", () => {
    const one = repo("one");
    const two = repo("two");
    const hook = (sid, tid, cwd) => ({ tool_name: "Bash", session_id: sid, tool_use_id: tid, cwd, tool_input: { command: "npm test" } });
    const deps = { isActive: () => false };
    expect(guard(hook("a", "t1", one), deps)).toBeNull();
    expect(guard(hook("b", "t2", two), deps)).toBeNull();
    expect(guard(hook("c", "t3", one), deps).block).toMatch(/of this project holds its lock/);
    release(hook("a", "t1", one));
    expect(guard(hook("c", "t3", one), deps)).toBeNull();
  });
});
