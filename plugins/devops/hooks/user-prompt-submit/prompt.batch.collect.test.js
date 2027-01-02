import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAck, buildRearmAck, buildMergeContext, fireMerge, renderSyncLines, buildActivationGuard,
  buildAttachmentGuard, retireTitleLines, buildEmptyQueueNotice, syncMain, INLINE_LIMIT, GIT_SYNC_SCRIPT,
} from "./prompt.batch.collect.js";
import { activate, appendNote, readNotes, isModeActive, modePath, notesPath } from "../lib/batch-state.js";

const HOOK = fileURLToPath(new URL("./prompt.batch.collect.js", import.meta.url));

let cwd;

/**
 * Run the hook exactly as the harness does: JSON on stdin, project as cwd.
 * The temp project carries its own settings.json so plugin-guard passes
 * regardless of the machine's global plugin state.
 */
function runHook(payload, env) {
  const res = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd, ...payload }),
    cwd,
    encoding: "utf8",
    // Never the real shared project folder of a cloud session running the tests.
    env: { ...process.env, DEVOPS_BATCH_SHARED_DIR: path.join(cwd, "shared"), ...(env || {}) },
  });
  return panelView(res);
}

/**
 * A collected prompt is blocked with JSON on stdout (decision "block"), not
 * exit 2: `blocked` is that verdict, `panel` the text the user sees in the
 * red panel (the block reason, else stderr), `stdout` only context for the
 * model — empty on a block.
 */
function panelView(res) {
  const out = res.stdout || "";
  let block = null;
  try { const j = JSON.parse(out.trim()); if (j && j.decision === "block") block = j; } catch { /* plain context */ }
  const stderr = res.stderr || "";
  return {
    code: res.status, blocked: Boolean(block), stdout: block ? "" : out, stderr,
    panel: block ? block.reason : stderr, json: block,
  };
}

/** A throwaway home dir holding a known claude-batch.json, so a test never
 *  depends on the developer's own global marker config. */
function fakeHome(config) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "batch-hook-home-"));
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(home, ".claude", "claude-batch.json"), JSON.stringify(config), "utf8");
  return { HOME: home, USERPROFILE: home };
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "batch-hook-test-"));
  fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".claude", "settings.json"),
    JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }),
    "utf8",
  );
});

afterEach(() => {
  try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe("mode off — the hook is inert", () => {
  test("prompt passes through and nothing is stored", () => {
    const r = runHook({ prompt: "Der Button ist verrutscht" });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });
});

describe("mode on — collecting", () => {
  beforeEach(() => activate(cwd));

  test("an ordinary prompt is blocked and stored", () => {
    const r = runHook({ prompt: "Der Button im Header ist verrutscht" });
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("NOTIZ #1 GESPEICHERT");
    expect(readNotes(cwd).map(n => n.text)).toEqual(["Der Button im Header ist verrutscht"]);
  });

  test("the block is JSON, not exit 2 — no hook path, no 'Original prompt' in the panel", () => {
    // Exit 2 makes the harness prefix the message with `[<hook command>]:` and
    // append the original prompt; the JSON reason is the panel text alone.
    const r = runHook({ prompt: "Der Button im Header ist verrutscht" });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.json.hookSpecificOutput).toEqual({ hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true });
    expect(r.panel).toContain("„Der Button im Header ist verrutscht“");
  });

  test("the counter advances across prompts", () => {
    runHook({ prompt: "erste" });
    const r = runHook({ prompt: "zweite" });
    expect(r.panel).toContain("NOTIZ #2 GESPEICHERT");
    expect(readNotes(cwd)).toHaveLength(2);
  });

  test("a question is collected but flagged in the acknowledgement", () => {
    const r = runHook({ prompt: "gibt es das schon?" });
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("Frage");
    expect(readNotes(cwd)).toHaveLength(1);
  });

  test("A10: the note holds only the person's text — plain and HTML-escaped <system-reminder> blocks are cut", () => {
    expect(runHook({ prompt: "<system-reminder>\nCodebase instructions\n</system-reminder>\nmach das Band kleiner" }).blocked).toBe(true);
    expect(runHook({ prompt: "erst das\n&lt;system-reminder>versteckt&lt;/system-reminder>\ndann das" }).blocked).toBe(true);
    expect(readNotes(cwd).map(n => n.text)).toEqual(["mach das Band kleiner", "erst das\n\ndann das"]);
  });

  test("A10: a prompt that is empty after stripping and has no attachment is not filed and passes on", () => {
    const r = runHook({ prompt: "<system-reminder>only harness</system-reminder>\n" });
    expect(r.blocked).toBe(false);
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });

  test("A10: attachment lines stay in the note untouched", () => {
    const text = "siehe Bild\n[Anhang-Datei] C:/x/a.png\n<system-reminder>x</system-reminder>";
    runHook({ prompt: text });
    expect(readNotes(cwd).map(n => n.text)).toEqual(["siehe Bild\n[Anhang-Datei] C:/x/a.png"]);
  });

  test("the prompt field name does not matter", () => {
    // Half the hooks in this repo read `prompt`, the other half
    // `user_message || message`. Reading only one yields '' and would block
    // every prompt while storing nothing.
    expect(runHook({ user_message: "über user_message" }).blocked).toBe(true);
    expect(runHook({ message: "über message" }).blocked).toBe(true);
    expect(readNotes(cwd).map(n => n.text)).toEqual(["über user_message", "über message"]);
  });
});

describe("mode on — what is never collected", () => {
  beforeEach(() => activate(cwd));

  test.each([
    ["git-sync cron", 'Silently run via Bash: node "git-sync.js"'],
    ["concept bridge", "Silently service the concept bridge on port 8742."],
    ["autonomous autostart", "AUTONOMOUS_AUTOSTART: resume Step 5"],
    ["autonomous resume", "AUTONOMOUS_RESUME: weiter"],
    ["backlog autostart", "RUN_BACKLOG_AUTOSTART: presence timeout. phase=gate"],
    ["loop sentinel", "<<autonomous-loop>>"],
  ])("%s passes through unstored", (_label, prompt) => {
    const r = runHook({ prompt });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });

  test("an expanded slash command passes through — the escape hatch holds", () => {
    const r = runHook({
      prompt: "<command-name>/do-batch</command-name>\n<command-args>off</command-args>",
    });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });

  test("a prompt with an image passes through — blocking would erase it", () => {
    const r = runHook({ prompt: "mach das so wie hier [Image #1]" });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });

  test("a prompt with an @file mention passes through", () => {
    const r = runHook({ prompt: "schau in @src/app/Header.tsx" });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });
});

describe("mode on — firing the merge", () => {
  // Marker pinned into the mode file: without it these tests would inherit the
  // developer's own ~/.claude/claude-batch.json.
  beforeEach(() => activate(cwd, { marker: ">>" }));

  test("the marker injects every note as context and does not block", () => {
    appendNote(cwd, "Button verrutscht");
    appendNote(cwd, "Fehlertext falsch");
    const r = runHook({ prompt: "go leg los" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Button verrutscht");
    expect(r.stdout).toContain("Fehlertext falsch");
    expect(r.stdout).toContain("leg los");
    expect(r.stdout).toContain("Widersprüche");
  });

  test("a fire writes the enforced hand-off marker and says so in the context", () => {
    // run-contract spec E: pre.run.contract refuses edits and commits until
    // do-run / auto-concept is invoked.
    appendNote(cwd, "Button verrutscht");
    const r = runHook({ prompt: "go leg los", session_id: "sess-1" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("per Hook erzwungen: Edits und Commits werden abgelehnt");
    const marker = JSON.parse(fs.readFileSync(path.join(cwd, ".claude", "batch-handoff.json"), "utf8"));
    expect(marker.sessionId).toBe("sess-1");
    expect(Number.isFinite(Date.parse(marker.firedAt))).toBe(true);
  });

  test("an early marker on an empty queue writes no hand-off marker", () => {
    runHook({ prompt: "go leg los" });
    expect(fs.existsSync(path.join(cwd, ".claude", "batch-handoff.json"))).toBe(false);
  });

  test("the marked prompt itself is not stored as a note", () => {
    appendNote(cwd, "eine notiz");
    runHook({ prompt: "go jetzt umsetzen" });
    expect(readNotes(cwd).map(n => n.text)).toEqual(["eine notiz"]);
  });

  test("the marker with an empty queue reports the empty queue by path", () => {
    // Exiting silently here was data loss disguised as a normal turn: the model
    // saw a bare `>> leg los` and truthfully said it had no notes — which is
    // indistinguishable from ten notes the parser failed to read.
    const r = runHook({ prompt: "go leg los" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("KEINE Notiz lesen");
    expect(r.stdout).toContain(path.join(cwd, ".claude", "batch.md"));
    expect(r.stdout).toContain("Datei vorhanden: nein");
  });

  test("a queue the parser cannot read is reported, never denied", () => {
    // The classic cause: the user edits batch.md and the editor rewrites it, or
    // a separator is destroyed. The file has content; the parse yields nothing.
    appendNote(cwd, "eine notiz");
    const file = path.join(cwd, ".claude", "batch.md");
    fs.writeFileSync(file, "hier stehen zehn Beobachtungen, aber ohne Trenner\n", "utf8");
    const r = runHook({ prompt: "go leg los" });
    expect(r.stdout).toContain("Sag dem Nutzer NICHT, es gebe keine Notizen");
    expect(r.stdout).toContain("Lies die Datei roh");
    // AUD-C029: the turn merges the raw file — collection ends, so its
    // follow-up is not swallowed as a note.
    expect(r.stdout).toContain("Sammelmodus ist mit diesem Prompt BEENDET");
    expect(isModeActive(cwd)).toBe(false);
  });

  test("a marker prompt carrying an image still fires the merge", () => {
    // The reported bug: the attachment rule was checked BEFORE the marker, so
    // enriching the execute prompt with a screenshot downgraded it to a plain
    // turn — no notes injected, and Claude reporting an empty batch while ten
    // notes sat in the file.
    appendNote(cwd, "Button verrutscht");
    const r = runHook({ prompt: "go so wie auf dem Screenshot [Image #1]" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Button verrutscht");
    expect(r.stdout).toContain("so wie auf dem Screenshot");
  });

  test("a marker prompt carrying an @file mention still fires the merge", () => {
    appendNote(cwd, "Fehlertext falsch");
    const r = runHook({ prompt: "go und @src/app/Header.tsx dabei beachten" });
    expect(r.stdout).toContain("Fehlertext falsch");
    expect(r.stdout).toContain("Header.tsx");
  });

  test("the enriched execute prompt is carried as part of the job", () => {
    appendNote(cwd, "eine notiz");
    const r = runHook({ prompt: "go und warum ist das eigentlich so langsam?" });
    expect(r.stdout).toContain("warum ist das eigentlich so langsam?");
    expect(r.stdout).toContain("Ist es eine Frage, beantworte sie");
  });

  test("an expired mode still lets the marker reach its notes", () => {
    // Expiry and the note cap end collection on their own. If the marker died
    // with the mode, the queue would be unreachable by the one gesture the user
    // was taught, and the merge would read as "there are no notes".
    appendNote(cwd, "Button verrutscht");
    activate(cwd, { marker: ">>", startedAt: Date.now() - 9 * 3600_000, expiryHours: 8 });
    expect(isModeActive(cwd)).toBe(false);
    const r = runHook({ prompt: "go leg los" });
    expect(r.stdout).toContain("Button verrutscht");
    expect(r.stdout).toContain("bereits beendet");
  });

  test("the merge context demands a per-note disposition", () => {
    appendNote(cwd, "eins");
    appendNote(cwd, "zwei");
    const r = runHook({ prompt: "go leg los" });
    expect(r.stdout).toContain("GENAU 2 Zeilen");
    expect(r.stdout).toContain("Abdeckungsliste");
  });
});

describe("mode on — an attachment prompt is filed, not executed", () => {
  beforeEach(() => activate(cwd, { marker: ">>" }));

  test("a prompt with an image gets the note-it-down guard", () => {
    // It cannot be blocked (a blocked prompt is erased and the screenshot with
    // it), so it passes through — but silently passing it through meant the
    // model acted on it immediately AND the merge never learned it existed.
    const r = runHook({ prompt: "so soll es aussehen [Image #1]" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Setze NICHTS davon um");
    expect(r.stdout).toContain("[Anhang]");
    expect(r.stdout).toContain("appendNote");
    // the note text goes via a quoted heredoc on stdin, never inside shell quotes
    expect(r.stdout).toContain("<<'NOTE'");
    expect(r.stdout).toContain("readFileSync(0");
    // a quoted heredoc only ends on a line that is exactly NOTE — no indentation
    expect(r.stdout).not.toMatch(/ +NOTE(?:\n|\\n|"|$)/);
    expect(r.stdout).toMatch(/(?:\n|\\n)NOTE(?:\n|\\n|"|$)/);
    expect(r.stdout).toMatch(/(?:\n|\\n)node -e /);
  });

  test("known attachment paths are named so the note can point at them", () => {
    const r = runHook({ prompt: "vergleich mit @docs/spec.md", files: ["/tmp/shot.png"] });
    expect(r.stdout).toContain("/tmp/shot.png");
    expect(r.stdout).toContain("docs/spec.md");
  });

  test("an attachment-free collected prompt gets no guard", () => {
    const r = runHook({ prompt: "ganz normale beobachtung" });
    expect(r.blocked).toBe(true);
    expect(r.stdout).toBe("");
  });

  test("firing the merge ends collection — follow-up prompts run normally", () => {
    // Everything after the fired prompt is the conversation ABOUT the work:
    // plan approval, answers to Claude's questions. Collecting those blocks and
    // erases exactly the prompts the implementation depends on.
    appendNote(cwd, "Button verrutscht");
    expect(runHook({ prompt: "go leg los" }).code).toBe(0);
    expect(isModeActive(cwd)).toBe(false);

    const followUp = runHook({ prompt: "ja, so umsetzen" });
    expect(followUp.code).toBe(0);
    expect(followUp.panel).not.toMatch(/gespeichert/i);
  });

  test("a marker prompt on an empty queue leaves the mode armed", () => {
    // Nothing fired, so nothing ended — the user just typed the marker early.
    expect(runHook({ prompt: "go leg los" }).code).toBe(0);
    expect(isModeActive(cwd)).toBe(true);
    expect(runHook({ prompt: "noch eine beobachtung" }).blocked).toBe(true);
  });

  test("a mode file pinned to the old `!` marker still has a working escape", () => {
    // `!` never reaches this hook — the harness runs the line as a shell command.
    // A mode file written before that rule must not be honoured, or the merge
    // could never be fired again.
    const mode = JSON.parse(fs.readFileSync(path.join(cwd, ".claude", "batch-mode.json"), "utf8"));
    fs.writeFileSync(
      path.join(cwd, ".claude", "batch-mode.json"),
      JSON.stringify({ ...mode, marker: "!" }),
      "utf8",
    );
    appendNote(cwd, "eine notiz");
    const r = runHook({ prompt: "go leg los" }, fakeHome({ marker: "los:" }));
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("eine notiz");
  });
});

describe("failsafe — collection cannot trap the user", () => {
  test("an expired mode stops collecting on its own", () => {
    activate(cwd, { startedAt: Date.now() - 9 * 3600_000, expiryHours: 8 });
    const r = runHook({ prompt: "sollte durchlaufen" });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toEqual([]);
  });

  test("the note cap stops collecting on its own", () => {
    activate(cwd, { maxNotes: 2 });
    expect(runHook({ prompt: "eins" }).blocked).toBe(true);
    expect(runHook({ prompt: "zwei" }).blocked).toBe(true);
    const r = runHook({ prompt: "drei" });
    expect(r.code).toBe(0);
    expect(readNotes(cwd)).toHaveLength(2);
  });

  test("an unwritable notes path lets the prompt through instead of erasing it", () => {
    activate(cwd);
    // Make .claude/batch.md a directory so appendFileSync fails.
    fs.mkdirSync(path.join(cwd, ".claude", "batch.md"), { recursive: true });
    const r = runHook({ prompt: "darf nicht verloren gehen" });
    expect(r.code).toBe(0);
    expect(r.panel).toContain("normal weiter");
  });

  test("malformed stdin never blocks a prompt", () => {
    activate(cwd);
    const res = spawnSync(process.execPath, [HOOK], { input: "not json", cwd, encoding: "utf8" });
    expect(res.status).toBe(0);
  });
});

describe("message builders", () => {
  test("the acknowledgement names the count and both exits", () => {
    const ack = buildAck(3, ">>", false);
    expect(ack).toContain("NOTIZ #3 GESPEICHERT");
    expect(ack).toContain('">> <text>"');
    expect(ack).toContain("/do-batch off");
    expect(ack).not.toContain("Frage");
  });

  test("the acknowledgement defuses the harness's red block panel", () => {
    // The user reads a red "a hook blocked your input" box. The first line has
    // to say the note landed, or a correct collection reads as a failure.
    const lines = buildAck(3, ">>", false).split("\n");
    expect(lines[0]).toBe("💾 NOTIZ #3 GESPEICHERT");
    expect(lines[1]).toContain("kein Fehler");
  });

  test("the ack echoes the prompt start so the user can match the note", () => {
    const lines = buildAck(1, ">>", false, {}, 0, "der Button\n  im Header ist zu klein").split("\n");
    expect(lines[1]).toBe("   „der Button im Header ist zu klein“");
    const long = "x".repeat(90);
    expect(buildAck(1, ">>", false, {}, 0, long).split("\n")[1]).toBe(`   „${"x".repeat(70)}…“`);
    // The cut counts code points: an emoji at the edge stays whole, never a lone surrogate.
    const emoji = `${"x".repeat(69)}🎉🎉🎉`;
    expect(buildAck(1, ">>", false, {}, 0, emoji).split("\n")[1]).toBe(`   „${"x".repeat(69)}🎉…“`);
  });

  test("the question hint appears only for question-shaped notes", () => {
    expect(buildAck(1, ">>", true)).toContain("Frage");
  });

  test("oversized note sets keep an index, never a bare file pointer", () => {
    // A pointer alone is how a long queue lost items: the turn was told to read
    // a file, read part of it, and nothing said what was missing.
    const notes = Array.from({ length: 400 }, (_, i) => ({
      at: "2026-08-16T10:00:00.000Z",
      text: `Notiz ${i} mit reichlich Text, damit die Grenze sicher überschritten wird.`,
    }));
    const ctx = buildMergeContext(notes, "los", "/tmp/p/.claude/batch.md");
    expect(ctx.length).toBeLessThan(INLINE_LIMIT);
    expect(ctx).toContain("/tmp/p/.claude/batch.md");
    expect(ctx).toContain("los");
    expect(ctx).toContain("Index aller 400 Notizen");
    expect(ctx).toContain("#1 (2026-08-16T10:00:00.000Z) Notiz 0");
  });

  test("the merge context tells the turn to strip the 📥 Batch title prefix", () => {
    // The marker path never loads the skill, so the restore instruction has to
    // ride along with the notes — otherwise the sidebar keeps saying "Batch".
    const ctx = buildMergeContext([{ at: "2026-08-16T10:00:00.000Z", text: "x" }], "", "/tmp/p/.claude/batch.md");
    expect(ctx).toContain('"📥 Batch – "');
    expect(ctx).toContain("mcp__ccd_session_mgmt__set_session_title");
    expect(ctx).toMatch(/still überspringen/);
    // #661: deferred tools are loadable, not missing.
    expect(ctx).toContain("ToolSearch");
    expect(ctx).toContain("select:mcp__ccd_session_mgmt__get_session,mcp__ccd_session_mgmt__set_session_title");
  });

  test("a known title rides along exactly: set in parallel, no get_session", () => {
    const note = [{ at: "2026-08-16T10:00:00.000Z", text: "x" }];
    const ctx = buildMergeContext(note, "", "/tmp/p/.claude/batch.md", { title: "📥 Batch – Fix login" });
    expect(ctx).toContain('title:"⏳ ➜ 🤖 Fix login"');
    expect(ctx).toContain("mcp__ccd_session_mgmt__set_session_title");
    expect(ctx).toMatch(/kein get_session/);
    expect(ctx).not.toContain("mcp__ccd_session_mgmt__get_session");
    // A title without the prefix was renamed meanwhile — that name wins, no line at all.
    const renamed = buildMergeContext(note, "", "/tmp/p/.claude/batch.md", { title: "Renamed" });
    expect(renamed).not.toContain("set_session_title");
  });

  test("firing from the armed title instructs the work prefix, not the bare topic (#1126)", () => {
    const note = [{ at: "2026-08-16T10:00:00.000Z", text: "x" }];
    const ctx = buildMergeContext(note, "", "/tmp/p/.claude/batch.md", { title: "👉 ➜ 📚 Feedback zu X" });
    expect(ctx).toContain('title:"⏳ ➜ 🤖 Feedback zu X"');
    expect(ctx).not.toContain('title:"Feedback zu X"');
  });

  test("retireTitleLines: unknown title keeps the get_session fallback", () => {
    expect(retireTitleLines(null).join("\n")).toContain("mcp__ccd_session_mgmt__get_session");
    expect(retireTitleLines(undefined).join("\n")).toContain('"📥 Batch – "');
    expect(retireTitleLines("Renamed")).toEqual([]);
  });

  test("the merge context demands the full-detail bundle plan on both routes (#483)", () => {
    const ctx = buildMergeContext([{ at: "2026-08-16T10:00:00.000Z", text: "x" }], "", "/tmp/p/.claude/batch.md");
    expect(ctx).toContain("Bündel-Plan");
    expect(ctx).toContain("JEDES konkrete Detail jeder Notiz");
    expect(ctx).toContain("keine Datei");
    expect(ctx).toContain("BEIDE Wege");
    expect(ctx).toContain('"Bündel:"');
  });

  test("the merge context bundles per area and hands the findings on", () => {
    const ctx = buildMergeContext([{ at: "2026-08-16T10:00:00.000Z", text: "x" }], "", "/tmp/p/.claude/batch.md");
    expect(ctx).toContain("Ein Bündel pro inhaltlichem BEREICH");
    expect(ctx).toContain("Richtwert 2–6 Bündel");
    expect(ctx).toMatch(/Befunde: <Datei:Zeile-Fakten/);
  });

  test("the merge context hands the plan to auto-concept or do-run, never implements", () => {
    // The marker path never loads the skill, so the Step 4.6 hand-off rule has
    // to ride along: do-batch plans, the receiving skill runs.
    const ctx = buildMergeContext([{ at: "2026-08-16T10:00:00.000Z", text: "x" }], "", "/tmp/p/.claude/batch.md");
    expect(ctx).toContain("Skill devops:auto-concept mit --from=do-batch");
    expect(ctx).toContain("Skill devops:do-run mit --from=do-batch");
    expect(ctx).toContain("GENAU EINEN Skill");
    expect(ctx).toContain("OHNE eigene Freigabefrage");
    expect(ctx).toContain("du setzt selbst nichts um");
    expect(ctx).toContain("Im Zweifel auto-concept");
    expect(ctx).toContain("archiveNotes(cwd)");
    // The old inline path ("direkt in die Umsetzung") is gone.
    expect(ctx).not.toMatch(/direkt in die Umsetzung/);
  });

  test("a truncated index says so instead of looking complete", () => {
    const notes = Array.from({ length: 400 }, (_, i) => ({
      at: "2026-08-16T10:00:00.000Z",
      text: `Notiz ${i} `.repeat(20),
    }));
    const ctx = buildMergeContext(notes, "", "/tmp/p/.claude/batch.md");
    expect(ctx).toMatch(/bis #400 sind hier NICHT gelistet/);
  });

  test("the empty-queue notice separates 'no file' from 'unreadable file'", () => {
    expect(buildEmptyQueueNotice("/p/.claude/batch.md", false, 0, ">>"))
      .toContain("tatsächlich leer");
    expect(buildEmptyQueueNotice("/p/.claude/batch.md", true, 4096, ">>"))
      .toContain("Sag dem Nutzer NICHT");
  });

  test("the attachment guard tells the turn to describe what only it can see", () => {
    const g = buildAttachmentGuard(">>", ["/tmp/shot.png"]);
    expect(g).toContain("beim Merge ist er nicht mehr im Kontext");
    expect(g).toContain("/tmp/shot.png");
    expect(g).toContain("WÖRTLICH");
  });
});

describe("mode off — the activating prompt gets a guard, not a turn of work", () => {
  test("an activation carrying notes injects the guard", () => {
    const r = runHook({
      prompt:
        "<command-name>/do-batch</command-name>" +
        "<command-args>on der Header ist rot und die Filter-API fehlt</command-args>",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("[do-batch]");
    expect(r.stdout).toContain("NOTIZ, nicht Auftrag");
    // Nothing is stored: the mode is not on yet, and a note written here for a
    // prompt that turns out to be a question would be corruption.
    expect(readNotes(cwd)).toEqual([]);
  });

  test("a bare activation stays silent", () => {
    const r = runHook({
      prompt: "<command-name>/do-batch</command-name><command-args>on</command-args>",
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("an ordinary prompt stays silent", () => {
    const r = runHook({ prompt: "Der Button ist verrutscht" });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
  });

  test("the guard names the marker dialog it exists to protect", () => {
    const g = buildActivationGuard();
    expect(g).toContain("AskUserQuestion");
    expect(g).toContain("Step 2.4");
    expect(g).toContain("ignoriere diesen Hinweis");
  });
});

describe("mode on — a re-activation is absorbed, never a turn", () => {
  const expanded = (args) =>
    `<command-name>/do-batch</command-name><command-args>${args}</command-args>`;

  beforeEach(() => activate(cwd, { marker: ">>" }));

  test.each(["", "on", "an", "start"])("`/do-batch %s` is blocked with the mode summary", (args) => {
    // The user forgot the mode is on. The answer they need is the summary —
    // paying a turn for "already active" is the cost the mode exists to avoid.
    const r = runHook({ prompt: expanded(args) });
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("läuft schon");
    expect(r.panel).toContain("kein Fehler");
    expect(r.panel).toContain("/do-batch off");
    expect(r.panel).toContain("/do-batch go");
    expect(readNotes(cwd)).toEqual([]);
    expect(isModeActive(cwd)).toBe(true);
  });

  test("free text through the command becomes a note", () => {
    const r = runHook({ prompt: expanded("der Header ist rot") });
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("Notiz #1 abgelegt");
    expect(readNotes(cwd).map(n => n.text)).toEqual(["der Header ist rot"]);
  });

  test("text after `on` is the note, `on` itself is not", () => {
    runHook({ prompt: expanded("on die Filter-API fehlt") });
    expect(readNotes(cwd).map(n => n.text)).toEqual(["die Filter-API fehlt"]);
  });

  test.each(["off", "go", "status"])("the exit `%s` still reaches the skill", (args) => {
    const r = runHook({ prompt: expanded(args) });
    expect(r.code).toBe(0);
    expect(r.panel).not.toContain("läuft schon");
    expect(readNotes(cwd)).toEqual([]);
  });

  test("an invocation with an attachment passes through with the file-it guard", () => {
    const r = runHook({ prompt: expanded("so wie hier [Image #1]") });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("Setze NICHTS davon um");
    expect(readNotes(cwd)).toEqual([]);
  });

  test("mode off — the same invocation is not absorbed", () => {
    activate(cwd, { marker: ">>", startedAt: Date.now() - 9 * 3600_000, expiryHours: 8 });
    const r = runHook({ prompt: expanded("on") });
    expect(r.code).toBe(0);
    expect(r.panel).toBe("");
  });
});

describe("the collected-prompt panel carries the mode summary", () => {
  beforeEach(() => activate(cwd, { marker: ">go", expiryHours: 3, maxNotes: 50 }));

  test("every blocked prompt explains the mode with the pinned bounds", () => {
    const r = runHook({ prompt: "der Button ist verrutscht" });
    expect(r.panel).toContain("NOTIZ #1 GESPEICHERT");
    expect(r.panel).toContain("\"go <text>\"");
    expect(r.panel).toContain("/do-batch off");
    expect(r.panel).toContain("3 h oder 50 Notizen");
  });
});

describe("firing the merge brings main in first", () => {
  beforeEach(() => activate(cwd, { marker: ">>" }));

  test("the merge context opens with the sync result (temp dir: nothing to merge)", () => {
    appendNote(cwd, "Button verrutscht");
    const r = runHook({ prompt: "go leg los" });
    expect(r.code).toBe(0);
    const ctx = r.stdout;
    expect(ctx).toContain("SCHRITT 0 — Stand von main");
    expect(ctx).toContain("nichts zu mergen");
    // Step 0 precedes the notes.
    expect(ctx.indexOf("SCHRITT 0")).toBeLessThan(ctx.indexOf("--- Notiz #1"));
    expect(isModeActive(cwd)).toBe(false);
  });

  test("a sync that could not run hands the command to the turn", () => {
    appendNote(cwd, "Button verrutscht");
    const r = runHook({ prompt: "go leg los" }, { DEVOPS_BATCH_NO_SYNC: "1" });
    expect(r.stdout).toContain("konnte im Hook nicht laufen");
    expect(r.stdout).toContain("git-sync.js");
    expect(r.stdout).toContain("Button verrutscht");
  });

  test("an empty queue does not trigger a sync", () => {
    const r = runHook({ prompt: "go leg los" });
    expect(r.stdout).not.toContain("SCHRITT 0");
    expect(r.stdout).toContain("KEINE Notiz lesen");
  });
});

describe("message builders — 0.4.0", () => {
  test("the rearm ack names the stored note only when there was one", () => {
    expect(buildRearmAck(3, ">>", true)).toContain("Notiz #3 abgelegt");
    expect(buildRearmAck(3, ">>", false)).toContain("Aufruf ignoriert");
    expect(buildRearmAck(3, ">>", false)).toContain("3 Notizen");
  });

  test("the ack is short: headline, echo, all-clear, blank line, three command lines", () => {
    const lines = buildAck(4, ">>", false, { expiryHours: 8, maxNotes: 100 }, 0, "eins").split("\n");
    expect(lines).toHaveLength(7);
    expect(lines[0]).toContain("NOTIZ #4 GESPEICHERT");
    expect(lines[1]).toContain("„eins“");
    expect(lines[3]).toBe("");
  });

  test("question and near-auto-end lines sit above the blank line", () => {
    const lines = buildAck(97, ">>", true, { expiryHours: 8, maxNotes: 100 }).split("\n");
    expect(lines[2]).toContain("Klang nach Frage");
    expect(lines[3]).toContain("Nur noch 3 Notizen");
    expect(lines[4]).toBe("");
  });

  test("the ack still opens with the all-clear and names both exits", () => {
    const ack = buildAck(2, "go", false, { expiryHours: 8, maxNotes: 100 });
    expect(ack.split("\n").slice(0, 2).join("\n")).toContain("kein Fehler");
    expect(ack).toContain("\"go <text>\"");
    expect(ack).toContain("/do-batch off");
    expect(ack).toContain("8 h oder 100 Notizen");
  });

  test("a conflicting sync is flagged as resolve-first", () => {
    const lines = renderSyncLines({ ran: true, output: "[git-sync] ⚠ origin/main → feat: 2 file(s) with ambiguous conflicts" }).join("\n");
    expect(lines).toContain("Löse ihn ZUERST");
    expect(lines).toContain("merge-safety.md");
  });

  test("a clean merge is reported verbatim", () => {
    const lines = renderSyncLines({ ran: true, output: "[git-sync] ✓ origin/main → feat: 3 commit(s)" }).join("\n");
    expect(lines).toContain("3 commit(s)");
    expect(lines).not.toContain("Löse ihn ZUERST");
  });

  test("a skipped sync is never reported as 'already contained'", () => {
    const lines = renderSyncLines({
      ran: true,
      output: "[git-sync] – origin/main → feat: skipped: uncommitted changes overlap the incoming merge: a.js",
    }).join("\n");
    expect(lines).toContain("NICHT vollständig gemerged");
    expect(lines).toContain("--explain");
    expect(lines).not.toContain("bereits enthalten");
  });

  test("an '=' line reads as nothing to merge", () => {
    const lines = renderSyncLines({ ran: true, output: "[git-sync] = origin/main already in feat" }).join("\n");
    expect(lines).toContain("nichts zu mergen");
    expect(lines).not.toContain("gerade gemerged");
  });

  test("no sync record at all still demands the run", () => {
    expect(renderSyncLines(undefined).join("\n")).toContain("Kein Sync gelaufen");
  });

  test("syncMain respects the opt-out and points at the real script", () => {
    const r = syncMain(cwd);
    expect(r.script).toBe(GIT_SYNC_SCRIPT);
    expect(fs.existsSync(GIT_SYNC_SCRIPT)).toBe(true);
    process.env.DEVOPS_BATCH_NO_SYNC = "1";
    try {
      expect(syncMain(cwd)).toMatchObject({ ran: false });
    } finally {
      delete process.env.DEVOPS_BATCH_NO_SYNC;
    }
  });
});

describe("help — the long form, free of charge while collecting", () => {
  const expanded = (args) =>
    `<command-name>/do-batch</command-name><command-args>${args}</command-args>`;

  test("`/do-batch help` while active prints both step lists and stores nothing", () => {
    activate(cwd, { marker: ">start" });
    const r = runHook({ prompt: expanded("help") });
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("A) Was DU machst");
    expect(r.panel).toContain("B) Was CLAUDE macht");
    expect(r.panel).toContain("\"go <text>\"");
    expect(r.panel).not.toContain("läuft schon");
    expect(readNotes(cwd)).toEqual([]);
    expect(isModeActive(cwd)).toBe(true);
  });

  test("in a cloud thread neither help nor a bare call claims a stored note; a note still does", () => {
    activate(cwd, { marker: ">start" });
    const home = fakeHome({});
    const cloud = { ...home, CLAUDE_CODE_REMOTE: "true" };
    const wake = (text) => ({
      session_id: "batch-cloud-help",
      prompt: `<wake reason="message"><project id="chan_x" type="project"><message>${text}</message></project></wake>`,
    });
    // The dispatcher marks the thread and unwraps the prompt before the hooks run.
    const require_ = createRequire(import.meta.url);
    require_("../lib/project-thread.js").markThread("batch-cloud-help");
    const run = (text) => runHook({ ...wake(text), prompt: text, prompt_raw: wake(text).prompt }, cloud);
    for (const text of [expanded("help"), "/do-batch"]) {
      const r = run(text);
      expect(r.blocked).toBe(false);
      expect(r.stdout).not.toMatch(/already stored/);
      expect(r.stdout).toMatch(/nothing was stored/);
      expect(readNotes(cwd)).toEqual([]);
    }
    expect(run(expanded("help")).stdout).toContain("A) Was DU machst");
    const note = run("/do-batch der Rand ist zu dick");
    expect(note.stdout).toMatch(/already stored/);
    expect(readNotes(cwd)).toHaveLength(1);
    fs.rmSync(home.HOME, { recursive: true, force: true });
  });

  test("`/do-batch help` while off reaches the skill", () => {
    const r = runHook({ prompt: expanded("help") });
    expect(r.code).toBe(0);
    expect(r.panel).toBe("");
  });

  test("the collected-prompt panel names status and help", () => {
    activate(cwd, { marker: ">>" });
    const r = runHook({ prompt: "der Rand ist zu dick" });
    expect(r.panel).toContain("status · help");
  });
});

// ---------------------------------------------------------------------------
// #490 — Desktop-app images: no marker in the prompt, saved by the harness to
// <tmp>/claude/<slug>/<session_id>/images/ when the prompt is submitted.
// ---------------------------------------------------------------------------

describe("mode on — a pasted Desktop image is kept with its note (#490)", () => {
  const SID = "0f1e2d3c-aaaa-bbbb-cccc-490490490490";
  let tmpRoot;
  let imagesDir;

  /** The spawned hook's os.tmpdir() → the fake harness temp root. */
  const tmpEnv = () => ({ TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot });

  beforeEach(() => {
    activate(cwd, { marker: ">>" });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "batch-img-tmp-"));
    imagesDir = path.join(tmpRoot, "claude", "C--some-project", SID, "images");
    fs.mkdirSync(imagesDir, { recursive: true });
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test("the image saved at submit time is copied and named in the note", () => {
    fs.writeFileSync(path.join(imagesDir, "1.png"), "png-bytes");
    const r = runHook({ prompt: "siehe Bild in rot eingezeichnet", session_id: SID }, tmpEnv());
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("🖼️ mit Bild");
    const [note] = readNotes(cwd);
    expect(note.text).toContain("siehe Bild in rot eingezeichnet");
    const line = note.text.split("\n").find(l => l.startsWith("[Anhang-Datei] "));
    expect(line).toBeTruthy();
    const copy = line.slice("[Anhang-Datei] ".length);
    expect(copy).toContain(path.join(".claude", "batch-assets"));
    expect(fs.readFileSync(copy, "utf8")).toBe("png-bytes");
  });

  test("an image already taken by an earlier note is not attached twice", () => {
    fs.writeFileSync(path.join(imagesDir, "1.png"), "png-bytes");
    runHook({ prompt: "erste Notiz mit Bild", session_id: SID }, tmpEnv());
    runHook({ prompt: "zweite Notiz ohne Bild", session_id: SID }, tmpEnv());
    const notes = readNotes(cwd);
    expect(notes).toHaveLength(2);
    expect(notes[1].text).toBe("zweite Notiz ohne Bild");
  });

  test("an old image of the session is not attached to a new note", () => {
    const old = path.join(imagesDir, "1.png");
    fs.writeFileSync(old, "png-bytes");
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(old, past, past);
    runHook({ prompt: "nur Text", session_id: SID }, tmpEnv());
    expect(readNotes(cwd)[0].text).toBe("nur Text");
  });

  test("the merge matches a note stored without its image by timestamp", () => {
    const at = Date.now() - 30_000;
    appendNote(cwd, "siehe Screenshot", at);
    const img = path.join(imagesDir, "2.webp");
    fs.writeFileSync(img, "webp-bytes");
    fs.utimesSync(img, new Date(at), new Date(at));
    const r = runHook({ prompt: "go leg los", session_id: SID }, { ...tmpEnv(), DEVOPS_BATCH_NO_SYNC: "1" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("siehe Screenshot");
    expect(r.stdout).toContain("[Anhang-Datei] ");
    expect(r.stdout).toContain(".webp");
    // The late match is written into the notes file too, so the archive names it.
    const file = fs.readFileSync(path.join(cwd, ".claude", "batch.md"), "utf8");
    expect(file).toMatch(/siehe Screenshot\r?\n\[Anhang-Datei\] /);
    expect(readNotes(cwd)).toHaveLength(1);
  });

  test("without a session images folder the note is stored as before", () => {
    const r = runHook({ prompt: "kein Bild", session_id: "no-such-session" }, tmpEnv());
    expect(r.blocked).toBe(true);
    expect(r.panel).not.toContain("Bild ist mit der Notiz");
    expect(readNotes(cwd)[0].text).toBe("kein Bild");
  });
});

describe("merge fallback marks an uncertain image match (#490)", () => {
  const SID = "0f1e2d3c-aaaa-bbbb-cccc-490490490491";
  let tmpRoot;

  beforeEach(() => {
    activate(cwd, { marker: ">>" });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "batch-img-tmp-"));
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test("an image 15 s before its nearest note is attached with a check-this hint", () => {
    const imagesDir = path.join(tmpRoot, "claude", "C--some-project", SID, "images");
    fs.mkdirSync(imagesDir, { recursive: true });
    const at = Date.now() - 120_000;
    appendNote(cwd, "siehe Bild", at);
    const img = path.join(imagesDir, "1.png");
    fs.writeFileSync(img, "png-bytes");
    fs.utimesSync(img, new Date(at - 15_000), new Date(at - 15_000));
    const r = runHook(
      { prompt: "go leg los", session_id: SID },
      { TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot, DEVOPS_BATCH_NO_SYNC: "1" },
    );
    expect(r.stdout).toContain("[Anhang-Datei] ");
    expect(r.stdout).toContain("15 s Abstand");
    expect(r.stdout).toContain("prüfen");
  });
});

describe("image tracking — the cases seen in real batch sessions (2026-10-03)", () => {
  const SID = "0f1e2d3c-aaaa-bbbb-cccc-490490490492";
  let tmpRoot;
  let imagesDir;
  const tmpEnv = () => ({ TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot });

  beforeEach(() => {
    activate(cwd, { marker: ">>" });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "batch-img-real-"));
    imagesDir = path.join(tmpRoot, "claude", "C--some-project", SID, "images");
    fs.mkdirSync(imagesDir, { recursive: true });
  });
  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  test("an image written 4 s before the hook ran is still taken at collect time", () => {
    const img = path.join(imagesDir, "1.webp");
    fs.writeFileSync(img, "webp-bytes");
    const before = new Date(Date.now() - 4000);
    fs.utimesSync(img, before, before);
    const r = runHook({ prompt: "Rotationsicon näher ans Label", session_id: SID }, tmpEnv());
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("🖼️ mit Bild");
    expect(readNotes(cwd)[0].text).toContain("[Anhang-Datei] ");
  });

  test("a queued prompt's image is rescued from the transcript and matched by the note text", () => {
    const promptText = "Wenn der titel in phase 2 zu lang ist, cutted die fund karte";
    appendNote(cwd, `${promptText}\n[Anhang] Screenshot: Fundkarte abgeschnitten\n[Anhang-Datei] (keine — Desktop-App-Bild wurde nicht im images-Ordner gefunden)`, Date.now() - 120_000);
    appendNote(cwd, "andere Notiz ohne Bild", Date.now() - 60_000);
    const data = Buffer.from("real-webp").toString("base64");
    const transcript = path.join(tmpRoot, "t.jsonl");
    fs.writeFileSync(transcript, [
      JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { content: [{ type: "tool_result", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("tool-shot").toString("base64") } }] }] } }),
      JSON.stringify({ type: "attachment", timestamp: new Date(Date.now() - 125_000).toISOString(), attachment: { type: "queued_command", prompt: [{ type: "image", source: { type: "base64", media_type: "image/webp", data } }, { type: "text", text: promptText }] } }),
    ].join("\n"));
    const r = runHook({ prompt: "go leg los", session_id: SID, transcript_path: transcript }, { ...tmpEnv(), DEVOPS_BATCH_NO_SYNC: "1" });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("aus dem Sitzungsprotokoll gerettet");
    const line = r.stdout.split("\n").find(l => l.includes("gerettet"));
    const copy = line.replace(/^\s*\[Anhang-Datei\]\s*/, "").replace(/\s+\(.*$/, "");
    expect(copy.endsWith(".webp")).toBe(true);
    expect(fs.readFileSync(copy, "utf8")).toBe("real-webp");
    // The tool-result screenshot (Claude's own Read) is never a user attachment.
    expect(fs.readdirSync(path.join(cwd, ".claude", "batch-assets")).filter(f => !f.endsWith(".json"))).toHaveLength(1);
    // Persisted with the right note, the other note untouched.
    const [first, second] = readNotes(cwd);
    expect(first.text).toContain("gerettet");
    expect(second.text).toBe("andere Notiz ohne Bild");
  });
});

describe("`/do-batch <text>` with a pasted image keeps the image (#490)", () => {
  const SID = "0f1e2d3c-aaaa-bbbb-cccc-490490490492";
  const expanded = (args) => `<command-name>/do-batch</command-name><command-args>${args}</command-args>`;
  let tmpRoot;

  beforeEach(() => {
    activate(cwd, { marker: ">>" });
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "batch-img-tmp-"));
    const imagesDir = path.join(tmpRoot, "claude", "C--some-project", SID, "images");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.writeFileSync(path.join(imagesDir, "1.png"), "png-bytes");
  });

  afterEach(() => {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  const env = () => ({ TEMP: tmpRoot, TMP: tmpRoot, TMPDIR: tmpRoot });

  test("the residue note carries the image", () => {
    const r = runHook({ prompt: expanded("so soll der Header aussehen"), session_id: SID }, env());
    expect(r.blocked).toBe(true);
    const [note] = readNotes(cwd);
    expect(note.text).toContain("so soll der Header aussehen");
    expect(note.text).toContain("[Anhang-Datei] ");
  });

  test("an image with a bare `/do-batch` still becomes a note", () => {
    const r = runHook({ prompt: expanded(""), session_id: SID }, env());
    expect(r.blocked).toBe(true);
    expect(r.panel).toContain("als Notiz #1 abgelegt");
    expect(readNotes(cwd)[0].text).toMatch(/^\[Anhang-Datei\] /);
  });
});

describe("H-B15: the hand-off marker follows the merge context", () => {
  const handoff = () => path.join(cwd, ".claude", "batch-handoff.json");
  let saved;
  beforeEach(() => {
    activate(cwd, { marker: ">>" });
    appendNote(cwd, "Button verrutscht");
    saved = process.env.DEVOPS_BATCH_NO_SYNC;
    process.env.DEVOPS_BATCH_NO_SYNC = "1";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env.DEVOPS_BATCH_NO_SYNC; else process.env.DEVOPS_BATCH_NO_SYNC = saved;
  });

  test("H-B15: a merge context that throws leaves no hand-off marker", () => {
    const ctx = { cwd, text: "go leg los", marker: "go", modeActive: true, sessionId: "s1" };
    const boom = () => { throw new Error("build failed"); };
    expect(() => fireMerge(ctx, { buildMergeContext: boom, write: () => {} })).toThrow("build failed");
    expect(fs.existsSync(handoff())).toBe(false);
  });

  test("H-B15: the marker is written only after the context was written", () => {
    const ctx = { cwd, text: "go leg los", marker: "go", modeActive: true, sessionId: "s1" };
    const seen = [];
    fireMerge(ctx, { write: (s) => seen.push({ s, marker: fs.existsSync(handoff()) }) });
    expect(seen).toHaveLength(1);
    expect(seen[0].s).toContain("Button verrutscht");
    expect(seen[0].marker).toBe(false);
    expect(JSON.parse(fs.readFileSync(handoff(), "utf8")).sessionId).toBe("s1");
    expect(isModeActive(cwd)).toBe(false);
  });
});

describe("session scope (#841)", () => {
  const expire = () => {
    const m = JSON.parse(fs.readFileSync(modePath(cwd), "utf8"));
    m.expiresAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(modePath(cwd), JSON.stringify(m), "utf8");
  };
  beforeEach(() => {
    activate(cwd, { marker: "los", sessionId: "owner" });
    appendNote(cwd, "alte Idee");
    expire();
  });

  test("foreign session marker: passthrough, notes archived, no hand-off gate", () => {
    const r = runHook({ prompt: "go, mach das Ding", session_id: "other" });
    expect(r.code).toBe(0);
    expect(r.stdout).not.toContain("alte Idee");
    expect(r.stdout).toContain("archiviert");
    expect(fs.existsSync(notesPath(cwd))).toBe(false);
    expect(fs.readdirSync(path.join(cwd, ".claude")).some((f) => /^batch-.*\.md$/.test(f))).toBe(true);
    expect(fs.existsSync(path.join(cwd, ".claude", "batch-handoff.json"))).toBe(false);
  });

  test("same session with an expired mode still merges", () => {
    const r = runHook({ prompt: "go, mach das Ding", session_id: "owner" });
    expect(r.stdout).toContain("alte Idee");
  });

  test("explicit /do-batch go adopts another session's notes", () => {
    const r = runHook({ prompt: "/do-batch go", session_id: "other" });
    expect(r.stdout).toContain("alte Idee");
  });
});

describe("the merge context reaches the model whole", () => {
  // Claude Code replaces hook output over 10,000 characters with a 2 KB preview.
  const at = (i) => `2026-08-16T10:${String(i).padStart(2, "0")}:00.000Z`;
  const notes = (n) => Array.from({ length: n }, (_, i) => ({ at: at(i), text: `Notiz ${i + 1}: ${"der Dialog soll breiter werden und die Knöpfe rechts. ".repeat(4)}` }));

  test("30 parked notes stay under the cap and name the file to read", () => {
    const ctx = buildMergeContext(notes(30), "", "/tmp/p/.claude/batch.md", { sync: { ran: true, output: "" }, title: null });
    expect(ctx.length).toBeLessThan(10_000);
    expect(ctx).toContain("Index aller 30 Notizen");
    expect(ctx).toContain("Lies /tmp/p/.claude/batch.md VOLLSTÄNDIG");
  });

  test("a very long text beside the marker does not push it over", () => {
    const ctx = buildMergeContext(notes(30), "x".repeat(20_000), "/tmp/p/.claude/batch.md", { sync: { ran: true, output: "" }, title: null });
    expect(ctx.length).toBeLessThan(10_000);
    expect(ctx).toContain("steht vollständig im Prompt");
  });
});

describe("cloud thread in a replaced container", () => {
  test("`go` finds the notes of the thread's shared copy", () => {
    const shared = path.join(cwd, "shared", "devops");
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, `batch-${path.basename(cwd)}.cse_1.md`), "<!-- 2026-08-16T10:00:00.000Z -->\nder Dialog ist zu schmal\n");
    const r = runHook({ session_id: "s-new", prompt: "go" },
      { ...fakeHome({}), CLAUDE_CODE_REMOTE: "true", CLAUDE_CODE_REMOTE_SESSION_ID: "cse_1", DEVOPS_BATCH_NO_SYNC: "1" });
    expect(r.stdout).toContain("1 Notiz(en) gesammelt");
    expect(r.stdout).toContain("der Dialog ist zu schmal");
  });
});

describe("two sessions collect in one folder (#1492)", () => {
  // A session lives when a record under ~/.claude/sessions names it with a running process.
  const homeWith = (...ids) => {
    const env = { ...fakeHome({}), DEVOPS_BATCH_NO_SYNC: "1" };
    const dir = path.join(env.HOME, ".claude", "sessions");
    fs.mkdirSync(dir, { recursive: true });
    ids.forEach((sessionId, i) => fs.writeFileSync(path.join(dir, `${i + 1}.json`), JSON.stringify({ sessionId, pid: process.pid, startedAt: 1 })));
    return env;
  };
  const collectBoth = (env) => {
    activate(cwd, { sessionId: "first" });
    runHook({ prompt: "der Dialog ist zu schmal", session_id: "first" }, env);
    runHook({ prompt: "noch eine Idee aus dem zweiten Fenster", session_id: "second" }, env);
    expect(runHook({ prompt: "und der Knopf fehlt", session_id: "first" }, env).panel).toContain("#2");
  };

  test("go merges only this session's notes, names the rest, and leaves the other queue armed", () => {
    const env = homeWith("first", "second");
    collectBoth(env);
    const r = runHook({ prompt: "go", session_id: "first" }, env);
    expect(r.stdout).toContain("2 Notiz(en) gesammelt");
    expect(r.stdout).toContain("der Knopf fehlt");
    expect(r.stdout).not.toContain("aus dem zweiten Fenster");
    expect(r.stdout).toContain("1 Notiz(en) einer anderen laufenden Session");
    expect(isModeActive(cwd)).toBe(true);
    // The talk about the plan is no note; the second window goes on collecting.
    expect(runHook({ prompt: "ja, mach das so", session_id: "first" }, env).blocked).toBe(false);
    expect(runHook({ prompt: "noch etwas", session_id: "second" }, env).blocked).toBe(true);
  });

  test("an ended session's notes are taken over", () => {
    const env = homeWith("first");
    collectBoth(homeWith("first", "second"));
    const r = runHook({ prompt: "go", session_id: "first" }, env);
    expect(r.stdout).toContain("3 Notiz(en) gesammelt");
    expect(r.stdout).toContain("aus dem zweiten Fenster");
    expect(isModeActive(cwd)).toBe(false);
  });

  test("a session without notes of its own merges nothing with go, and everything with /do-batch go", () => {
    const env = homeWith("first", "second", "third");
    collectBoth(env);
    const r = runHook({ prompt: "go", session_id: "third" }, env);
    expect(r.stdout).toContain("Nicht gemerged");
    expect(r.stdout).toContain("/do-batch go");
    expect(readNotes(cwd)).toHaveLength(3);
    expect(runHook({ prompt: "/do-batch go", session_id: "third" }, env).stdout).toContain("3 Notiz(en) gesammelt");
  });
});
