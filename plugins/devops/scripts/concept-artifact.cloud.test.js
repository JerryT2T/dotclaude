import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// A replaced cloud container: fresh clone, empty home, the artifact page still
// live with a submitted decision. The pickup must find the concept again.
const require = createRequire(import.meta.url);
const A = require("./concept-artifact.js");
const { openArtifactConcepts } = require("../hooks/lib/concept-armed.js");
const visibility = require("./lib/repo-visibility.js");
const realAsk = visibility.ask;

const URL = "https://claude.ai/artifact/PSQCR843phfF1A5ycAYEPx";
const PAGE = "docs/concepts/plan.html";
const ENV = ["CLAUDE_CODE_REMOTE", "CLAUDE_CODE_REMOTE_SESSION_ID", "DEVOPS_PROJECT_FILES"];
let dir, saved;

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e.x", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

beforeEach(() => {
  visibility.forget();
  visibility.ask = () => "PRIVATE";
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "concept-cloud-"));
  process.env.CLAUDE_CODE_REMOTE = "true";
  process.env.CLAUDE_CODE_REMOTE_SESSION_ID = "cse_one";
  process.env.DEVOPS_PROJECT_FILES = path.join(dir, "absent");
});
afterEach(() => {
  visibility.ask = realAsk;
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** An origin with a work branch, and a first container that published the page. */
function firstContainer() {
  const origin = path.join(dir, "origin.git");
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  const one = clone("one");
  git(one, "checkout", "-q", "-b", "main");
  fs.writeFileSync(path.join(one, ".gitignore"), ".claude/concepts/\n");
  git(one, "add", "-A"); git(one, "commit", "-qm", "init"); git(one, "push", "-q", "origin", "main");
  git(one, "checkout", "-q", "-b", "claude/thread-x");
  fs.mkdirSync(path.join(one, "docs", "concepts"), { recursive: true });
  fs.writeFileSync(path.join(one, PAGE), "<html></html>");
  const rec = A.record({ page: PAGE, url: URL, root: one });
  return { one, rec };
}
function clone(name, at = "") {
  const to = path.join(dir, name, at || "repo");
  git(dir, "clone", "-q", path.join(dir, "origin.git"), to);
  return to;
}
/** The container goes; only what was pushed comes back. */
function nextContainer(one, branch = "claude/thread-x") {
  git(one, "add", "-A"); git(one, "commit", "-qm", "concept"); git(one, "push", "-q", "origin", "claude/thread-x");
  fs.rmSync(path.join(dir, "one"), { recursive: true, force: true });
  const two = clone("two");
  if (branch !== "main") git(two, "checkout", "-q", branch);
  return two;
}
function submissions(two) {
  const file = path.join(two, "..", "subs.txt");
  fs.writeFileSync(file, JSON.stringify({ id: "d1", data: { submission_id: "s1", iteration: 1, action: "implement" }, version: 1 }));
  return file;
}

describe("concept record across a replaced cloud container", () => {
  test("without project files the pointer travels on the work branch", () => {
    const { one, rec } = firstContainer();
    expect(rec.next).toContain("docs/concepts/plan.artifact.json");
    expect(rec.next).not.toContain("CronCreate");
    const two = nextContainer(one);
    expect(openArtifactConcepts(two)).toEqual([{ slug: "plan", url: URL }]);
    const out = A.digest({ page: PAGE, submissions: submissions(two), session: "s", root: two });
    expect(out.record).toBe(URL);
    expect(out.markIds).toBe("d1");
  });

  test.each([["public", "PUBLIC"], ["unknown", null]])("a %s repo never gets the link (#1490)", (_name, answer) => {
    visibility.ask = () => answer;
    const { one, rec } = firstContainer();
    expect(fs.readdirSync(path.join(one, "docs", "concepts"))).toEqual(["plan.html"]);
    expect(rec.ok).toBe(true);
    expect(rec.next).toContain("never commit it");
    expect(rec.next).not.toContain("Commit and push");
  });

  test("in a thread it lives in the project files, processed ids and implement order included", () => {
    process.env.DEVOPS_PROJECT_FILES = path.join(dir, "shared");
    fs.mkdirSync(process.env.DEVOPS_PROJECT_FILES);
    const { one } = firstContainer();
    expect(fs.existsSync(path.join(one, "docs", "concepts", "plan.artifact.json"))).toBe(false);
    A.mark({ page: PAGE, ids: "old1", root: one });
    const two = nextContainer(one, "main"); // the branch is not checked out again: the session id finds it
    expect(openArtifactConcepts(two)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(two, ".claude", "concepts", "plan", "artifact.json"), "utf8")).processed).toEqual(["old1"]);
  });

  test("another thread on another branch does not take it over", () => {
    process.env.DEVOPS_PROJECT_FILES = path.join(dir, "shared");
    fs.mkdirSync(process.env.DEVOPS_PROJECT_FILES);
    const { one } = firstContainer();
    const two = nextContainer(one, "main");
    process.env.CLAUDE_CODE_REMOTE_SESSION_ID = "cse_other";
    expect(openArtifactConcepts(two)).toEqual([]);
  });

  test("a closed concept stays closed", () => {
    const { one } = firstContainer();
    A.close({ page: PAGE, root: one });
    expect(openArtifactConcepts(nextContainer(one))).toEqual([]);
  });

  test("on the computer no pointer is written", () => {
    delete process.env.CLAUDE_CODE_REMOTE;
    const { one, rec } = firstContainer();
    expect(fs.existsSync(path.join(one, "docs", "concepts", "plan.artifact.json"))).toBe(false);
    expect(rec.next).toContain("CronCreate");
  });
});
