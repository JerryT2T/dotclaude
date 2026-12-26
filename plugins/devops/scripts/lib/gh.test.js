import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { ghCommand, CLI } = require("./gh.js");
const ROOT = path.resolve(path.dirname(CLI), "..");

describe("ghCommand", () => {
  test("on the person's computer it is gh with untouched arguments", () => {
    const args = ["pr", "list", "--json", "number"];
    expect(ghCommand(args, {})).toEqual(["gh", args]);
    expect(ghCommand(args, {})[1]).toBe(args);
  });

  test("in the cloud only the GraphQL reads go to the REST stand-in", () => {
    const env = { CLAUDE_CODE_REMOTE: "true" };
    expect(ghCommand(["issue", "list"], env)).toEqual([process.execPath, [CLI, "issue", "list"]]);
    expect(ghCommand(["api", "user"], env)[0]).toBe("gh");
    expect(ghCommand(["run", "list"], env)[0]).toBe("gh");
    expect(ghCommand(["issue", "create"], env)[0]).toBe("gh");
  });
});

// The class of fault this file ends: a GraphQL call in the cloud fails and reads as "nothing there".
describe("no direct GraphQL call of gh in the plugin's code", () => {
  const OWN = {
    "scripts/lib/gh.js": "the switch itself",
    "scripts/gh-rest.js": "gh api only",
    "mcp-server/ship/lib/github.js": "the ship's own transport, REST in the cloud",
    "mcp-server/ship/lib/ci-workflow-guard.js": "gh api and gh workflow only",
    "scripts/post-merge-watcher.js": "gh run only, REST in gh itself",
    "scripts/secret-inventory.js": "gh secret, a tool for the computer",
    "scripts/home-backup.js": "backs up the computer's home folder",
  };
  const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === "node_modules" || e.name === "evals" || e.name === "vendor") return [];
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.(m|c)?js$/.test(e.name) && !/\.test\.js$/.test(e.name) ? [p] : [];
  });

  test("every caller goes through ghCommand", () => {
    const direct = /["']gh["'],\s*(?:\[\s*["'](?:issue|pr|label|repo)["']|args\b)/;
    const bad = files(ROOT).map((f) => [path.relative(ROOT, f).split(path.sep).join("/"), fs.readFileSync(f, "utf8")])
      .filter(([rel, text]) => !OWN[rel] && direct.test(text)).map(([rel]) => rel);
    expect(bad).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("gh-rest.js against a stand-in for GitHub's REST API", () => {
  let dir;
  const answers = (map) => fs.writeFileSync(path.join(dir, "answers.json"), JSON.stringify(map));
  const rest = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, FAKE: dir } });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "gh-rest-"));
    fs.writeFileSync(path.join(dir, "gh"), `#!${process.execPath}
const fs = require("fs"); const a = process.argv.slice(2); const dir = process.env.FAKE;
fs.appendFileSync(dir + "/calls", a[3] + "\\n");
const map = JSON.parse(fs.readFileSync(dir + "/answers.json", "utf8"));
const hit = map[a[3]];
if (hit === undefined) { process.stderr.write("gh: HTTP 403\\n"); process.exit(1); }
process.stdout.write(JSON.stringify(hit));\n`);
    fs.chmodSync(path.join(dir, "gh"), 0o755);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const issue = (n, over = {}) => ({ number: n, title: `t${n}`, state: "open", html_url: `u/${n}`, user: { login: "a" }, labels: [{ name: "x" }], ...over });
  const R = "repos/{owner}/{repo}";

  test("issues without the pull requests GitHub mixes in, over more than one page", () => {
    answers({
      [`${R}/issues?state=open&per_page=100&page=1`]: Array.from({ length: 100 }, (_, i) => issue(i + 1, i % 2 ? { pull_request: {} } : {})),
      [`${R}/issues?state=open&per_page=100&page=2`]: [issue(101)],
    });
    const out = JSON.parse(rest("issue", "list", "--limit", "500", "--json", "number,state,labels").stdout);
    expect(out).toHaveLength(51);
    expect(out.at(-1)).toMatchObject({ number: 101, state: "OPEN", labels: [{ name: "x" }] });
  });

  test("merged pull requests are told from closed ones", () => {
    const pr = (n, merged) => ({ ...issue(n), state: "closed", merged_at: merged, merge_commit_sha: "m", head: { ref: `b${n}`, sha: `h${n}` }, base: { ref: "main", sha: "b" } });
    answers({ [`${R}/pulls?state=closed&per_page=100&page=1`]: [pr(1, null), pr(2, "2026-01-01")], [`${R}/pulls?state=all&per_page=100&page=1`]: [pr(1, null), pr(2, "2026-01-01")] });
    expect(JSON.parse(rest("pr", "list", "--state", "merged", "--json", "number,headRefOid").stdout)).toEqual([{ number: 2, headRefOid: "h2" }]);
    expect(JSON.parse(rest("pr", "list", "--state=all", "--json", "state").stdout)).toEqual([{ state: "CLOSED" }, { state: "MERGED" }]);
  });

  test("a refused call is exit 1 and unknown, never an empty list", () => {
    answers({});
    const r = rest("issue", "list", "--json", "number");
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/unknown, not empty/);
  });

  test("a page that fails after a good one fails the whole list", () => {
    answers({ [`${R}/issues?state=open&per_page=100&page=1`]: Array.from({ length: 100 }, (_, i) => issue(i + 1)) });
    expect(rest("issue", "list", "--limit", "500", "--json", "number").status).toBe(1);
  });

  test("pr checks reads every page of runs and statuses; a page that fails is unknown", () => {
    const sha = "h1";
    const run = (n, conclusion = "success") => ({ id: n, name: `c${n}`, status: "completed", conclusion });
    const st = (n, state = "success") => ({ id: n, context: `s${n}`, state });
    const list = (n, f) => Array.from({ length: n }, (_, i) => f(i));
    const pr = { ...issue(7), head: { ref: "b", sha }, base: { ref: "main", sha: "b" } };
    const all = {
      [`${R}/pulls/7`]: pr,
      [`${R}/commits/${sha}/check-runs?per_page=100&page=1`]: { total_count: 101, check_runs: list(100, run) },
      [`${R}/commits/${sha}/check-runs?per_page=100&page=2`]: { total_count: 101, check_runs: [run(100, "failure")] },
      [`${R}/commits/${sha}/status?per_page=100&page=1`]: { total_count: 101, statuses: list(100, st) },
      [`${R}/commits/${sha}/status?per_page=100&page=2`]: { total_count: 101, statuses: [st(100, "failure")] },
    };
    answers(all);
    const red = JSON.parse(rest("pr", "checks", "7", "--json", "name,bucket").stdout).filter((c) => c.bucket === "fail").map((c) => c.name);
    expect(red).toEqual(["c100", "s100"]);
    for (const kind of ["check-runs", "status"]) {
      const { [`${R}/commits/${sha}/${kind}?per_page=100&page=2`]: _gone, ...rest1 } = all;
      answers(rest1);
      expect(rest("pr", "checks", "7", "--json", "name,bucket").status).toBe(1);
    }
    answers({ ...all, [`${R}/commits/${sha}/status?per_page=100&page=2`]: { total_count: 101, statuses: [] } });
    expect(rest("pr", "checks", "7", "--json", "name,bucket").status).toBe(1);
  });

  test("a field REST cannot tell is null and named", () => {
    answers({ [`${R}/issues/7`]: issue(7) });
    const r = rest("issue", "view", "7", "--json", "number,projectItems");
    expect(JSON.parse(r.stdout)).toEqual({ number: 7, projectItems: null });
    expect(r.stderr).toMatch(/projectItems/);
  });

  test("writing stays with its owners", () => {
    answers({});
    expect(rest("issue", "create", "--title", "x").status).toBe(1);
    expect(rest("pr", "merge", "1").status).toBe(1);
    expect(fs.existsSync(path.join(dir, "calls"))).toBe(false);
    expect(execFileSync(process.execPath, [CLI, "--help"], { encoding: "utf8" })).toMatch(/issue list/);
  });
});
