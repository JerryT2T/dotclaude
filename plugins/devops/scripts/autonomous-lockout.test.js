import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  lockoutPathFor, readLockout, inspectLockout, parseArmArgs, ttlFor,
  LOCKOUT_FILE, SHIP_TTL_MS, RUN_TTL_MS,
} from "./autonomous-lockout.js";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "autonomous-lockout.js");
const HOUR = 60 * 60 * 1000;

const dirs = [];
const mkdtemp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "lockout-test-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) {
    try { fs.rmSync(dirs.pop(), { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const cli = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, CLAUDE_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "" },
  });
  return JSON.parse(r.stdout.trim());
};

const writeSentinel = (d, obj) => fs.writeFileSync(lockoutPathFor(d), JSON.stringify(obj));

describe("autonomous-lockout — sentinel resolution", () => {
  test("lockoutPathFor joins the well-known filename onto the project dir", () => {
    expect(lockoutPathFor(path.join("/", "proj"))).toBe(path.join("/", "proj", LOCKOUT_FILE));
  });

  test("readLockout returns null when no sentinel is present", () => {
    expect(readLockout(mkdtemp())).toBeNull();
  });

  test("readLockout returns the parsed sentinel when present and fresh", () => {
    const d = mkdtemp();
    const since = new Date().toISOString();
    writeSentinel(d, { owner: "backlog-runner", since, session: "abc" });
    expect(readLockout(d)).toEqual({ owner: "backlog-runner", since, session: "abc" });
  });

  test("a present-but-corrupt sentinel still reads as locked (fail toward non-interactive)", () => {
    // The whole guard exists to keep an AFK run from hanging on a modal — so a
    // damaged sentinel must resolve to "locked", never to "no lockout".
    const d = mkdtemp();
    fs.writeFileSync(lockoutPathFor(d), "{ this is not json");
    const r = readLockout(d);
    expect(r).not.toBeNull();
    expect(r.owner).toBe("unknown");
  });
});

describe("autonomous-lockout — TTL (a crashed run must not lock forever)", () => {
  test("do-run owns a single ship (6 h); every other owner a whole AFK run (24 h)", () => {
    expect(ttlFor("do-run")).toBe(SHIP_TTL_MS);
    expect(SHIP_TTL_MS).toBe(6 * HOUR);
    expect(ttlFor("backlog-runner")).toBe(RUN_TTL_MS);
    expect(ttlFor("unknown")).toBe(RUN_TTL_MS);
    expect(RUN_TTL_MS).toBe(24 * HOUR);
  });

  test("a do-run lockout older than 6 h is stale: ignored and removed", () => {
    const d = mkdtemp();
    const now = Date.now();
    writeSentinel(d, { owner: "do-run", since: new Date(now - 7 * HOUR).toISOString() });
    expect(inspectLockout(d, now)).toMatchObject({ owner: "do-run", stale: true });
    expect(readLockout(d, now)).toBeNull();
    expect(fs.existsSync(lockoutPathFor(d))).toBe(false);
  });

  test("a do-run lockout inside its TTL stays active", () => {
    const d = mkdtemp();
    const now = Date.now();
    writeSentinel(d, { owner: "do-run", since: new Date(now - 5 * HOUR).toISOString() });
    expect(readLockout(d, now)).toMatchObject({ owner: "do-run" });
    expect(fs.existsSync(lockoutPathFor(d))).toBe(true);
  });

  test("a backlog-runner lockout survives 7 h but not 25 h", () => {
    const d = mkdtemp();
    const now = Date.now();
    writeSentinel(d, { owner: "backlog-runner", since: new Date(now - 7 * HOUR).toISOString() });
    expect(readLockout(d, now)).not.toBeNull();
    writeSentinel(d, { owner: "backlog-runner", since: new Date(now - 25 * HOUR).toISOString() });
    expect(readLockout(d, now)).toBeNull();
  });

  test("a corrupt sentinel ages by its mtime", () => {
    const d = mkdtemp();
    fs.writeFileSync(lockoutPathFor(d), "{ nope");
    const old = new Date(Date.now() - 25 * HOUR);
    fs.utimesSync(lockoutPathFor(d), old, old);
    expect(readLockout(d)).toBeNull();
  });
});

describe("autonomous-lockout — a clock that was set back", () => {
  test("a `since` in the future ages by the file, and far in the future it is stale", () => {
    const d = mkdtemp();
    const now = Date.now();
    writeSentinel(d, { owner: "backlog-runner", since: new Date(now + 900 * HOUR).toISOString() });
    expect(readLockout(d, now + HOUR)).not.toBeNull(); // the file is an hour old
    expect(inspectLockout(d, now + 25 * HOUR).stale).toBe(true);
    const ahead = new Date(now + 900 * HOUR);
    fs.utimesSync(lockoutPathFor(d), ahead, ahead);
    expect(inspectLockout(d, now).stale).toBe(true);
    const soon = new Date(now + HOUR);
    writeSentinel(d, { owner: "backlog-runner", since: soon.toISOString() });
    fs.utimesSync(lockoutPathFor(d), soon, soon);
    expect(inspectLockout(d, now).stale).toBe(false); // a run on a slightly corrected clock
  });
});

describe("autonomous-lockout — CLI", () => {
  test("arm records owner, since and the session; check reports it active; clear removes it", () => {
    const d = mkdtemp();
    const armed = cli(d, "arm", "do-run", "--session=s-123");
    expect(armed).toMatchObject({ ok: true, active: true, owner: "do-run", session: "s-123" });
    expect(Date.parse(armed.since)).toBeGreaterThan(0);
    expect(cli(d, "check")).toMatchObject({ active: true, owner: "do-run", session: "s-123" });
    expect(cli(d, "clear")).toEqual({ ok: true, cleared: true });
    expect(cli(d, "check")).toEqual({ ok: true, active: false });
  });

  test("check reports a stale lockout as inactive + stale and removes it", () => {
    const d = mkdtemp();
    writeSentinel(d, { owner: "do-run", since: new Date(Date.now() - 7 * HOUR).toISOString() });
    expect(cli(d, "check")).toMatchObject({ ok: true, active: false, stale: true, removed: true, owner: "do-run" });
    expect(fs.existsSync(lockoutPathFor(d))).toBe(false);
  });

  test("parseArmArgs: owner default, --session flag, env fallback", () => {
    expect(parseArmArgs([], {})).toEqual({ owner: "autonomous", session: null });
    expect(parseArmArgs(["--session=x", "do-run"], {})).toEqual({ owner: "do-run", session: "x" });
    expect(parseArmArgs(["do-run"], { CLAUDE_SESSION_ID: "env-1" })).toEqual({ owner: "do-run", session: "env-1" });
  });
});

describe("autonomous-lockout — do-ship marker (`check --ship`, `ship-marker`)", () => {
  const MARKER = (d) => path.join(d, ".claude", ".ship-lockout");
  const repo = () => {
    const d = mkdtemp();
    fs.mkdirSync(path.join(d, ".git"));
    return d;
  };

  test("active lockout: check --ship writes the marker, ship-marker reports it live", () => {
    const d = repo();
    cli(d, "arm", "do-run", "--session=s-1");
    expect(cli(d, "check", "--ship")).toMatchObject({ active: true, marker: "written" });
    expect(fs.existsSync(MARKER(d))).toBe(true);
    expect(cli(d, "ship-marker")).toMatchObject({ ok: true, active: true, owner: "do-run" });
  });

  test("a marker stranded by a blocked ship is cleared by the next interactive check --ship", () => {
    const d = repo();
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(MARKER(d), "1"); // the old prose-written shape
    expect(cli(d, "check", "--ship")).toEqual({ ok: true, active: false, marker: "cleared" });
    expect(fs.existsSync(MARKER(d))).toBe(false);
    expect(cli(d, "ship-marker")).toEqual({ ok: true, active: false });
  });

  test("a stale lockout clears the marker too", () => {
    const d = repo();
    writeSentinel(d, { owner: "do-run", since: new Date(Date.now() - 7 * HOUR).toISOString() });
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(MARKER(d), "1");
    expect(cli(d, "check", "--ship")).toMatchObject({ active: false, stale: true, marker: "cleared" });
    expect(fs.existsSync(MARKER(d))).toBe(false);
  });

  test("plain check (no --ship) leaves the marker alone and reports no marker field", () => {
    const d = repo();
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(MARKER(d), "1");
    expect(cli(d, "check")).toEqual({ ok: true, active: false });
    expect(fs.existsSync(MARKER(d))).toBe(true);
  });

  test("ship-marker expires a marker older than 6 h", () => {
    const d = repo();
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(MARKER(d), JSON.stringify({ written: new Date(Date.now() - 7 * HOUR).toISOString() }));
    expect(cli(d, "ship-marker")).toMatchObject({ ok: true, active: false, stale: true, removed: true });
    expect(fs.existsSync(MARKER(d))).toBe(false);
  });
});

describe("autonomous-lockout — the run that owns it", () => {
  const git = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" });
  const as = (session, home = os.homedir()) => (cwd, ...args) => JSON.parse(spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_SESSION_ID: session, CLAUDE_CODE_SESSION_ID: session },
  }).stdout.trim());
  const checkout = () => {
    const base = mkdtemp();
    const main = path.join(base, "main");
    const wt = path.join(base, "wt");
    fs.mkdirSync(path.join(main, "sub dir"), { recursive: true });
    git(main, "init", "-q");
    git(main, "commit", "-q", "--allow-empty", "-m", "i");
    git(main, "worktree", "add", "-q", wt, "-b", "batch/x");
    return { main, wt, sub: path.join(main, "sub dir") };
  };

  test("a call from a subfolder means the repo's lockout, in both directions", () => {
    const { main, sub } = checkout();
    cli(main, "arm", "do-run");
    expect(cli(sub, "check")).toMatchObject({ active: true, owner: "do-run" });
    expect(cli(sub, "clear")).toEqual({ ok: true, cleared: true });
    cli(sub, "arm", "do-run");
    expect(cli(main, "check")).toMatchObject({ active: true });
  });

  test("armed in the main checkout, still locked in the run's worktree, and cleared from there", () => {
    const { main, wt } = checkout();
    const run = as("s-run");
    run(main, "arm", "backlog-runner");
    expect(as("s-other")(wt, "check")).toEqual({ ok: true, active: false });
    expect(run(wt, "check")).toMatchObject({ active: true, owner: "backlog-runner" });
    run(wt, "arm", "backlog-runner");
    expect(run(wt, "clear")).toEqual({ ok: true, cleared: true });
    expect(fs.existsSync(lockoutPathFor(main))).toBe(false);
    expect(fs.existsSync(lockoutPathFor(wt))).toBe(false);
  });

  test("the lockout of a crashed run stops muting the next session; a silent record alone proves nothing", () => {
    const { main } = checkout();
    const home = mkdtemp();
    const records = path.join(home, ".claude", "sessions");
    const transcript = path.join(home, ".claude", "projects", "p", "s-run.jsonl");
    fs.mkdirSync(records, { recursive: true });
    const live = (id) => fs.writeFileSync(path.join(records, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: id, startedAt: Date.now() }));
    const age = (hours) => {
      const f = lockoutPathFor(main);
      fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), since: new Date(Date.now() - hours * HOUR).toISOString() }));
    };
    const wrote = (hours) => {
      fs.mkdirSync(path.dirname(transcript), { recursive: true });
      fs.writeFileSync(transcript, "{}\n");
      const at = new Date(Date.now() - hours * HOUR);
      fs.utimesSync(transcript, at, at);
    };
    const active = () => as("s-next", home)(main, "check").active;
    as("s-run", home)(main, "arm", "backlog-runner");
    live("s-next");
    wrote(2);
    expect(active()).toBe(true); // armed a moment ago
    age(3);
    wrote(0);
    expect(active()).toBe(true); // the run still writes, only its record is missing
    fs.unlinkSync(transcript);
    expect(active()).toBe(true); // no transcript: unknown
    wrote(2);
    live("s-run");
    expect(active()).toBe(true); // its process lives
    live("s-next");
    expect(as("s-next", home)(main, "check")).toMatchObject({ active: false, stale: true, removed: true });
  });
});
