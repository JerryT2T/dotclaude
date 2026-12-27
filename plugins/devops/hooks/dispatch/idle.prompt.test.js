import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Every prompt starts all UserPromptSubmit modules; dispatch/idle.js spares the
 * worker of those with nothing to do. The promise: the reply is the same with
 * and without that check, and a prompt a module does act on still reaches it.
 */
const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DISPATCH = path.join(HERE, "dispatch.js");
const { dropIdle, IDLE_CAPABLE } = require("./idle");
const HOOKS = path.resolve(HERE, "..");
const mod = (name) => ({ name, file: path.join(HOOKS, "user-prompt-submit", `${name}.js`) });
const PROMPT_IDLE = [...IDLE_CAPABLE].filter((n) => n.startsWith("prompt."));

let root, saved;
const sandbox = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "idle-prompt-")));
  const d = { cwd: path.join(dir, "repo"), home: path.join(dir, "home"), tmp: path.join(dir, "tmp"), dir };
  for (const x of [d.cwd, d.home, d.tmp]) fs.mkdirSync(x);
  execFileSync("git", ["init", "-q", "-b", "feat/x"], { cwd: d.cwd });
  return d;
};
const isolated = (d) => ({
  HOME: d.home, USERPROFILE: d.home, TMPDIR: d.tmp, TMP: d.tmp, TEMP: d.tmp, DOTCLAUDE_OS_LOCALE: "en",
  DEVOPS_PROJECT_FILES: path.join(d.dir, "pf"), DOTCLAUDE_GOVERNOR_NO_SPAWN: "1", CLAUDE_CODE_REMOTE: "",
});

beforeEach(() => {
  root = sandbox();
  saved = { ...process.env };
  Object.assign(process.env, isolated(root));
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(root.dir, { recursive: true, force: true });
});

const kept = (hook) => dropIdle(PROMPT_IDLE.map(mod), { session_id: "s1", cwd: root.cwd, ...hook }).map((m) => m.name);

describe("dispatch/idle — UserPromptSubmit", () => {
  test("an ordinary prompt wakes none of them", () => {
    // the governor has an adapter on Windows only, the branch guard reads the process's own checkout,
    // the anchor is still to be recorded in a fresh repo (idle.tool.test.js has it stored)
    const own = ["prompt.governor.resume", "prompt.worktree.branch-guard", "prompt.knowledge.anchor"];
    expect(kept({ prompt: "please make the header blue" }).filter((n) => !own.includes(n))).toEqual([]);
  });

  test.each([
    ["prompt.flow.open-url", "Open in default browser: http://localhost:5173/a.html"],
    ["prompt.plugin.scope", "the devops plugin card is wrong"],
    ["prompt.run.contract", "/do-run burn"],
    ["prompt.run.contract", "RUN_BACKLOG_AUTOSTART: go"],
    ["prompt.skill.overrides", "/do-ship"],
    ["prompt.strict.enforce", "strict on"],
    ["prompt.flow.appstart", "start the app"],
    ["prompt.burn.resume", "BURN_TICK: x"],
  ])("%s runs for %j", (name, prompt) => {
    expect(kept({ prompt })).toContain(name);
  });

  test("state on disk wakes its module for any prompt", () => {
    const hook = { prompt: "please go on" };
    fs.mkdirSync(path.join(root.cwd, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(root.cwd, ".claude", "strict-mode.json"), JSON.stringify({ active: true, reason: "on" }));
    expect(kept(hook)).toContain("prompt.strict.enforce");
    require("../lib/hook-hardend").write({ sessionId: "s1", event: "PreToolUse", modules: ["x"] });
    expect(kept(hook)).toContain("prompt.hook.hardend");
    fs.writeFileSync(require("../lib/burn-state").statePath(root.cwd), "{}");
    expect(kept(hook)).toContain("prompt.burn.resume");
    fs.writeFileSync(require("../lib/git-sync-bg").resultFile(root.cwd), "x");
    expect(kept(hook)).toContain("prompt.git.sync");
    fs.unlinkSync(require("../lib/git-sync-bg").resultFile(root.cwd));
    expect(kept(hook)).not.toContain("prompt.git.sync");
    fs.writeFileSync(require("../lib/early-warning").resultFile(root.cwd), "x");
    expect(kept(hook)).toContain("prompt.git.sync");
  });

  test("the reply is the same with and without the check", () => {
    const prompts = ["please make the header blue", "strict on", "make it green", "/do-ship", "start the app", "the devops plugin card is wrong", "thanks"];
    const session = (noIdle) => {
      const d = sandbox();
      const env = { ...process.env, ...isolated(d), CLAUDE_PLUGIN_ROOT: path.resolve(HOOKS, ".."), DEVOPS_DISPATCH_NO_IDLE: noIdle };
      const out = prompts.map((prompt) => {
        const r = spawnSync(process.execPath, [DISPATCH, "UserPromptSubmit"], {
          cwd: d.cwd, env, encoding: "utf8",
          input: JSON.stringify({ session_id: "same", cwd: d.cwd, hook_event_name: "UserPromptSubmit", prompt }),
        });
        return `${r.status} ${r.stdout}${r.stderr}`.replaceAll(path.basename(d.dir), "DIR"); // the name alone: a path may come back with / or JSON-escaped
      });
      fs.rmSync(d.dir, { recursive: true, force: true });
      return out;
    };
    const withCheck = session("");
    expect(withCheck).toEqual(session("1"));
    expect(withCheck[1]).toContain("claude-strict contract");
  }, 60_000);
});
