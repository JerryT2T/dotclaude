import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { cloudRulesStep } from "./cloud-rules.js";
import { dirtyState } from "./git.js";

const REL = ".claude/rules/devops.md";
const tmp = [];
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", windowsHide: true }).trim();

/** A repo with one commit on main and a feature branch one commit ahead. */
function repo() {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ship-cr-")));
  tmp.push(d);
  git(d, "init", "-q", "-b", "main");
  git(d, "config", "user.email", "t@t.t");
  git(d, "config", "user.name", "t");
  fs.writeFileSync(path.join(d, "a.txt"), "a\n");
  git(d, "add", "."); git(d, "commit", "-qm", "init");
  git(d, "checkout", "-qb", "feat/x");
  fs.writeFileSync(path.join(d, "b.txt"), "b\n");
  git(d, "add", "."); git(d, "commit", "-qm", "feat: b");
  return d;
}
afterEach(() => { while (tmp.length) fs.rmSync(tmp.pop(), { recursive: true, force: true }); });

describe("ship_preflight cloud rules check (report only)", () => {
  test("clean tree, branch ahead: nothing is written or committed, the missing file is reported (#1321)", () => {
    const d = repo();
    const head = git(d, "rev-parse", "HEAD");
    const res = cloudRulesStep({ cwd: d, state: dirtyState({ cwd: d }), ahead: 1, blocked: false });
    expect(res).toMatchObject({ name: "cloud-rules", ok: true, file: REL, missing: true, committed: false, staged: false });
    expect(res.warning).toContain(REL);
    expect(res.warning).toMatch(/separate commit or PR/);
    expect(git(d, "rev-parse", "HEAD")).toBe(head);
    expect(git(d, "log", "--format=%H", "main..HEAD", "--", REL)).toBe("");
    expect(git(d, "status", "--porcelain")).toBe("");
    expect(fs.existsSync(path.join(d, REL))).toBe(false);
  });

  test("tracked edits waiting: the file is neither staged nor added to the work commit's list", () => {
    const d = repo();
    fs.writeFileSync(path.join(d, "a.txt"), "changed\n");
    const state = dirtyState({ cwd: d });
    const res = cloudRulesStep({ cwd: d, state, ahead: 1, blocked: false });
    expect(res).toMatchObject({ staged: false, committed: false, missing: true });
    expect(state.modified).not.toContain(REL);
    expect(git(d, "diff", "--cached", "--name-only")).toBe("");
    expect(git(d, "log", "-1", "--format=%s")).toBe("feat: b");
  });

  test("an out-of-date file is reported as outdated and left as it is", () => {
    const d = repo();
    fs.mkdirSync(path.join(d, ".claude", "rules"), { recursive: true });
    fs.writeFileSync(path.join(d, REL), "# my own rules\n");
    git(d, "add", REL); git(d, "commit", "-qm", "docs: own rules");
    const res = cloudRulesStep({ cwd: d, state: dirtyState({ cwd: d }), ahead: 2, blocked: false });
    expect(res).toMatchObject({ missing: false, outdated: true });
    expect(res.warning).toMatch(/out of date/);
    expect(fs.readFileSync(path.join(d, REL), "utf8")).toBe("# my own rules\n");
  });

  test("nothing to ship, a blocked ship, untracked files or the switch off: nothing is reported or written", () => {
    const d = repo();
    const state = dirtyState({ cwd: d });
    expect(cloudRulesStep({ cwd: d, state, ahead: 0, blocked: false })).toBeNull();
    expect(cloudRulesStep({ cwd: d, state, ahead: 1, blocked: true })).toBeNull();
    fs.writeFileSync(path.join(d, "new.txt"), "n\n");
    expect(cloudRulesStep({ cwd: d, state: dirtyState({ cwd: d }), ahead: 1, blocked: false })).toBeNull();
    fs.rmSync(path.join(d, "new.txt"));
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(d, ".claude", "devops-config.json"), JSON.stringify({ cloud: { rulesFile: false } }));
    git(d, "add", "-f", ".claude/devops-config.json"); git(d, "commit", "-qm", "chore: cfg");
    expect(cloudRulesStep({ cwd: d, state: dirtyState({ cwd: d }), ahead: 2, blocked: false })).toBeNull();
    expect(fs.existsSync(path.join(d, REL))).toBe(false);
  });

  test("a repo that ignores .claude/rules is left alone", () => {
    const d = repo();
    fs.writeFileSync(path.join(d, ".gitignore"), ".claude/\n");
    git(d, "add", ".gitignore"); git(d, "commit", "-qm", "chore: ignore");
    expect(cloudRulesStep({ cwd: d, state: dirtyState({ cwd: d }), ahead: 2, blocked: false })).toBeNull();
    expect(fs.existsSync(path.join(d, REL))).toBe(false);
  });

  test("a folder that is no git repo is never written into", () => {
    const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ship-cr-nogit-")));
    tmp.push(d);
    const res = cloudRulesStep({ cwd: d, state: { dirty: false, modified: [], untracked: [] }, ahead: 1, blocked: false, mode: "none" });
    expect(res).toBeNull();
    expect(fs.existsSync(path.join(d, ".claude"))).toBe(false);
  });
});
