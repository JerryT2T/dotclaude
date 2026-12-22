import { test, expect, vi, afterEach } from "vitest";
import { createRequire } from "module";
import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "child_process";

const require = createRequire(import.meta.url);
const { parseArgs, changedSkills, selectCases, failuresIn, undecidedIn, changedFiles, main } = require("./ship-gate.js");

const tmps = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function evalsRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-root-"));
  tmps.push(root);
  const mk = (id, tags) => {
    const d = path.join(root, id);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, "case.yaml"), `name: ${path.basename(id)}\n`);
    fs.writeFileSync(path.join(d, "prompt.md"), `---\ntags: [${tags}]\n---\n\nhi\n`);
  };
  mk("skills/do-learn/a", "skill-body, learned");
  mk("skills/do-learn/b", "skill-body");
  mk("skills/auto-fix/c", "learned");
  return root;
}

const SKILL_DIFF = () => ["plugins/devops/skills/do-learn/SKILL.md"];

test("changedSkills maps only skill folders", () => {
  expect(changedSkills(["plugins/devops/skills/do-learn/SKILL.md", "plugins/devops/skills/do-learn/deep-knowledge/x.md", "plugins/devops/hooks/a.js", "README.md"])).toEqual(["do-learn"]);
});

test("selectCases keeps learned cases of touched skills only", () => {
  expect(selectCases(["do-learn"], evalsRoot())).toEqual(["skills/do-learn/a"]);
});

test("covers: selects a learned case by a changed path outside its skill", () => {
  const root = evalsRoot();
  const d = path.join(root, "delegation/x");
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "case.yaml"), "name: x\n");
  fs.writeFileSync(path.join(d, "prompt.md"), "---\ntags: [learned]\ncovers: [plugins/devops/hooks/]\n---\n\nhi\n");
  expect(selectCases([], root, ["plugins\\devops\\hooks\\a.js"])).toEqual(["delegation/x"]);
  expect(selectCases([], root, ["README.md"])).toEqual([]);
});

test("changedFiles counts an untracked file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-git-"));
  tmps.push(dir);
  const g = (...a) => spawnSync("git", ["-C", dir, ...a], { encoding: "utf8" });
  g("init", "-q"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
  g("commit", "-q", "--allow-empty", "-m", "i");
  fs.writeFileSync(path.join(dir, "new.md"), "x");
  expect(changedFiles("HEAD", dir)).toEqual(["new.md"]);
});

test("nothing applies -> exit 0, no run", () => {
  const run = vi.fn();
  vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main([], { changedFiles: () => ["docs/x.md"], root: evalsRoot(), runCases: run })).toBe(0);
  expect(run).not.toHaveBeenCalled();
});

test("--dry-run prints the selection and runs nothing", () => {
  const run = vi.fn();
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(["--dry-run"], { changedFiles: SKILL_DIFF, root: evalsRoot(), runCases: run })).toBe(0);
  expect(run).not.toHaveBeenCalled();
  expect(log.mock.calls[0][0]).toContain("skills/do-learn/a");
});

test("a failure that passes on its rerun exits 0", () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const run = vi.fn().mockReturnValueOnce(new Map([["skills/do-learn/a", ["g"]]])).mockReturnValueOnce(new Map());
  expect(main(["--out", os.tmpdir()], { changedFiles: SKILL_DIFF, root: evalsRoot(), runCases: run })).toBe(0);
  expect(run).toHaveBeenCalledTimes(2);
});

test("a case failing twice -> exit 1 with one line per case", () => {
  const err = vi.spyOn(console, "error").mockImplementation(() => {});
  const run = vi.fn().mockReturnValue(new Map([["skills/do-learn/a", ["rule-in-project"]]]));
  expect(main(["--out", os.tmpdir()], { changedFiles: SKILL_DIFF, root: evalsRoot(), runCases: run })).toBe(1);
  expect(err).toHaveBeenCalledTimes(1);
  expect(err.mock.calls[0][0]).toContain("skills/do-learn/a");
});

test("null grades never count as failures", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-res-"));
  tmps.push(dir);
  fs.writeFileSync(path.join(dir, "r.json"), JSON.stringify({ case: "x", grades: { a: null, b: true } }));
  fs.writeFileSync(path.join(dir, "r2.json"), JSON.stringify({ case: "y", grades: { a: false, b: null } }));
  expect([...failuresIn(dir)]).toEqual([["y", ["a"]]]);
});

test("a case nobody could grade is named as undecided, never counted as passed", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "gate-und-"));
  tmps.push(out);
  const run = (ids, dir) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "r.json"), JSON.stringify({ case: ids[0], timedOut: true, exitCode: null, grades: { a: null } }));
    return failuresIn(dir);
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(["--out", out], { changedFiles: SKILL_DIFF, root: evalsRoot(), runCases: run })).toBe(0);
  const text = log.mock.calls.map((c) => c[0]).join("\n");
  expect(text).toContain("0 of 1 learned eval case(s) passed");
  expect(text).toContain("UNDECIDED, not tested: skills/do-learn/a (timeout)");
  expect(undecidedIn(path.join(out, "run1"))).toHaveLength(1);
});

test("a rerun that times out is undecided, not passed", () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "gate-rerun-"));
  tmps.push(out);
  const run = (ids, dir) => {
    fs.mkdirSync(dir, { recursive: true });
    const first = dir.endsWith("run1");
    fs.writeFileSync(path.join(dir, "r.json"), JSON.stringify({ case: ids[0], timedOut: !first, exitCode: first ? 0 : null, grades: { a: first ? false : null } }));
    return failuresIn(dir);
  };
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(["--out", out], { changedFiles: SKILL_DIFF, root: evalsRoot(), runCases: run })).toBe(0);
  const text = log.mock.calls.map((c) => c[0]).join("\n");
  expect(text).toContain("0 of 1 learned eval case(s) passed");
  expect(text).toContain("UNDECIDED, not tested: skills/do-learn/a (timeout)");
});

test("parseArgs rejects unknown flags", () => {
  expect(() => parseArgs(["--nope"])).toThrow();
  expect(parseArgs(["--base", "main"]).base).toBe("main");
});

test("isolatedPluginCopy: copies the tree outside the repo, without node_modules and results", () => {
  const { isolatedPluginCopy } = require("./ship-gate.js");
  const src = fs.mkdtempSync(path.join(os.tmpdir(), "gate-src-"));
  fs.mkdirSync(path.join(src, "skills", "x"), { recursive: true });
  fs.mkdirSync(path.join(src, "node_modules", "dep"), { recursive: true });
  fs.mkdirSync(path.join(src, "evals", "results", "old"), { recursive: true });
  fs.writeFileSync(path.join(src, "skills", "x", "SKILL.md"), "uncommitted");
  fs.writeFileSync(path.join(src, "node_modules", "dep", "a.js"), "x");
  fs.writeFileSync(path.join(src, "evals", "results", "old", "r.json"), "{}");
  const copy = isolatedPluginCopy(src);
  try {
    expect(copy.dir.replace(/\\/g, "/")).toMatch(/plugins\/devops$/);
    expect(fs.readFileSync(path.join(copy.dir, "skills", "x", "SKILL.md"), "utf8")).toBe("uncommitted");
    expect(fs.existsSync(path.join(copy.dir, "node_modules"))).toBe(false);
    expect(fs.existsSync(path.join(copy.dir, "evals", "results"))).toBe(false);
  } finally {
    copy.cleanup();
    fs.rmSync(src, { recursive: true, force: true });
  }
  expect(fs.existsSync(copy.dir)).toBe(false);
});
