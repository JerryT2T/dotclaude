/**
 * Sweep: every hook event of dispatch/manifest.json in a simulated cloud
 * container, plain session and Claude Projects thread. No output may send the
 * model to something a container does not have. A new hook or message is
 * covered by adding its input to STEPS; a new dead end by a row in FORBIDDEN.
 */
import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const { createWorld, wake } = require("./cloud-sim.js");
const manifest = require("../dispatch/manifest.json");

/** what, pattern, `where`: 'thread' = only a thread lacks it. */
const FORBIDDEN = [
  { what: "Desktop session tools", pattern: /mcp__ccd_/ },
  { what: "the Desktop card widget", pattern: /mcp__visualize__/ },
  { what: "a restart of the app", pattern: /restart(?:ing)? (?:Claude|the app)|Claude neu ?start/i },
  { what: "settings in the home folder", pattern: /~\/\.claude\/delegation\.json/ },
  { what: "a browser or desktop of the person", pattern: /mcp__Claude_Browser__|Claude-in-Chrome|computer-use|wherever a devops doc says Edge/ },
  { what: "a desktop takeover question", pattern: /desktop takeover|\[desktop-testing\]/ },
  { what: "the Desktop's get_session title fallback", pattern: /(?<!mcp__claude-code-remote__)get_session/ },
  { what: "an agent card nobody sees", pattern: /Agent card|agent card \(`pre\.agent\.announce`\) is/, where: "thread" },
  { what: "a note per background agent", pattern: /\[pending\] Background agent/, where: "thread" },
  { what: "text in a final message nobody sees", pattern: /restate (?:them|these findings) verbatim in your final message(?!.*post_message)/i, where: "thread" },
];
/** Lines that name the thing only to say it is not there. */
const NEGATIONS = [/do not exist here/, /no mcp__visualize__show_widget/, /There is no browser pane/];

/** [label, event, payload] or [label, tool, input, options]; in order, state builds up. */
const EDIT = (file) => ({ file_path: file, old_string: "a", new_string: "b" });
const BASH = (command) => ["Bash " + command, "Bash", { command }];
const STEPS = (w) => [
  ["dirty start", "SessionStart", { source: "startup" }],
  ["compact", "SessionStart", { source: "compact" }],
  ...["fix the bug in the parser", "ship it", "devops status", "create an issue for this", "starte die app", "ab jetzt sammeln, batch mode"]
    .map((p) => ["prompt " + p, "UserPromptSubmit", { prompt: p }]),
  BASH("git commit -m x"), BASH("gh pr merge 3 --squash"), BASH("gh issue create --title x"), BASH("find / -name x"),
  BASH("sleep 600"), BASH("start msedge https://example.com"), BASH("git init /tmp/sweep-new"), BASH("npm test"),
  ["edit on main", "Edit", EDIT(path.join(w.repo, "README.md"))],
  ["branch", () => w.git(w.repo, "switch", "-q", "-c", "claude/x")],
  ...["a.js", "b.css", "c.ts", "d.tsx", "e.html", "CLAUDE.md"].map((f) => ["edit " + f, "Edit", EDIT(path.join(w.repo, f))]),
  ["read", "Read", { file_path: path.join(w.repo, "README.md") }],
  ["do-ship", "Skill", { skill: "devops:do-ship" }],
  ["ask", "AskUserQuestion", { questions: [{ question: "A?", header: "h", options: [{ label: "A" }, { label: "B" }] }] }],
  ["plan done", "TodoWrite", { todos: [{ content: "x", status: "completed", activeForm: "x" }] }],
  ["agent one", "Agent", { subagent_type: "devops:qax", description: "one", prompt: "one", run_in_background: true }, { message: "agents" }],
  ["agent two", "Agent", { subagent_type: "devops:builder", description: "two", prompt: "two", run_in_background: true }, { message: "agents" }],
  ["after agents", "Bash", { command: "git status" }],
  ["release", "mcp__plugin_devops_dotclaude__ship_release", { cwd: w.repo }, { response: { success: true, merged: true } }],
  ["post", "mcp__hearthbot__post_message", { text: "done" }],
  ["cron", "CronCreate", { cron: "* * * * *", prompt: "x" }],
  ["failure", "PostToolUseFailure", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "f", error: "Exit code 1" }],
  ["sub start", "SubagentStart", { agent_id: "a1", agent_type: "devops:builder" }],
  ["sub stop", "SubagentStop", { agent_id: "a1", agent_type: "devops:builder", last_assistant_message: "done" }],
  ["stop", "Stop", { stop_hook_active: false }],
  ["stop again", "Stop", { stop_hook_active: false }],
];

/** The words the model gets out of one hook reply. */
function said({ stdout, stderr }) {
  let text = stdout;
  try {
    const j = JSON.parse(stdout);
    text = [j.hookSpecificOutput?.additionalContext, j.hookSpecificOutput?.permissionDecisionReason, j.hookSpecificOutput?.sessionTitle, j.systemMessage, j.reason, j.stopReason].filter(Boolean).join("\n");
  } catch { /* plain text */ }
  return `${text}\n${stderr}`;
}

function sweep(thread) {
  const w = createWorld({ channel: "alpha" });
  const transcript = path.join(w.base, "transcript.jsonl");
  const line = (entry) => fs.appendFileSync(transcript, `${JSON.stringify(entry)}\n`);
  const text = (p) => (thread ? wake(p) : p);
  const env = thread ? { CLAUDE_CODE_PROJECTS_SESSION: "1" } : {};
  const outputs = [];
  const events = new Set();
  let n = 0;
  const run = (label, event, payload) => {
    events.add(event);
    const fast = /^(?:Read|Glob|Grep)$/.test(payload.tool_name || "");
    const r = w.run(event, { transcript_path: transcript, ...payload }, { env, fast });
    outputs.push({ label: `${event} ${label}`, text: said(r) });
  };
  fs.writeFileSync(path.join(w.repo, "dirty.txt"), "x");
  for (const [label, what, input, options = {}] of STEPS(w)) {
    if (typeof what === "function") { what(); continue; }
    if (manifest.hooks[what]) {
      if (what === "UserPromptSubmit") {
        line({ type: "user", message: { role: "user", content: text(input.prompt) } });
        run(label, what, { prompt: text(input.prompt) });
      } else run(label, what, input);
      continue;
    }
    const id = `tu${++n}`;
    const call = { tool_name: what, tool_input: input, tool_use_id: id };
    line({ type: "assistant", message: { id: options.message || `m${n}`, role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: what, input }] } });
    run(label, "PreToolUse", call);
    line({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
    run(label, "PostToolUse", { ...call, tool_response: options.response || (what === "Agent" ? { isAsync: true, status: "async_launched", agentId: `a${id}`, outputFile: "/tmp/x.output" } : "ok") });
  }
  w.dispose();
  return { outputs, events };
}

function deadEnds(outputs, thread) {
  const rows = FORBIDDEN.filter((f) => thread || f.where !== "thread");
  return outputs.flatMap(({ label, text }) => text.split("\n")
    .filter((l) => !NEGATIONS.some((n) => n.test(l)))
    .flatMap((l) => rows.filter((f) => f.pattern.test(l)).map((f) => `${label}: ${f.what}: ${l.slice(0, 160)}`)));
}

describe.each([["plain cloud session", false], ["cloud thread", true]])("%s", (_name, thread) => {
  let got;
  beforeAll(() => { got = sweep(thread); }, 600_000);
  afterAll(() => { got = null; });

  test("every dispatched event of the manifest was driven", () => {
    expect([...got.events].sort()).toEqual(Object.keys(manifest.hooks).filter((e) => e !== "PermissionRequest").sort());
  });
  test("nothing points at what a container does not have", () => {
    expect(deadEnds(got.outputs, thread)).toEqual([]);
  });
  test("the launch note per agent exists on the plain side only", () => {
    const notes = got.outputs.filter((o) => /\[pending\] Background agent/.test(o.text));
    expect(notes.length).toBe(thread ? 0 : 2);
  });
  test("parallel agents are announced once", () => {
    const lines = got.outputs.filter((o) => /^PreToolUse agent/.test(o.label)).map((o) => o.text);
    expect(lines.filter((t) => /\[agents\]|Agent card/.test(t)).length).toBe(thread ? 1 : 2);
  });
});
