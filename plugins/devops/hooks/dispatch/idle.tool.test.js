import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The hooks of every shell call and edit start no worker and no git process when
 * they have nothing to do, and still run whenever they might block or record.
 */
const require = createRequire(import.meta.url);
const HOOKS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { dropIdle } = require("./idle");
const G = require("../lib/git-fs");
const R = require("../lib/anchor-recording");

let dir, repo, saved;
const git = (...args) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
const noGit = (fn) => {
  const PATH = process.env.PATH;
  process.env.PATH = "";
  try { return fn(); } finally { process.env.PATH = PATH; }
};
const kept = (names, hook) => {
  const mods = names.map((name) => ({ name, file: path.join(HOOKS, name.startsWith("post.") ? "post-tool-use" : "pre-tool-use", `${name}.js`) }));
  return noGit(() => dropIdle(mods, { session_id: "s1", cwd: repo, ...hook }).map((m) => m.name));
};
const bash = (names, command) => kept(names, { tool_name: "Bash", tool_input: { command } });
const edit = (file) => kept(["pre.edit.branch"], { tool_name: "Edit", tool_input: { file_path: file } });

beforeEach(() => {
  saved = { ...process.env };
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "idle-tool-")));
  repo = path.join(dir, "repo");
  fs.mkdirSync(repo);
  for (const k of ["TMPDIR", "TMP", "TEMP"]) process.env[k] = dir;
  delete process.env.DOTCLAUDE_RUN_CONTRACT;
  // A Desktop worktree session sets GIT_CEILING_DIRECTORIES: with it the files alone never decide.
  for (const k of Object.keys(process.env)) if (/^GIT_/.test(k)) delete process.env[k];
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-q", "--allow-empty", "-m", "c");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("switch", "-q", "-c", "feat/x");
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("dispatch/idle — tool calls", () => {
  const SHELL = ["pre.cleanup.gate", "pre.crawl.guard", "pre.run.contract", "post.run.contract"];

  test("an ordinary shell call wakes none of them", () => {
    expect(bash(SHELL, "git status && ls -la")).toEqual([]);
  });

  test("a crawl, a long command, an armed cleanup and a contract wake theirs", () => {
    expect(bash(["pre.crawl.guard"], "find / -name x")).toEqual(["pre.crawl.guard"]);
    expect(bash(["pre.crawl.guard"], `echo ${"x".repeat(3000)}`)).toEqual(["pre.crawl.guard"]);
    require("../lib/cleanup-gate").arm("s1");
    expect(bash(SHELL, "ls")).toEqual(["pre.cleanup.gate"]);
    fs.mkdirSync(path.join(repo, ".claude"));
    fs.writeFileSync(path.join(repo, ".claude", "run-contract.json"), "{}");
    expect(bash(SHELL, "ls")).toEqual(["pre.cleanup.gate", "pre.run.contract", "post.run.contract"]);
  });

  test("the contract hooks run for a skill, an answer and an MCP call with its own cwd", () => {
    for (const tool_name of ["Skill", "AskUserQuestion", "mcp__x__ship_release"]) {
      expect(kept(["post.run.contract"], { tool_name, tool_input: { cwd: dir } })).toEqual(["post.run.contract"]);
    }
  });

  test("the edit guard sleeps on a work branch and runs on main, a detached HEAD and an unclear repo", () => {
    const file = path.join(repo, "new", "a.txt");
    expect(edit(file)).toEqual([]);
    expect(edit(path.join(dir, "outside.txt"))).toEqual([]);
    git("switch", "-q", "main");
    expect(edit(file)).toEqual(["pre.edit.branch"]);
    git("checkout", "-q", "--detach");
    expect(edit(file)).toEqual(["pre.edit.branch"]);
    git("switch", "-q", "feat/x");
    process.env.GIT_DIR = path.join(repo, ".git");
    expect(edit(file)).toEqual(["pre.edit.branch"]);
  });

  test("a commit on a work branch passes both git guards without a git process", () => {
    for (const hook of ["pre.main.guard", "pre.worktree.split-guard"]) {
      const log = path.join(dir, "git.log");
      const bin = path.join(dir, "bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 1\n`, { mode: 0o755 });
      const r = spawnSync(process.execPath, [path.join(HOOKS, "pre-tool-use", `${hook}.js`)], {
        cwd: repo, encoding: "utf8", env: { ...process.env, PATH: bin, HOME: dir, USERPROFILE: dir },
        input: JSON.stringify({ session_id: "s1", cwd: repo, tool_name: "Bash", tool_input: { command: "git commit -m x" } }),
      });
      expect([r.status, r.stdout, fs.existsSync(log)]).toEqual([0, "", false]);
    }
  });
});

describe("the knowledge anchor without a git process", () => {
  test("a stored anchor of this session settles the prompt, one of another session does not", () => {
    fs.mkdirSync(path.join(repo, ".claude"));
    fs.writeFileSync(path.join(repo, ".claude", "knowledge-anchor.json"), JSON.stringify({ sha: "a".repeat(40), session: "s1" }));
    noGit(() => {
      expect(R.settled(repo, "s1")).toBe(true);
      expect(R.ensureAnchor(repo, { session: "s1" }).action).toBe("exists");
      expect(R.settled(repo, "s2")).toBe(false);
    });
  });

  test("the base is read from loose and packed refs, also in a linked worktree", () => {
    const wt = path.join(dir, "wt");
    git("update-ref", "refs/remotes/origin/a/b", "HEAD");
    git("worktree", "add", "-q", "-b", "a/b/c", wt);
    const bases = () => noGit(() => [R.baseFor(repo), R.baseFor(wt), R.defaultBranch(wt)]);
    expect(bases()).toEqual(["main", "a/b", "main"]);
    git("pack-refs", "--all");
    expect(bases()).toEqual(["main", "a/b", "main"]);
  });

  test("what the files cannot tell is left to git", () => {
    git("tag", "feat/x");
    expect(G.symbolicRef(G.certainTree(repo), "HEAD")).toBe(null); // git says heads/feat/x
    git("config", "core.worktree", dir);
    expect(G.certainTree(repo)).toBe(null);
    const bare = path.join(repo, "b.git");
    execFileSync("git", ["init", "-q", "--bare", bare]);
    git("config", "--unset", "core.worktree");
    expect(G.certainTree(repo)).not.toBe(null);
    expect(G.certainTree(bare)).toBe(null);
    fs.writeFileSync(path.join(repo, ".git", "HEAD"), "garbage\n");
    expect(G.certainTree(repo)).toBe(null);
  });
});
