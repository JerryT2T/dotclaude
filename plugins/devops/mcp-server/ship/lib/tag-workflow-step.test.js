import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addTagWorkflow, dropTagWorkflow } from "./tag-workflow-step.js";
import { PROMOTE_PATH, WORKFLOW_PATH } from "./tag-workflow-scaffold.js";

// Real git: a ring repo with an origin, a feature branch checked out, one work commit ahead.
const CLOUD = { CLAUDE_CODE_REMOTE: "true" };
let root, dir;
const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (rel, text) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), text); };
const commit = (m) => { git("add", "-A"); git("commit", "-q", "-m", m); return git("rev-parse", "HEAD"); };
const ship = (extra = {}, env = CLOUD) => addTagWorkflow({ cwd: dir, base: "main", mode: "git", intermediate: false, bump: "minor", ...extra }, env);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tagstep-"));
  dir = join(root, "work");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(root, "origin.git")], { windowsHide: true });
  mkdirSync(dir);
  git("init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@t"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) git("config", k, v);
  git("remote", "add", "origin", join(root, "origin.git"));
  put("package.json", '{"version":"1.2.3"}');
  commit("chore(release): v1.2.3");
  git("tag", "-a", "alpha/v1.2.3", "-m", "x");
  git("push", "-q", "origin", "main", "alpha/v1.2.3");
  git("switch", "-q", "-c", "feat/x");
  put("a.txt", "work");
  commit("feat: x");
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe("addTagWorkflow (#1437)", () => {
  test("a cloud ship of a ring repo carries the workflow in its diff, as one commit, tree clean", () => {
    const res = ship();
    expect(res).toMatchObject({ added: true, paths: [WORKFLOW_PATH, PROMOTE_PATH] });
    expect(git("diff", "--name-only", "origin/main...HEAD").split("\n")).toEqual([PROMOTE_PATH, WORKFLOW_PATH, "a.txt"]);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("rev-parse", "HEAD")).toBe(res.sha);
    expect(readFileSync(join(dir, WORKFLOW_PATH), "utf8")).toContain('TAG_PREFIX: "alpha/"');
    expect(ship()).toBeNull(); // the next call finds it
  });

  test("local ship, no ring tag, no bump, intermediate ship, tag off: nothing happens", () => {
    const head = git("rev-parse", "HEAD");
    expect(ship({}, {})).toBeNull();
    expect(ship({ bump: "none" })).toBeNull();
    expect(ship({ bump: undefined })).toBeNull();
    expect(ship({ intermediate: true })).toBeNull();
    expect(ship({ tag: null })).toBeNull();
    git("tag", "-d", "alpha/v1.2.3");
    git("push", "-q", "origin", ":refs/tags/alpha/v1.2.3");
    expect(ship()).toBeNull();
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(existsSync(join(dir, ".github"))).toBe(false);
  });

  test("a workflow the branch removed on purpose is not brought back", () => {
    git("switch", "-q", "main");
    put(WORKFLOW_PATH, "name: mine\n");
    commit("ci: mine");
    git("push", "-q", "origin", "main");
    git("switch", "-q", "feat/x");
    git("merge", "-q", "--no-edit", "main");
    git("rm", "-q", WORKFLOW_PATH);
    git("commit", "-q", "-m", "ci: drop it");
    expect(ship()).toBeNull();
  });

  test("a refused scaffold names its reason and leaves the branch alone", () => {
    put(".github/workflows/release.yml", "on:\n  push:\n    tags: ['alpha/v*']\njobs: {}\n");
    const head = commit("ci: release");
    expect(ship()).toMatchObject({ added: false, reason: expect.stringMatching(/workflow_dispatch/) });
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(git("status", "--porcelain")).toBe("");
  });

  test("a commit that fails leaves no file behind", () => {
    put(".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
    execFileSync("git", ["update-index", "--refresh"], { cwd: dir, windowsHide: true });
    try { execFileSync("chmod", ["+x", join(dir, ".git/hooks/pre-commit")]); } catch { /* Windows runs it anyway */ }
    expect(ship()).toMatchObject({ added: false, reason: expect.stringContaining("could not be committed") });
    expect(git("status", "--porcelain")).toBe("");
  });
});

describe("dropTagWorkflow", () => {
  test("takes only the workflow commit out, later commits and merges stay", () => {
    const { sha } = ship();
    git("switch", "-q", "main");
    put("b.txt", "base");
    commit("feat: b");
    git("switch", "-q", "feat/x");
    git("merge", "-q", "--no-edit", "main");
    put("package.json", '{"version":"1.3.0"}');
    commit("chore(release): v1.3.0");
    expect(dropTagWorkflow(dir, sha)).toBe(true);
    expect(git("diff", "--name-only", "main...HEAD").split("\n")).toEqual(["a.txt", "package.json"]);
    expect(git("log", "--merges", "--oneline", "main..HEAD")).not.toBe("");
    expect(existsSync(join(dir, "b.txt"))).toBe(true);
    expect(git("log", "--format=%H", "HEAD")).not.toContain(sha);
  });

  test("a later merge that needed a resolution: its result stays, only the workflow goes", () => {
    const { sha } = ship();
    put("package.json", '{"version":"1.3.0"}');
    commit("chore(release): v1.3.0");
    git("switch", "-q", "main");
    put("package.json", '{"version":"1.2.4"}');
    put("b.txt", "base");
    commit("chore(release): v1.2.4");
    git("push", "-q", "origin", "main");
    git("switch", "-q", "feat/x");
    try { git("merge", "-q", "--no-edit", "main"); } catch { /* the conflict this is about */ }
    put("package.json", '{"version":"1.4.0"}');
    commit("merge main");
    expect(dropTagWorkflow(dir, sha, "main")).toBe(true);
    expect(git("status", "--porcelain")).toBe("");
    expect(git("diff", "--name-only", "origin/main...HEAD").split("\n")).toEqual(["a.txt", "package.json"]);
    expect(readFileSync(join(dir, "package.json"), "utf8")).toContain("1.4.0");
    expect(git("log", "--format=%H", "HEAD")).not.toContain(sha);
  });

  test("a commit that is not on the branch: nothing changes", () => {
    const head = git("rev-parse", "HEAD");
    expect(dropTagWorkflow(dir, "f".repeat(40))).toBe(false);
    expect(dropTagWorkflow(dir, undefined)).toBe(false);
    expect(git("rev-parse", "HEAD")).toBe(head);
  });
});
