/**
 * Reproduced hook defects, driven through the real dispatcher with a temp HOME.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DISPATCH = path.join(path.dirname(fileURLToPath(import.meta.url)), "dispatch.js");

let root, home, repo;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "hook-defects-"));
  home = path.join(root, "home");
  repo = path.join(root, "repo");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"enabledPlugins":{"devops@dotclaude":true}}');
  fs.mkdirSync(repo);
  const git = (...a) => execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  git("remote", "add", "origin", path.join(root, "no-remote.git"));
  fs.writeFileSync(path.join(repo, "a.txt"), "a");
});
afterEach(() => {
  // Windows: a detached helper of a hook may still run in the repo. Leftovers in the temp folder are no failure.
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch (e) { if (e.code !== "EBUSY" && e.code !== "EPERM") throw e; }
});

function dispatch(event, payload, { env = {}, args = [] } = {}) {
  const e = { ...process.env, HOME: home, USERPROFILE: home, ...env };
  for (const k of ["CLAUDE_CODE_REMOTE", "CLAUDE_CODE_PROJECTS_SESSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_PLUGIN_ROOT", "DOTCLAUDE_GOVERNOR_HOME", "DEVOPS_ALLOW_FULL_SUITE", "CLAUDE_PROJECT_DIR"]) {
    if (!(k in env)) delete e[k];
  }
  const r = spawnSync(process.execPath, [DISPATCH, event, ...args], { cwd: repo, env: e, input: JSON.stringify({ hook_event_name: event, cwd: repo, ...payload }), encoding: "utf8", timeout: 60_000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const bash = (session_id, tool_use_id, command, extra = {}) =>
  dispatch("PreToolUse", { session_id, tool_use_id, tool_name: "Bash", tool_input: { command, ...extra.input }, ...extra.payload });
const lockBlocked = (r) => /holds its lock/.test(r.stderr);

/** A transcript as Claude Code writes it: one JSON line per message. */
function transcript(name = "t") {
  const file = path.join(root, `${name}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`);
  return file;
}
const result = (file, tool_use_id, content, is_error) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id, content, ...(is_error ? { is_error } : {}) }] } })}\n`);
};
const REJECTED = "The user doesn't want to proceed with this tool use. The tool use was rejected.";

describe("full-suite lock of a call that never ran", () => {
  test("another guard blocks the same call: the lock is free again", { timeout: 60_000 }, () => {
    const r = bash("a", "t1", "npm test && git commit -am x");
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/main/);
    expect(lockBlocked(bash("b", "t2", "npm test"))).toBe(false);
  });

  test("a blocked call leaves the running suite of the same session locked", { timeout: 60_000 }, () => {
    expect(bash("a", "bg", "npm test", { input: { run_in_background: true } }).code).toBe(0);
    expect(bash("a", "t1", "npm test && git commit -am x").code).toBe(2);
    expect(lockBlocked(bash("b", "t2", "npm test"))).toBe(true);
  });

  test("permission answered with no: the next waiter takes over", { timeout: 60_000 }, () => {
    const t = transcript();
    expect(bash("a", "t1", "npm test", { payload: { transcript_path: t } }).code).toBe(0);
    expect(lockBlocked(bash("b", "t2", "npm test"))).toBe(true); // no result yet: may be running
    result(t, "t1", REJECTED, true);
    expect(bash("b", "t3", "npm test").code).toBe(0);
  });

  test("the same for a sub-agent's call, whose result is in the agent transcript", { timeout: 60_000 }, () => {
    const t = transcript("sess");
    expect(bash("a", "t1", "npm test", { payload: { transcript_path: t, agent_id: "abc" } }).code).toBe(0);
    result(path.join(root, "sess", "subagents", "agent-abc.jsonl"), "t1", REJECTED, true);
    expect(bash("b", "t2", "npm test").code).toBe(0);
  });

  test("a background suite that really started keeps the lock", { timeout: 60_000 }, () => {
    const t = transcript();
    bash("a", "t1", "npm test", { input: { run_in_background: true }, payload: { transcript_path: t } });
    result(t, "t1", "Command running in background with ID: b1");
    expect(lockBlocked(bash("b", "t2", "npm test"))).toBe(true);
  });

  test("a foreground suite moved to the background keeps the lock", { timeout: 60_000 }, () => {
    const t = transcript();
    bash("a", "t1", "npm test", { payload: { transcript_path: t } });
    result(t, "t1", "Command was manually backgrounded by user with ID: b1. Output is being written to: /x");
    expect(lockBlocked(bash("b", "t2", "npm test"))).toBe(true);
  });

  test("a later run of the holder session ends without freeing its background suite", { timeout: 60_000 }, () => {
    bash("a", "bg", "npm test", { input: { run_in_background: true } });
    bash("a", "t1", "npm test");
    dispatch("PostToolUse", { session_id: "a", tool_use_id: "t1", tool_name: "Bash", tool_input: { command: "npm test" } });
    expect(lockBlocked(bash("b", "t2", "npm test"))).toBe(true);
  });
});

describe("Read estimate", () => {
  const read = (tool_input) => dispatch("PreToolUse", { session_id: "r", tool_name: "Read", tool_input }, { args: ["--fast"] });
  const big = (lines, width = 100) => {
    const file = path.join(repo, `big-${lines}.log`);
    fs.writeFileSync(file, `${"x".repeat(width - 1)}\n`.repeat(lines));
    return file;
  };

  test("offset near the end of a large file passes", { timeout: 60_000 }, () => {
    expect(read({ file_path: big(5000), offset: 4950 }).code).toBe(0);
  });
  test("offset near the start of a large file is still blocked", { timeout: 60_000 }, () => {
    expect(read({ file_path: big(5000), offset: 10 }).code).toBe(2);
  });
  test("a huge file is estimated from a sample: end passes, start blocks", { timeout: 60_000 }, () => {
    const file = big(60_000);
    expect(read({ file_path: file, offset: 59_950 }).code).toBe(0);
    expect(read({ file_path: file, offset: 2 }).code).toBe(2);
  });
  test("limit on a late offset counts only the lines that are left", { timeout: 60_000 }, () => {
    expect(read({ file_path: big(5000), offset: 4950, limit: 4000 }).code).toBe(0);
  });
});

describe("input of the wrong type", () => {
  const crashed = /TypeError|ERR_INVALID_ARG_TYPE|held back/;

  test("a non-string command does not crash the token guard", { timeout: 60_000 }, () => {
    for (const command of [123, { a: 1 }]) {
      const r = dispatch("PreToolUse", { session_id: "c", tool_name: "Bash", tool_input: { command } });
      expect(r.stderr).not.toMatch(/pre\.tokens\.guard\.js/);
    }
  });
  test("a non-string file_path does not crash the token guard", { timeout: 60_000 }, () => {
    const r = dispatch("PreToolUse", { session_id: "c", tool_name: "Read", tool_input: { file_path: 5 } }, { args: ["--fast"] });
    expect(r.stderr).not.toMatch(crashed);
  });
  test("a numeric cwd does not crash any SessionStart or prompt hook", { timeout: 60_000 }, () => {
    for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
      const r = dispatch(event, { session_id: `n-${event}`, cwd: 5, prompt: "hi" });
      expect(r.stderr).not.toMatch(crashed);
    }
  });
});

describe("title-work in a cloud container", () => {
  test("a plain prompt gets no Desktop title instruction", { timeout: 60_000 }, () => {
    const r = dispatch("UserPromptSubmit", { session_id: "cl", prompt: "fix the bug in the parser" }, { env: { CLAUDE_CODE_REMOTE: "true" } });
    expect(r.stdout).not.toMatch(/ccd_session_mgmt|sessionTitle/);
  });
  test("on the computer it still gets one", { timeout: 60_000 }, () => {
    const r = dispatch("UserPromptSubmit", { session_id: "pc", prompt: "fix the bug in the parser" });
    expect(r.stdout).toMatch(/ccd_session_mgmt/);
  });
});

describe("issue guard: assigning is no issue write", () => {
  const assign = "gh api -X POST repos/o/r/issues/7/assignees -f 'assignees[]=X'";
  test("the assignees call passes", { timeout: 60_000 }, () => {
    expect(bash("i", "t1", assign).stderr).not.toMatch(/issue write/);
  });
  test("an edit in the same command is still blocked", { timeout: 60_000 }, () => {
    const r = bash("i", "t2", `${assign} && gh issue edit 7 --title y`);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/issue write/);
  });
});
