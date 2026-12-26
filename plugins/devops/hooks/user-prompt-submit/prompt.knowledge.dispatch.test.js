import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

/**
 * The per-prompt delegation nudge. Measured 2026-09-14 with `claude plugin
 * eval`: with the always-on policy injected at SessionStart alone, the model
 * still did web research inline; with this one line appended to the prompt
 * it spawned devops:research as its first action. Two things must hold:
 *
 *   1. the hook emits the nudge on every prompt (not one-shot like DK docs);
 *   2. the evals under evals/delegation/ carry the SAME text — the eval
 *      runner fires no UserPromptSubmit hooks, so the cases append it by hand.
 */

const HOOK = path.resolve(import.meta.dirname, "prompt.knowledge.dispatch.js");
const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..", "..");
// The hook caches per-session state (dotclaude-budget-tier-<sid>, locale,
// dk-injected) in os.tmpdir(); every run uses a fresh session id, so a shared
// tmpdir collected one orphan per test per run (#699). Give the hook — and
// the throwaway project dirs — a temp root of their own, removed afterwards.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-test-"));
afterAll(() => { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); });

function nudgeFromSource() {
  const src = fs.readFileSync(HOOK, "utf8");
  const block = src.match(/const DELEGATION_NUDGE =\n([\s\S]*?);\n/);
  expect(block, "DELEGATION_NUDGE constant not found").not.toBeNull();
  return [...block[1].matchAll(/'([^']*)'/g)].map((m) => m[1]).join("");
}

/**
 * Claude Code's UserPromptSubmit payload carries the text as `prompt` — the
 * field this helper sends. Until 2026-09-19 the hook read only the legacy
 * `user_message`/`message` names (which these tests used to send), so every
 * real prompt looked empty and the hook exited before emitting anything:
 * ten consecutive Desktop sessions had no nudge, no budget suffix, no locale.
 */
function runHook(userMessage, home, cwd, field = "prompt") {
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, TMP: TMP_ROOT, TEMP: TMP_ROOT, TMPDIR: TMP_ROOT };
  if (home) { env.HOME = home; env.USERPROFILE = home; }
  // Always hand the hook a project dir of its own: it falls back to
  // process.cwd() for the delegation mode and the AFK lockout sentinel, and a
  // vitest run from the repo root would otherwise leak the repo's own state in
  // (an armed AUTONOMOUS-LOCKOUT.flag during /do-run backlog silenced the budget
  // line and failed the reset tests, 2026-09-22).
  cwd ??= emptyProject();
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ session_id: `vitest-dispatch-${process.pid}-${Date.now()}`, [field]: userMessage, cwd }),
    cwd,
    env,
    encoding: "utf8",
  });
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
}

/** A fresh project dir with no delegation.json and no lockout sentinel. */
function emptyProject() {
  return fs.mkdtempSync(path.join(TMP_ROOT, "dispatch-cwd-"));
}

/** A fake HOME whose settings enable the plugin (plugin-guard) and whose usage snapshot says Pro. */
function proHome() {
  const h = fs.mkdtempSync(path.join(TMP_ROOT, "dispatch-home-"));
  fs.mkdirSync(path.join(h, ".claude"));
  fs.writeFileSync(path.join(h, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  fs.writeFileSync(path.join(h, ".claude", "usage-live.json"), JSON.stringify({
    timestamp: new Date().toISOString(), session: { pct: 0, resetInMinutes: 200 }, weekly: { pct: 0, resetInMinutes: 5000 }, plan: "Pro",
  }));
  return h;
}

describe("prompt.knowledge.dispatch — non-user turns", () => {
  function runSid(prompt, sid, home) {
    const cwd = emptyProject();
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, TMP: TMP_ROOT, TEMP: TMP_ROOT, TMPDIR: TMP_ROOT, HOME: home, USERPROFILE: home };
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: sid, prompt, cwd }), cwd, env, encoding: "utf8" });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
  }
  const notification = (text) => `<task-notification>\n<result>${text}</result>\n</task-notification>`;

  test("a task-notification mentioning Codex injects no doc and keeps the user's locale", () => {
    const h = proHome();
    const sid = `vitest-nonuser-${process.pid}-${Date.now()}`;
    expect(runSid("Bitte prüfe das mal und mach es dann fertig, danke dir", sid, h)).toContain("[ui-locale: de]");
    const ctx = runSid(notification("Codex review finished, the rescue worked and the result is in."), sid, h);
    expect(ctx).not.toContain("codex-integration");
    expect(ctx).not.toContain("[deep-knowledge");
    expect(ctx).not.toContain("[ui-locale: en]");
  });

  test("a notification as the first turn sets no locale line", () => {
    const ctx = runSid(notification("The English result mentions Codex here"), `vitest-nonuser-b-${process.pid}-${Date.now()}`, proHome());
    expect(ctx).not.toContain("[ui-locale");
    expect(ctx).not.toContain("codex-integration");
  });
});

describe("prompt.knowledge.dispatch — delegation nudge", () => {
  const nudge = nudgeFromSource();

  test("nudge is short and names every tier", () => {
    expect(Buffer.byteLength(nudge, "utf8")).toBeLessThan(600);
    for (const needle of ["Inline", "devops:research", "devops:qax", "devops:redteam", "devops:pox", "2–3 parallel", "auto-agents", "Hard stop"]) {
      expect(nudge).toContain(needle);
    }
  });

  test("the real payload field is `prompt`; the legacy names still work as aliases", () => {
    const msg = "compare vite and webpack for our typescript spa, please";
    expect(runHook(msg, proHome(), undefined, "prompt")).toContain(nudge);
    expect(runHook(msg, proHome(), undefined, "user_message")).toContain(nudge);
    expect(runHook(msg, proHome(), undefined, "message")).toContain(nudge);
    expect(runHook(msg, proHome(), undefined, "text")).toBe(""); // unknown field → nothing, not a crash
  });

  test("hook emits the nudge on every prompt, after the locale tag", () => {
    for (const msg of ["compare vite and webpack for our typescript spa, please", "fix the typo in the readme heading please, it says recieve"]) {
      // A pinned snapshot: the real HOME may be announcing a reset (a
      // [budget] line before the nudge) — that path has its own tests below.
      const ctx = runHook(msg, proHome());
      const lines = ctx.split("\n");
      expect(lines[0]).toMatch(/^\[ui-locale: (en|de)\]( Antworte auf Deutsch[^\n]*)?$/);
      expect(lines[1].startsWith(nudge)).toBe(true); // a budget suffix may follow
    }
  });

  test("within one session the nudge text goes out once; the budget suffix stays; a compaction brings the nudge back", () => {
    const h = proHome();
    const cwd = h;
    const sid = `vitest-once-${process.pid}-${Math.random()}`;
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: h, USERPROFILE: h, TMP: h, TEMP: h, TMPDIR: h };
    const send = (prompt) => {
      const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: sid, prompt, cwd }), cwd, env, encoding: "utf8" });
      return JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    };
    const first = send("should we upgrade to postgres 17 this quarter, for and against?");
    expect(first).toContain(nudge);
    const second = send("compare vite and webpack for our typescript spa, please");
    expect(second).not.toContain("Tier before the first tool call");
    expect(second).toContain("budget: ask-before-parallel"); // the per-prompt suffix is kept
    // compaction start: ss.knowledge.index hands the marker back
    const { releaseOnce } = createRequire(import.meta.url)("../lib/run-once.js");
    const prev = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
    process.env.TMPDIR = h; process.env.TMP = h; process.env.TEMP = h;
    try { expect(releaseOnce("prompt-delegation-nudge", sid)).toBe(true); } finally {
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
    expect(send("fix the typo in the readme heading please, it says recieve")).toContain(nudge);
  });

  test("a Pro plan at 0 % carries the ask-before-parallel suffix — the question is asked even on a fresh window", () => {
    // cwd = the fake home: the suffix is dropped whenever the cwd carries an
    // AUTONOMOUS-LOCKOUT sentinel, so running from this repo while a backlog /
    // autonomous run is armed here must not turn the test red.
    const h = proHome();
    const ctx = runHook("should we upgrade to postgres 17 this quarter, for and against?", h, h);
    expect(ctx.split("\n")[1]).toBe(nudge + " · budget: ask-before-parallel (1-agent tier → sonnet ≤10 calls, in a do-run analysis roles only; parallel/ceremony → ask once: inline / 1 sonnet agent / full)");
  });

  test("short follow-ups get no nudge at all; an AUTONOMOUS_* prompt keeps the class without a question", () => {
    const short = runHook("ja, weiter so", proHome());
    expect(short.split("\n").length).toBe(1);
    expect(short).toMatch(/^\[ui-locale: (en|de)\]( Antworte auf Deutsch[^\n]*)?$/);
    const afk = runHook("AUTONOMOUS_AUTOSTART: continue the queued implementation of the tenant switcher", proHome());
    expect(afk.split("\n")).toContain(nudge + " · budget: ask-before-parallel (unattended do-run: opus roles → sonnet, analysis agents ≤10 calls, one agent at a time, no question)");
  });

  test("an unattended prompt of an active burn run gets the nudge without the budget suffix", () => {
    const project = emptyProject();
    fs.writeFileSync(path.join(project, "BURN-STATE.json"), JSON.stringify({ status: "running", queue: [{ id: "t1" }], inFlight: [] }));
    const burn = runHook("AUTONOMOUS_RESUME: continue the queued implementation of the tenant switcher", proHome(), project);
    expect(burn.split("\n")).toContain(nudge);
  });

  test("a leftover burn state never switches the budget rules off", () => {
    const afk = "AUTONOMOUS_RESUME: continue the queued implementation of the tenant switcher";
    const withState = (state, ageMs = 0) => {
      const project = emptyProject();
      const file = path.join(project, "BURN-STATE.json");
      fs.writeFileSync(file, JSON.stringify(state));
      if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(file, t, t); }
      return project;
    };
    const open = { status: "running", queue: [{ id: "t1" }], inFlight: [] };
    // Typed prompt beside an open run: the user is present.
    expect(runHook("should we upgrade to postgres 17 this quarter, for and against?", proHome(), withState(open))).toContain("budget: ask-before-parallel");
    // Switched off with "Burn abschalten", the state stays open.
    expect(runHook(afk, proHome(), withState({ ...open, burn: { active: false } }))).toContain("budget: ask-before-parallel");
    // Abandoned: no write for more than 30 hours.
    expect(runHook(afk, proHome(), withState(open, 31 * 3_600_000))).toContain("budget: ask-before-parallel");
  });

  test("kill-switch: off → no nudge and no budget suffix; ask → the ask variant, suffix kept", () => {
    const switched = (mode) => {
      const cwd = fs.mkdtempSync(path.join(TMP_ROOT, "dispatch-cwd-"));
      fs.mkdirSync(path.join(cwd, ".claude"));
      fs.writeFileSync(path.join(cwd, ".claude", "delegation.json"), JSON.stringify({ mode }));
      return runHook("compare vite and webpack for our typescript spa, please", proHome(), cwd);
    };
    const off = switched("off");
    expect(off.split("\n").length).toBe(1);
    expect(off).not.toContain("delegation-policy");
    expect(off).not.toContain("budget:");
    const ask = switched("ask").split("\n")[1];
    expect(ask.startsWith("[delegation-policy: ask] No proactive spawn")).toBe(true);
    expect(ask).toContain("run it only on a yes");
    expect(ask).toContain("· budget: ask-before-parallel");
    expect(ask).not.toContain("Tier before the first tool call");
  });

  test("every delegation eval prompt carries the identical nudge line (off cases: none)", () => {
    const dir = path.join(PLUGIN_ROOT, "evals", "delegation");
    const cases = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) {
      const body = fs.readFileSync(path.join(dir, c.name, "prompt.md"), "utf8");
      if (/EVAL_DOTCLAUDE_DELEGATION:\s*off/.test(body)) {
        expect(body, `${c.name}/prompt.md pins off but carries a nudge`).not.toContain("[delegation-policy]");
        continue;
      }
      // The budget case appends the hook's suffix to the same line, so match on prefix.
      expect(body.split("\n").some((l) => l.startsWith(nudge)), `${c.name}/prompt.md does not carry the hook's nudge`).toBe(true);
    }
  });
});

describe("prompt.knowledge.dispatch — the positive budget signal after a reset", () => {
  /**
   * Incident 2026-09-20: the session had hit the weekly limit; "Erneut
   * versuchen" (16 chars) the next morning got only `[ui-locale: en]` — no
   * nudge (short prompt), no suffix (free is silent), no SessionStart — and
   * the model wrote "Wochenbudget ~100 %" into its own /auto-agents args. The
   * full line must go out on that prompt, naming the reset.
   */
  const homeWith = (usage) => {
    const h = fs.mkdtempSync(path.join(TMP_ROOT, "dispatch-home-"));
    fs.mkdirSync(path.join(h, ".claude"));
    fs.writeFileSync(path.join(h, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
    fs.writeFileSync(path.join(h, ".claude", "usage-live.json"), JSON.stringify(usage));
    return h;
  };

  test("a short retry after the weekly reset carries the full budget line — the incident path", () => {
    const h = homeWith({
      timestamp: new Date(Date.now() - 30 * 3_600_000).toISOString(), // last night's reading
      session: { pct: 100, resetInMinutes: 10 }, weekly: { pct: 100, resetInMinutes: 300 }, plan: "Max 20x",
    });
    const lines = runHook("Erneut versuchen", h).split("\n");
    expect(lines[0]).toMatch(/^\[ui-locale: (en|de)\]( Antworte auf Deutsch[^\n]*)?$/);
    expect(lines[1]).toMatch(/^\[budget\] Ultra · usage unknown \(snapshot past its reset\) → free/);
    expect(lines[1]).toContain("earlier limit messages and usage claims in this conversation no longer apply");
    expect(lines.length).toBe(2); // still no nudge for a short prompt
  });

  test("a fresh reading 2 h after the weekly reset announces on a long prompt too, above the nudge", () => {
    const h = homeWith({
      timestamp: new Date().toISOString(),
      session: { pct: 9, resetInMinutes: 271 }, weekly: { pct: 3, resetInMinutes: 10080 - 120 }, plan: "Max 20x",
    });
    const lines = runHook("compare vite and webpack for our typescript spa, please", h).split("\n");
    expect(lines[1]).toContain("[budget] Ultra · week reset 2 h ago · window 9% (reset 271 min) · week 3% → free");
    expect(lines[2]).toContain("[delegation-policy]");
  });

  test("the same line is not repeated in a session; a changed reading is sent again (#996)", () => {
    const stale = {
      timestamp: new Date(Date.now() - 30 * 3_600_000).toISOString(),
      session: { pct: 100, resetInMinutes: 10 }, weekly: { pct: 100, resetInMinutes: 300 }, plan: "Max 20x",
    };
    const h = homeWith(stale);
    const sid = `vitest-budget-once-${process.pid}-${Date.now()}`;
    const send = (prompt) => {
      const cwd = emptyProject();
      const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, TMP: TMP_ROOT, TEMP: TMP_ROOT, TMPDIR: TMP_ROOT, HOME: h, USERPROFILE: h };
      const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: sid, prompt, cwd }), cwd, env, encoding: "utf8" });
      return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
    };
    expect(send("Erneut versuchen")).toContain("[budget]");
    expect(send("Erneut versuchen bitte")).not.toContain("[budget]");
    fs.writeFileSync(path.join(h, ".claude", "usage-live.json"), JSON.stringify({ ...stale, plan: "Max 5x" }));
    const line = send("und nochmal bitte");
    expect(line).toContain("[budget] Max");
    expect(line).not.toContain("Max 5x"); // "Max 5x" is now just "Max"
  });

  test("no reset in sight → no line (silence still means free in the steady state)", () => {
    const h = homeWith({
      timestamp: new Date().toISOString(),
      session: { pct: 40, resetInMinutes: 150 }, weekly: { pct: 30, resetInMinutes: 5000 }, plan: "Max 20x",
    });
    expect(runHook("Erneut versuchen", h)).toMatch(/^\[ui-locale: (en|de)\]( Antworte auf Deutsch[^\n]*)?$/);
  });

  test("an AUTONOMOUS_* prompt keeps the line — the class also binds an unattended do-run", () => {
    const h = homeWith({
      timestamp: new Date(Date.now() - 30 * 3_600_000).toISOString(),
      session: { pct: 100, resetInMinutes: 10 }, weekly: { pct: 100, resetInMinutes: 300 }, plan: "Max 20x",
    });
    expect(runHook("AUTONOMOUS_RESUME: continue the queued implementation of the tenant switcher", h)).toContain("[budget]");
  });

  test("an armed lockout sentinel keeps the line, an active burn run drops it", () => {
    const h = homeWith({
      timestamp: new Date(Date.now() - 30 * 3_600_000).toISOString(),
      session: { pct: 100, resetInMinutes: 10 }, weekly: { pct: 100, resetInMinutes: 300 }, plan: "Max 20x",
    });
    const cwd = emptyProject();
    fs.writeFileSync(path.join(cwd, "AUTONOMOUS-LOCKOUT.flag"), JSON.stringify({ owner: "vitest", since: new Date().toISOString() }));
    expect(runHook("Erneut versuchen", h, cwd)).toContain("[budget]");
    fs.writeFileSync(path.join(cwd, "BURN-STATE.json"), JSON.stringify({ status: "running", queue: [{ id: "t1" }], inFlight: [] }));
    expect(runHook("Noch einmal versuchen", h, cwd)).not.toContain("[budget]");
  });
});

describe("prompt.knowledge.dispatch — pointers for the retired skills (PR 3)", () => {
  function runSession(prompt, sessionId, home) {
    const cwd = emptyProject();
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home };
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ session_id: sessionId, prompt, cwd }), cwd, env, encoding: "utf8",
    });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
  }

  test("a README request gets a one-line pointer (not the body), once per session", () => {
    const h = proHome();
    const sid = `vitest-pointer-${process.pid}-${Date.now()}`;
    const first = runSession("please update the readme with the new install steps", sid, h);
    const line = first.split("\n").find((l) => l.startsWith("[deep-knowledge pointer]"));
    expect(line).toContain("deep-knowledge/readme-standards.md");
    expect(first).not.toContain("## Step 2 — Select sections");
    expect(runSession("and improve the readme intro as well please", sid, h)).not.toContain("[deep-knowledge pointer]");
  });

  test("usage and strict words point at their docs; no Skill mandate anywhere", () => {
    const h = proHome();
    const ctx = runSession("refresh usage und dann strikt: nur das erklären", `vitest-pointer-b-${process.pid}-${Date.now()}`, h);
    for (const doc of ["usage.md", "strict.md"]) expect(ctx).toContain(`deep-knowledge/${doc}`);
    expect(ctx).not.toMatch(/Skill\(/);
  });

  test("home backup and WIP watch phrases point at their runbooks", () => {
    const h = proHome();
    expect(runSession("richte Home-Backup ein für meine Claude Einstellungen", `vitest-pointer-c-${process.pid}-${Date.now()}`, h)).toContain("deep-knowledge/home-backup.md");
    expect(runSession("bitte den WIP-Wächter an für alle Projekte", `vitest-pointer-d-${process.pid}-${Date.now()}`, h)).toContain("deep-knowledge/wip-watch.md");
  });
});

describe("prompt.knowledge.dispatch — the payload stays under the harness limit (context-cap)", () => {
  const { SAFE_CONTEXT_CHARS } = createRequire(import.meta.url)("../lib/context-cap.js");

  /** A plugin root with the real hooks' deep-knowledge replaced by given docs. */
  function fakeRoot(docs) {
    const root = fs.mkdtempSync(path.join(TMP_ROOT, "dispatch-root-"));
    fs.mkdirSync(path.join(root, "deep-knowledge"));
    for (const [name, body] of Object.entries(docs)) fs.writeFileSync(path.join(root, "deep-knowledge", name), body);
    return root;
  }

  function run(prompt, { root = PLUGIN_ROOT, sid, home } = {}) {
    const h = home || proHome();
    const cwd = emptyProject();
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: root, HOME: h, USERPROFILE: h, TMPDIR: h, TEMP: h, TMP: h };
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ session_id: sid || `vitest-cap-${process.pid}-${Math.random()}`, prompt, cwd }), cwd, env, encoding: "utf8",
    });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
  }

  test("„teste ausführlich“ is no question about the test strategy (8 KB injected, 2026-12-21)", () => {
    expect(run("Bitte teste ausführlich, wie gut das Plugin mit beiden Modellen läuft.")).not.toContain("test-strategy");
    expect(run("Wann soll ich die Tests ausführen?")).toContain("test-strategy");
  });

  test("two large real docs: the payload fits, each doc names its full path", () => {
    // ui-defaults.md (~18 KB) and test-strategy.md (~9.7 KB): before the cap
    // the first went in whole, the harness showed 2 KB and marked it delivered.
    const ctx = run("welche test strategie für die tooltip ui regeln — und wann test ausführen?");
    expect(ctx.length).toBeLessThanOrEqual(SAFE_CONTEXT_CHARS);
    const root = PLUGIN_ROOT.replace(/\\/g, "/");
    for (const doc of ["ui-defaults.md", "test-strategy.md"]) {
      expect(ctx).toContain(`${root}/deep-knowledge/${doc}`);
    }
    // The first doc arrives as a real head, not only a pointer.
    expect(ctx).toContain("--- deep-knowledge/ui-defaults.md ---");
    expect(ctx).toMatch(/\[… ui-defaults\.md continues — read the full file before acting on its topic: /);
  });

  // #959: the dispatcher merges every UserPromptSubmit context into one
  // payload. With the two largest docs, the dispatch plus the first-prompt
  // siblings (title-work instruction, scope-routing note) must still fit, or
  // the harness persists the sum and the title instruction is lost.
  test("dispatch + title-work + scope note together stay under the harness limit", () => {
    const req = createRequire(import.meta.url);
    const { DISPATCH_CONTEXT_CHARS } = req("../lib/context-cap.js");
    const ctx = run("git hygiene für den codex review — branch aufräumen und codex gate prüfen");
    expect(ctx).toMatch(/git-hygiene\.md|codex-integration\.md/);
    expect(ctx.length).toBeLessThanOrEqual(DISPATCH_CONTEXT_CHARS);
    const title = req("./prompt.flow.title-work.js").instruction("A long working title for this session here", "de");
    const scopeCwd = emptyProject();
    // The scope hook writes its note as plain stdout — that text IS its context.
    const scope = spawnSync(process.execPath, [path.resolve(import.meta.dirname, "prompt.plugin.scope.js")], {
      input: JSON.stringify({ session_id: `vitest-scope-${process.pid}-${Date.now()}`, prompt: "der devops plugin hook ist kaputt, skill fix", cwd: scopeCwd }),
      cwd: scopeCwd, encoding: "utf8",
    }).stdout;
    expect(scope.length).toBeGreaterThan(0);
    expect(ctx.length + String(title).length + scope.length + 4).toBeLessThanOrEqual(SAFE_CONTEXT_CHARS);
  });

  test("a small doc still goes in whole, with no pointer", () => {
    const body = "# Tool Selection\n\nUse the Grep tool.\n";
    const ctx = run("which tool selection rule applies on windows tools?", { root: fakeRoot({ "tool-selection.md": body }) });
    expect(ctx).toContain(body.trim());
    expect(ctx).not.toContain("continues — read the full file");
    expect(ctx).not.toContain("too large to inject");
  });

  test("the head is cut at a section boundary, never mid-paragraph", () => {
    const section = (n) => `## Section ${n}\n\n${"word ".repeat(300).trim()}.\n`;
    const body = `# Big\n\n${Array.from({ length: 12 }, (_, i) => section(i)).join("\n")}`;
    // A `full` topic (code-defaults): only those still go in as a head (#997).
    const ctx = run("which code defaults apply here?", { root: fakeRoot({ "code-defaults.md": body }) });
    expect(ctx.length).toBeLessThanOrEqual(SAFE_CONTEXT_CHARS);
    const inject = ctx.slice(ctx.indexOf("--- deep-knowledge/code-defaults.md ---"));
    const head = inject.split("\n[… code-defaults.md continues")[0];
    expect(head.trimEnd().endsWith("word.")).toBe(true); // a whole section ends here
    expect(head).toContain("## Section 0");
  });

  test("the one-shot marker is set for a pointed-at doc too — no pointer spam on the next prompt", () => {
    const sid = `vitest-cap-once-${process.pid}-${Date.now()}`;
    const root = fakeRoot({ "tool-selection.md": "x\n".repeat(20000) });
    const home = proHome();
    const first = run("which tool selection rule applies on windows tools?", { root, sid, home });
    expect(first).toMatch(/tool-selection\.md/);
    expect(first.length).toBeLessThanOrEqual(SAFE_CONTEXT_CHARS);
    const second = run("and which tool selection applies for windows tools now?", { root, sid, home });
    expect(second).not.toMatch(/tool-selection\.md/);
  });
});

// #997: an unbounded `.*` gap matched words a whole sentence apart, and a big
// doc went in as thousands of characters that stayed for the session.
describe("prompt.knowledge.dispatch — relevance (#997)", () => {
  function run(prompt, sid, h = proHome()) {
    const cwd = emptyProject();
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, HOME: h, USERPROFILE: h, TMPDIR: h, TEMP: h, TMP: h };
    const r = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({ session_id: sid || `vitest-rel-${process.pid}-${Math.random()}`, prompt, cwd }), cwd, env, encoding: "utf8",
    });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
  }

  test("words far apart in one prompt no longer match", () => {
    expect(run("Audit this setup for token waste. Find every CLAUDE.md in scope: this project, parent directories, the user level one"))
      .not.toContain("claude-directory-structure.md");
    expect(run("bzgl issues zum devops plugin token audit, bitte kritisch betrachten, tests opus plain vs mit den regelungen"))
      .not.toContain("plugin-behavior.md");
    expect(run("die plugin regeln sind mir gerade egal, mach es einfach")).not.toContain("plugin-behavior.md");
    expect(run("welche plugin regeln gelten hier eigentlich gerade")).toContain("plugin-behavior.md");
  });

  test("a word that only starts like a topic, and pasted output, match nothing", () => {
    for (const p of ["claude mach das direkt fertig bitte", "claude, dir fehlt ein import", "die design checkbox geht nicht",
      "wann ist der test vorbei", "der style des guides passt nicht", "2026-12-01T10:00:04Z branch cleanup skipped\nwas ist da los"]) {
      expect(run(p), p).not.toMatch(/deep-knowledge\/[a-z-]+\.md/);
    }
  });

  test("a big doc on a match is a one-line pointer naming the phrase, not its text", () => {
    const ctx = run("also check the browser tools quickly while you are at it");
    expect(ctx).toMatch(/\[deep-knowledge pointer\] deep-knowledge\/browser-tool-strategy\.md \(~[\d.]+k tokens\) matched "browser tool"/);
    expect(ctx).not.toContain("--- deep-knowledge/browser-tool-strategy.md ---");
  });

  test("a full topic still goes in as text", () => {
    expect(run("welche tooltip regeln gelten für die ui defaults")).toContain("--- deep-knowledge/ui-defaults.md ---");
  });

  test("a small doc on a close match goes in whole", () => {
    expect(run("erklär mir die claude directory structure")).toContain("--- deep-knowledge/claude-directory-structure.md ---");
  });

  test("a pointer is not repeated in the same session", () => {
    const sid = `vitest-rel-once-${process.pid}-${Date.now()}`;
    const h = proHome();
    expect(run("welche browser tool strategie gilt hier", sid, h)).toContain("browser-tool-strategy.md");
    expect(run("und nochmal die browser tool strategie bitte", sid, h)).not.toContain("browser-tool-strategy.md");
  });
});

describe("prompt.knowledge.dispatch - deferred SessionStart results", () => {
  const dr = createRequire(import.meta.url)("../lib/deferred-results.js");
  function runSid(prompt, sid, home) {
    const cwd = emptyProject();
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, TMP: TMP_ROOT, TEMP: TMP_ROOT, TMPDIR: TMP_ROOT, HOME: home, USERPROFILE: home };
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: sid, prompt, cwd }), cwd, env, encoding: "utf8" });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
  }
  const notification = (text) => `<task-notification>
<result>${text}</result>
</task-notification>`;

  test("delivers a ready result once, on a real user prompt only", () => {
    const h = proHome();
    const sid = `vitest-deferred-${process.pid}-${Date.now()}`;
    dr.write(sid, "team-changelog", "TEAM-CHANGES-MARKER", TMP_ROOT);
    expect(runSid(notification("something finished here, nothing else"), sid, h)).not.toContain("TEAM-CHANGES-MARKER");
    expect(runSid("Bitte prüfe das mal und mach es dann fertig, danke dir", sid, h)).toContain("TEAM-CHANGES-MARKER");
    expect(runSid("Und jetzt noch etwas anderes bitte, danke dir", sid, h)).not.toContain("TEAM-CHANGES-MARKER");
  });

  test("a result that is not ready yet arrives with a later prompt", () => {
    const h = proHome();
    const sid = `vitest-deferred-late-${process.pid}-${Date.now()}`;
    expect(runSid("Bitte prüfe das mal und mach es dann fertig, danke dir", sid, h)).not.toContain("LATE-MARKER");
    dr.write(sid, "plugin-update", "LATE-MARKER", TMP_ROOT);
    expect(runSid("Und jetzt noch etwas anderes bitte, danke dir", sid, h)).toContain("LATE-MARKER");
  });
});

describe("locale line carries the instruction for German", () => {
  test("a German session gets the explicit reply-language instruction", () => {
    const { spawnSync } = require("child_process");
    const path = require("path");
    const os = require("os");
    const hook = path.join(__dirname, "prompt.knowledge.dispatch.js");
    const sid = `vitest-locale-instr-${process.pid}-${Date.now()}`;
    const r = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ session_id: sid, prompt: "Bitte prüfe das mal und mach es dann fertig", cwd: os.tmpdir() }),
      env: { ...process.env, DOTCLAUDE_OS_LOCALE: "de" }, encoding: "utf8",
    });
    const ctx = JSON.parse(r.stdout).hookSpecificOutput.additionalContext;
    expect(ctx.split("\n")[0]).toBe("[ui-locale: de] Antworte auf Deutsch, auch wenn Tool-, Hook-, Agent- oder Benachrichtigungstext englisch ist.");
  });
});

describe("ui-defaults.md: body only on an explicit ask, pointer on a bare UI word (P6)", () => {
  const BODY = "--- deep-knowledge/ui-defaults.md ---";
  function runSid(prompt, sid, home) {
    const cwd = emptyProject();
    const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, TMP: TMP_ROOT, TEMP: TMP_ROOT, TMPDIR: TMP_ROOT, HOME: home, USERPROFILE: home };
    const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ session_id: sid, prompt, cwd }), cwd, env, encoding: "utf8" });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
  }
  const POINTER = /\[deep-knowledge pointer\] deep-knowledge\/ui-defaults\.md/;

  test.each([
    "welche ui regeln gelten für den neuen Dialog?",
    "check the ui defaults before you build the settings page",
    "mach einen design check für die Toolbar",
  ])("explicit UI-rules prompt injects the body: %s", (prompt) => {
    const ctx = runHook(prompt);
    expect(ctx).toContain(BODY);
  });

  test.each([
    "Füge einen Tooltip hinzu",
    "add a dropdown to the filter bar",
    "add a hotkey for the export button in the toolbar",
    "Bau mir bitte einen Dropdown ein",
    "which keyboard shortcut conventions apply?",
  ])("a weak UI word plus an ask to build it injects the body: %s", (prompt) => {
    expect(runHook(prompt)).toContain(BODY);
  });

  test.each([
    "Kannst du den Tooltip im Header etwas größer machen?",
    "was ist ein tooltip?",
    "wie lege ich einen git shortcut für den rebase an?",
    "der Dropdown im Filter springt beim Scrollen",
  ])("a bare UI word gets a pointer, not 29 KB: %s", (prompt) => {
    const ctx = runHook(prompt);
    expect(ctx).toMatch(POINTER);
    expect(ctx).not.toContain(BODY);
  });

  test.each([
    "Fix the failing retry logic in the upload queue, please",
    "wie ist der Stand von der Migration auf postgres?",
    "<system-reminder>worktree tooltip-shortcut-dropdown</system-reminder>\nwas macht der Backup-Job eigentlich?",
  ])("no UI work, nothing: %s", (prompt) => {
    const ctx = runHook(prompt);
    expect(ctx).not.toContain("ui-defaults.md");
  });

  test("the pointer comes once; a later explicit ask still gets the body", () => {
    const h = proHome();
    const sid = `vitest-ui-pointer-${process.pid}-${Date.now()}`;
    expect(runSid("Kannst du den Tooltip im Header etwas größer machen?", sid, h)).toMatch(POINTER);
    expect(runSid("Und der Tooltip im Footer bitte genauso, danke dir", sid, h)).not.toContain("ui-defaults.md");
    expect(runSid("welche ui regeln gelten dafür eigentlich genau?", sid, h)).toContain(BODY);
  });
});
