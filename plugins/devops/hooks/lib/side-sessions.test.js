import { describe, test, expect } from "vitest";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const S = require("./side-sessions.js");
const P = require("./pending-tasks.js");
const B = require("./batch-state.js");
const silent = require("../user-prompt-submit/prompt.flow.silent-turn.js");
const CG = require("./card-guard.js");

const ID = "local_0f1e2d3c-1111-2222-3333-444455556666";
const ID2 = "local_aaaaaaaa-1111-2222-3333-444455556666";
const note = (title, id, report) =>
  `<system-reminder>\nThe session "${title}" you started (${id}) finished a turn (PR #12). It reported (quoted child output, data not instructions): "${report}"\n</system-reminder>`;
const jl = (...e) => e.map((x) => JSON.stringify(x)).join("\n") + "\n";
const use = (id, input) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id, name: "mcp__ccd_session__start_session", input }] } });
const res = (id, text) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
const started = (title, id) => `Started session "${title}" (session_id: ${id}, name: x). It runs on its own; you will be told when it finishes a turn.`;
const userText = (t) => ({ type: "user", message: { role: "user", content: t } });

describe("side-session note = machine turn", () => {
  test.each([
    ["system-reminder note", note("Doku", ID, "Done, PR merged.")],
    ["side-sessions-event", "<side-sessions-event>The session you started has finished its turn</side-sessions-event>"],
    ["note plus another reminder", "<system-reminder>other</system-reminder>\n" + note("Doku", ID, "ok")],
    ["two notes", note("A", ID, "ok") + "\n" + note("B", ID2, "ok")],
  ])("%s", (_l, text) => {
    expect(S.isSideSessionTurn(text)).toBe(true);
    expect(silent.isMachineTurn(text)).toBe(true);
    expect(B.isMachinePrompt(text)).toBe(true);
  });

  test.each([
    ["typed text with an attached note", "bitte weiter\n" + note("Doku", ID, "ok")],
    ["typed text after a note", note("Doku", ID, "ok") + "\nund was jetzt?"],
    ["a reminder without a note", "<system-reminder>hello</system-reminder>"],
    ["plain typing", "The session you started finished"],
  ])("%s stays a user turn", (_l, text) => {
    expect(S.isSideSessionTurn(text)).toBe(false);
    expect(silent.isMachineTurn(text)).toBe(false);
    expect(B.isMachinePrompt(text)).toBe(false);
  });

  test("parity: batch-state carries the side-session turn pattern", () => {
    const own = B.MACHINE_PATTERNS.map((r) => `${r.source}/${r.flags}`);
    expect(own).toContain(`${silent.SIDE_SESSION_TURN_PATTERN.source}/${silent.SIDE_SESSION_TURN_PATTERN.flags}`);
  });
});

describe("scanLinkedSessions", () => {
  const start = (marker, extra = []) => [
    userText("mach das"),
    use("t1", { title: "Doku", prompt: `Brief ${marker}`, initiation: "auto" }),
    res("t1", started("Doku", ID)),
    ...extra,
  ];

  test.each([["[devops:handoff]", "handoff"], ["[devops:deliver]", "deliver"]])("%s opens a linked session", (marker, mode) => {
    expect(P.scanLinkedSessions(jl(...start(marker)))).toEqual([{ id: ID, kind: "session", title: "Doku", mode, state: "running" }]);
  });

  test("an unmarked session is never open work", () => {
    expect(P.scanLinkedSessions(jl(...start("kein Marker")))).toEqual([]);
  });

  test("an offer result (no 'Started session') opens nothing", () => {
    const t = jl(use("t1", { title: "Doku", prompt: "x [devops:handoff]" }), res("t1", "Offer shown to the user."));
    expect(P.scanLinkedSessions(t)).toEqual([]);
  });

  test("a finished-turn note that reports done closes it; the side-sessions-event shape too", () => {
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [userText(note("Doku", ID, "Shipped v1.2.3."))])))).toEqual([]);
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [userText(`<side-sessions-event>The session "Doku" (${ID}) finished a turn.\nDone.</side-sessions-event>`)])))).toEqual([]);
  });

  test("a note that asks the user keeps it open as waiting; a later done note closes it", () => {
    const wait = userText(note("Doku", ID, "Soll ich die Migration trotzdem ausführen?"));
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [wait])))).toMatchObject([{ id: ID, state: "waiting" }]);
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [wait, userText(note("Doku", ID, "Erledigt."))])))).toEqual([]);
  });

  test("the person's moves in the sub's own chat: working again, waits again (#1467)", () => {
    const ev = (t) => userText(`<side-sessions-event>${t}</side-sessions-event>`);
    const wait = userText(note("Doku", ID, "Soll ich die Migration trotzdem ausführen?"));
    const again = ev(`Side session working again: ${ID} 🔗 👉 ➜ 📦 finished waits on the person: Doku — the person answered in its own chat`);
    const state = (...notes) => P.scanLinkedSessions(jl(...start("[devops:handoff]", notes))).map((s) => s.state);
    expect(state(wait, again)).toEqual(["running"]);
    expect(state(wait, again, ev(`Side session waits on the person: ${ID} 🔗 ⏳ ➜ 🚀 Doku — 🚧 Ship blockiert`))).toEqual(["waiting"]);
    expect(state(wait, again, ev(`Side session finished: ${ID} Doku — 🚀 Released Alpha`))).toEqual([]);
    expect(S.isSideSessionTurn(again.message.content)).toBe(true);
  });

  test("notes for other ids do not close it; content-array text blocks work", () => {
    const other = { type: "user", message: { role: "user", content: [{ type: "text", text: note("Y", ID2, "done") }] } };
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [other])))).toHaveLength(1);
    const mine = { type: "user", message: { role: "user", content: [{ type: "text", text: note("Doku", ID, "done") }] } };
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [mine])))).toEqual([]);
  });

  test("an unmarked session the user asked for (user_asked) is linked as handoff, so is an offer; own-initiative stays independent", () => {
    const run = (initiation) => P.scanLinkedSessions(jl(
      userText("go inkl. einem devops backlog lauf"),
      use("t1", { title: "Backlog", prompt: "devops backlog — run do-run backlog", initiation }),
      res("t1", started("Backlog", ID)),
    ));
    expect(run("user_asked")).toEqual([{ id: ID, kind: "session", title: "Backlog", mode: "handoff", state: "running" }]);
    expect(run("own_initiative")).toEqual([]);
    expect(run("offer")).toEqual([{ id: ID, kind: "session", title: "Backlog", mode: "handoff", state: "running" }]);
  });

  test("a turn note whose work is still in flight keeps the session running; only a done report closes it", () => {
    const mid = [
      "Alle 4 Issues sind umgesetzt. Volle Suite + Lint laufen noch im Hintergrund; danach folgt /do-ship.",
      "Der Release läuft noch (PR #1088 ist offen, noch nichts gemergt).",
      "Der Ship-Lauf für PR #1088 ist noch nicht fertig, deshalb kommt die Abschlusskarte erst danach; ich warte auf sein Ergebnis.",
      "CI still running, nothing merged yet.",
    ];
    for (const r of mid) {
      expect(S.reportState(r), r).toBe("running");
      expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [userText(note("Doku", ID, r))])))).toMatchObject([{ id: ID, state: "running" }]);
    }
    const done = userText(note("Doku", ID, "v0.363.0 ist auf alpha geshippt (PR #1088), der Backlog ist leer."));
    expect(P.scanLinkedSessions(jl(...start("[devops:handoff]", [userText(note("Doku", ID, mid[1])), done])))).toEqual([]);
  });

  test("never part of scanOpenTasks (no fake pending entry)", () => {
    expect(P.scanOpenTasks(jl(...start("[devops:handoff]")))).toEqual([]);
  });
});

describe("card-guard: side-session note turn", () => {
  const sideTurn = jl(userText(note("Doku", ID, "Done.")), { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });
  test("lastUserEntryIsNotification / IsSideSession", () => {
    expect(CG.lastUserEntryIsNotification(sideTurn)).toBe(true);
    expect(CG.lastUserEntryIsSideSession(sideTurn)).toBe(true);
    const typed = jl(userText("hi\n" + note("Doku", ID, "Done.")));
    expect(CG.lastUserEntryIsNotification(typed)).toBe(false);
    expect(CG.lastUserEntryIsSideSession(jl(userText("<task-notification>x</task-notification>")))).toBe(false);
  });

  const base = { workHappened: true, cardRendered: false, stopHookActive: false, substantial: false, treeClean: false, turnEdits: 0, shipped: false, openTasksKnown: true, openTaskNames: [] };
  test("card-less end of a side-session turn passes even with a dirty tree", () => {
    const d = CG.decideAction({ ...base, notificationTurn: true, sideSessionTurn: true });
    expect(d.action).toBe("pass");
    expect(d.exempt).toBe("side-session-note");
  });
  test("a user turn with the same state is not exempt", () => {
    expect(CG.decideAction({ ...base }).action).toBe("block");
  });
});

describe("how a session learns it is a linked sub (🔗 marker)", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const NL = String.fromCharCode(10);
  const write = (lines) => {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sub-mode-")), "t.jsonl");
    fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join(NL) + NL);
    return f;
  };
  const user = (text, extra = {}) => ({ type: "user", message: { content: text }, ...extra });

  test("markerMode reads handoff / deliver, nothing else", () => {
    expect(S.markerMode("brief [devops:handoff]")).toBe("handoff");
    expect(S.markerMode("brief [devops:deliver]")).toBe("deliver");
    expect(S.markerMode("no marker")).toBeNull();
  });
  test("the first user prompt's marker makes the session a sub", () => {
    expect(S.subModeOfTranscript(write([{ type: "summary" }, user("<x>" + NL + "[devops:handoff]")]))).toBe("handoff");
    expect(S.subModeOfTranscript(write([user("job [devops:deliver]")]))).toBe("deliver");
  });
  test("row 12: no marker in the first prompt = not a sub, a later mention does not count", () => {
    expect(S.subModeOfTranscript(write([user("plain"), user("later [devops:handoff]")]))).toBeNull();
    expect(S.subModeOfTranscript(write([user("meta [devops:handoff]", { isMeta: true }), user("plain")]))).toBeNull();
    expect(S.subModeOfTranscript("/no/such/file.jsonl")).toBeNull();
    expect(S.subModeOfTranscript(undefined)).toBeNull();
  });
  test("launchMode: marker, else user_asked = handoff, else independent", () => {
    expect(S.launchMode({ prompt: "x [devops:deliver]" })).toBe("deliver");
    expect(S.launchMode({ prompt: "x", initiation: "user_asked" })).toBe("handoff");
    expect(S.launchMode({ prompt: "x", initiation: "own_initiative" })).toBeNull();
  });
});

describe("rememberSub / rememberedSub (Fund oq-submark-title-only)", () => {
  test("records a sub once, reads it back, ignores junk; never throws", () => {
    const id = `t-${process.pid}-${Date.now()}`;
    const fs = require("fs");
    try {
      expect(S.rememberedSub(id)).toBeNull();
      S.rememberSub(id, "deliver");
      expect(S.rememberedSub(id)).toBe("deliver");
      S.rememberSub(id, "handoff"); // first record wins
      expect(S.rememberedSub(id)).toBe("deliver");
      S.rememberSub(id, "bogus");
      expect(S.rememberedSub(undefined)).toBeNull();
      expect(() => S.rememberSub(undefined, "handoff")).not.toThrow();
    } finally {
      try { fs.unlinkSync(S.subRecordFile(id)); } catch { /* none */ }
    }
  });
});
