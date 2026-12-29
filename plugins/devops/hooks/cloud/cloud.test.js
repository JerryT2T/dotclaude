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
    expect(start.context).not.toContain("First start of the devops plugin"); // on Windows the hook may still name a missing Git Bash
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

describe("cloud: effort of a new thread", () => {
  const profile = (v) => ({ ".claude/devops-cloud.json": JSON.stringify({ channel: "alpha", ...v }) });
  const on = world({ files: profile({ threadEffort: "by-task" }) });
  const off = world({ files: profile({ threadEffort: "off" }) });
  const bare = world({ repos: [] });
  const local = world({ remote: false, files: profile({ threadEffort: "by-task" }) });
  const project = { env: { CLAUDE_CODE_PROJECTS_SESSION: "1" } };
  const ask = (w, o = project) => w.run("UserPromptSubmit", { prompt: wake("ok") }, o).context;

  test("set in the repo: said once with the distribution and its ground, again after a compaction", () => {
    expect(ask(on, {})).not.toContain("[thread-effort]");
    const c = ask(on);
    expect(c).toContain("`threadEffort: by-task`");
    expect(c).toContain("`high` for a feature across several areas");
    expect(c).toContain("wins, for that task");
    expect(ask(on)).not.toContain("[thread-effort]");
    on.run("SessionStart", { source: "compact" }, project);
    expect(ask(on)).toContain("[thread-effort]");
  });
  test("switched off in the repo: not a word", () => {
    expect(ask(off)).not.toContain("[thread-effort]");
  });
  test("no file: the plugin's default, named as such and never as the person's wish", () => {
    const c = ask(bare);
    expect(c).toContain("`high` for a feature across several areas");
    expect(c).toContain("a default of the devops plugin");
    expect(c).toContain("no message of the person");
  });
  test("on the person's computer: nothing", () => {
    expect(ask(local, { ...project, cwd: local.repo })).not.toContain("[thread-effort]");
  });
  test("the setting and the cloud profile know the same values", () => {
    const { VALUES } = require("../lib/thread-effort.js");
    expect([...require("../lib/devops-config.js").SCHEMA.threadEffort.mode.values]).toEqual([...VALUES]);
    expect([...require("../lib/cloud-profile.js").KEYS.threadEffort]).toEqual([...VALUES]);
  });
});

describe("cloud: later", () => {
  const w = world();
  const cron = (prompt) => w.run("PreToolUse", { tool_name: "CronCreate", tool_input: { cron: "0 0 1 1 *", recurring: false, prompt } });

  test("the container's rules are said at the start", () => {
    const r = w.run("SessionStart", { source: "startup" }, { env: { CLAUDE_CODE_PROJECTS_SESSION: "1" } });
    expect(r.context).toContain("[cloud] This session runs in a claude.ai cloud container");
    expect(r.context).toContain("mcp__hearthbot__request_decision");
  });

  test("a far devops timer is refused, after a refused send_later without a way", () => {
    expect(cron("AUTONOMOUS_RESUME: x").stderr).toContain("send_later");
    const post = w.run("PostToolUse", { tool_name: "mcp__claude-code-remote__send_later", tool_input: {}, tool_response: { error: "persistent_session_binding_mismatch" } });
    expect(post.context).toContain("Do not retry");
    const r = cron("AUTONOMOUS_RESUME: x");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("Nothing can wake this session later");
  });

  test("the same wake-up delivered twice starts one run", () => {
    const p = '<wake reason="scheduled"><project id="chan_sim" type="project"><relay from="scheduler"><note>AUTONOMOUS_RESUME: go on wakeId=abc1234567</note></relay></project></wake>';
    expect(w.prompt(p).context).not.toContain("DUPLICATE");
    expect(w.prompt(p).context).toContain("DUPLICATE");
  });
});

describe("cloud: collect mode in a thread", () => {
  const w = world();
  test("a note is stored and confirmed in the thread, not blocked out of sight", () => {
    const B = require("../lib/batch-state.js");
    B.activate(w.repo, {});
    const r = w.prompt(wake("der Knopf ist zu klein"));
    expect(r.stdout).not.toContain('"decision":"block"');
    expect(r.context).toContain("this prompt is a NOTE and already stored");
    expect(B.readNotes(w.repo).map((n) => n.text)).toEqual(["der Knopf ist zu klein"]);
  });
});

describe("cloud: the week in the budget line", () => {
  const w = world();
  const store = (pct) => fs.writeFileSync(path.join(w.home, ".claude", "usage-live.json"), JSON.stringify({ timestamp: new Date().toISOString(), session: null, weekly: { pct, resetInMinutes: 4000 }, plan: null, source: "cli" }));
  test("said once the reading is there, again at the next ten percent", () => {
    fs.mkdirSync(path.join(w.home, ".claude"), { recursive: true });
    expect(w.prompt(wake("ok")).context).not.toContain("[budget]");
    store(54);
    expect(w.prompt(wake("ok")).context).toContain("[budget] plan unknown · week 54% → free");
    store(55);
    expect(w.prompt(wake("ok")).context).not.toContain("[budget]");
    store(61);
    expect(w.prompt(wake("ok")).context).toContain("week 61%");
  });
});

describe("on the person's computer nothing of this exists", () => {
  const w = world({ remote: false });
  test("no cloud block, no timer rule, a note is blocked as before", () => {
    const start = w.run("SessionStart", { source: "startup" }, { cwd: w.repo, env: { CLAUDE_CODE_PROJECTS_SESSION: "1" } });
    expect(start.context).not.toContain("[cloud]");
    expect(w.run("PreToolUse", { tool_name: "CronCreate", tool_input: { cron: "0 0 1 1 *", recurring: false, prompt: "AUTONOMOUS_RESUME: x" } }, { cwd: w.repo }).code).toBe(0);
    require("../lib/batch-state.js").activate(w.repo, {});
    expect(w.prompt(wake("der Knopf ist zu klein"), { cwd: w.repo }).stdout).toContain('"decision":"block"');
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

describe("cloud: a scheduled task that asks for no card (#1448)", () => {
  const w = world();
  beforeAll(() => { w.git(w.repo, "switch", "-q", "-c", "claude/run"); w.git(w.repo, "reflog", "expire", "--expire=now", "--all"); });
  /** One turn: the prompt, one tool call, the end. */
  const turn = (text) => {
    w.prompt(text);
    w.run("PostToolUse", { tool_name: "Bash", tool_input: { command: "ls" }, tool_response: { stdout: "" } });
    const r = w.run("Stop", { stop_hook_active: false });
    return r.stdout + r.stderr;
  };

  test("ends on its own result; the same run without the words owes the card", () => {
    expect(turn("Check the feeds. No completion card.")).not.toMatch(/completion card required/i);
    expect(turn("Check the feeds.")).toMatch(/completion card required/i);
  });

  test("a run that committed work owes the card, the clean tree does not hide it", () => {
    fs.writeFileSync(path.join(w.repo, "new.txt"), "x");
    w.git(w.repo, "add", "-A");
    w.git(w.repo, "commit", "-q", "-m", "feat: x");
    expect(turn("Fix the feed. No completion card.")).toMatch(/completion card required/i);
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
