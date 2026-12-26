import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createWorld, wake } = require("./cloud-sim.js");

/** A world per describe block: creating one costs several git processes. */
function world(opts) {
  const ref = {};
  beforeAll(() => { Object.assign(ref, createWorld(opts)); });
  afterAll(() => ref.dispose && ref.dispose());
  return ref;
}

describe("cloud: the session starts above the clone", () => {
  const w = world({ files: { ".claude/delegation.json": '{"mode":"off"}', ".claude/skills/do-ship/reference.md": "# Override\nRepo rule 4711.\n" } });

  test("an edit on main is blocked with a remedy that works in a container", () => {
    const r = w.edit(path.join(w.repo, "README.md"));
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("switch -c <branch> origin/main");
    expect(r.stderr).not.toContain("EnterWorktree tool");
    expect(r.stderr).not.toContain("which other sessions may share");
  });

  test("the block is the same from inside the repo", () => {
    expect(w.edit(path.join(w.repo, "README.md"), { cwd: w.repo }).stderr).toBe(w.edit(path.join(w.repo, "README.md")).stderr);
  });

  test("git commit on main is blocked, the remedy is a branch switch", () => {
    const r = w.bash(`cd ${path.basename(w.repo)} && git commit -m x`);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("switch -c <branch> origin/main");
    expect(r.stderr).not.toContain("worktree add");
  });

  test("a file outside every repo stays editable", () => {
    expect(w.edit(path.join(w.start, "notes.md")).code).toBe(0);
  });

  test("a throwaway repo in the scratchpad is not guarded", () => {
    const scratch = path.join(w.tmp, "scratchpad", "try");
    fs.mkdirSync(scratch, { recursive: true });
    w.git(scratch, "init", "-q", "-b", "main");
    w.git(scratch, "commit", "-q", "--allow-empty", "-m", "x");
    expect(w.edit(path.join(scratch, "a.txt")).code).toBe(0);
  });

  test("a ship order is recognised like inside the repo", () => {
    const out = w.prompt(wake("ship it"));
    expect(out.context).toContain('Skill("devops:do-ship")');
  });

  test("project files are read: delegation switch", () => {
    expect(w.run("SessionStart", { source: "startup" }).context).toContain("[delegation] off (.claude/delegation.json)");
  });

  test("project files are read: skill override", () => {
    const r = w.run("PreToolUse", { tool_name: "Skill", tool_input: { skill: "devops:do-ship" } });
    const post = w.run("PostToolUse", { tool_name: "Skill", tool_input: { skill: "devops:do-ship" }, tool_response: "" });
    expect(r.context + post.context).toContain("4711");
  });

  test("on the working branch edits pass", () => {
    w.git(w.repo, "switch", "-q", "-c", "claude/x");
    expect(w.edit(path.join(w.repo, "README.md")).code).toBe(0);
    w.git(w.repo, "switch", "-q", "main");
  });
});

describe("cloud: first start", () => {
  const w = world();
  let start;
  beforeAll(() => { start = w.run("SessionStart", { source: "startup" }); });

  test("no setup offer, no machine wording, no worktree order", () => {
    expect(start.code).toBe(0);
    expect(start.context).not.toContain("ss.setup.firstrun");
    expect(start.context).not.toContain("EnterWorktree");
    expect(start.context).not.toContain("other sessions may share");
  });

  test("names the branch rule for a container", () => {
    expect(start.context).toContain("this container belongs to this session alone");
    expect(start.context).toContain("switch -c <branch> origin/main");
  });

  test("settings are complete after the first start", () => {
    const s = JSON.parse(fs.readFileSync(path.join(w.home, ".claude", "settings.json"), "utf8"));
    expect(s.permissions.allow).toContain("Edit(~/.claude/devops-concepts/**)");
    expect(s.env.CLAUDE_CODE_THINKING_DISPLAY_UPDATES).toBe("0");
  });

  test("the prompt decides the language, not the container", () => {
    // LANG is what the container image happens to carry.
    const r = w.run("UserPromptSubmit", { prompt: wake("bitte prüfe das und mach dann weiter") }, { env: { LANG: "en_US.UTF-8" } });
    expect(r.context).toContain("[ui-locale: de]");
  });
});

describe("cloud profile in the repo", () => {
  const w = world({ files: { ".claude/devops-cloud.json": '{"channel":"alpha","delegation":"ask","language":"de","threadLocation":"cloud-first","secret":"x"}' } });

  test("the channel switches the thread features on, without a contradicting order", () => {
    const start = w.run("SessionStart", { source: "startup" });
    expect(start.context).toContain("[delegation] ask (.claude/devops-cloud.json)");
    const first = w.prompt(wake("README header update: logo + badges"));
    expect(first.context).toContain("mcp__hearthbot__rename_thread");
    expect(first.context).toContain("open the pull request at once");
    expect(first.context).not.toContain("PRs in this repo are opened by the devops ship step, not by");
    expect(first.context).toContain("[ui-locale: de]");
    const edit = w.edit(path.join(w.repo, "README.md"));
    expect(edit.stderr).not.toContain("worktree add");
    w.git(w.repo, "switch", "-q", "-c", "claude/x");
    const post = w.run("PostToolUse", { tool_name: "Edit", tool_input: { file_path: path.join(w.repo, "README.md") }, tool_response: {} });
    expect(post.context).toContain("render_completion_card");
  });

  test("a question goes on a card", () => {
    const r = w.run("PreToolUse", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Q?", header: "h", options: [{ label: "a", description: "b" }, { label: "c", description: "d" }] }] } });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("mcp__hearthbot__request_decision");
  });
});

describe("the profile has no effect on the person's computer", () => {
  const w = world({ remote: false, files: { ".claude/devops-cloud.json": '{"channel":"alpha","delegation":"off"}' } });
  test("channel and delegation stay the computer's", () => {
    const start = w.run("SessionStart", { source: "startup" }, { cwd: w.repo });
    expect(start.context).toContain("[delegation] auto (default)");
    expect(w.prompt(wake("ok"), { cwd: w.repo }).context).not.toContain("rename_thread");
  });
});

describe("cloud: two clones", () => {
  const w = world({ repos: ["one", "two"] });

  test("nothing is guessed, the start says so once", () => {
    const r = w.run("SessionStart", { source: "startup" });
    expect(r.context).toContain("2 repositories");
    expect(r.context).toContain("one");
    expect(r.context).toContain("two");
  });

  test("the touched file decides: both mains are guarded", () => {
    for (const root of Object.values(w.roots)) {
      const r = w.edit(path.join(root, "README.md"));
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(root.replace(/\\/g, "/"));
    }
    // also from inside the other clone
    expect(w.edit(path.join(w.roots.two, "README.md"), { cwd: w.roots.one }).code).toBe(2);
  });
});

describe("the same world on the person's computer keeps today's behaviour", () => {
  const w = world({ remote: false });

  test("inside the repo: the worktree remedy", () => {
    const r = w.edit(path.join(w.repo, "README.md"), { cwd: w.repo });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Call the EnterWorktree tool");
    expect(r.stderr).toContain("which other sessions may share");
  });

  test("a collecting folder above the repo is not resolved to a repo", () => {
    expect(w.edit(path.join(w.repo, "README.md")).code).toBe(0);
    expect(w.prompt("ship it").context).not.toContain('Skill("devops:do-ship")');
  });

  test("first start: setup offer and worktree rule as before", () => {
    const r = w.run("SessionStart", { source: "startup" }, { cwd: w.repo });
    expect(r.context).toContain("[ss.setup.firstrun] First start of the devops plugin on this machine.");
    expect(r.context).toContain("move into your own worktree");
    expect(r.context).not.toContain("container");
  });
});
