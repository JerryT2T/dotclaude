import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const S = require("./start-lane.js");
const D = require("./dispatch.js");
const { sessionFile } = require("../lib/session-id.js");
const HERE = import.meta.dirname;

let root, home, repo, tmp, sid;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "start-lane-")));
  [home, repo, tmp] = ["home", "repo", "tmp"].map((d) => path.join(root, d));
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"enabledPlugins":{"devops@dotclaude":true}}');
  fs.mkdirSync(repo);
  fs.mkdirSync(tmp);
  sid = `sl-${path.basename(root)}`;
});
afterEach(() => {
  for (const f of [sessionFile(S.OWED, sid), `${sessionFile(S.REST, sid)}-SessionStart.md`]) fs.rmSync(f, { force: true });
  try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a detached helper still runs there */ }
});

function dispatch(event, payload, env = {}, at = path.join(HERE, "dispatch.js")) {
  const e = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, DEVOPS_COMPLETION_NO_USAGE: "1", ...env };
  for (const k of ["CLAUDE_CODE_REMOTE", "CLAUDE_CODE_PROJECTS_SESSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_PLUGIN_ROOT", "CLAUDE_PROJECT_DIR"]) if (!(k in env)) delete e[k];
  const r = spawnSync(process.execPath, [at, event], { cwd: repo, env: e, encoding: "utf8", timeout: 60_000, input: JSON.stringify({ session_id: sid, hook_event_name: event, cwd: repo, ...payload }) });
  const t = r.stdout.trim();
  return t.startsWith("{") ? JSON.parse(t).hookSpecificOutput : { additionalContext: t };
}
const owedFile = () => path.join(tmp, `${S.OWED}-${sid}`);
const RULES = "[deep-knowledge always-on]";

describe("standing rules a start did not deliver", () => {
  // What a killed start leaves behind: the note, and the once-per-session token already spent.
  const lose = (source = "startup") => {
    fs.writeFileSync(owedFile(), JSON.stringify({ id: "x", at: Date.now() - 60_000, names: ["ss.knowledge.index"], payload: { session_id: sid, source, cwd: repo } }));
    fs.writeFileSync(path.join(tmp, `dotclaude-ss-knowledge-index-${sid}`), "1");
  };

  test("a start that arrives leaves nothing owed", { timeout: 60_000 }, () => {
    expect(dispatch("SessionStart", { source: "startup" }).additionalContext).toContain(RULES);
    expect(fs.existsSync(owedFile())).toBe(false);
    expect(dispatch("UserPromptSubmit", { prompt: "hallo" }).additionalContext).not.toContain(RULES);
  });

  test("the next prompt hands them in, once", { timeout: 60_000 }, () => {
    lose();
    const r = dispatch("UserPromptSubmit", { prompt: "hallo" });
    expect(r.additionalContext).toContain(RULES);
    expect(r.hookEventName).toBe("UserPromptSubmit");
    expect(dispatch("UserPromptSubmit", { prompt: "weiter" }).additionalContext).not.toContain(RULES);
  });

  test("a prompt that do-batch collects never reaches the model: they wait for the next one", { timeout: 60_000 }, () => {
    lose();
    const batch = require("../lib/batch-state.js");
    batch.activate(repo);
    dispatch("UserPromptSubmit", { prompt: "rename the folders" });
    expect(fs.existsSync(owedFile())).toBe(true);
    batch.deactivate(repo);
    expect(dispatch("UserPromptSubmit", { prompt: "hallo" }).additionalContext).toContain(RULES);
  });

  test("a resume hands them in", { timeout: 60_000 }, () => {
    lose();
    expect(dispatch("SessionStart", { source: "resume" }).additionalContext).toContain(RULES);
    expect(fs.existsSync(owedFile())).toBe(false);
  });
});

describe("a rule module that hangs", () => {
  // The real plugin with ss.knowledge.index replaced by a busy loop.
  const hangingPlugin = () => {
    const plugin = path.join(root, "plugin");
    const src = path.resolve(HERE, "..", "..");
    fs.cpSync(src, plugin, { recursive: true, filter: (f) => !/node_modules|\.test\.js$|[\\/](?:evals|skills|bridge)$/.test(f.slice(src.length)) });
    fs.writeFileSync(path.join(plugin, "hooks", "session-start", "ss.knowledge.index.js"), "for(;;);");
    return plugin;
  };
  const timed = (fn) => { const t = Date.now(); return { r: fn(), ms: Date.now() - t }; };

  test("costs a start 10 s and one prompt 8 s; that prompt has the rules, the next one waits for nothing", { timeout: 90_000 }, () => {
    const at = path.join(hangingPlugin(), "hooks", "dispatch", "dispatch.js");
    const start = timed(() => dispatch("SessionStart", { source: "startup" }, {}, at));
    expect(start.ms).toBeLessThan(16_000);
    expect(fs.existsSync(owedFile())).toBe(true);
    const first = timed(() => dispatch("UserPromptSubmit", { prompt: "hallo" }, {}, at));
    expect(first.ms).toBeLessThan(13_000);
    expect(first.r.additionalContext).toContain(RULES);
    expect(first.r.additionalContext).toContain("## Tiers");
    expect(fs.existsSync(owedFile())).toBe(false);
    const second = timed(() => dispatch("UserPromptSubmit", { prompt: "weiter" }, {}, at));
    expect(second.ms).toBeLessThan(6_000);
    expect(second.r.additionalContext).not.toContain(RULES);
  });

  test("a replay that was killed is not run again: the rules come at once", { timeout: 60_000 }, () => {
    const at = path.join(hangingPlugin(), "hooks", "dispatch", "dispatch.js");
    fs.writeFileSync(owedFile(), JSON.stringify({ id: "x", at: 1, replayed: true, names: ["ss.knowledge.index"], payload: { session_id: sid, source: "startup", cwd: repo } }));
    const { r, ms } = timed(() => dispatch("UserPromptSubmit", { prompt: "hallo" }, {}, at));
    expect(ms).toBeLessThan(6_000);
    expect(r.additionalContext).toContain(RULES);
    expect(fs.existsSync(owedFile())).toBe(false);
  });

  test("the fallback keeps the delegation switch and names the file it cannot read", () => {
    const mod = { name: "ss.knowledge.index" };
    const lost = { timedOut: true };
    const text = (o) => S.contextOf(S.owedReply(mod, lost, "UserPromptSubmit", { cwd: repo }, o));
    expect(text(path.join(root, "gone"))).toMatch(/Read \S+agent-proactivity\.md now/);
    fs.mkdirSync(path.join(repo, ".claude"));
    fs.writeFileSync(path.join(repo, ".claude", "delegation.json"), '{"mode":"off"}');
    expect(text(undefined)).toMatch(/^\[delegation\] off/);
    expect(text(undefined)).not.toContain("## Tiers");
  });

  test("the fallback reads what ss.knowledge.index always injects", () => {
    expect(require("../session-start/ss.knowledge.index.js").ALWAYS_ON.map((f) => `deep-knowledge/${f}`)).toEqual([S.RULE_FILE["ss.knowledge.index"]]);
  });
});

describe("runEvent at a session start", () => {
  const mod = (name, body, rank) => {
    const file = path.join(root, `${name}.js`);
    fs.writeFileSync(file, body);
    return { name, file, timeoutS: 5, isolate: "worker", dispatch: true, rank };
  };
  const log = () => path.join(root, "log");
  const stamp = (n, ms) => `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log())},'+${n}\\n');setTimeout(()=>fs.appendFileSync(${JSON.stringify(log())},'-${n}\\n'),${ms});`;
  const run = (modules) => D.runEvent({ event: "SessionStart", raw: "{}", payload: {}, modules, budgetS: 20, tele: null, lanes: modules.map((m) => [m.name]) });

  test("the rules run alone first, the rest a few at a time", { timeout: 60_000 }, async () => {
    const rest = Array.from({ length: 12 }, (_, i) => mod(`m${i}`, stamp(`m${i}`, 60), i === 11 ? 1 : 2));
    await run([...rest, mod("rules", stamp("rules", 100), 0)]);
    const lines = fs.readFileSync(log(), "utf8").trim().split("\n");
    expect(lines.slice(0, 2)).toEqual(["+rules", "-rules"]);
    let now = 0;
    let most = 0;
    for (const l of lines) { now += l[0] === "+" ? 1 : -1; most = Math.max(most, now); }
    expect(lines).toHaveLength(26);
    expect(most).toBeLessThanOrEqual(S.poolSize());
  });

  test("the rules outlive their own short timeout on a slow machine", { timeout: 60_000 }, async () => {
    const m = { ...mod("rules", "setTimeout(()=>console.log('RULES'),1200)", 0), timeoutS: 0.5 };
    expect((await run([m])).stdout).toContain("RULES");
  });
});

describe("the merged text stays under the harness limit", () => {
  const res = (name, text) => ({ name, code: 0, stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } }), stderr: "", ms: 1 });
  const all = (rs) => rs.map(S.contextOf).filter(Boolean).join("\n\n");
  const ranks = new Map([["ss.knowledge.index", 0], ["ss.concept.resume", 1], ["ss.git.check", 2]]);
  const index = res("ss.knowledge.index", `RULES ${"r".repeat(4000)}\n\n[deep-knowledge] Reference docs: /p/INDEX.md has them.\n${"name · ".repeat(300)}`);

  test("what fits is not touched", () => {
    const rs = [index, res("ss.git.check", "g")];
    expect(S.capContext("SessionStart", rs, ranks, sid)).toBe(rs);
  });

  test("the doc names go first", () => {
    const text = all(S.capContext("SessionStart", [index, res("ss.git.check", "g".repeat(4000))], ranks, sid));
    expect(text).toContain("/p/INDEX.md has them.");
    expect(text).not.toContain("name ·");
    expect(text).toContain("g".repeat(4000));
  });

  test("then the parts without room go to a file the text names, waiting work before the rest", () => {
    const plain = { name: "ss.concept.resume", code: 0, stdout: `SUBMITTED ${"c".repeat(3500)}\n`, stderr: "", ms: 1 };
    const text = all(S.capContext("SessionStart", [index, res("ss.git.check", `On main.\n${"g".repeat(4000)}`), plain], ranks, sid));
    expect(text.length).toBeLessThanOrEqual(9500);
    expect(text).toContain("RULES");
    expect(text).toContain("c".repeat(3500));
    expect(text).toContain("- ss.git.check: On main.");
    const file = /Read (\S+\.md) before/.exec(text)[1];
    expect(fs.readFileSync(file, "utf8")).toContain("g".repeat(4000));
  });

  test("a cloud thread's start keeps rules and cloud block whole", { timeout: 60_000 }, () => {
    const c = dispatch("SessionStart", { source: "startup" }, { CLAUDE_CODE_REMOTE: "true", CLAUDE_CODE_PROJECTS_SESSION: "1", CLAUDE_CODE_ENTRYPOINT: "remote_projects" }).additionalContext;
    expect(c.length).toBeLessThanOrEqual(9500);
    expect(c).toContain(RULES);
    expect(c).toContain("**The rest needs the computer:**");
  });
});
