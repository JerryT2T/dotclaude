import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node } };
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { handler as cleanup } from "./cleanup.js";

/* ship_cleanup on a real repo: only a branch that is proven to be in the base may go. */
let dir, cwd, bare;
const git = (at, ...a) => execFileSync("git", a, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const has = (at, ref) => { try { git(at, "rev-parse", "--verify", "--quiet", ref); return true; } catch { return false; } };
const commit = (at, file, text) => { fs.writeFileSync(path.join(at, file), text); git(at, "add", file); git(at, "commit", "-qm", `feat: ${file}`); };
/** What GitHub does with "Squash and merge": one commit on main, the branch's history is not in it. */
const squash = (ref = "feat/x") => {
  const tree = git(bare, "merge-tree", "--write-tree", "main", ref).split("\n")[0];
  git(bare, "update-ref", "refs/heads/main", git(bare, "commit-tree", tree, "-p", "main", "-m", "squash"));
};
const onMain = (file) => {
  const other = path.join(dir, `o-${file}`);
  git(dir, "clone", "-q", bare, other);
  commit(other, file, `${file}\n`);
  git(other, "push", "-q", "origin", "main");
};
const clean = (over = {}) => cleanup({ cwd, branch: "feat/x", base: "main", keep: false, ...over });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cleanup-landed-"));
  fs.writeFileSync(path.join(dir, "gitconfig"), "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("HOME", dir);
  vi.stubEnv("CLAUDE_CODE_REMOTE", "");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q");
  commit(seed, "a.txt", "1\n2\n3\n");
  bare = path.join(dir, "origin.git");
  git(dir, "clone", "-q", "--bare", seed, bare);
  cwd = path.join(dir, "work");
  git(dir, "clone", "-q", bare, cwd);
  git(cwd, "checkout", "-qb", "feat/x");
  commit(cwd, "x.txt", "x\n");
  commit(cwd, "y.txt", "y\n");
  git(cwd, "push", "-qu", "origin", "feat/x");
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("ship_cleanup keep:false deletes only what landed", { timeout: 60_000 }, () => {
  test("squash-merged, main checkout on the shipped branch: it moves to the base and the branch goes", async () => {
    squash();
    const r = await clean();
    expect(r).toMatchObject({ success: true });
    expect(r.branchKept).toBeUndefined();
    expect(git(cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(git(cwd, "rev-parse", "main")).toBe(git(bare, "rev-parse", "main"));
    for (const ref of ["refs/heads/feat/x", "refs/remotes/origin/feat/x"]) expect(has(cwd, ref)).toBe(false);
    expect(has(bare, "feat/x")).toBe(false);
  });

  test("a squash counts although the base moved before and changed the same lines after it", async () => {
    onMain("before.txt");
    squash();
    const later = path.join(dir, "later");
    git(dir, "clone", "-q", bare, later);
    commit(later, "x.txt", "rewritten\n");
    git(later, "push", "-q", "origin", "main");
    await clean();
    expect(has(cwd, "refs/heads/feat/x")).toBe(false);
  });

  test("a rebase merge counts", async () => {
    onMain("before.txt");
    const other = path.join(dir, "rebase");
    git(dir, "clone", "-q", bare, other);
    git(other, "cherry-pick", "origin/main..origin/feat/x");
    git(other, "push", "-q", "origin", "main");
    await clean();
    expect(has(cwd, "refs/heads/feat/x")).toBe(false);
  });

  test("a local commit after the merge: branch kept here and on origin, said out loud, still checked out", async () => {
    squash();
    commit(cwd, "late.txt", "late\n");
    const tip = git(cwd, "rev-parse", "HEAD");
    const r = await clean();
    expect(r.branchKept).toMatchObject({ branch: "feat/x" });
    expect(r.warnings.join("\n")).toMatch(/'feat\/x' was kept: its local tip/);
    expect(git(cwd, "rev-parse", "refs/heads/feat/x")).toBe(tip);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe("feat/x");
    expect(has(bare, "feat/x")).toBe(true);
  });

  test("a commit after the merge that takes part of the work back is work too", async () => {
    squash();
    git(cwd, "rm", "-q", "y.txt");
    git(cwd, "commit", "-qm", "revert y");
    expect((await clean()).branchKept).toBeTruthy();
    expect(has(cwd, "refs/heads/feat/x")).toBe(true);
  });

  test("a commit another clone pushed after the merge stays on origin", async () => {
    squash();
    const other = path.join(dir, "other");
    git(dir, "clone", "-q", "-b", "feat/x", bare, other);
    commit(other, "late.txt", "late\n");
    git(other, "push", "-q");
    const r = await clean();
    expect(r.warnings.join("\n")).toMatch(/its remote tip/);
    expect(git(bare, "rev-parse", "feat/x")).toBe(git(other, "rev-parse", "HEAD"));
  });

  test("a push between the check and the delete is not lost: the lease refuses", async () => {
    squash();
    git(cwd, "checkout", "-q", "main");
    const late = git(bare, "commit-tree", "feat/x^{tree}", "-p", "feat/x", "-m", "late");
    // The other push lands exactly when this clone starts its own.
    const hook = path.join(cwd, ".git", "hooks", "pre-push");
    fs.writeFileSync(hook, `#!/bin/sh\ngit --git-dir="${bare.replace(/\\/g, "/")}" update-ref refs/heads/feat/x ${late}\n`);
    fs.chmodSync(hook, 0o755);
    const r = await clean();
    expect(git(bare, "rev-parse", "feat/x")).toBe(late);
    expect(r.warnings.join("\n")).toMatch(/Remote branch feat\/x was not deleted/);
  });

  test("origin does not answer: unknown, nothing is deleted", async () => {
    squash();
    git(cwd, "fetch", "-q", "origin", "main");
    git(cwd, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    const r = await clean();
    expect(r.branchKept.reason).toMatch(/did not answer/);
    expect(has(cwd, "refs/heads/feat/x")).toBe(true);
  });

  test("the base is never a branch to delete", async () => {
    git(cwd, "checkout", "-q", "main");
    expect(await clean({ branch: "main" })).toMatchObject({ success: false });
    expect(has(bare, "main")).toBe(true);
  });

  test("a branch checked out in a linked worktree is still refused", async () => {
    squash();
    git(cwd, "checkout", "-q", "main");
    git(cwd, "worktree", "add", "-q", path.join(dir, "linked"), "feat/x");
    expect(await clean()).toMatchObject({ success: false, error: expect.stringMatching(/active worktree/) });
  });
});

describe("keep-mode in a clone with a narrow refspec", { timeout: 60_000 }, () => {
  beforeEach(() => git(cwd, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main"));

  test("a remote branch that is gone: the kept branch moves to the base and the stale tracking ref goes", async () => {
    squash();
    git(bare, "update-ref", "-d", "refs/heads/feat/x");
    const r = await clean({ keep: true });
    expect(r.branchSync).toMatchObject({ synced: true });
    expect(has(cwd, "refs/remotes/origin/feat/x")).toBe(false);
  });

  test("the ship's own files in a repo without the managed ignore block do not count as dirt", async () => {
    squash();
    git(bare, "update-ref", "-d", "refs/heads/feat/x");
    fs.mkdirSync(path.join(cwd, ".claude"));
    fs.writeFileSync(path.join(cwd, ".claude", ".ship-checkpoint.json"), "{}");
    expect((await clean({ keep: true })).branchSync).toMatchObject({ synced: true });
  });

  test("origin does not answer: the ref stays", async () => {
    squash();
    git(cwd, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    expect((await clean({ keep: true })).branchSync).toMatchObject({ synced: false, reason: "upstream-unknown" });
    expect(has(cwd, "refs/remotes/origin/feat/x")).toBe(true);
  });
});
