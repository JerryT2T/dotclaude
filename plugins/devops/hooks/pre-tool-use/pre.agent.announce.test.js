import { describe, test, expect, vi, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.join(__dirname, "pre.agent.announce.js");

const projects = [];
afterAll(() => {
  for (const dir of projects) fs.rmSync(dir, { recursive: true, force: true });
});

// A temp project whose settings enable the plugin (plugin-guard) and whose
// HOME is private, so no real ~/.claude/agents file can shadow a test agent.
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-announce-"));
  projects.push(dir);
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } })
  );
  fs.mkdirSync(path.join(dir, ".home"), { recursive: true });
  return dir;
}

// `refused`: an identical spawn pre.agent.model already refused this turn, so
// the spawn under test is the deliberate retry that keeps the session model.
function transcript(dir, model, refused = null) {
  const file = path.join(dir, "transcript.jsonl");
  const lines = [
    { type: "user", message: { role: "user", content: "hi" } },
    { type: "assistant", message: { role: "assistant", model: "claude-sonnet-5", content: [] } },
    { type: "assistant", message: { role: "assistant", model, content: [] } },
  ];
  if (refused) {
    lines.push(
      { type: "assistant", message: { role: "assistant", model, content: [{ type: "tool_use", id: "t-refused", name: "Agent", input: refused }] } },
      { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t-refused", is_error: true, content: "[agent-model] would inherit" }] } },
    );
  }
  fs.writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

// CLAUDE_PLUGIN_ROOT is dropped: set (e.g. when the ship MCP server runs the
// suite) it points outside the private HOME's plugin cache, so plugin-guard
// would treat the hook as an ad-hoc load and pass it even when disabled.
function hookEnv(dir) {
  const home = path.join(dir, ".home");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_PLUGIN_ROOT;
  return env;
}

function runHook(dir, { toolName = "Agent", input = {}, extra = {} } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = spawnSync(process.execPath, [HOOK], {
      cwd: dir,
      input: JSON.stringify({ tool_name: toolName, tool_input: input, cwd: dir, ...extra }),
      encoding: "utf8",
      env: hookEnv(dir),
    });
    if (res.status !== null || attempt >= 3) {
      if (res.status === null) {
        throw new Error(`hook never started after ${attempt + 1} attempts: ${res.error}`);
      }
      return res;
    }
  }
}

function card(res) {
  expect(res.status).toBe(0);
  const out = JSON.parse(res.stdout);
  expect(out.hookSpecificOutput.hookEventName).toBe("PreToolUse");
  const ctx = out.hookSpecificOutput.additionalContext;
  expect(ctx).toMatch(/show the user this card verbatim/i);
  return ctx.slice(ctx.indexOf("\n---\n") + 1);
}

/** The card's agent rows as `type · model · effort · mode — task`, the old line's shape. */
function line(res) {
  const c = card(res);
  const mode = / · (?:\d+ )?foreground/.test(c.split("\n")[1]) ? "foreground" : "background";
  const rows = c.split("\n").filter((l) => /^\| \S+ \| \*\*/.test(l)).map((l) => {
    const [, type, task, model, effort] = l.split("|").slice(1, -1).map((x) => x.trim().replace(/\*\*/g, ""));
    const e = effort.replace(/^[●○+]+ /, "").replace(/^◌ session$/, "session effort");
    return `${type} · ${model} · ${e} · ${mode}${task === "—" ? "" : ` — ${task}`}`;
  });
  return rows.length === 1 ? rows[0] : rows;
}

describe("pre.agent.announce (hook)", () => {
  test("the concept-watcher is infrastructure: the audit marker, no card to relay", () => {
    const out = JSON.stringify(runHook(project(), { input: { subagent_type: "devops:concept-watcher", model: "haiku", prompt: "x" }, extra: { tool_use_id: "toolu_01W" } }));
    expect(out).toContain("[agent-model] id=toolu_01W");
    expect(out).not.toContain("Agent card");
  });

  test("devops agent shows its frontmatter model and effort, background by default", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "devops:research", description: "Compare rate limiters", prompt: "x" },
    });
    expect(line(res)).toBe("research · opus · high · background — Compare rate limiters");
  });

  test("an effort at spawn shows as default → override, also next to a model override", () => {
    const res = runHook(project(), { input: { subagent_type: "devops:feature", model: "sonnet", effort: "high", description: "Fallback", prompt: "x" } });
    expect(line(res)).toBe("feature · opus → sonnet · medium → high · background — Fallback");
  });

  test("a model override shows as default → override, effort once", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "devops:builder", model: "opus", run_in_background: false, prompt: "x" },
    });
    expect(line(res)).toBe("builder · sonnet → opus · medium · foreground");
  });

  test("a budget downgrade of an opus role reads opus → sonnet", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "devops:pox", model: "sonnet", description: "Scope call", prompt: "x" },
    });
    expect(line(res)).toBe("pox · opus → sonnet · high · background — Scope call");
  });

  test("an inheriting built-in shows the filled-in model beside the session's", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "Explore", description: "Sweep hooks", prompt: "x" },
      extra: { transcript_path: transcript(dir, "claude-opus-5-5", { subagent_type: "Explore", description: "Sweep hooks" }) },
    });
    expect(line(res)).toBe("Explore · opus 5.5 (session) → sonnet · session effort · background — Sweep hooks");
  });

  test("without a transcript the inherited model stays generic", () => {
    const dir = project();
    const res = runHook(dir, { input: { subagent_type: "general-purpose", prompt: "x" } });
    expect(line(res)).toBe("general-purpose · session model → sonnet · session effort · background");
  });

  test("a project agent's frontmatter is read from .claude/agents", () => {
    const dir = project();
    fs.mkdirSync(path.join(dir, ".claude", "agents"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, ".claude", "agents", "scout.md"),
      "---\nname: scout\nmodel: fable\neffort: low\n---\nbody\n"
    );
    const res = runHook(dir, { input: { subagent_type: "scout", prompt: "x" } });
    expect(line(res)).toBe("scout · fable · low · background");
  });

  test("silent inside a subagent and for other tools", () => {
    const dir = project();
    const sub = runHook(dir, {
      input: { subagent_type: "devops:qax", prompt: "x" },
      extra: { agent_id: "a1", agent_type: "devops:feature" },
    });
    expect(sub.status).toBe(0);
    expect(sub.stdout).toBe("");

    const other = runHook(dir, { toolName: "Bash", input: { command: "ls" } });
    expect(other.status).toBe(0);
    expect(other.stdout).toBe("");
  });

  test("another plugin's agent is shown as inheriting, not guessed", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "claude-security:explore", prompt: "x" },
      extra: { transcript_path: transcript(dir, "claude-opus-5-5", { subagent_type: "claude-security:explore" }) },
    });
    expect(line(res)).toBe("claude-security:explore · opus 5.5 (session) → sonnet · session effort · background");
  });

  test("an inheriting spawn on a Fable session is not announced — pre.agent.model refuses it", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "Explore", description: "Sweep hooks", prompt: "x" },
      extra: { transcript_path: transcript(dir, "claude-fable-5-2") },
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
  });

  test("an unknown devops role falls back to the session model", () => {
    const dir = project();
    const res = runHook(dir, { input: { subagent_type: "devops:nope", prompt: "x" } });
    expect(line(res)).toBe("nope · session model → sonnet · session effort · background");
  });

  test("feature names its own model now: a downward override shows the arrow, effort stays", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "devops:feature", model: "sonnet", prompt: "x" },
      extra: { transcript_path: transcript(dir, "claude-sonnet-5") },
    });
    expect(line(res)).toBe("feature · opus → sonnet · medium · background");
  });

  test("an override equal to the frontmatter model shows no arrow", () => {
    const dir = project();
    const res = runHook(dir, { input: { subagent_type: "devops:qax", model: "sonnet", prompt: "x" } });
    expect(line(res)).toBe("qax · sonnet · medium · background");
  });

  test("a missing subagent_type is the general-purpose agent", () => {
    const dir = project();
    const res = runHook(dir, { input: { prompt: "x", description: "  multi\n line  " } });
    expect(line(res)).toBe("general-purpose · session model → sonnet · session effort · background — multi line");
  });

  test("an unreadable transcript or malformed input never breaks the spawn", () => {
    const dir = project();
    const res = runHook(dir, {
      input: { subagent_type: "Explore", prompt: "x" },
      extra: { transcript_path: path.join(dir, "missing.jsonl") },
    });
    expect(line(res)).toBe("Explore · session model → sonnet · session effort · background");

    const bad = spawnSync(process.execPath, [HOOK], {
      cwd: dir, input: "{not json", encoding: "utf8",
      env: hookEnv(dir),
    });
    expect(bad.status).toBe(0);
    expect(bad.stdout).toBe("");
  });

  test("silent when the plugin is not enabled for the project", () => {
    const dir = project();
    fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: {} }));
    const res = runHook(dir, { input: { subagent_type: "devops:qax", prompt: "x" } });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
  });

  test("agents launched in one message share one card; earlier messages stay out", () => {
    const dir = project();
    const file = path.join(dir, "batch.jsonl");
    const call = (msg, id, input) => ({
      type: "assistant",
      message: { id: msg, role: "assistant", model: "claude-opus-5-5", content: [{ type: "tool_use", id, name: "Agent", input }] },
    });
    const a = { subagent_type: "devops:builder", description: "[W1] Engine", prompt: "a" };
    const b = { subagent_type: "devops:builder", description: "[W1] Hold", prompt: "b" };
    const c = { subagent_type: "devops:qax", description: "Tests", prompt: "c" };
    const lines = [
      call("m0", "t0", { subagent_type: "devops:research", description: "Earlier", prompt: "r" }),
      call("m1", "t1", a),
      call("m1", "t2", b),
      { ...call("m1", "tx", c), isSidechain: true },
    ];
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

    const second = runHook(dir, { input: b, extra: { transcript_path: file, tool_use_id: "t2" } });
    expect(line(second)).toEqual([
      "builder · sonnet · medium · background — Engine",
      "builder · sonnet · medium · background — Hold",
    ]);
    expect(card(second)).toMatch(/\*\*2 agents started\*\* · background · Wave 1/);
    expect(card(second)).toContain("**Σ Mix:** **2×** sonnet ●● medium");

    // Without a tool_use_id the spawn is found by its prompt; the first of the batch is alone.
    const first = runHook(dir, { input: a, extra: { transcript_path: file } });
    expect(line(first)).toBe("builder · sonnet · medium · background — Engine");
  });

  test("the plugin's agent roster never pins a model version", () => {
    const agentsDir = path.resolve(__dirname, "..", "..", "agents");
    for (const f of fs.readdirSync(agentsDir).filter(n => n.endsWith(".md"))) {
      const fm = fs.readFileSync(path.join(agentsDir, f), "utf8").match(/^---\r?\n([\s\S]*?)\r?\n---/)[1];
      const model = (fm.match(/^model:\s*(\S+)/m) || [])[1];
      expect(model, f).toMatch(/^(opus|sonnet|haiku|fable|inherit)$/);
    }
  });
});

describe("pre.agent.announce under strict mode", () => {
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  };
  const git = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  };

  async function strictRepo() {
    const S = await import("../lib/strict-state.js");
    const dir = project();
    git(dir, "init", "-q", "-b", "feat/x");
    fs.writeFileSync(path.join(dir, "README.md"), "x\n");
    git(dir, "add", "README.md");
    git(dir, "commit", "-q", "-m", "init");
    S.activate(dir, { reason: "on" });
    return { dir, S };
  }

  test("a spawn the strict gate will refuse is not announced", async () => {
    const { dir } = await strictRepo();
    const res = runHook(dir, { input: { subagent_type: "devops:builder", prompt: "Mach den Rand dünner." } });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
  });

  test("the retry carrying the contract block is announced", async () => {
    const { dir, S } = await strictRepo();
    const res = runHook(dir, {
      input: { subagent_type: "devops:builder", prompt: `${S.CONTRACT_BLOCK}\n\nMach den Rand dünner.` },
    });
    expect(line(res)).toBe("builder · sonnet · medium · background");
  });
});

describe("announce text on progress-update models", () => {
  const mod = createRequire(import.meta.url)("./pre.agent.announce.js");

  test("a narration block in the transcript means progress updates, whatever the opt-out env says", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "announce-narration-"));
    try {
      const sig = Buffer.concat([Buffer.from([0x08, 0x04, 0x42, 9]), Buffer.from("narration"), Buffer.from("rest")]).toString("base64");
      const entry = { type: "assistant", message: { id: "m1", role: "assistant", model: "claude-opus-5-5",
        content: [{ type: "thinking", thinking: "", signature: sig }, { type: "tool_use", id: "b1", name: "Bash", input: {} }] } };
      const t = path.join(dir, "t.jsonl");
      fs.writeFileSync(t, `${JSON.stringify(entry)}\n`);
      expect(mod.progressUpdatesSession(t, { CLAUDE_CODE_THINKING_DISPLAY_UPDATES: "0" })).toBe(true);
      fs.writeFileSync(t, `${JSON.stringify({ ...entry, message: { ...entry.message, content: [entry.message.content[1]] } })}\n`);
      expect(mod.progressUpdatesSession(t, { CLAUDE_CODE_THINKING_DISPLAY_UPDATES: "0" })).toBe(false);
      expect(mod.progressUpdatesSession(t, {})).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a progress-update model is told to relay the card in the turn's final text", () => {
    expect(mod.progressUpdatesModel("claude-opus-5-5", {})).toBe(true);
    expect(mod.progressUpdatesModel("claude-opus-5-5", { CLAUDE_CODE_THINKING_DISPLAY_UPDATES: "0" })).toBe(false);
    expect(mod.progressUpdatesModel("claude-opus-5", {})).toBe(false);
    expect(mod.progressUpdatesModel(null, {})).toBe(false);
    const on = mod.announceText("---\nCARD\n---", true);
    expect(on).toMatch(/show the user this card verbatim in the FINAL text of the turn/);
    expect(on).not.toMatch(/held back once/);
    const off = mod.announceText("---\nCARD\n---", false);
    expect(off).toMatch(/your next tool call is held back once/);
    expect(on.endsWith("---\nCARD\n---")).toBe(true);
  });
});

describe("audit model marker", () => {
  const mod = createRequire(import.meta.url)("./pre.agent.announce.js");

  test("an invocation override wins and the marker is one parseable line", () => {
    const m = mod.modelMarker({ subagent_type: "devops:builder", model: "haiku" }, os.tmpdir(), null, "toolu_01ABC");
    expect(m).toMatch(/^\[agent-model\] id=toolu_01ABC type=devops:builder model=haiku /);
    expect(m).not.toMatch(/\n/);
  });

  test("an agent without model runs on the filled-in one; a fork keeps the session's", () => {
    expect(mod.effectiveModel({ subagent_type: "no-such-agent" }, os.tmpdir(), null)).toBe("sonnet");
    expect(mod.effectiveModel({ subagent_type: "fork" }, os.tmpdir(), null)).toBe("inherit");
  });

  test("no tool_use_id means no marker", () => {
    expect(mod.modelMarker({ subagent_type: "x" }, os.tmpdir(), null, undefined)).toBeNull();
  });
});
