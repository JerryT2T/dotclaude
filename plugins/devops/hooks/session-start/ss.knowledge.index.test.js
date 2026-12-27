import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildContext, indexRows, ALWAYS_ON, MAX_ALWAYS_ON_BYTES } = require("./ss.knowledge.index.js");
const { SAFE_CONTEXT_CHARS } = require("../lib/context-cap.js");

/**
 * The bug this pins: `agent-proactivity.md` said "orchestrate by default", but
 * it only ever reached context when the prompt matched /proactiv/ in the
 * dispatch hook — so the rule was dead and the user had to ask for agents
 * every time. The delegation policy is now an ALWAYS_ON doc, injected in full
 * next to the index at every session start (startup/clear/compact).
 */

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..", "..");

function tmpPlugin(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dk-index-"));
  fs.mkdirSync(path.join(root, "deep-knowledge"));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, "deep-knowledge", name), body);
  }
  return root;
}

describe("ss.knowledge.index — always-on policy injection", () => {
  test("real plugin: rules first, the policy in full, the index last", () => {
    const ctx = buildContext(PLUGIN_ROOT);
    expect(ctx).not.toBeNull();
    expect(ALWAYS_ON).toContain("agent-proactivity.md");

    const policy = fs
      .readFileSync(path.join(PLUGIN_ROOT, "deep-knowledge", "agent-proactivity.md"), "utf8")
      .trim();
    expect(ctx).toContain("[deep-knowledge always-on] deep-knowledge/agent-proactivity.md");
    expect(ctx).toContain(policy);
    // What always holds comes first: plugin root, switch, budget, then policy.
    const lines = ctx.split("\n");
    expect(lines[0]).toMatch(/^\[devops\] \{PLUGIN_ROOT\} = /);
    expect(lines[1]).toMatch(/^\[delegation\] (auto|ask|off) \(/);
    expect(lines[2]).toMatch(/^\[budget\] .* → (free|ask-before-parallel|sonnet-only)/);
    expect(ctx.indexOf("[budget]")).toBeLessThan(ctx.indexOf("always-on"));
    // The index comes after the policy — the part a cut may lose.
    expect(ctx.indexOf("always-on")).toBeLessThan(ctx.indexOf("[deep-knowledge] Reference docs"));
    expect(ctx).toContain("/deep-knowledge/INDEX.md has a one-line summary");
  });

  test("real plugin: the whole payload stays under the harness preview limit", () => {
    // Above ~10 000 chars Claude Code shows only a 2 KB preview (lib/context-cap).
    // Pin it with a long plugin root, as an installed cache path can be.
    const ctx = buildContext(PLUGIN_ROOT);
    expect(ctx.length).toBeLessThanOrEqual(SAFE_CONTEXT_CHARS);
    for (const row of indexRows(fs.readFileSync(path.join(PLUGIN_ROOT, "deep-knowledge", "INDEX.md"), "utf8"))) {
      expect(ctx).toContain(row.file); // every doc stays discoverable by name
    }
  });

  test("the index shrinks before the policy does", () => {
    const rows = Array.from({ length: 40 }, (_, i) => `| [doc-${i}.md](doc-${i}.md) | Topic number ${i} with a longer title | summary |`);
    const policy = "p".repeat(6000);
    const root = tmpPlugin({ "INDEX.md": ["| File | Topic | Summary |", ...rows].join("\n"), "agent-proactivity.md": policy });
    const ctx = buildContext(root);
    expect(ctx).toContain(policy);
    expect(ctx).toContain("doc-39"); // file names listed
    expect(ctx).not.toContain("Topic number 39"); // topics live in INDEX.md only

    const big = tmpPlugin({
      "INDEX.md": ["| File | Topic | Summary |", ...rows].join("\n"),
      "agent-proactivity.md": "p".repeat(7000),
    });
    const tight = buildContext(big);
    expect(tight).toContain("p".repeat(7000));
    expect(tight.length).toBeLessThanOrEqual(SAFE_CONTEXT_CHARS);
        expect(tight).toContain("doc-39");

    const many = Array.from({ length: 400 }, (_, i) => `| [a-long-document-name-${i}.md](x) | T | s |`);
    const huge = tmpPlugin({ "INDEX.md": many.join("\n"), "agent-proactivity.md": "p".repeat(7000) });
    const onlyPointer = buildContext(huge);
    expect(onlyPointer).toContain("p".repeat(7000));
    expect(onlyPointer).not.toContain("a-long-document-name-399");
    expect(onlyPointer).toContain("INDEX.md has a one-line summary");
  });

  test("indexRows reads file and topic from the generated table", () => {
    expect(indexRows("| [a.md](a.md) | Alpha | x |\n| File | Topic |\n| [b-c.md](b-c.md) | Beta · Gamma | y |")).toEqual([
      { file: "a", topic: "Alpha" },
      { file: "b-c", topic: "Beta · Gamma" },
    ]);
  });

  test("the policy stays under the preload cap", () => {
    for (const file of ALWAYS_ON) {
      const bytes = Buffer.byteLength(
        fs.readFileSync(path.join(PLUGIN_ROOT, "deep-knowledge", file), "utf8"),
        "utf8",
      );
      expect(bytes).toBeLessThanOrEqual(MAX_ALWAYS_ON_BYTES);
    }
  });

  test("a missing always-on file is skipped, index still goes", () => {
    const root = tmpPlugin({ "INDEX.md": "# Index\n\n| [x.md](x.md) | Ex | s |" });
    const ctx = buildContext(root);
    expect(ctx).toContain("x");
    expect(ctx).not.toContain("always-on");
  });

  test("an oversized always-on file is skipped, not truncated", () => {
    const root = tmpPlugin({
      "INDEX.md": "# Index",
      "agent-proactivity.md": "x".repeat(MAX_ALWAYS_ON_BYTES + 1),
    });
    const ctx = buildContext(root);
    expect(ctx).toContain("[deep-knowledge] Reference docs");
    expect(ctx).not.toContain("always-on");
  });

  test("the literal {PLUGIN_ROOT} line is injected with the given root (forward slashes)", () => {
    const ctx = buildContext(PLUGIN_ROOT);
    const root = PLUGIN_ROOT.replace(/\\/g, "/");
    expect(ctx).toContain(`[devops] {PLUGIN_ROOT} = ${root} `);
    // No example path in the line: the root is spelled once there (the index pointer names it a second time).
    expect(ctx.split("\n")[0].split(root).length - 1).toBe(1);
    expect(ctx).toContain("$CLAUDE_PLUGIN_ROOT is NOT set in the Bash tool");
    expect(ctx).toContain("Never search the filesystem");
    // The very first line — it must survive any cut.
    expect(ctx.indexOf("{PLUGIN_ROOT} =")).toBe(ctx.indexOf("[devops]") + "[devops] ".length);
    expect(ctx.startsWith("[devops] {PLUGIN_ROOT} = ")).toBe(true);
  });

  test("no INDEX.md → nothing to inject", () => {
    const root = tmpPlugin({ "agent-proactivity.md": "policy" });
    expect(buildContext(root)).toBeNull();
  });
});

describe("ss.knowledge.index — kill-switch", () => {
  const withSwitch = (mode) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "dk-cwd-"));
    fs.mkdirSync(path.join(cwd, ".claude"));
    fs.writeFileSync(path.join(cwd, ".claude", "delegation.json"), JSON.stringify({ mode }));
    return buildContext(PLUGIN_ROOT, null, cwd);
  };

  test("off: the policy body is NOT preloaded, the one-line state replaces it", () => {
    const ctx = withSwitch("off");
    expect(ctx).toContain("[deep-knowledge] Reference docs");
    expect(ctx).not.toContain("always-on");
    expect(ctx).not.toContain("## Tiers");
    expect(ctx).toContain("[delegation] off (.claude/delegation.json) — no proactive delegation, no offers");
    expect(ctx.split("\n")[2]).toMatch(/^\[budget\] /);
  });

  test("ask: policy preloaded as usual, the line says offer-then-yes", () => {
    const ctx = withSwitch("ask");
    expect(ctx).toContain("always-on");
    expect(ctx).toContain("[delegation] ask (.claude/delegation.json) — no proactive spawn — offer any tier above Inline");
  });

  test("the policy itself names the switch and ranks it below hard stop/go", () => {
    const policy = fs.readFileSync(path.join(PLUGIN_ROOT, "deep-knowledge", "agent-proactivity.md"), "utf8");
    expect(policy).toMatch(/explicit run skill > hard stop > hard go > switch > escalation > tier table/);
    expect(policy).toContain(".claude/delegation.json");
  });
});

describe("ss.knowledge.index — compaction", () => {
  test("a compact start re-injects even though run-once already fired for this session_id", () => {
    const { spawnSync } = require("node:child_process");
    const hook = path.join(PLUGIN_ROOT, "hooks", "session-start", "ss.knowledge.index.js");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "dk-home-"));
    fs.mkdirSync(path.join(home, ".claude"));
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
    const sid = `vitest-compact-${process.pid}-${Date.now()}`;
    const run = (source) => spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ session_id: sid, source }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: home, USERPROFILE: home },
      encoding: "utf8",
    }).stdout;
    expect(run("startup")).toContain("always-on");
    expect(run("startup")).toBe("");        // run-once holds within the session
    expect(run("compact")).toContain("always-on"); // compaction dropped it → inject again
    // Resume: not the index (still in context) — only a fresh budget line,
    // and on every resume (a session resumed after a limit hit must not keep
    // last night's class). No usage file in this HOME → the honest unknown.
    const resumed = run("resume");
    expect(resumed).not.toContain("always-on");
    expect(JSON.parse(resumed).hookSpecificOutput.additionalContext).toMatch(/^\[budget\] plan unknown · usage unknown → ask-before-parallel/);
    expect(run("resume")).toContain("[budget]"); // no run-once on resume
  });

  test("starts without a session id do not share one marker: each gets the rules", () => {
    const { spawnSync } = require("node:child_process");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dk-noid-"));
    fs.mkdirSync(path.join(tmp, ".claude"));
    fs.writeFileSync(path.join(tmp, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
    const run = () => spawnSync(process.execPath, [path.join(PLUGIN_ROOT, "hooks", "session-start", "ss.knowledge.index.js")], {
      input: JSON.stringify({ source: "startup" }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: tmp, USERPROFILE: tmp, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
      encoding: "utf8",
    }).stdout;
    expect(run()).toContain("always-on");
    expect(run()).toContain("always-on");
  });

  test("a compact start forgets the dispatched docs, so they can be pointed to again (#997)", () => {
    const { spawnSync } = require("node:child_process");
    const { sessionFile, writeSessionFile } = require("../lib/session-id.js");
    const hook = path.join(PLUGIN_ROOT, "hooks", "session-start", "ss.knowledge.index.js");
    const sid = `vitest-compact-dk-${process.pid}-${Date.now()}`;
    const markers = ["dotclaude-dk-injected", "dotclaude-budget-line-sent"].map((m) => sessionFile(m, sid));
    for (const m of markers) writeSessionFile(m, "x");
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ session_id: sid, source: "compact" }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT },
      encoding: "utf8",
    });
    for (const m of markers) expect(fs.existsSync(m)).toBe(false);
  });
});
