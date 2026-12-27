/**
 * Regression tests for the 2026-09-26 audit findings on burn-plan.js's git
 * side — throw-away repos only, no model, no tokens, no remote beyond a bare
 * temp one:
 *   AUD-C005 salvage secrets (already staged, upper-case, wider list) ·
 *   AUD-C018 failed add → no empty patch · AUD-C020 prune-check unknown →
 *   keep · AUD-C021/C048 mayWrite spelling, trunk, sub-branch parent, no
 *   repo · AUD-C022 parallel gate claims · AUD-C049/C050 strict CLI knobs ·
 *   AUD-C051 bounded git calls.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, "burn-plan.js");
const bp = require("./burn-plan.js");
const NOW = "2026-09-25T10:00:00.000Z";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
};
Object.assign(process.env, GIT_ENV);
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let tmp;
let repo;
let usageFile;
let calFile;

function env(extra = {}) {
  return {
    ...process.env, ...GIT_ENV,
    DEVOPS_BURN_USAGE_FILE: usageFile,
    DEVOPS_BURN_CALIBRATION: calFile,
    DEVOPS_BURN_NO_REFRESH: "1",
    DEVOPS_BURN_NOW: NOW,
    CLAUDE_SESSION_ID: "",
    CLAUDE_CODE_SESSION_ID: "ENV-S",
    ...extra,
  };
}

function run(args, extraEnv = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: "utf8", env: env(extraEnv) });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* non-JSON output */ }
  return { code: r.status, json, stdout: r.stdout, stderr: r.stderr };
}

function runAsync(args) {
  return new Promise((resolve) => {
    let out = "";
    const c = spawn(process.execPath, [SCRIPT, ...args], { cwd: repo, env: env() });
    c.stdout.on("data", (d) => { out += d; });
    c.on("close", (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* non-JSON output */ }
      resolve({ code, json });
    });
  });
}

function writeUsage({ weeklyUsed = 70, weeklyResetMin = 30 * 60, sessionUsed = 10, sessionResetMin = 200 } = {}) {
  fs.writeFileSync(usageFile, JSON.stringify({
    timestamp: NOW, plan: "Max 20x",
    weekly: { pct: weeklyUsed, resetInMinutes: weeklyResetMin },
    session: { pct: sessionUsed, resetInMinutes: sessionResetMin },
  }));
}

const put = (root, rel, body) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
};

function initRepo(dir, branch = "main") {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", branch);
  git(dir, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** Session on burn/x (integration), agent worktree on burn/x-core-1. */
function agentWorktree() {
  git(repo, "checkout", "-q", "-b", "burn/x");
  const wt = path.join(tmp, "wt");
  git(repo, "worktree", "add", "-q", "-b", "burn/x-core-1", wt, "burn/x");
  return wt;
}

const committedFiles = (wt) => git(wt, "show", "--name-only", "--format=", "HEAD").split(/\r?\n/).filter(Boolean);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "burn-rob-"));
  repo = initRepo(path.join(tmp, "repo"));
  usageFile = path.join(tmp, "usage-live.json");
  calFile = path.join(tmp, "burn-calibration.json");
  writeUsage();
});

afterEach(() => {
  try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort */ }
});

describe("AUD-C005 — the salvage commit never carries a secret", () => {
  test("a secret the cut-off agent had ALREADY staged is unstaged before the wip commit", () => {
    const wt = agentWorktree();
    put(wt, "work.js", "x\n");
    put(wt, ".env", "API_KEY=staged-before-the-limit\n");
    put(wt, "cfg/id_rsa", "KEY\n");
    git(wt, "add", "-A");
    const res = bp.salvageWorktree({ id: "t2", worktree: wt }, { stateDir: repo });
    expect(res).toMatchObject({ ok: true, method: "commit" });
    expect(committedFiles(wt)).toEqual(["work.js"]);
    // still on disk, uncommitted — the worktree stays dirty, so prune-check keeps it
    expect(fs.readFileSync(path.join(wt, ".env"), "utf8")).toMatch(/staged-before/);
    expect(git(wt, "status", "--porcelain")).toMatch(/\.env/);
  });

  test("upper-case names and the wider secret list stay out", () => {
    const wt = agentWorktree();
    const secrets = [
      ".ENV", "u/ID_RSA", "u/SERVER.PEM", "u/CREDENTIALS.JSON", "u/Secrets.yaml", "u/Tls.Key", "u/.Env.Production",
      ".aws/credentials", ".git-credentials", ".netrc", ".npmrc", ".pypirc", "id_dsa", "id_ecdsa",
      "k/keystore.jks", "k/release.keystore", "k/putty.ppk", "infra/prod.tfvars", "gcp/my-service-account-key.json",
      "token.txt", "c.p12", "c.pfx", "oauth/client_secret_1.json", "gcp/service_account.json",
    ];
    for (const f of secrets) put(wt, f, `SECRET ${f}\n`);
    put(wt, "work.js", "work\n");
    const res = bp.salvageWorktree({ id: "t3", worktree: wt }, { stateDir: repo });
    expect(res).toMatchObject({ ok: true, method: "commit" });
    expect(committedFiles(wt)).toEqual(["work.js"]);
    for (const f of secrets) expect(bp.isSalvageSecret(f)).toBe(true);
    expect(bp.isSalvageSecret("src/work.js")).toBe(false);
    expect(bp.isSalvageSecret("docs/tokenizer.md")).toBe(false);
  });

  test("only secrets dirty → nothing is committed, the secret is not left staged", () => {
    const wt = agentWorktree();
    put(wt, ".env", "A=1\n");
    git(wt, "add", ".env");
    const res = bp.salvageWorktree({ id: "t4", worktree: wt }, { stateDir: repo });
    expect(res.ok).toBe(false);
    expect(git(wt, "log", "-1", "--format=%s")).toBe("init");
    expect(git(wt, "diff", "--cached", "--name-only")).toBe("");
  });

  test("2026-09-26 finding 13: the salvage result lists what it left out, including a real-looking file the secret filter caught", () => {
    const wt = agentWorktree();
    put(wt, "work.js", "work\n");
    put(wt, ".env", "API_KEY=x\n");
    // a real source file whose name happens to be secret-shaped
    put(wt, "src/secrets.ts", "export const featureFlags = {};\n");
    put(wt, ".npmrc", "registry=https://registry.example.com\n");
    const res = bp.salvageWorktree({ id: "t5", worktree: wt }, { stateDir: repo });
    expect(res).toMatchObject({ ok: true, method: "commit" });
    expect(committedFiles(wt)).toEqual(["work.js"]);
    expect(res.excluded.sort()).toEqual([".env", ".npmrc", "src/secrets.ts"].sort());
    // still on disk, uncommitted — nothing silently dropped
    expect(fs.readFileSync(path.join(wt, "src/secrets.ts"), "utf8")).toMatch(/featureFlags/);
  });
});

describe("AUD-C018 — a failed git add fails loudly, never an empty patch", () => {
  test("a stale index.lock: ok:false, no patch file", () => {
    const wt = agentWorktree();
    put(wt, "half.js", "the only copy of the agent's work\n");
    fs.writeFileSync(path.join(git(wt, "rev-parse", "--absolute-git-dir"), "index.lock"), "");
    const res = bp.salvageWorktree({ id: "L1", worktree: wt }, { stateDir: repo });
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/git add failed/);
    expect(fs.existsSync(path.join(repo, "BURN-SALVAGE-L1.patch"))).toBe(false);
    expect(fs.existsSync(path.join(wt, "half.js"))).toBe(true);
  });

  test("a refused commit with a diff over 1 MiB still becomes a full patch (no ENOBUFS)", () => {
    const wt = agentWorktree();
    const hooks = path.join(tmp, "hooks");
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    git(repo, "config", "core.hooksPath", hooks);
    put(wt, "big.js", ("// generated " + "x".repeat(60) + "\n").repeat(20000));
    const res = bp.salvageWorktree({ id: "B1", worktree: wt }, { stateDir: repo });
    expect(res).toMatchObject({ ok: true, method: "patch" });
    expect(fs.statSync(res.file).size).toBeGreaterThan(1024 * 1024);
  });
});

describe("AUD-C020 — prune-check: unknown is keep", () => {
  test("no --branch and a detached worktree whose commit is nowhere else → keep", () => {
    git(repo, "branch", "burn/x");
    const wt = path.join(tmp, "wt");
    git(repo, "worktree", "add", "-q", "--detach", wt, "burn/x");
    put(wt, "work.js", "agent work\n");
    git(wt, "add", "work.js");
    git(wt, "commit", "-q", "-m", "wip(burn): agent work");
    const r = run(["prune-check", "--branch=", `--worktree=${wt}`, "--integration=burn/x"]);
    expect(r.code).toBe(1);
    expect(r.json.reasons.join(" ")).toMatch(/not proven/);
  });

  test("a recorded branch that is merged, but the worktree HEAD moved elsewhere → keep", () => {
    git(repo, "branch", "burn/x");
    const wt = path.join(tmp, "wt");
    git(repo, "worktree", "add", "-q", "-b", "burn/x-core-1", wt, "burn/x");
    git(wt, "checkout", "-q", "-b", "other");
    put(wt, "w.js", "w\n");
    git(wt, "add", "w.js");
    git(wt, "commit", "-q", "-m", "work on another branch");
    const r = run(["prune-check", "--branch=burn/x-core-1", `--worktree=${wt}`, "--integration=burn/x"]);
    expect(r.json.commitsAhead).toBe(0);
    expect(r.code).toBe(1);
  });

  test("neither branch nor worktree → keep; unreadable status → keep", () => {
    expect(run(["prune-check", "--integration=main"]).code).toBe(1);
    const notRepo = fs.mkdtempSync(path.join(tmp, "plain-"));
    const r = bp.pruneCheck({ repo, branch: null, worktree: notRepo, integrationBranch: "main" });
    expect(r.safe).toBe(false);
    expect(r.reasons.join(" ")).toMatch(/unreadable/);
  });
});

describe("AUD-C021/C048 — mayWrite under every spelling", () => {
  test("a feature session never writes main as Main, MAIN, heads/main or refs/heads/main", () => {
    git(repo, "checkout", "-q", "-b", "feat/x");
    for (const b of ["main", "Main", "MAIN", "heads/main", "refs/heads/main", "master", "trunk"]) {
      expect(bp.mayWrite(repo, b)).toBe(false);
    }
    expect(bp.mayWrite(repo, "feat/x")).toBe(true);
    expect(bp.mayWrite(repo, "burn/x")).toBe(true);
  });

  test("a remote default 'develop' read offline from refs/remotes/origin/HEAD is protected", () => {
    const r2 = initRepo(path.join(tmp, "r2"), "develop");
    git(r2, "update-ref", "refs/remotes/origin/develop", "HEAD");
    git(r2, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    git(r2, "checkout", "-q", "-b", "feat/y");
    expect([...bp.protectedBranches(r2)]).toContain("develop");
    expect(bp.mayWrite(r2, "develop")).toBe(false);
    expect(bp.mayWrite(r2, "Develop")).toBe(false);
  });

  test("a sub-branch session never writes its parent; no repo writes nothing", () => {
    git(repo, "checkout", "-q", "-b", "feat/a");
    git(repo, "checkout", "-q", "-b", "feat/a-core");
    expect(bp.mayWrite(repo, "feat/a")).toBe(false);
    expect(bp.mayWrite(repo, "feat/a-core")).toBe(true);
    const plain = fs.mkdtempSync(path.join(tmp, "norepo-"));
    expect(bp.mayWrite(plain, "burn/x")).toBe(false);
  });

  test("a session on main still writes main (any spelling of the same branch)", () => {
    expect(bp.mayWrite(repo, "main")).toBe(true);
    expect(bp.mayWrite(repo, "refs/heads/main")).toBe(true);
    expect(bp.mayWrite(repo, "master")).toBe(false);
  });

  test("init refuses Main from a feature session", () => {
    git(repo, "checkout", "-q", "-b", "feat/x");
    const r = run(["init", `--queue=${JSON.stringify([{ id: "p0", size: "M", priority: "P0" }])}`, "--slug=x", "--integration-branch=Main"]);
    expect(r.code).toBe(1);
    expect(r.json.reason).toBe("integration-branch-protected");
  });
});

describe("AUD-C022 — parallel gate calls never claim the same task", () => {
  test("three gates at once → three different tasks, all in flight", async () => {
    // 45 minutes left in a nearly empty window: only several lanes fill it
    writeUsage({ weeklyUsed: 40, weeklyResetMin: 3 * 60, sessionUsed: 5, sessionResetMin: 45 });
    const queue = Array.from({ length: 8 }, (_, i) => ({ id: `t${i}`, size: "L", priority: i ? "P2" : "P0" }));
    expect(run(["init", `--queue=${JSON.stringify(queue)}`, "--slug=r", "--integration-branch=burn/r"]).code).toBe(0);
    const lanes = JSON.parse(fs.readFileSync(path.join(repo, "BURN-STATE.json"), "utf8")).lanes;
    expect(lanes).toBeGreaterThanOrEqual(3);
    const rs = await Promise.all([runAsync(["gate"]), runAsync(["gate"]), runAsync(["gate"])]);
    const ids = rs.filter((r) => r.json && r.json.decision === "spawn").map((r) => r.json.task.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    const s = JSON.parse(fs.readFileSync(path.join(repo, "BURN-STATE.json"), "utf8"));
    expect(s.inFlight.map((t) => t.id).sort()).toEqual([...ids].sort());
    expect(fs.existsSync(path.join(repo, "BURN-STATE.json.lock"))).toBe(false);
  }, 30000);

  test("writeJsonAtomic survives concurrent readers (Windows rename onto an open file → EPERM)", async () => {
    const file = path.join(tmp, "W.json");
    fs.writeFileSync(file, "{}");
    const readers = Array.from({ length: 4 }, () => spawn(process.execPath, ["-e",
      `const fs=require("fs");const e=Date.now()+2500;while(Date.now()<e){try{fs.readFileSync(${JSON.stringify(file)},"utf8")}catch{}}`], { stdio: "ignore" }));
    const done = Promise.all(readers.map((c) => new Promise((r) => c.on("close", r))));
    const end = Date.now() + 2000;
    let n = 0;
    while (Date.now() < end) { bp.writeJsonAtomic(file, { n: n++ }); }
    await done;
    expect(JSON.parse(fs.readFileSync(file, "utf8")).n).toBe(n - 1);
    expect(fs.readdirSync(tmp).filter((f) => f.startsWith("W.json.tmp"))).toEqual([]);
  }, 30000);

  test("a stale lock (dead holder) is taken over; a live one times out loudly", () => {
    const file = path.join(tmp, "S.json");
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, "999999 old\n");
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(lock, old, old);
    expect(bp.withStateLock(file, () => 42)).toBe(42);
    expect(fs.existsSync(lock)).toBe(false);
    // A live, current-process PID: a real holder, not stale by age or PID.
    fs.writeFileSync(lock, `${process.pid} now\n`);
    expect(() => bp.withStateLock(file, () => 1, { waitMs: 100 })).toThrow(/locked/);
  });

  test("2026-09-26 finding 12: a fresh lock whose PID is already dead is taken over immediately, not after LOCK_STALE_MS", () => {
    const file = path.join(tmp, "S2.json");
    const lock = `${file}.lock`;
    // A PID that (almost certainly) names no live process, timestamped now:
    // age alone would make a waiter wait the full stale window.
    fs.writeFileSync(lock, "999999 now\n");
    // The bound proves "not after LOCK_STALE_MS" (60 s) with room for a loaded
    // Windows runner; 200 ms failed there although the takeover itself works.
    const t0 = Date.now();
    expect(bp.withStateLock(file, () => "won", { waitMs: 5000 })).toBe("won");
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("2026-09-26 finding 12: a rename that loses the takeover race retries instead of also taking the lock", () => {
    const file = path.join(tmp, "S3.json");
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, "999999 old\n");
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(lock, old, old);
    const realRename = fs.renameSync;
    let renameCalls = 0;
    fs.renameSync = (from, to) => {
      renameCalls++;
      if (renameCalls === 1) {
        // simulate another waiter having already renamed the lock away: our
        // rename must lose, not silently "succeed" onto a lock we don't own
        const err = new Error("ENOENT: no such file or directory");
        err.code = "ENOENT";
        throw err;
      }
      return realRename(from, to);
    };
    try {
      expect(bp.withStateLock(file, () => "won", { waitMs: 2000 })).toBe("won");
    } finally {
      fs.renameSync = realRename;
    }
    // the losing rename never created a lock of its own: only one `wx`
    // create happened, and it is cleaned up at the end
    expect(renameCalls).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("a holder that overran the stale window must not delete the lock a takeover already claimed", () => {
    const file = path.join(tmp, "S4.json");
    const lock = `${file}.lock`;
    let ranOnce = false;
    const r = bp.withStateLock(file, () => {
      if (!ranOnce) {
        ranOnce = true;
        // Simulate a second process taking the lock over mid-hold (it
        // considered us stale and rewrote the lock with its own token).
        fs.writeFileSync(lock, `123456 ${new Date().toISOString()} someone-else\n`);
      }
      return "first-holder-done";
    });
    expect(r).toBe("first-holder-done");
    // The first holder's finally must not have unlinked the takeover's lock.
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toMatch(/someone-else/);
  });

  test("a LIVE holder older than LOCK_STALE_MS is never taken over — a waiter behind it rides out the deadline and fails loudly", () => {
    const file = path.join(tmp, "S5.json");
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, `${process.pid} old\n`); // our own PID: always alive
    const old = new Date(Date.now() - 300000); // far past LOCK_STALE_MS (60s)
    fs.utimesSync(lock, old, old);
    expect(() => bp.withStateLock(file, () => 1, { waitMs: 150 })).toThrow(/locked/);
    // never taken over: the (still-live) lock is exactly as we left it
    expect(fs.existsSync(lock)).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toMatch(new RegExp(`^${process.pid} old`));
  });

  test("a stale lock whose takeover keeps losing the rename backs off between attempts instead of spinning", () => {
    const file = path.join(tmp, "S6.json");
    const lock = `${file}.lock`;
    fs.writeFileSync(lock, "999999 old\n"); // an unreachable PID: dead, eligible for takeover
    const old = new Date(Date.now() - 120000);
    fs.utimesSync(lock, old, old);
    const realRename = fs.renameSync;
    let renameCalls = 0;
    fs.renameSync = () => {
      renameCalls++;
      const err = new Error("EBUSY: resource busy or locked");
      err.code = "EBUSY";
      throw err;
    };
    const t0 = Date.now();
    try {
      expect(() => bp.withStateLock(file, () => 1, { waitMs: 200 })).toThrow(/locked/);
    } finally {
      fs.renameSync = realRename;
    }
    const elapsed = Date.now() - t0;
    // ~200ms of waitMs at ~25-75ms sleeps between attempts bounds the call
    // count well under what a 100%-CPU busy-loop would rack up in the same
    // window; a spin would run into the thousands.
    expect(renameCalls).toBeGreaterThan(0);
    expect(renameCalls).toBeLessThan(30);
    expect(elapsed).toBeGreaterThanOrEqual(150);
  });
});

describe("a damaged state file", () => {
  test("is named as damaged, and init keeps it as the previous state", () => {
    git(repo, "checkout", "-q", "-b", "feat/x");
    writeUsage();
    const file = path.join(repo, "BURN-STATE.json");
    const cut = '{"version":2,"queue":[{"id":"T1","title":"lost';
    fs.writeFileSync(file, cut);
    expect(run(["gate"]).stdout).toMatch(/damaged/);
    expect(run(["init", '--queue=[{"id":"T1","title":"t"}]', "--slug=s", "--integration-branch=feat/x"]).code).toBe(0);
    expect(fs.readFileSync(path.join(repo, "BURN-STATE.prev.json"), "utf8")).toBe(cut);
    fs.writeFileSync(file, '{"version":2}');
    expect(run(["gate"]).stdout).toMatch(/no task lists/);
  });

  test("of the first version is named as such, and can be closed", () => {
    git(repo, "checkout", "-q", "-b", "feat/x");
    writeUsage();
    fs.writeFileSync(path.join(repo, "BURN-STATE.json"), JSON.stringify({ version: 1, slug: "s", integrationBranch: "feat/x", queue: [{ id: "T1" }], inFlight: [] }));
    for (const args of [["gate"], ["resumed", "--trigger=manual", "--choice=continue"]]) expect(run(args).stdout).toMatch(/another version \(1\).*state finish/);
    expect(run(["state", "finish"]).code).toBe(0);
  });
});

describe("AUD-C049/C050 — strict CLI knobs", () => {
  const q = JSON.stringify([{ id: "p0", size: "M", priority: "P0" }]);
  test("--resume-auto accepts continue|on|off only", () => {
    let r = run(["init", `--queue=${q}`, "--slug=x", "--integration-branch=burn/x", "--resume-auto=of"]);
    expect(r.code).toBe(1);
    expect(r.json.error).toMatch(/continue\|on\|off/);
    expect(fs.existsSync(path.join(repo, "BURN-STATE.json"))).toBe(false);
    r = run(["init", `--queue=${q}`, "--slug=x", "--integration-branch=burn/x", "--resume-auto=OFF"]);
    expect(r.code).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(repo, "BURN-STATE.json"), "utf8")).resume.auto).toBe("off");
    expect(run(["state", "resume-policy", "--auto=nope"]).code).toBe(1);
    expect(run(["state", "resume-policy", "--auto=on"]).json.ok).toBe(true);
  });

  test("--lane-cap and --reserve must be numbers in range", () => {
    for (const bad of ["--lane-cap=0", "--lane-cap=abc", "--lane-cap=2.5", "--lane-cap=99", "--reserve=-1", "--reserve=x", "--reserve=80"]) {
      const r = run(["plan", `--queue=${q}`, bad]);
      expect(r.code, bad).toBe(1);
      expect(r.json.error, bad).toMatch(/must be/);
    }
    expect(run(["plan", `--queue=${q}`, "--lane-cap=2", "--reserve=7"]).json.laneCap).toBe(2);
  });
});

describe("AUD-C051 — bounded git calls", () => {
  test("git calls carry a timeout and a buffer well above 1 MiB", () => {
    expect(bp.GIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(bp.GIT_MAX_BUFFER).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    const src = fs.readFileSync(SCRIPT, "utf8");
    // every execFileSync('git', …) goes through the bounded helper
    expect(src.match(/execFileSync\('git'/g)).toHaveLength(1);
    expect(src).toMatch(/timeout, maxBuffer: GIT_MAX_BUFFER/);
  });
});

describe("removeStaleLock identity check (audit 2026-10-20)", () => {
  test("removes the stale file it inspected", () => {
    const lock = path.join(tmp, "ID1.json.lock");
    fs.writeFileSync(lock, "999999 old\n");
    expect(bp.removeStaleLock(lock, fs.statSync(lock))).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("a different (live) lock swapped in after the read is restored, not deleted", () => {
    const lock = path.join(tmp, "ID2.json.lock");
    fs.writeFileSync(lock, "999999 old\n");
    const seen = fs.statSync(lock);
    fs.rmSync(lock);
    fs.writeFileSync(lock, `${process.pid} a-much-longer-live-holder-record\n`);
    expect(bp.removeStaleLock(lock, seen)).toBe(false);
    expect(fs.readFileSync(lock, "utf8")).toContain(String(process.pid));
  });

  test("without inode numbers a same-size, same-mtime live lock is told apart by content", () => {
    const lock = path.join(tmp, "ID3.json.lock");
    fs.writeFileSync(lock, "111111 live-owner-token-A\n");
    const st = fs.statSync(lock);
    // FAT / network share: no ino, coarse mtime — stat alone looks identical.
    const seen = { mtimeMs: st.mtimeMs, size: st.size, ino: 0 };
    expect(bp.removeStaleLock(lock, seen, "999999 dead-owner-token-B\n")).toBe(false);
    expect(fs.readFileSync(lock, "utf8")).toBe("111111 live-owner-token-A\n");
  });

  test("a restore that loses to a newer lock does not delete the moved live lock", () => {
    const lock = path.join(tmp, "ID4.json.lock");
    fs.writeFileSync(lock, "999999 old\n");
    const seen = fs.statSync(lock);
    fs.rmSync(lock);
    fs.writeFileSync(lock, `${process.pid} live-B\n`);
    const realRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      realRename(from, to);
      fs.writeFileSync(lock, `${process.pid} live-C\n`); // C wins 'wx' meanwhile
    };
    try {
      expect(bp.removeStaleLock(lock, seen, "999999 old\n")).toBe(false);
    } finally {
      fs.renameSync = realRename;
    }
    expect(fs.readFileSync(lock, "utf8")).toContain("live-C");
    const kept = fs.readdirSync(tmp).filter((n) => n.startsWith("ID4.json.lock.stale-"));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(tmp, kept[0]), "utf8")).toContain("live-B");
  });
});
