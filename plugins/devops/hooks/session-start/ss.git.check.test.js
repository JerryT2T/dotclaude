import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "ss.git.check.js");
let root, work;

function git(args, cwd) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}
function commit(name) {
  writeFileSync(join(work, name), name);
  git(["add", "."], work);
  git(["commit", "-qm", name], work);
}
function runHook(cwd = work) {
  const r = spawnSync(process.execPath, [HOOK], {
    cwd, encoding: "utf8", input: JSON.stringify({ cwd }),
    env: { ...process.env, DEVOPS_DEFERRED_PHASE: "inline", DEVOPS_ALLOW_MAIN: "1", HOME: root, USERPROFILE: root },
  });
  return r.stdout || "";
}

/** The hook path, with no git on PATH: whatever it prints came without a process. */
function runHookPath() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH" && k !== "DEVOPS_ALLOW_MAIN" && k !== "DEVOPS_DEFERRED_PHASE"));
  const r = spawnSync(process.execPath, [HOOK], {
    cwd: work, encoding: "utf8", input: JSON.stringify({ cwd: work, session_id: "git-check-test" }),
    env: { ...env, PATH: "", HOME: root, USERPROFILE: root, TEMP: root, TMP: root, TMPDIR: root },
  });
  return r.stdout || "";
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gitcheck-"));
  const bare = join(root, "origin.git");
  work = join(root, "work");
  git(["init", "-q", "--bare", "-b", "main", bare], root);
  git(["init", "-q", "-b", "main", work], root);
  git(["config", "user.email", "t@example.com"], work);
  git(["config", "user.name", "Test"], work);
  git(["remote", "add", "origin", bare], work);
  commit("a.txt");
  git(["push", "-q", "-u", "origin", "main"], work);
}, 60_000);

afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

describe("ss.git.check unpushed scope (main checkout)", () => {
  test("commits on abandoned local branches do not count when main is in sync", () => {
    git(["checkout", "-q", "-b", "abandoned"], work);
    commit("x1"); commit("x2"); commit("x3");
    git(["checkout", "-q", "main"], work);
    const out = runHook();
    expect(out).not.toMatch(/unpushed commit/);
    expect(out).not.toMatch(/do-ship/);
  }, 60_000);

  test("unpushed commits on the current branch are still reported", () => {
    commit("m1");
    expect(runHook()).toMatch(/1 unpushed commit\(s\)/);
  }, 60_000);
});

describe("ss.git.check phases (deferred fetch)", () => {
  const run = (phase) => spawnSync(process.execPath, [HOOK], {
    cwd: work, encoding: "utf8", input: JSON.stringify({ cwd: work, session_id: "gc-phase" }),
    env: { ...process.env, DEVOPS_DEFERRED_PHASE: phase, DEVOPS_ALLOW_MAIN: "1", HOME: root, USERPROFILE: root },
  }).stdout || "";

  test("the sync part (no fetch) never reports unpushed commits", () => {
    commit("m2");
    expect(run("sync")).not.toMatch(/unpushed commit/);
  }, 60_000);

  test("the bg part reports the unpushed finding after a fetch", () => {
    expect(run("bg")).toMatch(/unpushed commit\(s\)/);
  }, 60_000);
});

describe("ss.git.check hook path", () => {
  test("the workspace rule comes from .git, without git and without the git-based findings", () => {
    writeFileSync(join(work, "dirty.txt"), "x");
    const out = runHookPath();
    expect(out).toMatch(/Rule \(devops plugin\)/);
    expect(out).toMatch(/On `main` in repo root/);
    expect(out).not.toMatch(/uncommitted/);
    rmSync(join(work, "dirty.txt"));
  }, 30_000);

  test("the inline run still has the findings", () => {
    writeFileSync(join(work, "dirty.txt"), "x");
    expect(runHook()).toMatch(/uncommitted/);
    rmSync(join(work, "dirty.txt"));
  }, 60_000);
});

// A main-checkout subfolder whose cwd differs in letter case from the disk:
// git prints --git-common-dir relative (inherits the cwd case) but --git-dir
// absolute (disk case), and a plain string compare called it a worktree —
// which hid the repo-wide stash finding.
describe("ss.git.check main checkout seen from a subfolder", () => {
  const flip = (p) => p.replace(/[A-Za-z]/g, c => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
  let subdir;
  beforeAll(() => {
    subdir = join(work, "Plugins", "Devops");
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(work, "a.txt"), "changed");
    git(["stash", "push", "-q", "-m", "ss-git-check-subfolder"], work);
  }, 60_000);
  afterAll(() => { try { git(["stash", "clear"], work); } catch { /* best effort */ } });

  test("the stash finding shows from a subfolder", () => {
    expect(runHook(subdir)).toMatch(/stash entr/);
  }, 60_000);

  test.skipIf(process.platform !== "win32")("the stash finding shows when the subfolder cwd differs in letter case", () => {
    expect(runHook(flip(subdir))).toMatch(/stash entr/);
  }, 60_000);
});
