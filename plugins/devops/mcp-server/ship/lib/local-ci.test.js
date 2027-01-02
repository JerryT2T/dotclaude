import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MARK, SKIP_IF, adoptSkip, adoptableJobs, localFirst, localProof, mergeText, onlyVersionDiffers, packagesCurrent, planJob, readWorkflow,
  runLocalCi, skippableJobs, sparesGithub, withMark,
} from "./local-ci.js";

// Real repos: the proof is a statement about git trees.
let cwd, n = 0;
const git = (...a) => execFileSync("git", a, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (p, text) => { mkdirSync(join(cwd, p, ".."), { recursive: true }); writeFileSync(join(cwd, p), text); };
const commit = (m) => { git("add", "-A"); git("commit", "-qm", m); };
const lock = (packages, dir = "") => put(join(dir, "package-lock.json"), JSON.stringify({ packages }));
const installed = (packages) => put("node_modules/.package-lock.json", JSON.stringify({ packages }));
const api = (visibility) => () => ({ visibility });
const PRIVATE = { api: api("private") };

const CI = `name: CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run typecheck
      - run: npm test
        env:
          MOCK_MODE: "true"
      - run: npm run build # bundle

  e2e:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npx playwright install --with-deps chromium
      - run: npm run e2e
`;

beforeEach(() => {
  vi.stubEnv("DEVOPS_SHIP_LOCAL_FIRST", "");
  vi.stubEnv("DEVOPS_TEST_RESULTS_FILE", "");
  cwd = mkdtempSync(join(tmpdir(), "local-ci-"));
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  git("config", "core.autocrlf", "false");
  git("remote", "add", "origin", `https://github.com/o/local-ci-${process.pid}-${n++}.git`);
  put("package.json", '{\n  "name": "x",\n  "version": "1.0.0",\n  "dependencies": { "y": "1.0.0" }\n}\n');
  put(".gitignore", "node_modules\n");
  lock({ "": {}, "node_modules/y": { version: "1.0.0", integrity: "a" } });
  installed({ "node_modules/y": { version: "1.0.0", integrity: "a" } });
  put(".github/workflows/ci.yml", CI);
  commit("base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "-qc", "feat/a");
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });

const green = () => vi.fn(async () => ({ success: true }));
const adopt = () => adoptSkip({ cwd, mode: "git", intermediate: false }, PRIVATE);

describe("which repo tests here first", () => {
  test("private and internal do, public and unknown stay with GitHub", () => {
    expect(localFirst(cwd, PRIVATE)).toBe(true);
    for (const answer of [api("public"), () => { throw new Error("offline"); }, () => ({})]) {
      git("remote", "set-url", "origin", `https://github.com/o/other-${process.pid}-${n++}.git`);
      expect(localFirst(cwd, { api: answer })).toBe(false);
    }
  });

  test("an offline moment is not remembered, and the switch turns it off", () => {
    expect(localFirst(cwd, { api: () => { throw new Error("offline"); } })).toBe(false);
    expect(localFirst(cwd, PRIVATE)).toBe(true);
    expect(localFirst(cwd, { ...PRIVATE, env: { DEVOPS_SHIP_LOCAL_FIRST: "0" } })).toBe(false);
  });

  test("a repo without a test job in its CI asks GitHub nothing", () => {
    put(".github/workflows/ci.yml", CI.replace("npm test", "npm run stats"));
    const ask = vi.fn();
    expect(sparesGithub(cwd, { api: ask })).toBe(false);
    expect(ask).not.toHaveBeenCalled();
  });
});

describe("planJob: what this machine can stand in for", () => {
  const plan = (job, head = "") => {
    const wf = readWorkflow(`on: pull_request\n${head}jobs:\n  t:\n${job}`);
    return planJob(wf.jobs[0], wf.env);
  };
  const steps = (...s) => `    runs-on: ubuntu-latest\n    steps:\n${s.map((x) => `      - ${x}\n`).join("")}`;

  test("setup steps fall away, commands keep directory and variables", () => {
    const r = plan("    env:\n      A: one\n    defaults:\n      run:\n        working-directory: app\n" +
      steps("run: npm ci", "name: Tests\n        run: |\n          npm test\n          # note\n          npm run lint\n        env:\n          B: 'two'"), "env:\n  C: three\n");
    const env = { A: "one", B: "two", C: "three" };
    expect(r.commands).toEqual([{ cmd: "npm test", dir: "app", env }, { cmd: "npm run lint", dir: "app", env }]);
  });

  test.each([
    ["packages nobody can compare", steps("run: pip install pytest", "run: pytest -q")],
    ["a browser suite", steps("run: npm test", "run: npx playwright test")],
    ["a deploy", steps("run: npm test", "run: npm run deploy")],
    ["a shell construct", steps("run: npm test && rm -rf x")],
    ["a script of its own", steps("run: python -m pytest -q", "run: python build.py")],
    ["no test at all", steps("run: npm run lint")],
    ["an artifact somebody may want", steps("run: cargo test", "uses: actions/upload-artifact@v4")],
    ["a foreign action", steps("run: npm test", "uses: some/action@v1")],
    ["a secret", steps("run: npm test\n        env:\n          K: ${{ secrets.K }}")],
    ["a matrix", "    strategy:\n      matrix:\n        os: [a]\n" + steps("run: npm test")],
    ["a self-hosted runner", "    runs-on: [self-hosted, windows]\n    steps:\n      - run: npm test\n"],
    ["a runner from a variable", "    runs-on: ${{ vars.R || 'ubuntu-latest' }}\n    steps:\n      - run: npm test\n"],
    ["a path out of the repo", steps("run: npm test\n        working-directory: ../other")],
    ["another checkout", steps("uses: actions/checkout@v4\n        with:\n          ref: main", "run: npm test")],
  ])("%s stays on GitHub", (_what, job) => expect(plan(job).blocked).toBeTruthy());

  test("a report uploaded only after a failure is no obstacle", () => {
    expect(plan(steps("run: npm test", "uses: actions/upload-artifact@v4\n        if: failure()")).commands).toHaveLength(1);
  });
});

describe("adoptSkip", () => {
  test("adds the condition to the test job only, as one commit", () => {
    const r = adopt();
    expect(r).toMatchObject({ added: true, jobs: ["ci.yml: check"], sha: git("rev-parse", "HEAD") });
    const text = readFileSync(join(cwd, ".github/workflows/ci.yml"), "utf8");
    expect(text).toContain(`  check:\n    # Left out`);
    expect(text.split(`    if: ${SKIP_IF}\n`)).toHaveLength(2);
    expect(git("status", "--porcelain")).toBe("");
    expect(adoptableJobs(cwd)).toEqual([]);
    expect(adopt()).toBeNull(); // a second ship finds nothing to do
  });

  test("keeps CRLF line ends", () => {
    put(".github/workflows/ci.yml", CI.replaceAll("\n", "\r\n"));
    commit("crlf");
    expect(adopt().added).toBe(true);
    expect(readFileSync(join(cwd, ".github/workflows/ci.yml"), "utf8")).not.toMatch(/[^\r]\n/);
  });

  test.each([
    ["a job waits for it", (t) => t.replace("  e2e:\n", "  e2e:\n    needs: [check]\n")],
    ["it has a condition of its own", (t) => t.replace("  check:\n", "  check:\n    if: github.actor != 'x'\n")],
    ["the file opts out", (t) => `# local-first: off\n${t}`],
    ["it does not run on pull requests", (t) => t.replace("  pull_request:\n", "")],
  ])("leaves the job alone when %s", (_why, edit) => {
    put(".github/workflows/ci.yml", edit(CI));
    expect(adopt()).toBeNull();
  });

  test("leaves it alone when another workflow waits for this one", () => {
    put(".github/workflows/deploy.yml", "on:\n  workflow_run:\n    workflows: [CI]\n    types: [completed]\njobs: {}\n");
    expect(adopt()).toBeNull();
  });

  test("not in a public repo, not for a sub-branch", () => {
    expect(adoptSkip({ cwd, mode: "git", intermediate: true }, PRIVATE)).toBeNull();
    expect(adoptSkip({ cwd, mode: "git" }, { api: api("public") })).toBeNull();
  });

  test("a refused commit leaves the files as they were", () => {
    put(".git/hooks/pre-commit", "#!/bin/sh\nexit 1\n");
    execFileSync("git", ["update-index", "--refresh"], { cwd, windowsHide: true });
    git("config", "core.hooksPath", join(cwd, ".git/hooks").replaceAll("\\", "/"));
    try { execFileSync("chmod", ["+x", join(cwd, ".git/hooks/pre-commit")], { windowsHide: true }); } catch { /* Windows */ }
    expect(adopt().added).toBe(false);
    expect(git("status", "--porcelain")).toBe("");
    expect(readFileSync(join(cwd, ".github/workflows/ci.yml"), "utf8")).toBe(CI);
  });
});

describe("runLocalCi and localProof", () => {
  const bump = () => {
    put("package.json", readFileSync(join(cwd, "package.json"), "utf8").replace('"version": "1.0.0"', '"version": "1.1.0"'));
    put("CHANGELOG.md", "## [1.1.0]\n");
    commit("chore(release): v1.1.0");
  };

  test("runs what the build has not run, then vouches for HEAD and for the release commit on top", async () => {
    adopt();
    const exec = green();
    const r = await runLocalCi({ cwd, done: ["npm run build", "npm run test"], exec, ...PRIVATE });
    expect(r).toEqual({ green: ["ci.yml: check"], onGithub: [] });
    // `npm test` runs again: the job gives it a variable the build's run did not have.
    expect(exec.mock.calls.map((c) => [c[0], c[2]])).toEqual([["npm run typecheck", {}], ["npm test", { MOCK_MODE: "true" }]]);
    expect(localProof(cwd, PRIVATE)).toMatchObject({ sha: git("rev-parse", "HEAD"), jobs: ["ci.yml: check"] });
    bump();
    const p = localProof(cwd, PRIVATE);
    expect(p.prLine).toBe(`<!-- ${MARK}${git("rev-parse", "HEAD")} -->`);
    expect(p.mergeLine).toBe(`${MARK}${git("rev-parse", "HEAD^{tree}")}`);
  });

  test("the same tree is not run twice", async () => {
    adopt();
    await runLocalCi({ cwd, exec: green(), ...PRIVATE });
    const again = green();
    expect((await runLocalCi({ cwd, exec: again, ...PRIVATE })).green).toHaveLength(1);
    expect(again).not.toHaveBeenCalled();
  });

  test("any later change, a day's age or an edited job ends the proof", async () => {
    adopt();
    await runLocalCi({ cwd, exec: green(), ...PRIVATE });
    expect(localProof(cwd, { ...PRIVATE, now: Date.now() + 25 * 3_600_000 })).toBeNull();
    put("a.js", "1\n");
    commit("feat: a");
    expect(localProof(cwd, PRIVATE)).toBeNull();
    git("reset", "-q", "--hard", "HEAD^");
    expect(localProof(cwd, PRIVATE)).not.toBeNull();
    const wf = join(cwd, ".github/workflows/ci.yml");
    writeFileSync(wf, readFileSync(wf, "utf8").replace("npm run typecheck", "npm run lint"));
    commit("ci: lint");
    expect(localProof(cwd, PRIVATE)).toBeNull();
  });

  test("a red command is GitHub's to judge: no record, no mark, a reason", async () => {
    adopt();
    const r = await runLocalCi({ cwd, exec: async (c) => ({ success: c !== "npm run typecheck" }), ...PRIVATE });
    expect(r).toEqual({ green: [], onGithub: [{ job: "ci.yml: check", reason: "`npm run typecheck` was not green here" }] });
    expect(localProof(cwd, PRIVATE)).toBeNull();
  });

  test("packages other than the lockfile's prove nothing", async () => {
    adopt();
    installed({ "node_modules/y": { version: "0.9.0", integrity: "b" } });
    const exec = green();
    const r = await runLocalCi({ cwd, exec, ...PRIVATE });
    expect(r.onGithub[0].reason).toMatch(/not those of package-lock\.json/);
    expect(exec).not.toHaveBeenCalled();
    installed({});
    expect(packagesCurrent(cwd)).toBe(false);
    lock({ "": {}, "node_modules/z-linux": { version: "1.0.0", optional: true, os: ["linux"] } });
    expect(packagesCurrent(cwd)).toBe(true);
    lock({ "": {}, "node_modules/y": { version: "1.0.0" } }, "app"); // a directory without its own node_modules uses the one above
    installed({ "node_modules/y": { version: "1.0.0" } });
    expect(packagesCurrent(cwd, "app")).toBe(true);
  });

  test("commands that changed the checkout prove nothing", async () => {
    adopt();
    const r = await runLocalCi({ cwd, exec: async () => { put("gen.txt", "x"); return { success: true }; }, ...PRIVATE });
    expect(r.green).toEqual([]);
    expect(r.onGithub[0].reason).toMatch(/changed files/);
  });

  test("one marked job without proof sends all of them to GitHub", async () => {
    adopt();
    const wf = join(cwd, ".github/workflows/ci.yml");
    writeFileSync(wf, readFileSync(wf, "utf8").replace("  e2e:\n", `  e2e:\n    if: ${SKIP_IF}\n`));
    commit("ci: by hand");
    expect(skippableJobs(cwd).map((j) => !!j.blocked)).toEqual([false, true]);
    expect((await runLocalCi({ cwd, exec: green(), ...PRIVATE })).green).toEqual(["ci.yml: check"]);
    expect(localProof(cwd, PRIVATE)).toBeNull();
  });

  test("a public repo with the condition runs nothing extra and gets no mark", async () => {
    adopt();
    git("remote", "set-url", "origin", `https://github.com/o/pub-${process.pid}-${n++}.git`);
    const exec = green();
    expect(await runLocalCi({ cwd, exec, api: api("public") })).toBeNull();
    expect(exec).not.toHaveBeenCalled();
    expect(localProof(cwd, { api: api("public") })).toBeNull();
  });
});

describe("onlyVersionDiffers", () => {
  const after = (edit) => {
    const from = git("rev-parse", "HEAD^{tree}");
    edit();
    commit("x");
    return onlyVersionDiffers(cwd, from, git("rev-parse", "HEAD^{tree}"));
  };
  const pkg = (f) => put("package.json", f(readFileSync(join(cwd, "package.json"), "utf8")));

  test("the project's number in several files", () => {
    put("README.md", "**Version:** 1.0.0\n");
    commit("readme");
    expect(after(() => { pkg((t) => t.replace('"version": "1.0.0"', '"version": "1.0.1"')); put("README.md", "**Version:** 1.0.1\n"); })).toBe(true);
  });
  test("a second number, another word, a new file or a deleted one is a change", () => {
    expect(after(() => pkg((t) => t.replace('"version": "1.0.0"', '"version": "1.0.1"').replace('"y": "1.0.0"', '"y": "2.0.0"')))).toBe(false);
    expect(after(() => pkg((t) => t.replace('"x"', '"z"')))).toBe(false);
    expect(after(() => put("b.js", "1\n"))).toBe(false);
    expect(after(() => git("rm", "-q", "b.js"))).toBe(false);
  });
});

describe("texts for GitHub", () => {
  test("one mark per PR body, the newest", () => {
    const a = withMark("Closes #1", `<!-- ${MARK}aaa -->`);
    expect(a).toBe(`Closes #1\n\n<!-- ${MARK}aaa -->`);
    expect(withMark(a, `<!-- ${MARK}bbb -->`)).toBe(`Closes #1\n\n<!-- ${MARK}bbb -->`);
    expect(withMark(null, `<!-- ${MARK}aaa -->`)).toBe(`<!-- ${MARK}aaa -->`);
  });

  test("the squash keeps its commit list and its co-authors last, a merge commit carries the mark alone", () => {
    put("a.js", "1\n"); commit("feat: a\n\nwhy a\n\nCo-Authored-By: C <c@c>");
    put("b.js", "1\n"); commit("fix: b\n\nCo-Authored-By: C <c@c>");
    const o = { title: "feat: both", number: 7, base: "main", line: `${MARK}t` };
    expect(mergeText(cwd, o)).toEqual({ subject: "feat: both (#7)", body: `* feat: a\n\nwhy a\n\n* fix: b\n\n${MARK}t\n\nCo-Authored-By: C <c@c>` });
    expect(mergeText(cwd, { ...o, commits: false }).body).toBe(`${MARK}t`);
  });
});
