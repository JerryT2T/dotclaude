import { describe, test, expect, afterAll } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAVINGS_HOOK = path.join(__dirname, "post.agent.savings.js");
const GUARD_HOOK = path.join(__dirname, "..", "pre-tool-use", "pre.tokens.guard.js");
const REPO = path.resolve(__dirname, "../../../..");
const FIXTURES = path.join(REPO, ".claude/skills/plugin-audit/scripts/__fixtures__/transcripts");
const { mine } = require(path.join(REPO, ".claude/skills/plugin-audit/scripts/lib/mining.js"));

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "agent-savings-"));
const LOG = path.join(ROOT, "savings.jsonl");
afterAll(() => { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* best effort */ } });

function run(hook, cwd, payload) {
  for (let attempt = 0; ; attempt++) {
    const res = spawnSync(process.execPath, [hook], {
      cwd, input: JSON.stringify(payload), encoding: "utf8",
      env: { ...process.env, DEVOPS_SAVINGS_LOG: LOG, HOME: ROOT, USERPROFILE: ROOT },
    });
    if (res.status !== null) return res;
    if (attempt >= 3) throw new Error(`hook never started: ${res.error}`);
  }
}

const lines = () => (fs.existsSync(LOG) ? fs.readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

describe("savings log: delegation and token guard feed the audit (#1393)", () => {
  test("an agent spawn appends a delegation entry with model and measured tokens", () => {
    const r = run(SAVINGS_HOOK, ROOT, {
      tool_name: "Agent", cwd: ROOT, transcript_path: "/t/s1.jsonl",
      tool_input: { subagent_type: "devops:builder", model: "sonnet", prompt: "x" },
      tool_response: { totalTokens: 1000, status: "completed" },
    });
    expect(r.status).toBe(0);
    const e = lines().find((l) => l.source === "delegation");
    expect(e).toMatchObject({ op: "spawned", model: "sonnet", tokens: 1000, estTokens: 400, estimate: false, agentType: "devops:builder", cwd: ROOT });
  });

  test("a spawn without usage is still counted, other tools are ignored", () => {
    run(SAVINGS_HOOK, ROOT, { tool_name: "Agent", cwd: ROOT, tool_input: { subagent_type: "x", model: "haiku" }, tool_response: "done" });
    run(SAVINGS_HOOK, ROOT, { tool_name: "Bash", cwd: ROOT, tool_input: {}, tool_response: {} });
    const d = lines().filter((l) => l.source === "delegation");
    expect(d).toHaveLength(2);
    expect(d[1]).toMatchObject({ model: "haiku", tokens: 0 });
  });

  test("a token-guard block appends an entry", () => {
    const dir = path.join(ROOT, "proj");
    fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(dir, ".tmp"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
    fs.writeFileSync(path.join(dir, ".claude", "token-config.json"), JSON.stringify({ plan: "max_20", estimatedLimitTokens: 999999, confirmThresholdPct: 0.1, tokensPerByte: 0.25, expensiveFiles: [] }));
    const f = path.join(dir, "big.log");
    fs.writeFileSync(f, "line of text\n".repeat(25000));
    const r = run(GUARD_HOOK, dir, { tool_name: "Read", tool_input: { file_path: f }, session_id: "sav-1" });
    expect(r.status).toBe(2);
    expect(lines().some((l) => l.source === "token-guard" && l.op === "blocked")).toBe(true);
  });

  test("the audit reports delegation and tokenGuard as measurable from that log", async () => {
    const m = await mine({ root: REPO, project: ROOT, projectsDir: FIXTURES, savingsLog: LOG, days: 36500 });
    expect(m.benefit.delegation.measurable).toBe(true);
    expect(m.benefit.delegation.logged.spawns).toBe(2);
    expect(m.benefit.delegation.logged.byModel.sonnet.tokens).toBe(1000);
    expect(m.benefit.tokenGuard.measurable).toBe(true);
    expect(m.benefit.tokenGuard.blocked).toBeGreaterThan(0);
  });
});
