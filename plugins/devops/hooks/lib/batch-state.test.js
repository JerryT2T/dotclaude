import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  activate, deactivate, isModeActive, expiryReason, readMode,
  appendNote, readNotes, countNotes, clearNotes, archiveNotes, shareNotes, restoreNotes,
  touchActivity, readActivity,
  isMachinePrompt, isExpandedCommand, hasAttachment, attachmentRefs, detectActivation,
  startsWithMarker, stripMarker, looksLikeQuestion, validateMarker,
  classify, willBeCollected, notesPath, modePath, isForeignSession, claimMode,
  splitNotes, countOwnNotes, adoptNotes, isCollecting, addNoteLines as extendNote,
  loadConfig, saveConfig, configPath, effectiveMarker,
  parseBatchCommand, renderModeSummary, describeMode, renderHelp,
  PANEL_ICONS, renderCommandLines, renderAutoEndNotice,
  DEFAULTS, HARNESS_RESERVED_PREFIXES,
} from "./batch-state.js";

let cwd;

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), "batch-state-test-"));
});

afterEach(() => {
  try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
});

describe("machine prompts are never collected", () => {
  // Regression guard: collecting these kills the concept bridge (1 poll/min)
  // and stops git-sync for the whole collection window.
  test.each([
    ["git-sync cron", 'Silently run via Bash: node "C:/.../git-sync.js". If output contains ⚠…'],
    ["concept bridge (service form)", "Silently service the concept bridge on port 8742."],
    ["concept bridge (colon form)", "Silent: POST http://localhost:8883/heartbeat"],
    ["run silently", "Run silently: curl -s -X POST http://localhost:8734/heartbeat"],
    ["autonomous loop sentinel", "<<autonomous-loop>>"],
    ["autonomous loop dynamic", "<<autonomous-loop-dynamic>>"],
  ])("%s", (_label, prompt) => {
    expect(isMachinePrompt(prompt)).toBe(true);
  });

  // These do NOT match prompt.flow.silent-turn.js — an allowlist reusing only
  // that module would swallow them and the AFK run would never start.
  test.each([
    ["autonomous-mode autostart", "AUTONOMOUS_AUTOSTART: resume Step 5 with task=…"],
    ["worktree resume nudge", "AUTONOMOUS_RESUME: weiter"],
    ["burn start timeout", "BURN_AUTOSTART: no answer — start the burn with the defaults"],
    ["burn window resume", "BURN_RESUME: token-window reset reached"],
    ["burn hold retry", "BURN_TICK: look again"],
    ["backlog-mode autostart", "RUN_BACKLOG_AUTOSTART: presence timeout. phase=presence, queue=1,2,3"],
  ])("%s (silent-turn gap)", (_label, prompt) => {
    expect(isMachinePrompt(prompt)).toBe(true);
  });

  test("ordinary prose is not a machine prompt", () => {
    expect(isMachinePrompt("Silently explain what this hook does")).toBe(false);
    expect(isMachinePrompt("Der Button im Header ist verrutscht")).toBe(false);
    expect(isMachinePrompt("")).toBe(false);
    expect(isMachinePrompt(null)).toBe(false);
  });
});

describe("escape hatch survives slash-command expansion", () => {
  // A real slash command arrives pre-expanded with a <command-name> tag — the
  // raw text is not literally "/do-batch off". A naive text comparison
  // would miss exactly the escape it protects, locking the user out.
  test("expanded command is detected and passed through", () => {
    const expanded = "<command-message>do-batch</command-message>\n<command-name>/do-batch</command-name>\n<command-args>off</command-args>";
    expect(isExpandedCommand(expanded)).toBe(true);
    expect(classify({ text: expanded, marker: ">>", modeActive: true })).toBe("passthrough");
  });

  test("plain text mentioning a slash command is still collected", () => {
    expect(isExpandedCommand("wir sollten /do-ship mal aufräumen")).toBe(false);
    expect(classify({ text: "wir sollten /do-ship mal aufräumen", marker: ">>", modeActive: true }))
      .toBe("collect");
  });
});

describe("attachments pass through", () => {
  // A blocked prompt is erased from the UI — a collected screenshot is gone.
  test("image marker", () => {
    expect(hasAttachment("mach das so wie hier [Image #1]")).toBe(true);
  });

  test("@file mention", () => {
    expect(hasAttachment("schau dir @src/components/Header.tsx an")).toBe(true);
    expect(hasAttachment("schau dir @docs/übersicht.md an")).toBe(true);
    expect(attachmentRefs("schau dir @docs/übersicht.md an", {})).toEqual(["docs/übersicht.md"]);
  });

  test("hook input carrying attachments", () => {
    expect(hasAttachment("kurzer text", { attachments: [{ name: "a.png" }] })).toBe(true);
    expect(hasAttachment("kurzer text", { images: ["…"] })).toBe(true);
  });

  test("plain prose has no attachment", () => {
    expect(hasAttachment("Der Button ist verrutscht")).toBe(false);
    expect(hasAttachment("mail an foo@bar", {})).toBe(false);
  });

  test("classify routes attachments to passthrough even in collect mode", () => {
    expect(classify({ text: "so wie hier [Image #2]", marker: ">>", modeActive: true }))
      .toBe("passthrough");
  });
});

describe("marker handling", () => {
  test("marker at line start fires execute", () => {
    expect(startsWithMarker(">> leg los", ">>")).toBe(true);
    expect(classify({ text: ">> leg los", marker: ">>", modeActive: true })).toBe("execute");
  });

  test("leading whitespace does not defeat the marker", () => {
    expect(startsWithMarker("   >> leg los", ">>")).toBe(true);
  });

  test("marker elsewhere in the text does not fire", () => {
    expect(startsWithMarker("das ist wichtig >> jetzt", ">>")).toBe(false);
    expect(classify({ text: "das ist wichtig >> jetzt", marker: ">>", modeActive: true }))
      .toBe("collect");
  });

  test("stripMarker removes the marker and surrounding space", () => {
    expect(stripMarker(">>  leg los mit allem", ">>")).toBe("leg los mit allem");
    expect(stripMarker("kein marker", ">>")).toBe("kein marker");
  });

  test("multi-character phrase works as a marker", () => {
    expect(startsWithMarker("los: bau das", "los:")).toBe(true);
    expect(stripMarker("los: bau das", "los:")).toBe("bau das");
  });
});

describe("custom markers typed via the 'Sonstiges' option", () => {
  // The user answered the marker question with their own phrase. Anything that
  // silently fails to match here collects a prompt the user meant to execute.
  test("a free-text phrase is a valid marker", () => {
    const v = validateMarker("Let's go");
    expect(v.ok).toBe(true);
    expect(v.marker).toBe("Let's go");
    expect(startsWithMarker("Let's go bau das um", "Let's go")).toBe(true);
    expect(stripMarker("Let's go bau das um", "Let's go")).toBe("bau das um");
    expect(classify({ text: "Let's go bau das um", marker: "Let's go", modeActive: true }))
      .toBe("execute");
  });

  test("a retyped phrase matches regardless of case and inner spacing", () => {
    expect(startsWithMarker("let's go weiter", "Let's go")).toBe(true);
    expect(startsWithMarker("LET'S GO weiter", "Let's go")).toBe(true);
    expect(startsWithMarker("Let's   go weiter", "Let's go")).toBe(true);
    expect(stripMarker("let's go weiter", "Let's go")).toBe("weiter");
  });

  test("a word marker needs a word boundary", () => {
    expect(startsWithMarker("google das mal", "go")).toBe(false);
    expect(startsWithMarker("go bau das", "go")).toBe(true);
    expect(classify({ text: "google das mal", marker: "go", modeActive: true }))
      .toBe("collect");
  });

  // #599: a legacy marker `los:` never fired on a typed `los` — the prompt was
  // filed as a note and had to be retyped.
  test("trailing punctuation of the stored marker is optional", () => {
    expect(startsWithMarker("los", "los:")).toBe(true);
    expect(startsWithMarker("los bau das", "los:")).toBe(true);
    expect(startsWithMarker("Los : bau das", "los:")).toBe(true);
    expect(stripMarker("los bau das", "los:")).toBe("bau das");
    expect(classify({ text: "los", marker: "los:", modeActive: true })).toBe("execute");
    expect(startsWithMarker("lost in space", "los:")).toBe(false);
  });

  test("typed punctuation after a bare marker is consumed", () => {
    expect(startsWithMarker("los: bau das", "los")).toBe(true);
    expect(stripMarker("los: bau das", "los")).toBe("bau das");
    expect(stripMarker(">go: bau das", ">go")).toBe("bau das");
    expect(startsWithMarker("google das mal", "go:")).toBe(false);
  });

  test("symbol and punctuation-only markers keep their exact form", () => {
    expect(stripMarker(">>: bau das", ">>")).toBe(": bau das");
    expect(startsWithMarker(">> bau das", ">>")).toBe(true);
    expect(startsWithMarker("... bau das", "...")).toBe(true);
    expect(startsWithMarker("bau das", "...")).toBe(false);
  });

  test("regex metacharacters in a phrase are literal", () => {
    expect(startsWithMarker("mach.es jetzt", "mach.es")).toBe(true);
    expect(startsWithMarker("machxes jetzt", "mach.es")).toBe(false);
  });

  test("normalisation trims and collapses whitespace", () => {
    expect(validateMarker("  jetzt   los  ")).toMatchObject({ ok: true, marker: "jetzt los" });
  });

  test("only genuinely unusable input is rejected", () => {
    expect(validateMarker("   ")).toMatchObject({ ok: false, reason: "empty" });
    expect(validateMarker(undefined)).toMatchObject({ ok: false, reason: "empty" });
    expect(validateMarker("x".repeat(33))).toMatchObject({ ok: false, reason: "too-long" });
  });

  test("a letters-only marker is accepted but flagged as collision-prone", () => {
    expect(validateMarker("Let's go").warning).toBe(null);
    expect(validateMarker("jetzt").warning).toBe("wordy");
    expect(validateMarker(">>").warning).toBe(null);
    expect(validateMarker("go").warning).toBe(null);
  });

  test("`go` as first word fires whatever follows, but not on google/gopher", () => {
    for (const t of ["go", "Go", "go!", "go, ohne B3", "go: bau", "go mach X", "Go ahead", "go to settings", "go\nplus this"]) {
      expect(startsWithMarker(t, "go")).toBe(true);
    }
    for (const t of ["google it", "gopher", "ago go", "los"]) {
      expect(startsWithMarker(t, "go")).toBe(false);
    }
    expect(stripMarker("go, ohne B3", "go")).toBe("ohne B3");
  });

  test("`go` glued into another word is not the marker", () => {
    for (const t of ["Go-Live Checkliste fehlt", "go/no-go Liste ergänzen", "go.mod ist kaputt", "Go's Fehlerbehandlung ansehen"]) {
      expect(startsWithMarker(t, "go")).toBe(false);
    }
    for (const t of ["go - mach X", "go. Und zwar", "go…", "go -- ohne B3"]) expect(startsWithMarker(t, "go")).toBe(true);
  });

  test("loadConfig migrates every stored marker to go and persists it", () => {
    const p = configPath();
    for (const stored of [">>", ">go", "los", "Let's go", "jetzt", "sofort", "Sofort", "!", "x".repeat(40)]) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, JSON.stringify({ marker: stored }), "utf8");
      expect(loadConfig().marker).toBe("go");
      expect(JSON.parse(fs.readFileSync(p, "utf8")).marker).toBe("go");
    }
  });
});

describe("harness-reserved prefixes cannot be markers", () => {
  // `!` opens bash mode, `/` expands a slash command, `#` writes to CLAUDE.md,
  // `@` expands a file mention. None of them reach UserPromptSubmit as a prompt,
  // so such a marker can never fire the merge while collection keeps blocking
  // every other prompt — a silent, total lock-out.
  test.each(HARNESS_RESERVED_PREFIXES)("%s is rejected as the first character", (ch) => {
    expect(validateMarker(ch)).toMatchObject({ ok: false, reason: "harness-reserved" });
    expect(validateMarker(`${ch}go`)).toMatchObject({ ok: false, reason: "harness-reserved" });
  });

  test("the same characters are fine anywhere but the start", () => {
    expect(validateMarker("los!")).toMatchObject({ ok: true, marker: "los!" });
    expect(validateMarker(">>!")).toMatchObject({ ok: true, marker: ">>!" });
  });

  test("the shipped default is not reserved", () => {
    expect(validateMarker(DEFAULTS.marker).ok).toBe(true);
    expect(HARNESS_RESERVED_PREFIXES).not.toContain(DEFAULTS.marker[0]);
  });

  test("saveConfig cannot store a custom marker", () => {
    expect(saveConfig({ marker: "!" }).marker).toBe("go");
    expect(saveConfig({ marker: "sofort" }).marker).toBe("go");
  });

  test("a reserved marker never matches, so it cannot masquerade as working", () => {
    expect(startsWithMarker("! leg los", "!")).toBe(false);
    expect(classify({ text: "! leg los", marker: "!", modeActive: true })).toBe("collect");
  });
});

describe("the execute marker is fixed to go", () => {
  let home, prevHome, prevProfile;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "batch-home-"));
    prevHome = process.env.HOME;
    prevProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  function writeConfig(obj) {
    fs.writeFileSync(configPath(), JSON.stringify(obj), "utf8");
  }

  test("the temp home is actually in use", () => {
    expect(configPath().startsWith(home)).toBe(true);
  });

  test("a config with marker \"sofort\" fires on go and collects a sofort prompt", () => {
    writeConfig({ marker: "sofort" });
    activate(cwd);
    const marker = effectiveMarker(cwd);
    expect(marker).toBe("go");
    expect(classify({ text: "go", hookInput: {}, marker, modeActive: true })).toBe("execute");
    expect(classify({ text: "go, ohne B3", hookInput: {}, marker, modeActive: true })).toBe("execute");
    expect(classify({ text: "sofort bau das", hookInput: {}, marker, modeActive: true })).toBe("collect");
    expect(willBeCollected({ cwd, prompt: "sofort bau das" })).toBe(true);
    expect(willBeCollected({ cwd, prompt: "go bau das" })).toBe(false);
  });

  test("a marker pinned in an old mode file is ignored", () => {
    activate(cwd);
    fs.writeFileSync(modePath(cwd), JSON.stringify({ ...readMode(cwd), marker: "sofort" }), "utf8");
    expect(effectiveMarker(cwd)).toBe("go");
    expect(willBeCollected({ cwd, prompt: "sofort bau das" })).toBe(true);
  });

  test("activate pins go whatever is asked for", () => {
    writeConfig({ marker: "los:" });
    activate(cwd, { marker: ">>" });
    expect(readMode(cwd).marker).toBe("go");
    expect(effectiveMarker(cwd)).toBe("go");
  });

  test("loadConfig reports no markerFallback", () => {
    writeConfig({ marker: "!" });
    expect(loadConfig().markerFallback).toBeUndefined();
  });
});

describe("classification is inert when the mode is off", () => {
  test("an ordinary prompt passes through", () => {
    expect(classify({ text: "irgendwas", marker: ">>", modeActive: false })).toBe("passthrough");
  });

  test("the marker still fires — notes outlive the mode that collected them", () => {
    // The mode auto-deactivates on expiry and on the note cap. If the marker
    // went inert with it, the queue would be unreachable by the one gesture the
    // user was told about, and the merge would read as "there are no notes".
    // The caller decides whether notes actually exist.
    expect(classify({ text: ">> irgendwas", marker: ">>", modeActive: false })).toBe("execute");
  });
});

describe("classification — the marker outranks the attachment rule", () => {
  test("a marker prompt carrying an image still fires the merge", () => {
    // Attachments pass through so a BLOCKED prompt can never erase an image.
    // An execute prompt is never blocked, so the rule does not apply to it —
    // and `>> so wie hier [Image #1]` is the most natural way to fire a merge.
    expect(
      classify({ text: ">> so wie hier [Image #1]", hookInput: {}, marker: ">>", modeActive: true }),
    ).toBe("execute");
  });

  test("a marker prompt carrying an @file mention still fires the merge", () => {
    expect(
      classify({ text: ">> und @src/app/Header.tsx anschauen", marker: ">>", modeActive: true }),
    ).toBe("execute");
  });

  test("an attachment WITHOUT the marker still passes through unstored", () => {
    expect(
      classify({ text: "mach das so wie hier [Image #1]", marker: ">>", modeActive: true }),
    ).toBe("passthrough");
  });
});

describe("readNotes survives a hand-edited file", () => {
  test("CRLF line endings still parse — an editor save must not empty the queue", () => {
    // The file header invites editing, and every Windows editor rewrites it
    // CRLF on save. A `-->\r\n` separator matches nothing, so the whole queue
    // read as empty and the merge fired on zero notes with no error anywhere.
    appendNote(cwd, "erste notiz");
    appendNote(cwd, "zweite notiz");
    const file = notesPath(cwd);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\n/g, "\r\n"), "utf8");
    expect(readNotes(cwd).map(n => n.text)).toEqual(["erste notiz", "zweite notiz"]);
  });
});

describe("attachmentRefs — keeping a note tied to its file", () => {
  test("collects hook-provided paths and @file mentions, de-duplicated", () => {
    const refs = attachmentRefs("schau in @src/app/Header.tsx und @src/app/Header.tsx", {
      images: [{ path: "/tmp/shot.png" }],
      files: ["notes/spec.md"],
    });
    expect(refs).toEqual(["/tmp/shot.png", "notes/spec.md", "src/app/Header.tsx"]);
  });

  test("an attachment-free prompt yields nothing", () => {
    expect(attachmentRefs("ganz normaler text", {})).toEqual([]);
  });
});

describe("mode lifecycle and failsafe", () => {
  test("activate then deactivate", () => {
    activate(cwd);
    expect(isModeActive(cwd)).toBe(true);
    deactivate(cwd);
    expect(isModeActive(cwd)).toBe(false);
    expect(readMode(cwd)).toBeNull();
  });

  test("expiry deactivates without any user action", () => {
    const start = Date.UTC(2026, 7, 16, 10, 0, 0);
    activate(cwd, { startedAt: start, expiryHours: 2 });
    expect(isModeActive(cwd, start + 60 * 60_000)).toBe(true);
    expect(isModeActive(cwd, start + 3 * 60 * 60_000)).toBe(false);
    expect(expiryReason(cwd, start + 3 * 60 * 60_000)).toBe("expired");
  });

  test("note cap deactivates without any user action", () => {
    activate(cwd, { maxNotes: 2 });
    appendNote(cwd, "eins");
    expect(isModeActive(cwd)).toBe(true);
    appendNote(cwd, "zwei");
    expect(isModeActive(cwd)).toBe(false);
    expect(expiryReason(cwd)).toBe("full");
  });

  test("no mode file means inactive — a fresh project is never in collect mode", () => {
    expect(isModeActive(cwd)).toBe(false);
    expect(expiryReason(cwd)).toBeNull();
  });
});

describe("mode does not leak between projects or windows", () => {
  // The session-id glob fallback can hand back another window's file. Scoping
  // to the project directory removes that failure mode entirely.
  test("activating in A leaves B untouched", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "batch-state-other-"));
    try {
      activate(cwd);
      expect(isModeActive(cwd)).toBe(true);
      expect(isModeActive(other)).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  test("state lives in the project, not the temp dir", () => {
    activate(cwd);
    appendNote(cwd, "notiz");
    expect(fs.existsSync(path.join(cwd, ".claude", "batch-mode.json"))).toBe(true);
    expect(fs.existsSync(path.join(cwd, ".claude", "batch.md"))).toBe(true);
    expect(modePath(cwd).startsWith(cwd)).toBe(true);
    expect(notesPath(cwd).startsWith(cwd)).toBe(true);
  });
});

describe("notes I/O", () => {
  test("appends preserve order and content", () => {
    appendNote(cwd, "Button im Header verrutscht");
    appendNote(cwd, "Fehlertext bei Login ist falsch");
    const notes = readNotes(cwd);
    expect(notes.map(n => n.text)).toEqual([
      "Button im Header verrutscht",
      "Fehlertext bei Login ist falsch",
    ]);
    expect(countNotes(cwd)).toBe(2);
  });

  test("multi-line notes survive round-trip", () => {
    appendNote(cwd, "Zeile eins\nZeile zwei\n\nZeile drei");
    expect(readNotes(cwd)[0].text).toBe("Zeile eins\nZeile zwei\n\nZeile drei");
  });

  test("a note containing an HTML comment does not split the entry", () => {
    appendNote(cwd, "siehe <!-- inline --> hier");
    const notes = readNotes(cwd);
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toBe("siehe <!-- inline --> hier");
  });

  test("interleaved appends never lose an entry", () => {
    for (let i = 0; i < 25; i++) appendNote(cwd, `notiz ${i}`);
    expect(countNotes(cwd)).toBe(25);
    expect(readNotes(cwd)[24].text).toBe("notiz 24");
  });

  test("no notes file yields an empty list, not a throw", () => {
    expect(readNotes(cwd)).toEqual([]);
    expect(countNotes(cwd)).toBe(0);
  });

  test("archiveNotes keeps the original recoverable after a merge", () => {
    appendNote(cwd, "wichtige notiz");
    const dest = archiveNotes(cwd, Date.UTC(2026, 7, 16, 12, 0, 0));
    expect(dest).toBeTruthy();
    expect(fs.existsSync(dest)).toBe(true);
    expect(fs.readFileSync(dest, "utf8")).toContain("wichtige notiz");
    expect(fs.existsSync(notesPath(cwd))).toBe(false);
    expect(countNotes(cwd)).toBe(0);
  });

  test("archiveNotes on an empty project is a no-op", () => {
    expect(archiveNotes(cwd)).toBeNull();
  });

  test("clearNotes is idempotent", () => {
    appendNote(cwd, "x");
    clearNotes(cwd);
    clearNotes(cwd);
    expect(countNotes(cwd)).toBe(0);
  });
});

describe("activity clock", () => {
  // The clock must be its own file. Hanging it off general session activity
  // means the 1-min concept cron resets it forever and the threshold is
  // never reached.
  test("round-trips an explicit timestamp", () => {
    const t = Date.UTC(2026, 7, 16, 9, 30, 0);
    touchActivity(cwd, t);
    expect(readActivity(cwd)).toBe(t);
  });

  test("absent clock reads as null", () => {
    expect(readActivity(cwd)).toBeNull();
  });

  test("clock file is separate from the notes file", () => {
    const t = Date.UTC(2026, 7, 16, 9, 30, 0);
    touchActivity(cwd, t);
    appendNote(cwd, "spätere notiz");
    expect(readActivity(cwd)).toBe(t);
  });
});

describe("willBeCollected — the guard sibling hooks use", () => {
  // Hooks in one event group run in parallel and are NOT short-circuited by a
  // sibling's block. Without this guard they burn one-shot state on a prompt
  // that was erased and never produced a turn.
  test("true for a prompt that will be collected", () => {
    activate(cwd);
    expect(willBeCollected({ cwd, prompt: "Button verrutscht" })).toBe(true);
  });

  test("false when the mode is off", () => {
    expect(willBeCollected({ cwd, prompt: "Button verrutscht" })).toBe(false);
  });

  test("false for machine prompts, marker prompts and attachments", () => {
    // Marker pinned: activate() would otherwise inherit the developer's own
    // ~/.claude/claude-batch.json and the marker assertion below would depend
    // on it.
    activate(cwd);
    expect(willBeCollected({ cwd, prompt: "Silently run via Bash: node x.js" })).toBe(false);
    expect(willBeCollected({ cwd, prompt: "AUTONOMOUS_RESUME: weiter" })).toBe(false);
    expect(willBeCollected({ cwd, prompt: "go leg los" })).toBe(false);
    expect(willBeCollected({ cwd, prompt: "so wie hier [Image #1]" })).toBe(false);
  });

  test("reads whichever prompt field the hook type delivers", () => {
    activate(cwd);
    expect(willBeCollected({ cwd, user_message: "über user_message" })).toBe(true);
    expect(willBeCollected({ cwd, message: "über message" })).toBe(true);
  });

  test("fails open on garbage input — never suppresses a hook by accident", () => {
    expect(willBeCollected(null)).toBe(false);
    expect(willBeCollected(undefined)).toBe(false);
    expect(willBeCollected("not an object")).toBe(false);
    expect(willBeCollected({})).toBe(false);
  });

  // prompt.flow.open-url blocks a card's open prompt the same way, with the
  // mode on or off — so the siblings must skip it, and it is never a note.
  test("true for a card open prompt, mode on or off — and the prompt is never collected", () => {
    const prompt = "Im Standardbrowser öffnen: http://localhost:8776/docs/concepts/plan.html";
    expect(willBeCollected({ cwd, prompt })).toBe(true);
    activate(cwd, { marker: ">>" });
    expect(willBeCollected({ cwd, prompt })).toBe(true);
    expect(willBeCollected({ cwd, prompt: "Open in default browser: http://127.0.0.1:5173/" })).toBe(true);
    expect(classify({ text: prompt, hookInput: {}, marker: ">>", modeActive: true })).toBe("passthrough");
    // Only the exact prompt: a note that mentions the phrase is still a note.
    expect(classify({ text: `${prompt} geht nicht`, hookInput: {}, marker: ">>", modeActive: true })).toBe("collect");
  });
});

describe("question hint is advisory only", () => {
  test("detects a trailing question mark", () => {
    expect(looksLikeQuestion("gibt es das schon?")).toBe(true);
    expect(looksLikeQuestion("gibt es das schon?  ")).toBe(true);
    expect(looksLikeQuestion("bau das um")).toBe(false);
  });

  test("a question is still collected — the hook never classifies it away", () => {
    expect(classify({ text: "gibt es das schon?", marker: ">>", modeActive: true }))
      .toBe("collect");
  });
});

describe("detectActivation — the prompt that turns the mode on", () => {
  // Regression guard for the mode's worst failure: the user activates AND types
  // their first notes into the same prompt. Collection is not armed yet, so the
  // notes were executed instead of filed and the marker dialog got skipped.
  test("a bare activation carries no content", () => {
    for (const t of [
      "<command-name>/do-batch</command-name><command-args>on</command-args>",
      "<command-name>/do-batch</command-name>",
      "sammelmodus an",
      "Sammelmodus bitte an",
      "collect mode on",
    ]) {
      const d = detectActivation(t);
      expect(d.activating).toBe(true);
      expect(d.carriesContent).toBe(false);
    }
  });

  test("an activation with notes typed into it is flagged", () => {
    const cmd = detectActivation(
      "<command-name>/do-batch</command-name>" +
      "<command-args>on der Header ist rot und die Filter-API fehlt</command-args>",
    );
    expect(cmd).toMatchObject({ activating: true, viaCommand: true, carriesContent: true });
    expect(cmd.payload).toContain("Header ist rot");

    const nl = detectActivation(
      "Sammelmodus an, erste Notiz: der Header ist rot, zweite: die Filter-API fehlt",
    );
    expect(nl).toMatchObject({ activating: true, viaCommand: false, carriesContent: true });
  });

  test.each([
    "<command-name>/devops:do-batch</command-name><command-args>on der Header ist rot und die Filter-API fehlt</command-args>",
    "/do-batch der Header ist rot und die Filter-API fehlt",
    "/devops:do-batch on der Header ist rot und die Filter-API fehlt",
    "/do-batch soll der Header rot sein?",
  ])("every form of the command carries its notes: %s", (t) => {
    const d = detectActivation(t);
    expect(d).toMatchObject({ activating: true, viaCommand: true, carriesContent: true });
    expect(d.payload).toMatch(/^(der|soll der) Header/);
  });

  test("text beside an exit is no first note", () => {
    for (const t of ["/do-batch off und dann den Header fixen", "/do-batch help was macht der Modus", "/devops:do-batch status bitte ausführlich zeigen"]) {
      expect(detectActivation(t)).toMatchObject({ viaCommand: true, carriesContent: false });
    }
    expect(detectActivation("wir sollten /do-batch dokumentieren, der Text fehlt").activating).toBe(false);
  });

  test("another slash command with a long payload is not an activation", () => {
    expect(detectActivation(
      "<command-name>/do-ship</command-name><command-args>der Header ist rot</command-args>",
    ).activating).toBe(false);
  });

  test("naming the mode is not asking for it", () => {
    // Regression guard: the trigger phrases are substrings, so prose ABOUT the
    // feature used to drag the guard into an unrelated turn.
    for (const t of [
      "Wir sollten den Sammelmodus im Team dokumentieren, aber davor klaeren wir die Architektur",
      "der batch mode war letzte Woche kaputt, siehe Issue #289",
      "wie funktioniert collect mode eigentlich intern?",
    ]) {
      expect(detectActivation(t).activating).toBe(false);
    }
  });

  test("intent in the same clause still activates", () => {
    for (const t of [
      "Sammelmodus an",
      "aktiviere den Sammelmodus",
      "mach den batch mode bitte an",
    ]) {
      expect(detectActivation(t).activating).toBe(true);
    }
  });

  test("a self-activating phrase needs no on-word", () => {
    const d = detectActivation("erstmal sammeln: der Header ist rot und die Filter-API fehlt");
    expect(d).toMatchObject({ activating: true, carriesContent: true });
  });

  test("a machine prompt that mentions the mode is never an activation", () => {
    // An AFK resume or a cron cannot switch the mode on, and nothing in such a
    // turn would read the guard's self-escape clause.
    expect(detectActivation("AUTONOMOUS_RESUME: continue the batch mode parser work").activating)
      .toBe(false);
    expect(detectActivation("Silently run the sammelmodus watchdog tick").activating)
      .toBe(false);
  });

  test("an ordinary prompt is not an activation", () => {
    expect(detectActivation("Der Button ist verrutscht").activating).toBe(false);
    expect(detectActivation("").activating).toBe(false);
    expect(detectActivation(null).activating).toBe(false);
  });

  test("a short question ABOUT the mode does not count as carried content", () => {
    expect(detectActivation("was macht der sammelmodus?").carriesContent).toBe(false);
    expect(detectActivation("wie funktioniert collect mode?").carriesContent).toBe(false);
  });
});

describe("parseBatchCommand — routing on the first token only", () => {
  const expanded = (args) =>
    `<command-name>/do-batch</command-name><command-args>${args}</command-args>`;

  test.each([
    ["", "bare", ""],
    ["on", "on", ""],
    ["an", "on", ""],
    ["start", "on", ""],
    ["off", "off", ""],
    ["aus", "off", ""],
    ["go", "go", ""],
    ["merge", "go", ""],
    ["status", "status", ""],
  ])("args %j route to %s", (args, route, residue) => {
    expect(parseBatchCommand(expanded(args))).toEqual({ route, residue });
  });

  test("text after the route word is residue, never an instruction", () => {
    expect(parseBatchCommand(expanded("on der Header ist rot"))).toEqual({
      route: "on", residue: "der Header ist rot",
    });
  });

  test("free text is the content route with the whole argument as residue", () => {
    expect(parseBatchCommand(expanded("der Header ist rot und die API fehlt"))).toEqual({
      route: "content", residue: "der Header ist rot und die API fehlt",
    });
  });

  test("the raw slash form is recognised too", () => {
    expect(parseBatchCommand("/do-batch on")).toEqual({ route: "on", residue: "" });
    expect(parseBatchCommand("/devops:do-batch")).toEqual({ route: "bare", residue: "" });
  });

  test("the pre-PR-2 name /claude-batch still counts (raw and expanded)", () => {
    expect(parseBatchCommand("/claude-batch off")).toEqual({ route: "off", residue: "" });
    expect(parseBatchCommand(
      "<command-name>/devops:claude-batch</command-name><command-args>go</command-args>",
    )).toEqual({ route: "go", residue: "" });
  });

  test("a namespaced expanded command still counts", () => {
    expect(parseBatchCommand(
      "<command-name>/devops:do-batch</command-name><command-args>off</command-args>",
    )).toEqual({ route: "off", residue: "" });
  });

  test("other commands and plain prose are not invocations", () => {
    expect(parseBatchCommand("<command-name>/do-ship</command-name><command-args></command-args>")).toBe(null);
    expect(parseBatchCommand("wir sollten /do-batch dokumentieren")).toBe(null);
    expect(parseBatchCommand("")).toBe(null);
    expect(parseBatchCommand(null)).toBe(null);
  });
});

describe("classify — a re-activation while collecting is absorbed", () => {
  const expanded = (args) =>
    `<command-name>/do-batch</command-name><command-args>${args}</command-args>`;
  const on = (text, hookInput) => classify({ text, hookInput, marker: ">>", modeActive: true });
  const off = (text) => classify({ text, marker: ">>", modeActive: false });

  test.each(["", "on", "an", "start", "der Header ist rot"])(
    "args %j while active → rearm", (args) => {
      expect(on(expanded(args))).toBe("rearm");
    },
  );

  test.each(["off", "aus", "status"])(
    "the exit %j while active → passthrough", (args) => {
      expect(on(expanded(args))).toBe("passthrough");
    },
  );

  // AUD-C027: go/los/merge fire the same hook merge as the marker, mode on or off.
  test.each(["go", "los", "merge"])(
    "the exit %j fires the hook merge (execute)", (args) => {
      expect(on(expanded(args))).toBe("execute");
      expect(off(expanded(args))).toBe("execute");
    },
  );

  test("mode off — every invocation passes through to the skill", () => {
    expect(off(expanded(""))).toBe("passthrough");
    expect(off(expanded("on"))).toBe("passthrough");
    expect(off(expanded("noch eine notiz"))).toBe("passthrough");
  });

  test("an invocation carrying an attachment reaches the skill (Step 2.6)", () => {
    expect(on(expanded("so wie hier [Image #1]"))).toBe("passthrough");
    expect(on(expanded("on"), { images: ["shot.png"] })).toBe("passthrough");
  });

  test("willBeCollected is true for a rearm — sibling hooks must not burn state", () => {
    activate(cwd, { marker: ">>" });
    expect(willBeCollected({ cwd, prompt: expanded("on") })).toBe(true);
    expect(willBeCollected({ cwd, prompt: expanded("off") })).toBe(false);
  });
});

describe("the fixed go marker", () => {
  test("the default marker `go` fires on any first-word go", () => {
    const m = DEFAULTS.marker;
    expect(m).toBe("go");
    expect(startsWithMarker("go", m)).toBe(true);
    expect(startsWithMarker("Go!", m)).toBe(true);
    expect(startsWithMarker("go\nplus this", m)).toBe(true);
    expect(stripMarker("go, skip B3", m)).toBe("skip B3");
    expect(startsWithMarker("go to settings and fix it", m)).toBe(true);
    expect(startsWithMarker("google it", m)).toBe(false);
    expect(startsWithMarker("go", ">>")).toBe(false);
  });
});

describe("mode summary — one block, three places", () => {
  test("names every exit and the auto-end bounds", () => {
    const s = renderModeSummary({ marker: ">go", count: 4, expiryHours: 8, maxNotes: 100 });
    expect(s).toContain("Sammelmodus AKTIV · 4 Notiz(en) · Marker \">go\"");
    expect(s).toContain("Jeder Prompt ohne Marker wird Notiz");
    expect(s).toContain("kein Fehler");
    expect(s).toContain("\">go <text>\"");
    expect(s).toContain("/do-batch go");
    expect(s).toContain("/do-batch off");
    expect(s).toContain("main");
    expect(s).toContain("8 h oder 100 Notizen");
  });

  test("describeMode reads the pinned bounds and the live note count", () => {
    activate(cwd, { expiryHours: 2, maxNotes: 7 });
    appendNote(cwd, "eins");
    appendNote(cwd, "zwei");
    const s = describeMode(cwd);
    expect(s).toContain("2 Notiz(en)");
    expect(s).toContain("Marker \"go\"");
    expect(s).toContain("2 h oder 7 Notizen");
  });
});

describe("help route and the long-form summary", () => {
  const expanded = (args) =>
    `<command-name>/do-batch</command-name><command-args>${args}</command-args>`;

  test.each(["help", "hilfe", "?"])("`%s` routes to help", (args) => {
    expect(parseBatchCommand(expanded(args))).toEqual({ route: "help", residue: "" });
  });

  test("help while active is absorbed, while off it reaches the skill", () => {
    expect(classify({ text: expanded("help"), marker: ">>", modeActive: true })).toBe("rearm");
    expect(classify({ text: expanded("help"), marker: ">>", modeActive: false })).toBe("passthrough");
  });

  test("renderHelp has both step lists and names every command", () => {
    const h = renderHelp({ marker: ">go", expiryHours: 8, maxNotes: 100 });
    expect(h).toContain("A) Was DU machst");
    expect(h).toContain("B) Was CLAUDE macht");
    expect(h).not.toMatch(/\/do-batch marker|marker \(/);
    expect(h).toContain("\">go <text>\"");
    for (const cmd of ["off", "on", "status", "help", "/do-batch go"]) {
      expect(h, `help does not mention ${cmd}`).toContain(cmd);
    }
    expect(h).toContain("8 Stunden oder 100 Notizen");
    expect(h).toContain("main in den Branch mergen");
    expect(h).toContain("Abdeckungsliste");
    // The merge ends in a hand-off, not in Claude implementing the plan itself.
    expect(h).toContain("do-run");
    expect(h).toContain("Concept-");
    expect(h).toContain("do-batch setzt");
  });

  test("the short summary points at status and help in one line", () => {
    const s = renderModeSummary({ marker: ">>" });
    const line = s.split("\n").find((l) => l.includes("Auto-Ende"));
    expect(line).toBeTruthy();
    expect(line).toContain("status");
    expect(line).not.toContain("marker");
    expect(line).toContain("help");
    expect(s).toContain("/do-batch on sammelt weiter");
  });

  test("the command lines are three icon-led lines", () => {
    const lines = renderCommandLines({ marker: ">go", expiryHours: 3, maxNotes: 50 }).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0].startsWith(`${PANEL_ICONS.fire} Umsetzen:`)).toBe(true);
    expect(lines[1].startsWith(`${PANEL_ICONS.stop} Stoppen:`)).toBe(true);
    expect(lines[2].startsWith(`${PANEL_ICONS.autoEnd} Auto-Ende:`)).toBe(true);
    expect(lines[2]).toContain("3 h oder 50 Notizen");
  });

  test("panel icons never reuse an icon another devops surface already owns", () => {
    // Session titles, completion card, concept, ship: a shared icon would read
    // as a session state instead of a note.
    const taken = ["⏳", "👉", "✓", "✗", "✅", "❌", "🚀", "⚠", "✨", "📥", "📦", "🧭", "🧪", "🟩", "🟥",
      "⏸", "🎊", "🧾", "🤖", "⚡", "🧩", "📋", "📝", "❓", "⛔", "🚫", "✋", "🔧", "🔄", "📎"];
    for (const icon of Object.values(PANEL_ICONS)) {
      for (const t of taken) expect(icon.includes(t), `${icon} reuses ${t}`).toBe(false);
    }
  });

  test("the auto-end notice appears only near the end", () => {
    expect(renderAutoEndNotice({ count: 10, maxNotes: 100 })).toBe("");
    expect(renderAutoEndNotice({ count: 97, maxNotes: 100 })).toContain("Nur noch 3 Notizen");
    expect(renderAutoEndNotice({ count: 99, maxNotes: 100 })).toContain("Nur noch 1 Notiz ");
    const now = Date.parse("2026-10-21T12:00:00Z");
    expect(renderAutoEndNotice({ count: 1, maxNotes: 100, expiresAt: "2026-10-21T13:00:00Z", now })).toBe("");
    expect(renderAutoEndNotice({ count: 1, maxNotes: 100, expiresAt: "2026-10-21T12:20:00Z", now })).toContain("Auto-Ende in 20 min");
  });

  test("re-arming after an auto-end keeps the collected notes", () => {
    activate(cwd, { marker: ">>", startedAt: Date.now() - 9 * 3600_000, expiryHours: 8 });
    appendNote(cwd, "eins");
    expect(isModeActive(cwd)).toBe(false);
    activate(cwd, { marker: ">>" });
    expect(isModeActive(cwd)).toBe(true);
    expect(readNotes(cwd).map(n => n.text)).toEqual(["eins"]);
  });
});

describe("sessionImageDirs — the harness images folder of one session (#490)", () => {
  test("finds the folder under any project slug, and nothing for a foreign or unsafe id", async () => {
    const { sessionImageDirs } = await import("./batch-state.js");
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "batch-img-dirs-"));
    try {
      const dir = path.join(tmpRoot, "claude", "C--proj", "abc-123", "images");
      fs.mkdirSync(dir, { recursive: true });
      expect(sessionImageDirs("abc-123", tmpRoot)).toEqual([dir]);
      expect(sessionImageDirs("other", tmpRoot)).toEqual([]);
      expect(sessionImageDirs("../abc-123", tmpRoot)).toEqual([]);
      expect(sessionImageDirs(undefined, tmpRoot)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("assignImagesToNotes — the nearest note wins, never the first match (#490)", () => {
  const at = (ms) => new Date(ms).toISOString();
  const T = Date.parse("2026-09-24T17:21:56.000Z");

  test("of two notes 2 s apart, the image goes to the one it was pasted with", async () => {
    const { assignImagesToNotes } = await import("./batch-state.js");
    const notes = [{ at: at(T) }, { at: at(T + 2000) }];
    const byNote = assignImagesToNotes(notes, [{ file: "2.png", mtimeMs: T + 1990 }], T + 60_000);
    expect(byNote.has(0)).toBe(false);
    expect(byNote.get(1).map(m => m.img.file)).toEqual(["2.png"]);
  });

  test("an image nearer to the marker prompt than to any note stays with the marker", async () => {
    const { assignImagesToNotes } = await import("./batch-state.js");
    const byNote = assignImagesToNotes([{ at: at(T) }], [{ file: "3.png", mtimeMs: T + 2500 }], T + 2600);
    expect(byNote.size).toBe(0);
  });

  test("an image far from every note is not guessed at", async () => {
    const { assignImagesToNotes, IMAGE_LATE_MATCH_MAX_MS } = await import("./batch-state.js");
    const byNote = assignImagesToNotes([{ at: at(T) }], [{ file: "4.png", mtimeMs: T - IMAGE_LATE_MATCH_MAX_MS - 1 }], T + 600_000);
    expect(byNote.size).toBe(0);
  });

  test("a late match reports its gap", async () => {
    const { assignImagesToNotes } = await import("./batch-state.js");
    const byNote = assignImagesToNotes([{ at: at(T) }], [{ file: "5.png", mtimeMs: T - 10_000 }], T + 600_000);
    expect(byNote.get(0)[0].gapMs).toBe(10_000);
  });
});

describe("pruneAssets — image copies of long-finished collections go (#490)", () => {
  test("old copies are removed on archive, fresh ones and the manifest's claims stay", async () => {
    const { assetsDir, pruneAssets, archiveNotes, ASSET_MAX_AGE_DAYS } = await import("./batch-state.js");
    const dir = assetsDir(cwd);
    fs.mkdirSync(dir, { recursive: true });
    const oldCopy = path.join(dir, "old-1.png");
    const freshCopy = path.join(dir, "fresh-1.png");
    fs.writeFileSync(oldCopy, "x");
    fs.writeFileSync(freshCopy, "y");
    const past = new Date(Date.now() - (ASSET_MAX_AGE_DAYS + 1) * 86_400_000);
    fs.utimesSync(oldCopy, past, past);
    fs.writeFileSync(path.join(dir, "captured.json"), JSON.stringify({ "/tmp/a/1.png": oldCopy, "/tmp/a/2.png": freshCopy }));

    appendNote(cwd, "eine Notiz");
    archiveNotes(cwd);

    expect(fs.existsSync(oldCopy)).toBe(false);
    expect(fs.existsSync(freshCopy)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "captured.json"), "utf8"));
    expect(manifest["/tmp/a/1.png"]).toBe("pruned"); // still taken — never claimed again
    expect(manifest["/tmp/a/2.png"]).toBe(freshCopy);
    expect(pruneAssets(cwd)).toEqual([]);
  });
});

// ── 2026-09-26 audit regressions ──────────────────────────────────────────
import { createRequire as _auditRequire } from "node:module";
const _req = _auditRequire(import.meta.url);

describe("AUD-051 — machine turns (task notifications, scheduled tasks) are never collected", () => {
  const B = _req("./batch-state.js");
  const silent = _req("../user-prompt-submit/prompt.flow.silent-turn.js");

  test("parity: batch-state carries silent-turn's machine-turn and scheduled-task patterns verbatim", () => {
    const own = B.MACHINE_PATTERNS.map((r) => `${r.source}/${r.flags}`);
    expect(own).toContain(`${silent.MACHINE_TURN_PATTERN.source}/${silent.MACHINE_TURN_PATTERN.flags}`);
    expect(own).toContain(`${silent.SCHEDULED_TASK_PATTERN.source}/${silent.SCHEDULED_TASK_PATTERN.flags}`);
    // every silent-turn silence marker too, and the side-session pattern both share
    for (const rx of silent.SILENT_PATTERNS) expect(own).toContain(`${rx.source}/${rx.flags}`);
    expect(own).toContain(`${silent.SIDE_SESSION_TURN_PATTERN.source}/${silent.SIDE_SESSION_TURN_PATTERN.flags}`);
  });

  test("a subagent's hand-back that mentions collect mode neither starts it nor becomes a note", () => {
    const back = 'Another Claude session sent a message:\n<agent-message from="a1">\nPassed: collect mode up to its start question.\n</agent-message>\n\nThat "other Claude session" is an agent working inside this same session.';
    expect(B.isMachinePrompt(back)).toBe(true);
    expect(silent.isMachineTurn(back)).toBe(true);
    expect(B.isMachinePrompt(`${back.split("\n\nThat")[0]}\n\nund jetzt bau das`)).toBe(false);
  });

  test("a coordinator note is no machine turn in either list (batch skips it by origin, issue tracking reads it)", () => {
    const note = '<project_claude_message from="coordinator">\n<relay from="coordinator" reason="spawn"><note>fix #12</note></relay>\n</project_claude_message>';
    expect(B.isMachinePrompt(note)).toBe(false);
    expect(silent.isMachineTurn(note)).toBe(false);
  });

  test.each([
    ["task notification", "<task-notification>\n<status>completed</status>\n<summary>ran /do-batch go</summary>\n</task-notification>"],
    ["system notification", "[SYSTEM NOTIFICATION] agent finished"],
    ["channel message", '<channel source="slack">hi</channel>'],
    ["scheduled task", "<scheduled-task name=\"x\">run the check</scheduled-task>"],
  ])("%s → machine prompt, passthrough with the mode on, no activation", (_l, text) => {
    expect(B.isMachinePrompt(text)).toBe(true);
    expect(B.classify({ text, hookInput: {}, marker: ">>", modeActive: true })).toBe("passthrough");
    expect(B.detectActivation(text).activating).toBe(false);
    expect(silent.isMachineTurn(text) || silent.isScheduledTask(text)).toBe(true);
  });
});

describe("AUD-C056 — a one-word HTML comment line does not split a note", () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-sep-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test("<!-- todo --> on its own line stays inside its note", () => {
    const B = _req("./batch-state.js");
    B.appendNote(dir, "erste Zeile\n<!-- todo -->\nzweite Zeile");
    B.appendNote(dir, "nächste Notiz");
    const notes = B.readNotes(dir);
    expect(notes).toHaveLength(2);
    expect(notes[0].text).toBe("erste Zeile\n<!-- todo -->\nzweite Zeile");
  });
});

describe("AUD-C031 — pruning never takes an image an archive still names", () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "bs-prune-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  test("old referenced copy stays, old orphan goes", () => {
    const B = _req("./batch-state.js");
    const assets = B.assetsDir(dir);
    fs.mkdirSync(assets, { recursive: true });
    const kept = path.join(assets, "2026-01-01T00-00-00-000Z-1.png");
    const orphan = path.join(assets, "2026-01-02T00-00-00-000Z-1.png");
    for (const f of [kept, orphan]) {
      fs.writeFileSync(f, "png");
      const old = new Date(Date.now() - 90 * 86_400_000);
      fs.utimesSync(f, old, old);
    }
    fs.writeFileSync(path.join(B.claudeDir(dir), "batch-2026-01-01T00-00-00-000Z.md"),
      `# do-batch notes\n\n<!-- 2026-01-01T00:00:00.000Z -->\nsiehe Bild\n[Anhang-Datei] ${kept}\n`);
    const removed = B.pruneAssets(dir);
    expect(removed).toEqual([orphan]);
    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
  });
});

describe("image tracking helpers (2026-10-03 session analysis)", () => {
  test("isCertainImageGap — up to 10 s before the note, 3 s after", async () => {
    const { isCertainImageGap } = await import("./batch-state.js");
    const T = 1_000_000;
    expect(isCertainImageGap(T - 3700, T)).toBe(true);
    expect(isCertainImageGap(T - 10_000, T)).toBe(true);
    expect(isCertainImageGap(T - 10_001, T)).toBe(false);
    expect(isCertainImageGap(T + 3000, T)).toBe(true);
    expect(isCertainImageGap(T + 3001, T)).toBe(false);
  });

  test("addNoteLines extends exactly the stamped note and keeps the rest", async () => {
    const { appendNote, readNotes, addNoteLines } = await import("./batch-state.js");
    appendNote(cwd, "erste", Date.parse("2026-10-03T08:00:00.000Z"));
    appendNote(cwd, "zweite", Date.parse("2026-10-03T08:01:00.000Z"));
    appendNote(cwd, "dritte", Date.parse("2026-10-03T08:02:00.000Z"));
    expect(addNoteLines(cwd, "2026-10-03T08:01:00.000Z", ["[Anhang-Datei] /x/a.png"])).toBe(true);
    expect(addNoteLines(cwd, "2026-10-03T08:02:00.000Z", ["[Anhang-Datei] /x/b.png"])).toBe(true);
    expect(addNoteLines(cwd, "2026-10-03T09:00:00.000Z", ["nope"])).toBe(false);
    expect(readNotes(cwd).map(n => n.text)).toEqual([
      "erste",
      "zweite\n[Anhang-Datei] /x/a.png",
      "dritte\n[Anhang-Datei] /x/b.png",
    ]);
  });

  test("rescueTranscriptImages is idempotent per image content", async () => {
    const { rescueTranscriptImages } = await import("./batch-state.js");
    const t = path.join(cwd, "t.jsonl");
    const img = { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from("px").toString("base64") } };
    fs.writeFileSync(t, JSON.stringify({ type: "user", timestamp: "2026-10-03T08:00:00.000Z", message: { content: [img, { type: "text", text: "so" }] } }));
    const a = rescueTranscriptImages(cwd, t);
    const b = rescueTranscriptImages(cwd, t);
    expect(a).toHaveLength(1);
    expect(a[0].text).toBe("so");
    expect(b[0].files).toEqual(a[0].files);
    expect(fs.readFileSync(a[0].files[0], "utf8")).toBe("px");
    expect(rescueTranscriptImages(cwd, path.join(cwd, "missing.jsonl"))).toEqual([]);
  });

  test("matchRescuedToNotes only fills notes that lack a live image file", async () => {
    const { matchRescuedToNotes } = await import("./batch-state.js");
    const live = path.join(cwd, "live.png");
    fs.writeFileSync(live, "x");
    const notes = [
      { at: "a", text: "Titel zu lang in Phase zwei\n[Anhang] Karte abgeschnitten" },
      { at: "b", text: `Titel zu lang in Phase zwei\n[Anhang-Datei] ${live}` },
      { at: "c", text: "Nur Text ohne Bild hier" },
    ];
    const rescued = [{ at: "x", text: "Titel zu lang in Phase zwei", files: ["/r/1.webp"] }];
    const m = matchRescuedToNotes(notes, rescued);
    expect([...m.keys()]).toEqual([0]);
    expect(m.get(0)).toEqual(["/r/1.webp"]);
  });
});

describe("session scope (#841)", () => {
  test("activate records the collecting session; claimMode stamps a legacy file", () => {
    activate(cwd, { sessionId: "s-a" });
    expect(readMode(cwd).sessionId).toBe("s-a");
    deactivate(cwd);
    activate(cwd);
    expect(readMode(cwd).sessionId).toBeUndefined();
    expect(claimMode(cwd, "s-b")).toBe(true);
    expect(readMode(cwd).sessionId).toBe("s-b");
    expect(claimMode(cwd, "s-b")).toBe(false);
  });

  test("only a mode naming a DIFFERENT session is foreign", () => {
    activate(cwd, { sessionId: "s-a" });
    expect(isForeignSession(cwd, "s-a")).toBe(false);
    expect(isForeignSession(cwd, "s-b")).toBe(true);
    expect(isForeignSession(cwd, undefined)).toBe(false);
  });

  test("legacy mode file without a session id is never foreign", () => {
    activate(cwd);
    expect(isForeignSession(cwd, "s-b")).toBe(false);
  });

  test("foreign session: marker is not an execute; same session still is", () => {
    const base = { text: "los ", marker: "los", modeActive: false };
    expect(classify({ ...base, foreign: true })).toBe("foreign");
    expect(classify({ ...base, foreign: false })).toBe("execute");
  });

  test("explicit /do-batch go adopts even foreign notes", () => {
    expect(classify({ text: "/do-batch go", marker: "los", modeActive: false, foreign: true })).toBe("execute");
  });
});

describe("two sessions collect in one folder (#1492)", () => {
  const alive = (id) => id === "s-a" || id === "s-b";
  const texts = (list) => list.map((n) => n.text);
  beforeEach(() => {
    activate(cwd, { sessionId: "s-a" });
    appendNote(cwd, "A eins", "2026-08-16T10:00:00Z", { sessionId: "s-a" });
    claimMode(cwd, "s-b", { alive });
    appendNote(cwd, "B eins", "2026-08-16T10:01:00Z", { sessionId: "s-b" });
    claimMode(cwd, "s-a", { alive });
    appendNote(cwd, "A zwei", "2026-08-16T10:02:00Z", { sessionId: "s-a" });
  });

  test("a note carries its session; each one sees its own", () => {
    expect(texts(splitNotes(cwd, "s-a", { alive }).mine)).toEqual(["A eins", "A zwei"]);
    expect(texts(splitNotes(cwd, "s-a", { alive }).others)).toEqual(["B eins"]);
    expect(countOwnNotes(cwd, "s-b", { alive })).toBe(1);
    expect(readMode(cwd).sessions).toEqual(["s-b", "s-a"]);
  });

  test("notes of an ended session and unmarked ones go to whoever fires", () => {
    appendNote(cwd, "ohne Kennung");
    const onlyA = (id) => id === "s-a";
    expect(texts(splitNotes(cwd, "s-a", { alive: onlyA }).mine)).toEqual(["A eins", "B eins", "A zwei", "ohne Kennung"]);
  });

  test("archive and deactivate leave the other live session's notes and mode", () => {
    const dest = archiveNotes(cwd, "2026-08-16T11:00:00Z", undefined, { sessionId: "s-a", alive });
    const archived = fs.readFileSync(dest, "utf8");
    expect(archived).toContain("A eins");
    expect(archived).not.toContain("B eins");
    expect(texts(readNotes(cwd))).toEqual(["B eins"]);
    expect(deactivate(cwd, { sessionId: "s-a", alive })).toBe(true);
    expect(isCollecting(cwd, "s-a")).toBe(false);
    expect(isCollecting(cwd, "s-a", "/do-batch on")).toBe(true);
    expect(isCollecting(cwd, "s-b")).toBe(true);
    expect(willBeCollected({ cwd, session_id: "s-a", prompt: "ja, so machen" })).toBe(false);
    expect(willBeCollected({ cwd, session_id: "s-b", prompt: "noch eine Idee" })).toBe(true);
    expect(archiveNotes(cwd, undefined, undefined, { sessionId: "s-a", alive })).toBeNull();
    expect(deactivate(cwd, { sessionId: "s-b", alive })).toBe(false);
    expect(readMode(cwd)).toBeNull();
  });

  test("a note the other session files while this one archives is kept in the queue", () => {
    let filed = false;
    // The liveness look happens between reading the notes and moving the file.
    const slow = (id) => { if (!filed) { filed = true; appendNote(cwd, "B zwei", undefined, { sessionId: "s-b" }); } return alive(id); };
    const dest = archiveNotes(cwd, "2026-08-16T11:00:00Z", undefined, { sessionId: "s-a", alive: slow });
    expect(texts(readNotes(cwd))).toEqual(["B eins", "B zwei"]);
    expect(fs.readFileSync(dest, "utf8")).not.toContain("B zwei");
  });

  test("a line the person wrote above the first note survives archive and adopt", () => {
    const file = path.join(cwd, ".claude", "batch.md");
    const add = () => fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("reads this file.\n", "reads this file.\nBitte zuerst das Login.\n"));
    add();
    adoptNotes(cwd, "s-a");
    expect(fs.readFileSync(file, "utf8")).toContain("Bitte zuerst das Login.");
    appendNote(cwd, "B drei", undefined, { sessionId: "s-b" });
    const dest = archiveNotes(cwd, "2026-08-16T11:00:00Z", undefined, { sessionId: "s-a", alive });
    expect(fs.readFileSync(dest, "utf8")).toContain("Bitte zuerst das Login.");
    expect(texts(readNotes(cwd))).toEqual(["B drei"]);
  });

  test("adopting marks the notes as this session's; a note can still be extended", () => {
    adoptNotes(cwd, "s-c");
    expect(readNotes(cwd).map((n) => n.session)).toEqual(["s-c", "s-c", "s-c"]);
    expect(extendNote(cwd, "2026-08-16T10:01:00.000Z", ["[Anhang-Datei] x.png"])).toBe(true);
    expect(readNotes(cwd)[1].text).toBe("B eins\n[Anhang-Datei] x.png");
    expect(readNotes(cwd)).toHaveLength(3);
  });

  test("a session with own notes is never foreign, even after the other one armed the mode again", () => {
    activate(cwd, { sessionId: "s-b" });
    expect(isForeignSession(cwd, "s-a")).toBe(false);
    expect(isForeignSession(cwd, "s-c")).toBe(true);
  });
});

describe("cloud: the copy of the notes outlives a replaced container", () => {
  let base, shared;
  const container = (name) => {
    const dir = path.join(base, name, "repo");
    fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
    return dir;
  };
  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "batch-shared-"));
    shared = path.join(base, "shared");
    fs.mkdirSync(shared);
  });
  afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
  const texts = (dir) => readNotes(dir).map((n) => n.text);

  test("a new container gets its notes back instead of overwriting the copy", () => {
    const first = container("c1");
    appendNote(first, "eins");
    shareNotes(first, shared, "thread-a");
    const second = container("c2");
    expect(restoreNotes(second, "thread-a", shared)).toBe(true);
    appendNote(second, "zwei");
    shareNotes(second, shared, "thread-a");
    expect(texts(second)).toEqual(["eins", "zwei"]);
    expect(restoreNotes(second, "thread-a", shared)).toBe(false); // never over a local file
  });

  test("two threads on one repo keep their own copy", () => {
    const a = container("a");
    const b = container("b");
    appendNote(a, "von A");
    appendNote(b, "von B");
    const copyA = shareNotes(a, shared, "thread-a");
    const copyB = shareNotes(b, shared, "thread-b");
    expect(copyA).not.toBe(copyB);
    expect(restoreNotes(container("a2"), "thread-a", shared)).toBe(true);
    expect(texts(path.join(base, "a2", "repo"))).toEqual(["von A"]);
  });

  test("archiving removes this collection's copy only, so nothing is restored twice", () => {
    const a = container("a");
    const b = container("b");
    appendNote(a, "von A", Date.parse("2026-01-01T10:00:00Z"));
    appendNote(b, "von B", Date.parse("2026-01-01T11:00:00Z"));
    const copyA = shareNotes(a, shared, "thread-a");
    const copyB = shareNotes(b, shared, "thread-b");
    process.env.CLAUDE_CODE_REMOTE = "true";
    try { archiveNotes(a, undefined, shared); } finally { delete process.env.CLAUDE_CODE_REMOTE; }
    expect(fs.existsSync(copyA)).toBe(false);
    expect(fs.existsSync(copyB)).toBe(true);
  });
});
