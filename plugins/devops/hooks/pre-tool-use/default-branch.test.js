import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

/** A default branch that is not called main (`trunk`) is guarded like main; an unknown one is not. */
const HOOKS = join(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUT = 120_000;
let root;
const at = (...p) => join(root, ...p);
const git = (args, cwd) => execFileSync("git", args, { cwd, stdio: "ignore" });

function repo(name, { branch = "trunk", head = "trunk", commit = true } = {}) {
  const dir = at(name);
  mkdirSync(dir);
  git(["init", "-q", "-b", branch, "."], dir);
  git(["config", "user.email", "t@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["remote", "add", "origin", at("nowhere.git")], dir);
  writeFileSync(join(dir, "x.txt"), "x\n");
  if (commit) {
    git(["add", "."], dir);
    git(["commit", "-qm", "c1"], dir);
    git(["update-ref", `refs/remotes/origin/${branch}`, "HEAD"], dir);
  }
  if (head) git(["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${head}`], dir);
  return dir;
}

function run(hook, payload, env = {}) {
  const e = { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CODE_REMOTE: "", ...env };
  if (!("DEVOPS_ALLOW_MAIN" in env)) delete e.DEVOPS_ALLOW_MAIN;
  delete e.DEVOPS_DEFERRED_PHASE;
  const r = spawnSync(process.execPath, [join(HOOKS, hook)], { cwd: payload.cwd, input: JSON.stringify(payload), encoding: "utf8", env: e, timeout: 30_000 });
  return { status: r.status, out: r.stdout || "", err: r.stderr || "" };
}
const edit = (cwd, env) => run("pre-tool-use/pre.edit.branch.js", { tool_name: "Edit", cwd, tool_input: { file_path: join(cwd, "x.txt") } }, env);
const sh = (cwd, command, env) => run("pre-tool-use/pre.main.guard.js", { tool_name: "Bash", cwd, tool_input: { command } }, env);

beforeAll(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "defbranch-")));
  const t = repo("trunk");
  git(["worktree", "add", "-q", "-b", "feat/x", at("feat")], t);
  const away = repo("away");
  git(["switch", "-q", "-c", "side"], away);
  git(["worktree", "add", "-q", at("wt"), "trunk"], away);
  repo("unknown", { head: null });
  repo("empty", { commit: false });
  const first = repo("first");
  git(["update-ref", "-d", "refs/remotes/origin/trunk"], first);
  const mainRepo = repo("main", { branch: "main", head: "trunk" });
  git(["update-ref", "refs/remotes/origin/trunk", "HEAD"], mainRepo);
  const ship = repo("ship");
  mkdirSync(join(ship, ".claude"));
}, TIMEOUT);
afterAll(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

describe("on the default branch trunk", () => {
  test("an edit and a commit are blocked and the remedy names trunk", () => {
    for (const r of [edit(at("trunk")), sh(at("trunk"), "git commit -m x")]) {
      expect(r.status).toBe(2);
      expect(r.err).toContain("'trunk'");
      expect(r.err).toContain("origin/trunk");
      expect(r.err).not.toContain("origin/main");
    }
  }, TIMEOUT);

  test("a linked worktree on trunk is blocked, one on a feature branch is not", () => {
    expect(edit(at("wt")).status).toBe(2);
    expect(sh(at("wt"), "git commit -m x").status).toBe(2);
    expect(edit(at("feat")).status).toBe(0);
    expect(sh(at("feat"), "git commit -m x").status).toBe(0);
  }, TIMEOUT);

  test("a switch to trunk inside the command counts", () => {
    const r = sh(at("feat"), "git switch trunk && git merge feat/x");
    expect(r.status).toBe(2);
    expect(r.err).toContain("'trunk'");
    expect(sh(at("trunk"), "git switch -c feat/y origin/trunk").status).toBe(0);
  }, TIMEOUT);

  test("the fast-forward after a ship passes, on the checked-out default branch only", () => {
    expect(sh(at("trunk"), "git merge --ff-only origin/trunk").status).toBe(0);
    expect(sh(at("trunk"), "git pull --ff-only origin trunk").status).toBe(0);
    expect(sh(at("trunk"), "git merge origin/trunk").status).toBe(2);
    expect(sh(at("trunk"), "git merge --ff-only origin/feat").status).toBe(2);
    expect(sh(at("main"), "git merge --ff-only origin/trunk").status).toBe(2);
  }, TIMEOUT);

  test("a remote delete of another branch passes", () => {
    expect(sh(at("trunk"), "git push origin --delete feat/old").status).toBe(0);
    expect(sh(at("trunk"), "git push origin --delete trunk").status).toBe(2);
  }, TIMEOUT);
});

describe("the exceptions of main hold", () => {
  test("DEVOPS_ALLOW_MAIN", () => {
    expect(edit(at("trunk"), { DEVOPS_ALLOW_MAIN: "1" }).status).toBe(0);
    expect(sh(at("trunk"), "git commit -m x", { DEVOPS_ALLOW_MAIN: "1" }).status).toBe(0);
  }, TIMEOUT);

  test("a running ship", () => {
    expect(edit(at("ship")).status).toBe(2);
    writeFileSync(at("ship", ".claude", ".ship-in-progress"), JSON.stringify({ ts: Date.now(), pid: process.pid }));
    expect(edit(at("ship")).status).toBe(0);
    expect(sh(at("ship"), "git commit -m x").status).toBe(0);
  }, TIMEOUT);

  test("the first commit of an empty repo and its push", () => {
    expect(edit(at("empty")).status).toBe(0);
    expect(sh(at("empty"), "git add . && git commit -m init").status).toBe(0);
    expect(sh(at("first"), "git push -u origin trunk").status).toBe(0);
    expect(sh(at("first"), "git push --force origin trunk").status).toBe(2);
  }, TIMEOUT);

  test("an unknown default branch stays free, main stays guarded", () => {
    expect(edit(at("unknown")).status).toBe(0);
    expect(sh(at("unknown"), "git commit -m x").status).toBe(0);
    expect(edit(at("main")).status).toBe(2);
    expect(sh(at("main"), "git commit -m x").status).toBe(2);
  }, TIMEOUT);
});

describe("a clone of a checkout on this machine", () => {
  test("the branch checked out there is no default branch, by path, file URL or .git", () => {
    const src = repo("src", { branch: "main", head: null });
    git(["switch", "-q", "-c", "feat/z"], src);
    git(["clone", "-q", "--bare", src, at("bare.git")], root);
    const clone = (from, name) => { git(["clone", "-q", from, at(name)], root); return at(name); };
    for (const dir of [clone(src, "c1"), clone(pathToFileURL(src).href, "c2"), clone(join(src, ".git"), "c3")]) {
      expect(edit(dir).status).toBe(0);
      expect(sh(dir, "git commit -m x").status).toBe(0);
    }
    // a bare repo's HEAD is a default branch
    expect(edit(clone(at("bare.git"), "c4")).status).toBe(2);
    git(["switch", "-q", "main"], at("c1"));
    expect(edit(at("c1")).status).toBe(2);
  }, TIMEOUT);
});

describe("the notes agree with the guards", () => {
  test("session start warns on trunk and not on an unknown default branch", () => {
    const start = (cwd) => run("session-start/ss.git.check.js", { cwd, session_id: "s", source: "compact" }).out;
    expect(start(at("trunk"))).toMatch(/On `trunk` in repo root/);
    expect(start(at("unknown"))).not.toMatch(/write ops will be blocked/);
  }, TIMEOUT);

  test("the prompt note asks for a branch in a worktree on trunk", () => {
    const prompt = (cwd) => run("user-prompt-submit/prompt.worktree.branch-guard.js", { cwd, session_id: "s", prompt: "x" }).out;
    expect(prompt(at("wt"))).toContain('on branch "trunk"');
    expect(prompt(at("feat"))).toBe("");
  }, TIMEOUT);
});
