import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

// Standing rules go into the context once. A later turn gets only what changed,
// a compaction (which drops them) brings them back in full. Each hook runs as
// its own process, so no dispatcher budget can make this flap.
const { createWorld, PLUGIN_ROOT } = createRequire(import.meta.url)("../cloud/cloud-sim.js");

describe("standing rules are not repeated while they are in context", () => {
  let w;
  beforeAll(() => { w = createWorld({ remote: false }); }, 60_000);
  afterAll(() => w.dispose());

  function hook(rel, payload) {
    const r = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, "hooks", rel)], {
      cwd: w.repo, env: w.env, encoding: "utf8", windowsHide: true,
      input: JSON.stringify({ session_id: w.session, cwd: w.repo, ...payload }),
    });
    try { return JSON.parse(r.stdout).hookSpecificOutput.additionalContext || ""; } catch { return r.stdout; }
  }
  const start = (source) => hook("session-start/ss.knowledge.index.js", { hook_event_name: "SessionStart", source });

  test("title rules: once, then the exact calls, again after a compaction", () => {
    const prompt = () => {
      fs.rmSync(path.join(w.tmp, `dotclaude-prompt-title-work-${w.session}`), { force: true }); // stop.flow.guard's release
      return hook("user-prompt-submit/prompt.flow.title-work.js", { prompt: "fix the login", session_title: "👉 ➜ 📦 Login", transcript_path: path.join(w.repo, "README.md") });
    };
    const first = prompt();
    expect(first).toContain("skip silently");
    const later = prompt();
    expect(later).toContain('mcp__ccd_session_mgmt__set_session_title {session_id:"self", title:"⏳ ➜ 🤖 Login"}');
    expect(later).toContain('title:"👉 ➜ ❓ Login"');
    expect(later).not.toContain("skip silently");
    start("compact");
    expect(prompt()).toBe(first);
  }, 60_000);

  test("title table of an unknown title: once per kind of turn, then the short line, again after a compaction", () => {
    const old = path.join(w.base, "old-session.jsonl"); // earlier prompts, no title entry
    fs.writeFileSync(old, Array.from({ length: 3 }, (_, i) => JSON.stringify({ type: "user", message: { role: "user", content: `prompt ${i}` } })).join("\n") + "\n");
    const prompt = (text) => {
      fs.rmSync(path.join(w.tmp, `dotclaude-prompt-title-work-${w.session}`), { force: true });
      return hook("user-prompt-submit/prompt.flow.title-work.js", { prompt: text, transcript_path: old });
    };
    const first = prompt("fix the login");
    expect(first.length).toBeGreaterThan(1800);
    const later = prompt("now the footer");
    expect(later.length).toBeLessThan(450);
    expect(later).toContain('mcp__ccd_session_mgmt__get_session {session_id:"self"}');
    expect(later).toContain('mcp__ccd_session_mgmt__set_session_title {session_id:"self", title: "⏳ ➜ 🤖 " + <stripped title>}');
    // a ship has its own exceptions, so its table still comes in full, once
    const ship = prompt("/do-ship");
    expect(ship.length).toBeGreaterThan(1200);
    expect(prompt("/do-ship")).toContain('title: "⏳ ➜ 🚀 " + <stripped title>}');
    expect(prompt("and the header").length).toBeLessThan(450);
    start("compact");
    expect(prompt("fix the login")).toBe(first);
  }, 60_000);

  test("issue-status rules: once, then the list, again after a compaction", () => {
    const flag = (name) => path.join(w.tmp, `dotclaude-devops-${name}-${w.session}`);
    const turn = () => {
      fs.rmSync(flag("work-happened"), { force: true });
      fs.rmSync(flag("card-contract-sent"), { force: true });
      return hook("post-tool-use/post.flow.completion.js", { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: {}, tool_response: {} });
    };
    fs.writeFileSync(flag("tracked-issues"), "[42]");
    expect(turn()).toContain("Did this session work on it?");
    fs.writeFileSync(flag("tracked-issues"), "[42,43]");
    const later = turn();
    expect(later).toContain("[issue-status] Tracked issues this session: #42, #43");
    expect(later).not.toContain("Did this session work on it?");
    start("compact");
    expect(turn()).toContain("Did this session work on it?");
  }, 60_000);

  test("workspace rule: not on a resume that still has it, but after a compaction, and then without the git question", () => {
    const git = (source) => hook("session-start/ss.git.check.js", { hook_event_name: "SessionStart", source });
    // Records a start of the detached git worker, and keeps it from running.
    const started = path.join(w.base, "worker-started");
    const spy = path.join(w.base, "spy.cjs");
    fs.writeFileSync(spy, `require("child_process").spawn = () => { require("fs").writeFileSync(${JSON.stringify(started)}, "1"); return { on() {}, unref() {} }; };`);
    w.env.NODE_OPTIONS = `--require "${spy.replace(/\\/g, "/")}"`;
    git("startup");
    expect(fs.existsSync(started)).toBe(true);
    fs.rmSync(started);
    expect(git("compact")).toContain("Rule (devops plugin)");
    expect(fs.existsSync(started)).toBe(false);
    expect(git("resume")).toBe("");
    w.git(w.repo, "checkout", "-q", "-b", "feat/y");
    expect(git("resume")).toContain("`feat/y`");
  }, 60_000);

  test("cloud rules: not on a resume that still has them, but after a compaction", () => {
    const rules = (source) => {
      w.env.CLAUDE_CODE_REMOTE = "true";
      try { return hook("session-start/ss.cloud.rules.js", { hook_event_name: "SessionStart", source }); } finally { delete w.env.CLAUDE_CODE_REMOTE; }
    };
    const first = rules("startup");
    expect(first).toContain("[cloud]");
    expect(rules("resume")).toBe("");
    expect(rules("compact")).toBe(first);
  }, 60_000);

  test("orphan nudge: once per session, and never a merged branch the session works on", () => {
    const report = path.join(w.base, "orphans.json");
    // The nudge compares the report with the branch and commit the checkout stands on now.
    const git = (...a) => spawnSync("git", a, { cwd: w.repo, env: w.env, encoding: "utf8", windowsHide: true }).stdout.trim();
    git("switch", "-q", "-c", "feat/x");
    const mainOnLandedHead = git("rev-parse", "HEAD");
    const nudge = (source, repo) => {
      fs.writeFileSync(report, JSON.stringify({ generatedAt: new Date().toISOString(), repos: [{ path: w.repo, atRisk: [], parked: [], ...repo }] }));
      w.env.DEVOPS_ORPHAN_REPORT = report;
      return hook("session-start/ss.orphan.nudge.js", { hook_event_name: "SessionStart", source });
    };
    expect(nudge("compact", { mainOnLanded: "feat/x", mainOnLandedHead })).toBe("");
    expect(nudge("startup", { mainOnLanded: "feat/x", mainOnLandedHead })).toContain("feat/x");
    expect(nudge("compact", { landedOutside: 2 })).toBe("");
  }, 60_000);
});
