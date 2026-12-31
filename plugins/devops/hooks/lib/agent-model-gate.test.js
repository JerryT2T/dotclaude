import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const gate = require("./agent-model-gate.js");
const HOOK = path.join(__dirname, "..", "pre-tool-use", "pre.agent.model.js");

const dirs = [];
afterAll(() => {
  for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* temp cleanup */ } }
});

const prompt = (text = "go") => ({ type: "user", message: { role: "user", content: text } });
const spawnUse = (id, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "Agent", input }] } });
const jsonl = (...e) => e.map((x) => JSON.stringify(x)).join("\n") + "\n";

const explore = { subagent_type: "Explore", description: "Sweep hooks", prompt: "x" };

describe("agent-model-gate", () => {
  const turn = (model) => ({ type: "assistant", message: { role: "assistant", model, content: [{ type: "text", text: "ok" }] } });

  test("an inheriting spawn without a model runs on sonnet and is not refused", () => {
    expect(gate.filledModel(explore, null)).toBe("sonnet");
    expect(gate.filledModel({ subagent_type: "devops:feature" }, "inherit")).toBe("sonnet");
    expect(gate.wouldRefuse(explore, null, jsonl(prompt(), turn("claude-opus-5-5")))).toBe(false);
    expect(gate.wouldRefuse(explore, null, "")).toBe(false);
  });

  test("a named model or an own frontmatter model is left alone", () => {
    expect(gate.filledModel({ ...explore, model: "opus" }, null)).toBeNull();
    expect(gate.filledModel({ subagent_type: "devops:qax" }, "sonnet")).toBeNull();
  });

  test("on a Fable session it is refused until a model is named, and the reason says so", () => {
    const fable = jsonl(prompt(), turn("claude-fable-5-2"));
    expect(gate.fableSession(fable)).toBe(true);
    expect(gate.wouldRefuse(explore, null, fable)).toBe(true);
    expect(gate.wouldRefuse({ ...explore, model: "fable" }, null, fable)).toBe(false);
    expect(gate.wouldRefuse(explore, null, "", "claude-fable-5-2")).toBe(true);
    expect(gate.refusalText(explore)).toContain("runs on Fable");
  });
});

function runHook(payload, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HOOK], { cwd, env: { ...process.env, CLAUDE_PLUGIN_ROOT: path.join(__dirname, "..", "..") } });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function project(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-model-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  const file = path.join(dir, "t.jsonl");
  fs.writeFileSync(file, content);
  return { dir, file };
}

describe("pre.agent.model hook", () => {
  test("fills in the model of an Explore spawn without one, leaves a devops agent alone", async () => {
    const { dir, file } = project(jsonl(prompt(), spawnUse("t1", explore)));
    const r = await runHook({ tool_name: "Agent", tool_input: explore, tool_use_id: "t1", cwd: dir, transcript_path: file }, dir);
    expect(r.code).toBe(0);
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    expect(out.updatedInput).toEqual({ ...explore, model: "sonnet" });
    expect(out.permissionDecision).toBeUndefined(); // filling in a model is no approval of the spawn
    expect(out.additionalContext).toContain("runs on sonnet");
    expect(out.additionalContext).toContain("devops:scout");
    const qa = { subagent_type: "devops:qax", description: "Run tests", prompt: "x" };
    const ok = await runHook({ tool_name: "Agent", tool_input: qa, tool_use_id: "t1", cwd: dir, transcript_path: file }, dir);
    expect(ok.code).toBe(0);
    expect(ok.stdout).toBe("");
  }, 20000);

  test("an Explore spawn with its own model passes with a scout hint, a devops agent gets none", async () => {
    const named = { ...explore, model: "sonnet" };
    const { dir, file } = project(jsonl(prompt(), spawnUse("t1", named)));
    const r = await runHook({ tool_name: "Agent", tool_input: named, tool_use_id: "t1", cwd: dir, transcript_path: file }, dir);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("devops:scout");
    expect(gate.locateHint({ subagent_type: "devops:qax" })).toBeNull();
  }, 20000);

  test("silent inside a subagent", async () => {
    const { dir, file } = project(jsonl(prompt(), spawnUse("t1", explore)));
    const r = await runHook({ tool_name: "Agent", tool_input: explore, tool_use_id: "t1", cwd: dir, transcript_path: file, agent_id: "a" }, dir);
    expect(r.code).toBe(0);
  }, 20000);
});
