import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import * as R from "./run-contract.js";
import * as store from "./run-contract-store.js";
import { followUpModeHint } from "./run-contract-answers.js";

const require = createRequire(import.meta.url);

const LIB = fileURLToPath(new URL("./run-contract.js", import.meta.url));
const T0 = Date.parse("2026-09-24T10:00:00Z");
const H = 3600_000;

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-contract-"));
  const r = spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git init failed: ${r.stderr}`);
  return dir;
}

let cwd;
let savedEnv;
beforeEach(() => { cwd = repo(); savedEnv = process.env.DOTCLAUDE_RUN_CONTRACT; delete process.env.DOTCLAUDE_RUN_CONTRACT; });
afterEach(() => {
  if (savedEnv === undefined) delete process.env.DOTCLAUDE_RUN_CONTRACT; else process.env.DOTCLAUDE_RUN_CONTRACT = savedEnv;
  try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
});

// ── fixtures ───────────────────────────────────────────────────────────────

const Q = {
  was: { header: "Was?", question: "Was soll dieser Run tun?", options: [{ label: "Prompt umsetzen (Recommended)" }, { label: "Audit" }, { label: "Backlog" }] },
  ablauf: { header: "Ablauf?", question: "Bleibst du erreichbar, und wer shippt am Ende?", options: [
    { label: "Interaktiv · Ship manuell (Recommended)" }, { label: "Interaktiv · Ship automatisch" },
    { label: "Autonom · Ship manuell" }, { label: "Autonom · Ship automatisch" }] },
  umfang: { header: "Umfang?", question: "Wie weit darf die Änderung greifen?", options: [{ label: "Flexibel (Recommended)" }, { label: "Strikt" }] },
  passes: { header: "Durchgänge?", question: "Welche Durchgänge kommen dazu? (Leer lassen = Harden + Polish)", options: [
    { label: "Harden danach (Recommended)" }, { label: "Polish danach (Recommended)" }, { label: "Rethink vorher" }, { label: "Budget verbrennen" }] },
};
const CURRENT = [Q.was, Q.ablauf, Q.umfang, Q.passes];

/** The audited backlog run, verbatim from the transcript. */
const AUDIT_QUESTIONS = [
  { header: "Ablauf?", question: "Bist du dabei, und wer shippt am Ende?", options: [
    { label: "Dabei · Ship manuell (Recommended)" }, { label: "Dabei · Ship automatisch" }, { label: "Weg · Ship manuell" }, { label: "Weg · Ship automatisch" }] },
  { header: "Umfang?", question: "Wie weit darf die Änderung greifen?", options: [{ label: "Mit Umfeld (Recommended)" }, { label: "Nur das" }] },
  { header: "Durchgänge?", question: "Welche Durchgänge kommen dazu? (Leer lassen = empfohlene)", options: [
    { label: "Harden danach (Recommended)" }, { label: "Polish danach (Recommended)" }, { label: "Rethink vorher" }] },
];
const AUDIT_ANSWERS = {
  "Bist du dabei, und wer shippt am Ende?": "Weg · Ship automatisch",
  "Wie weit darf die Änderung greifen?": "Mit Umfeld (Recommended)",
  "Welche Durchgänge kommen dazu? (Leer lassen = empfohlene)": ["Harden danach (Recommended)", "Polish danach (Recommended)"],
};

function ans(was, ablauf, umfang, passes) {
  const a = {};
  if (was !== undefined) a[Q.was.question] = was;
  if (ablauf !== undefined) a[Q.ablauf.question] = ablauf;
  if (umfang !== undefined) a[Q.umfang.question] = umfang;
  if (passes !== undefined) a[Q.passes.question] = passes;
  return a;
}

const sk = (name, args = "") => ({ k: "skill", name, args });
const edit = { k: "edit" };
const commit = { k: "commit" };
const rel = (closes = []) => ({ k: "release", ok: true, merged: true, closes });
const qaAgent = { k: "agent", type: "devops:qax" };
// AUD-020: only an agent event whose description says "triage" (or names a
// queued item) satisfies triage — `exploreAgent` below is the regression
// case, an unrelated agent call that must NOT satisfy it.
const triaged = { k: "agent", type: "Explore", description: "Triage backlog Step 2" };
const exploreAgent = { k: "agent", type: "Explore", description: "look for existing patterns" };
const C = (over = {}) => ({ v: 1, id: "rc-x", mode: "prompt", flow: "interactive", ship: "manual", strict: false,
  passes: ["harden", "polish"], presence: true, items: [], alsoAudit: false, ...over });
const obs = (list) => list.map(o => (o.item ? `${o.ob}#${o.item}` : o.ob));

// ── parsing ────────────────────────────────────────────────────────────────

describe("passes without a Q4 answer (Harden always, Polish on UI changes)", () => {
  const Q4NEW = { header: "Durchgänge?", question: "Was kommt dazu?", options: [
    { label: "Rethink vorher (Recommended)" }, { label: "Budget verbrennen" }] };

  test("Q4 dropped: the router still arms Harden + Polish", () => {
    const qs = [Q.was, Q.ablauf, Q.umfang];
    const r = R.parseRouterAnswers(qs, ans("Prompt umsetzen (Recommended)", "Interaktiv · Ship manuell (Recommended)", "Flexibel (Recommended)"));
    expect(r.passes).toEqual(["harden", "polish"]);
    expect(R.isPartialRouterCall(qs)).toBe(false);
  });

  test("new Q4 (Rethink / Budget only): picking Rethink keeps both passes", () => {
    const qs = [Q.was, Q.ablauf, Q.umfang, Q4NEW];
    const r = R.parseRouterAnswers(qs, { ...ans("Prompt umsetzen", "Interaktiv · Ship manuell", "Flexibel"), [Q4NEW.question]: ["Rethink vorher (Recommended)"] });
    expect(r).toMatchObject({ passes: ["harden", "polish"], rethink: true, burn: false });
  });

  test("new Q4 left empty: both passes, the recommended Rethink", () => {
    const qs = [Q.was, Q.ablauf, Q.umfang, Q4NEW];
    const r = R.parseRouterAnswers(qs, ans("Prompt umsetzen", "Interaktiv · Ship manuell", "Flexibel"));
    expect(r).toMatchObject({ passes: ["harden", "polish"], rethink: true });
  });

  test("audit fixes: Ablauf? alone is a partial router call; 'keine' on the new Q4 keeps passes; Q4 answer decides rethink", () => {
    const pc = { header: "PC danach", question: "PC danach?", options: [{ label: "An lassen" }] };
    expect(R.isRouterCall([Q.ablauf, pc])).toBe(true);
    expect(R.isPartialRouterCall([Q.ablauf, pc])).toBe(true);
    expect(R.isPartialRouterCall([Q.ablauf])).toBe(true);
    const qs = [Q.was, Q.ablauf, Q.umfang, Q4NEW];
    const base = ans("Prompt umsetzen", "Interaktiv · Ship manuell", "Flexibel");
    expect(R.parseRouterAnswers(qs, { ...base, [Q4NEW.question]: ["keine"] }))
      .toMatchObject({ passes: ["harden", "polish"], rethink: false });
    const q4n = { ...Q4NEW, options: [{ label: "Rethink vorher" }, { label: "Nichts davon" }] };
    expect(R.parseRouterAnswers([Q.was, Q.ablauf, Q.umfang, q4n], { ...base, [q4n.question]: ["Nichts davon"] }, { doRunArgs: "rethink" }).rethink).toBe(false);
  });

  test("ship-review: a headerless 'wer shippt?' is no router call; an empty / unresolved Q4 keeps rethink from args", () => {
    expect(R.isRouterCall([{ question: "Und wer shippt?", options: [{ label: "Ich" }, { label: "Du" }] }])).toBe(false);
    expect(R.isRouterCall([{ question: "Bist du dabei, und wer shippt am Ende?", options: [{ label: "Weg · Ship automatisch" }] }])).toBe(true);
    const base = ans("Prompt umsetzen", "Interaktiv · Ship manuell", "Flexibel");
    const q4e = { ...Q4NEW, question: "Was kommt dazu? (Leer lassen = nichts)" };
    const qs = [Q.was, Q.ablauf, Q.umfang, q4e];
    expect(R.parseRouterAnswers(qs, { ...base, [q4e.question]: ["Other"] }, { doRunArgs: "rethink" }).rethink).toBe(true);
    expect(R.parseRouterAnswers(qs, { ...base, [q4e.question]: ["blubb"] }, { doRunArgs: "rethink" }).rethink).toBe(true);
    expect(R.parseRouterAnswers(qs, { ...base, [q4e.question]: ["Budget verbrennen"] }, { doRunArgs: "rethink" }).rethink).toBe(false);
  });

  test("single-select Q4: 'Normal umsetzen' is an answer, never `Durchgänge ?`", () => {
    const q4 = { header: "Durchgänge?", question: "Was kommt dazu?", options: [{ label: "Normal umsetzen (Recommended)" }, { label: "Rethink vorher" }] };
    const r = R.parseRouterAnswers([Q.was, Q.ablauf, Q.umfang, q4], { ...ans("Prompt umsetzen", "Interaktiv · Ship manuell", "Flexibel"), [q4.question]: "Normal umsetzen (Recommended)" }, { doRunArgs: "rethink" });
    expect(r).toMatchObject({ passes: ["harden", "polish"], rethink: false, unresolved: false });
  });

  // #635: "Nichts davon" is always Q4's last option; an empty Other on the
  // "Leer lassen = …" question is the empty answer.
  test("#635: 'Nichts davon' → no extras, passes stay; empty Other on a 'Leer lassen' Q4 → the empty answer", () => {
    const q4 = { header: "Durchgänge?", question: "Was kommt dazu? (Leer lassen = Rethink vorher)", options: [
      { label: "Rethink vorher (Recommended)" }, { label: "Budget verbrennen" }, { label: "Nichts davon" }] };
    const qs = [Q.was, Q.ablauf, Q.umfang, q4];
    const base = ans("Prompt umsetzen", "Autonom · Ship automatisch", "Flexibel");
    expect(R.parseRouterAnswers(qs, { ...base, [q4.question]: ["Nichts davon"] }))
      .toMatchObject({ passes: ["harden", "polish"], rethink: false, burn: false, unresolved: false });
    for (const other of ["Something else", ["Sonstiges"]]) {
      expect(R.parseRouterAnswers(qs, { ...base, [q4.question]: other }))
        .toMatchObject({ passes: ["harden", "polish"], rethink: true, burn: false, unresolved: false });
    }
    // Without a named empty answer an empty Other stays unresolved.
    const plain = { ...q4, question: "Was kommt dazu?" };
    expect(R.parseRouterAnswers([Q.was, Q.ablauf, Q.umfang, plain], { ...base, [plain.question]: "Something else" }).unresolved).toBe(true);
  });

  test("Flow + Scope alone stays a partial call (H-B13)", () => {
    expect(R.isPartialRouterCall([Q.ablauf, Q.umfang])).toBe(true);
  });

  test("polish is owed only when the measure counts UI files", () => {
    const evs = [sk("auto-agents"), edit, sk("auto-harden", "--invoked-by=do-run")];
    expect(obs(R.openObligations(C(), evs, "card", { codeFilesChanged: 1, uiFilesChanged: 0 }))).toEqual([]);
    expect(obs(R.openObligations(C(), evs, "card", { codeFilesChanged: 1, uiFilesChanged: 2 }))).toEqual(["polish"]);
    // Unknown (git failed / old measure without uiFiles) → still owed.
    expect(obs(R.openObligations(C(), evs, "card", { codeFilesChanged: 1, uiFilesChanged: null }))).toEqual(["polish"]);
    expect(obs(R.openObligations(C(), [...evs, { k: "measure", codeFiles: 1, uiFiles: 0 }], "card"))).toEqual([]);
  });

  test("a conscious polish skip still shows on the card line", () => {
    const evs = [sk("auto-agents"), edit, sk("auto-harden", "--invoked-by=do-run"), { k: "skip", ob: "polish", reason: "keine UI" }];
    expect(R.summaryForCard(C(), evs, "de", { uiFilesChanged: 0 })).toContain("Polish ⚠ (keine UI)");
  });
});

describe("parseRouterAnswers", () => {
  test("audited backlog run (legacy labels) + doRunArgs backlog", () => {
    const r = R.parseRouterAnswers(AUDIT_QUESTIONS, AUDIT_ANSWERS, { doRunArgs: "backlog" });
    expect(r).toMatchObject({ mode: "backlog", flow: "autonomous", ship: "auto", strict: false, passes: ["harden", "polish"] });
  });

  test("current labels", () => {
    const r = R.parseRouterAnswers(CURRENT, ans("Audit", "Interaktiv · Ship automatisch", "Strikt", ["Polish danach (Recommended)", "Rethink vorher", "Budget verbrennen"]));
    expect(r).toMatchObject({ mode: "audit", flow: "interactive", ship: "auto", strict: true, passes: ["polish"], rethink: true, burn: true });
  });

  test("legacy Nur das → strict, Dabei → interactive", () => {
    const r = R.parseRouterAnswers(AUDIT_QUESTIONS, { [AUDIT_QUESTIONS[0].question]: "Dabei · Ship manuell (Recommended)", [AUDIT_QUESTIONS[1].question]: "Nur das" });
    expect(r).toMatchObject({ flow: "interactive", ship: "manual", strict: true, mode: "prompt" });
  });

  test("empty Q4 → every (Recommended) option", () => {
    for (const empty of [undefined, "", []]) {
      expect(R.parseRouterAnswers(CURRENT, ans("Backlog", "Autonom · Ship manuell", "Flexibel (Recommended)", empty)).passes).toEqual(["harden", "polish"]);
    }
    const q4 = { ...Q.passes, options: [{ label: "Harden danach (Recommended)" }, { label: "Polish danach" }, { label: "Rethink vorher (Recommended)" }] };
    const r = R.parseRouterAnswers([Q.ablauf, Q.umfang, q4], {});
    expect(r.passes).toEqual(["harden"]);
    expect(r.rethink).toBe(true);
  });

  test("free text keine / none → no passes", () => {
    expect(R.parseRouterAnswers(CURRENT, ans("Audit", "Autonom · Ship manuell", "Flexibel", "keine")).passes).toEqual([]);
    expect(R.parseRouterAnswers(CURRENT, ans("Audit", "Autonom · Ship manuell", "Flexibel", ["none"])).passes).toEqual([]);
  });

  test("comma-joined multi-select string", () => {
    const r = R.parseRouterAnswers(CURRENT, ans("Prompt umsetzen (Recommended)", "Autonom · Ship automatisch", "Flexibel (Recommended)", "Harden danach (Recommended), Rethink vorher"));
    expect(r.passes).toEqual(["harden"]);
    expect(r.rethink).toBe(true);
  });

  test("free-text Q1 '1 und 2' → prompt + alsoAudit", () => {
    const r = R.parseRouterAnswers(CURRENT, ans("1 und 2", "Interaktiv · Ship manuell", "Flexibel", []));
    expect(r).toMatchObject({ mode: "prompt", alsoAudit: true });
    expect(R.parseRouterAnswers(CURRENT, ans("3", "Autonom · Ship manuell", "Flexibel", [])).mode).toBe("backlog");
  });

  test("Q1 missing → mode / flags from doRunArgs", () => {
    const qs = [Q.ablauf, Q.umfang, Q.passes];
    const a = ans(undefined, "Interaktiv · Ship manuell", "Flexibel", []);
    expect(R.parseRouterAnswers(qs, a, { doRunArgs: "audit --scope=x" }).mode).toBe("audit");
    expect(R.parseRouterAnswers(qs, a, { doRunArgs: "--from=do-batch plan" }).mode).toBe("prompt");
    expect(R.parseRouterAnswers(qs, a, { doRunArgs: "burn" })).toMatchObject({ mode: "prompt", burn: true });
    expect(R.parseRouterAnswers(qs, a, { doRunArgs: "rethink" })).toMatchObject({ mode: "prompt", rethink: true });
    expect(R.parseRouterAnswers([Q.umfang, Q.passes], {}, { doRunArgs: "autonomous do x" })).toMatchObject({ mode: "prompt", flow: "autonomous" });
  });

  test("not the router → null", () => {
    expect(R.parseRouterAnswers([Q.umfang], {})).toBeNull();
    expect(R.parseRouterAnswers([{ header: "Fortsetzen", question: "Weiter?" }], {})).toBeNull();
    expect(R.parseRouterAnswers(null, {})).toBeNull();
  });

  test("answers keyed by header also work", () => {
    expect(R.parseRouterAnswers(CURRENT, { "Ablauf?": "Autonom · Ship automatisch" }).ship).toBe("auto");
  });
});

describe("parseFollowUp", () => {
  test("Ergebnis concept clears passes; Milestones; Issues; PC danach", () => {
    const qs = [
      { header: "Ergebnis", question: "Was entsteht?" },
      { header: "Milestones", question: "Welche Milestones?" },
      { header: "Issues", question: "Welche Issues?" },
      { header: "PC danach", question: "Und der PC?" },
    ];
    const p = R.parseFollowUp(qs, {
      "Was entsteht?": "Audit als Concept",
      "Welche Milestones?": ["v1 (3)"],
      "Welche Issues?": "#473 Fix login, #477 Card",
      "Und der PC?": "PC an · mit Resume (Recommended)",
    });
    expect(p).toEqual({ auditResult: "concept", passes: [], milestones: ["v1 (3)"], items: ["473", "477"], pcAfter: "PC an · mit Resume", modeHint: "backlog" });
    expect(R.parseFollowUp([{ header: "Ergebnis", question: "x" }], { x: "Audit umsetzen (Recommended)" })).toEqual({ auditResult: "implement", modeHint: "audit" });
    expect(R.parseFollowUp(CURRENT, {})).toBeNull();
  });

  test("an issue title that names a hex colour picks only the issue", () => {
    const qs = [{ header: "Issues", question: "Welche Issues?" }];
    expect(R.parseFollowUp(qs, { "Welche Issues?": "#12 Card colour #7d84a8 fails AA" })).toEqual({ items: ["12"], modeHint: "backlog" });
  });
});

describe("extractAnswers", () => {
  test("tool_response.answers object wins, tool_input.answers fallback", () => {
    expect(R.extractAnswers({ answers: { a: "1" } }, { questions: CURRENT, answers: { a: "2" } }).answers).toEqual({ a: "1" });
    const r = R.extractAnswers(null, { questions: CURRENT, answers: { a: "2" } });
    expect(r.answers).toEqual({ a: "2" });
    expect(r.questions).toBe(CURRENT);
  });

  test("text form → answers, questions synthesized with guessed headers", () => {
    const text = 'Your questions have been answered: "Bist du dabei, und wer shippt am Ende?"="Weg · Ship automatisch", "Wie weit darf die Änderung greifen?"="Mit Umfeld (Recommended)", "Welche Durchgänge kommen dazu? (Leer lassen = empfohlene)"="Harden danach (Recommended), Polish danach (Recommended)". You can now continue.';
    const { questions, answers } = R.extractAnswers(text, {});
    expect(answers["Wie weit darf die Änderung greifen?"]).toBe("Mit Umfeld (Recommended)");
    expect(questions.map(q => q.header)).toEqual(["Ablauf?", "Umfang?", "Durchgänge?"]);
    const r = R.parseRouterAnswers(questions, answers, { doRunArgs: "backlog" });
    expect(r).toMatchObject({ mode: "backlog", flow: "autonomous", ship: "auto", passes: ["harden", "polish"] });
    expect(R.extractAnswers([{ type: "text", text }], {}).answers["Bist du dabei, und wer shippt am Ende?"]).toBe("Weg · Ship automatisch");
  });

  test("C5: the {content:[…]} MCP envelope and the {result:\"…\"} shape both feed textOf's \"Q\"=\"A\" parsing", () => {
    const text = '"Umfang?"="Strikt"';
    const envelope = { content: [{ type: "text", text }] };
    expect(R.extractAnswers(envelope, {}).answers).toEqual({ "Umfang?": "Strikt" });
    const resultShape = { result: text };
    expect(R.extractAnswers(resultShape, {}).answers).toEqual({ "Umfang?": "Strikt" });
  });
});

describe("parseMachinePrompt", () => {
  test("RUN_BACKLOG_AUTOSTART presence", () => {
    const r = R.parseMachinePrompt("RUN_BACKLOG_AUTOSTART: presence timeout. phase=presence,\n  queue=1,2, milestones=v1, shutdown=no, autoResume=no, burnMode=yes, ship=auto,\n  passes=harden,polish, strict=on, branch=feat/x.");
    expect(r).toMatchObject({ source: "machine", mode: "backlog", flow: "autonomous", presence: false, items: ["1", "2"], burn: true, ship: "auto", passes: ["harden", "polish"], strict: true });
  });

  test("AUTONOMOUS_AUTOSTART with passes=none and mode", () => {
    const r = R.parseMachinePrompt("AUTONOMOUS_AUTOSTART: 3-minute confirmation timeout reached. Resume with: task=x, mode=audit, ship=manual, passes=none, strict=off, branch=b.");
    expect(r).toMatchObject({ mode: "audit", flow: "autonomous", ship: "manual", passes: [], strict: false });
    expect(r.presence).toBeUndefined();
    expect(R.parseMachinePrompt("AUTONOMOUS_AUTOSTART: task=x, mode=implement").mode).toBe("prompt");
  });

  test("anything else → null", () => {
    expect(R.parseMachinePrompt("mach mal ship=auto")).toBeNull();
    expect(R.parseMachinePrompt(undefined)).toBeNull();
  });
});

// ── state ──────────────────────────────────────────────────────────────────

describe("state", () => {
  test("arm writes a header in the work-tree root, also from a subdir cwd", () => {
    const sub = path.join(cwd, "a", "b");
    fs.mkdirSync(sub, { recursive: true });
    const h = R.arm(sub, { mode: "backlog", flow: "autonomous" }, { now: T0 });
    expect(h.id).toMatch(/^rc-[0-9a-z]+-[0-9a-z]+$/);
    expect(h).toMatchObject({ v: 1, armedAt: new Date(T0).toISOString(), closedAt: null, passes: ["harden", "polish"] });
    expect(fs.existsSync(path.join(cwd, ".claude", "run-contract.json"))).toBe(true);
    expect(R.readContract(cwd, { now: T0 }).id).toBe(h.id);
  });

  test("record appends events with t and contract id; edit runs dedupe", () => {
    R.arm(cwd, {}, { now: T0 });
    expect(R.record(cwd, edit, { now: T0 })).toMatchObject({ k: "edit" });
    expect(R.record(cwd, edit, { now: T0 })).toBeNull();
    const ev = R.record(cwd, sk("devops:tune-harden", "x".repeat(900)), { now: T0 + 1 });
    expect(ev.name).toBe("auto-harden");
    expect(ev.args.length).toBe(400);
    const evs = R.events(cwd);
    expect(evs.map(e => e.k)).toEqual(["edit", "skill"]);
    expect(evs[0].t).toBe(new Date(T0).toISOString());
  });

  test("record without a contract is a no-op", () => {
    expect(R.record(cwd, edit)).toBeNull();
    expect(fs.existsSync(store.eventsPath(cwd))).toBe(false);
  });

  test("AUD-009: record retries once after a transient appendFileSync failure", () => {
    R.arm(cwd, {}, { now: T0 });
    const spy = vi.spyOn(fs, "appendFileSync").mockImplementationOnce(() => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); });
    const ev = R.record(cwd, edit, { now: T0 });
    expect(ev).toMatchObject({ k: "edit" });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(R.events(cwd)).toHaveLength(1);
    spy.mockRestore();
  });

  test("AUD-009: record returns null when every attempt fails", () => {
    R.arm(cwd, {}, { now: T0 });
    const spy = vi.spyOn(fs, "appendFileSync").mockImplementation(() => { throw Object.assign(new Error("EBUSY"), { code: "EBUSY" }); });
    expect(R.record(cwd, edit, { now: T0 })).toBeNull();
    spy.mockRestore();
  });

  test("AUD-009: close retries the atomic write like arm/update", () => {
    R.arm(cwd, {}, { now: T0 });
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); });
    const h = R.close(cwd, "done: test", { now: T0 + 1000 });
    expect(h).toMatchObject({ closeReason: "done: test" });
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
  });

  test("a new arm archives the old contract and starts empty", () => {
    const a = R.arm(cwd, {}, { now: T0 });
    R.record(cwd, edit, { now: T0 });
    const b = R.arm(cwd, { mode: "audit" }, { now: T0 + 1000 });
    expect(b.id).not.toBe(a.id);
    expect(R.events(cwd)).toEqual([]);
    const prev = JSON.parse(fs.readFileSync(store.prevPath(cwd), "utf8"));
    expect(prev.id).toBe(a.id);
    expect(prev.events).toHaveLength(1);
  });

  test("update merges and keeps id; close → readContract null, card sees it 15 min", () => {
    const a = R.arm(cwd, {}, { now: T0 });
    const u = R.update(cwd, { id: "hack", items: ["#473", "477"], auditResult: "concept" }, { now: T0 });
    expect(u.id).toBe(a.id);
    expect(u.items).toEqual(["473", "477"]);
    const c = R.close(cwd, "aborted: red tests", { aborted: true, now: T0 + 60_000 });
    expect(c).toMatchObject({ aborted: true, closeReason: "aborted: red tests" });
    expect(R.readContract(cwd, { now: T0 + 60_000 })).toBeNull();
    expect(R.readContractForCard(cwd, { now: T0 + 10 * 60_000 }).id).toBe(a.id);
    expect(R.readContractForCard(cwd, { now: T0 + 20 * 60_000 })).toBeNull();
    expect(R.update(cwd, { strict: true })).toBeNull();
  });

  test("idle expiry: 12 h interactive, 30 h autonomous / backlog, from the last event", () => {
    R.arm(cwd, { flow: "interactive" }, { now: T0 });
    R.record(cwd, sk("auto-agents"), { now: T0 + 5 * H });
    expect(R.readContract(cwd, { now: T0 + 16 * H })).not.toBeNull();
    expect(R.readContract(cwd, { now: T0 + 17 * H })).toBeNull();
    expect(R.readContractForCard(cwd, { now: T0 + 17 * H })).toBeNull();
    // next write archives it
    expect(R.record(cwd, edit, { now: T0 + 17 * H })).toBeNull();
    expect(fs.existsSync(store.contractPath(cwd))).toBe(false);
    expect(fs.existsSync(store.prevPath(cwd))).toBe(true);

    R.arm(cwd, { mode: "backlog", flow: "interactive" }, { now: T0 });
    expect(R.readContract(cwd, { now: T0 + 29 * H })).not.toBeNull();
    expect(R.readContract(cwd, { now: T0 + 31 * H })).toBeNull();
    R.arm(cwd, { flow: "autonomous" }, { now: T0 });
    expect(R.readContract(cwd, { now: T0 + 29 * H })).not.toBeNull();
  });

  test("RT2-R3: block/measure events after the last work still expire at 12 h", () => {
    R.arm(cwd, { flow: "interactive" }, { now: T0 });
    R.record(cwd, sk("auto-agents"), { now: T0 + 5 * H });
    // Only block/measure events from here on — none of these should reset the idle clock.
    R.record(cwd, { k: "measure", codeFiles: 1 }, { now: T0 + 10 * H });
    R.record(cwd, { k: "block", gate: "release", open: ["x"] }, { now: T0 + 11 * H });
    R.record(cwd, { k: "block", gate: "release", open: ["y"] }, { now: T0 + 16.5 * H });
    expect(R.readContract(cwd, { now: T0 + 16.9 * H })).not.toBeNull(); // 11.9h since the skill event
    expect(R.readContract(cwd, { now: T0 + 17.1 * H })).toBeNull(); // 12.1h since the skill event
  });

  test("RT2-R4: retried refusals dedup to at most two lines", () => {
    R.arm(cwd, { flow: "interactive" }, { now: T0 });
    for (let i = 0; i < 20; i++) {
      R.record(cwd, { k: "measure", codeFiles: 3 }, { now: T0 + i * 1000 });
      R.record(cwd, { k: "block", gate: "release", open: ["a"] }, { now: T0 + i * 1000 + 500 });
    }
    const evs = R.events(cwd);
    expect(evs).toHaveLength(2);
    expect(evs.map(e => e.k)).toEqual(["measure", "block"]);
  });

  function corruptCopies(cwd) {
    const dir = path.join(cwd, ".claude");
    const prefix = `${path.basename(store.contractPath(cwd))}.corrupt-`;
    return fs.readdirSync(dir).filter((n) => n.startsWith(prefix)).sort();
  }

  test("AUD-022: corrupt header → no contract, quarantined, one-shot notice", () => {
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.writeFileSync(store.contractPath(cwd), "{nope");
    expect(R.readContract(cwd)).toBeNull();
    // Quarantined, not deleted: the header file is gone, its content lives on
    // under a unique name (RT1-R4 — never a fixed `.corrupt`).
    expect(fs.existsSync(store.contractPath(cwd))).toBe(false);
    const copies = corruptCopies(cwd);
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(cwd, ".claude", copies[0]), "utf8")).toBe("{nope");
    // Surfaced once, through the same channel expiryNotice() already uses.
    const notice = R.expiryNotice(cwd, { sessionId: "s1" });
    expect(notice).toMatch(/quarantined/);
    // AUD-040: the plain arm line — --replace could archive another session's live run
    expect(notice).toMatch(/arm --mode .* --passes \S+$/);
    expect(notice).not.toContain("--replace");
    expect(R.expiryNotice(cwd, { sessionId: "s1" })).toBeNull();
  });

  test("AUD-022 / RT1-R4: a second corruption keeps both quarantine copies (unique names, no accumulation past the cap)", () => {
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.writeFileSync(store.contractPath(cwd), "{first");
    expect(R.readContract(cwd)).toBeNull();
    R.expiryNotice(cwd, { sessionId: "s1" }); // consume the first notice
    fs.writeFileSync(store.contractPath(cwd), "{second");
    expect(R.readContract(cwd)).toBeNull();
    const copies = corruptCopies(cwd);
    expect(copies).toHaveLength(2); // under the keep-max: nothing dropped yet
    const contents = copies.map((n) => fs.readFileSync(path.join(cwd, ".claude", n), "utf8"));
    expect(contents).toContain("{first");
    expect(contents).toContain("{second");
    expect(R.expiryNotice(cwd, { sessionId: "s1" })).toMatch(/quarantined/);
  });

  test("kill switch", () => {
    process.env.DOTCLAUDE_RUN_CONTRACT = "off";
    expect(R.arm(cwd, {})).toBeNull();
    expect(fs.existsSync(store.contractPath(cwd))).toBe(false);
    delete process.env.DOTCLAUDE_RUN_CONTRACT;
    R.arm(cwd, {}, { now: T0 });
    process.env.DOTCLAUDE_RUN_CONTRACT = "off";
    expect(R.readContract(cwd, { now: T0 })).toBeNull();
    expect(R.readContractForCard(cwd, { now: T0 })).toBeNull();
    expect(R.record(cwd, edit, { now: T0 })).toBeNull();
  });

  test("pending arm marker: 2 h, then ignored and removed", () => {
    R.markPendingArm(cwd, { sessionId: "s1", now: T0 });
    expect(R.pendingArm(cwd, { now: T0 + H })).toMatchObject({ sessionId: "s1" });
    expect(R.pendingArm(cwd, { now: T0 + 3 * H })).toBeNull();
    expect(fs.existsSync(store.pendingPath(cwd))).toBe(false);
    R.markPendingArm(cwd, { now: T0 });
    R.clearPendingArm(cwd);
    expect(R.pendingArm(cwd, { now: T0 })).toBeNull();
  });

  test("batch hand-off marker: 6 h", () => {
    R.markBatchHandoff(cwd, { sessionId: "s", now: T0 });
    expect(fs.existsSync(path.join(cwd, ".claude", "batch-handoff.json"))).toBe(true);
    expect(R.batchHandoffPending(cwd, { now: T0 + 5 * H })).toMatchObject({ sessionId: "s", firedAt: new Date(T0).toISOString() });
    expect(R.batchHandoffPending(cwd, { now: T0 + 7 * H })).toBeNull();
    R.markBatchHandoff(cwd, { now: T0 });
    R.clearBatchHandoff(cwd);
    expect(R.batchHandoffPending(cwd, { now: T0 })).toBeNull();
  });
});

// ── segments ───────────────────────────────────────────────────────────────

describe("segments", () => {
  test("release ok closes a segment; failed release does not", () => {
    const evs = [edit, { k: "release", ok: false }, commit, rel(), edit];
    const segs = R.segments(C(), evs);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toHaveLength(4);
    expect(R.currentSegment(C(), evs)).toEqual([edit]);
  });

  test("backlog: branch after work is a boundary, carrying trailing auto-agents", () => {
    const b = { k: "branch", name: "feat/2" };
    const evs = [sk("auto-agents"), b, edit, commit, sk("auto-agents"), b, edit];
    const segs = R.segments(C({ mode: "backlog" }), evs);
    expect(segs).toHaveLength(2);
    expect(segs[0].map(e => e.k)).toEqual(["skill", "branch", "edit", "commit"]);
    expect(segs[1].map(e => e.k)).toEqual(["skill", "branch", "edit"]);
    expect(R.segments(C({ mode: "prompt" }), evs)).toHaveLength(1);
  });

  test("segmentItem: item branch number, else the first #N of auto-agents", () => {
    expect(require("./run-contract-obligations.js").segmentItem([{ k: "branch", name: "fix/685-deploy-parity" }])).toBe("685");
    expect(require("./run-contract-obligations.js").segmentItem([{ k: "branch", name: "feat/2" }])).toBe("2");
    expect(require("./run-contract-obligations.js").segmentItem([sk("auto-agents", "--from=do-run #680 card button")])).toBe("680");
    expect(require("./run-contract-obligations.js").segmentItem([edit, { k: "branch", name: "claude/zealous-elgamal" }])).toBe(null);
  });

  test("backlog: a park of the segment's own item still ends it", () => {
    const evs = [{ k: "branch", name: "fix/685-x" }, sk("auto-agents"), edit, { k: "park", item: "685" }, edit];
    const segs = R.segments(C({ mode: "backlog" }), evs);
    expect(segs).toHaveLength(2);
    expect(segs[1]).toEqual([edit]);
  });

  test("backlog: parking OTHER queued items mid-item is no boundary (2026-10-09, #685)", () => {
    const evs = [sk("auto-agents", "#685"), edit, { k: "park", item: "665" }, { k: "park", item: "667" }, edit];
    expect(R.segments(C({ mode: "backlog" }), evs)).toHaveLength(1);
    // Unknown own item: the old boundary behaviour stays.
    expect(R.segments(C({ mode: "backlog" }), [sk("auto-agents"), edit, { k: "park", item: "665" }, edit])).toHaveLength(2);
  });

  test("segmentHasWork", () => {
    expect(R.segmentHasWork([edit])).toBe(true);
    expect(R.segmentHasWork([commit])).toBe(true);
    expect(R.segmentHasWork([sk("devops:run-agents")])).toBe(true);
    expect(R.segmentHasWork([sk("auto-harden"), { k: "agent", type: "x" }])).toBe(false);
  });
});

// ── obligations ────────────────────────────────────────────────────────────

describe("openObligations", () => {
  const auto = C({ mode: "backlog", flow: "autonomous", ship: "auto", items: ["473", "477"] });

  test("edit / commit gates: auto-agents", () => {
    expect(obs(R.openObligations(C(), [], "edit"))).toEqual(["auto-agents"]);
    expect(obs(R.openObligations(C(), [], "commit"))).toEqual(["auto-agents"]);
    expect(R.openObligations(C(), [sk("devops:auto-agents")], "edit")).toEqual([]);
    expect(R.openObligations(C(), [{ k: "skip", ob: "auto-agents", reason: "trivial" }], "edit")).toEqual([]);
    expect(R.openObligations(C({ mode: "audit" }), [], "edit")).toEqual([]);
  });

  test("audited backlog session at its first ship_release", () => {
    const evs = [triaged, sk("auto-agents"), edit, commit];
    const open = R.openObligations(auto, evs, "release", { closes: ["473"], codeFilesChanged: 0 });
    expect(obs(open)).toEqual(["harden", "polish", "do-ship", "refine#473"]);
  });

  test("harden / polish: --invoked-by=ship does not count", () => {
    const base = [sk("auto-agents"), edit, sk("do-ship"), sk("auto-harden", "--invoked-by=ship"), sk("auto-polish", "--invoked-by=ship")];
    expect(obs(R.openObligations(C({ ship: "auto" }), base, "release"))).toEqual(["harden", "polish"]);
    const ok = [...base, sk("devops:auto-harden", "--invoked-by=do-run"), sk("tune-polish")];
    expect(R.openObligations(C({ ship: "auto" }), ok, "release")).toEqual([]);
    expect(R.openObligations(C({ passes: [] }), [sk("auto-agents"), edit], "card")).toEqual([]);
  });

  test("2026-10-09 #685: a ready card + parks of other items keep the item's satisfied obligations", () => {
    const c = C({ mode: "backlog", flow: "autonomous", ship: "auto", passes: ["harden", "polish"],
      items: ["685", "680", "667", "665", "644"] });
    const ag = (description, type = "devops:scout") => ({ k: "agent", type, description });
    const evs = [
      ag("Triage #685 — Deploy-parity"), ag("Triage #680 — App starten"),
      sk("auto-issue", "refine #685 — hand-over"),
      { k: "branch", name: "fix/685-deploy-parity-default-install" },
      sk("auto-agents", "--from=do-run --mode=background --ship=auto #685 deploy-parity"),
      edit, commit, ag("QA #685 — full suite", "devops:qax"),
      sk("auto-harden", "--invoked-by=autonomous"),
      { k: "card", variant: "ready" },
      { k: "park", item: "665", reason: "401" }, { k: "park", item: "667", reason: "401" },
      { k: "park", item: "644", reason: "umbrella" },
      sk("do-ship", "--delegated --queued=1/2 --keep"),
    ];
    const ctx = { codeFilesChanged: 2, uiFilesChanged: 0, closes: ["685"] };
    expect(R.openObligations(c, evs, "edit", ctx)).toEqual([]);
    expect(R.openObligations(c, [...evs, edit], "release", ctx)).toEqual([]);
    // The parks of other items never count as a skip of #685's own obligations.
    const noHarden = evs.filter(e => !(e.k === "skill" && e.name === "auto-harden"));
    expect(obs(R.openObligations(c, noHarden, "release", ctx))).toEqual(["harden"]);
    // After #685 ships, #680 starts a fresh segment that owes everything again.
    const next = [...evs, edit, rel(["685"]), { k: "branch", name: "feat/680-app-start-button" }, edit];
    expect(obs(R.openObligations(c, next, "edit", ctx))).toEqual(["auto-agents"]);
  });

  test("skip satisfies for the current segment only", () => {
    const c = C({ mode: "backlog", ship: "manual", passes: ["polish"] });
    const s1 = [triaged, sk("auto-agents"), edit, { k: "skip", ob: "polish", reason: "keine UI" }];
    expect(R.openObligations(c, s1, "card")).toEqual([]);
    const s2 = [...s1, rel(), sk("auto-agents"), edit];
    expect(obs(R.openObligations(c, s2, "card"))).toEqual(["polish"]);
  });

  test("qa thresholds: backlog ≥ 1, prompt > 5, null unknown", () => {
    const evs = [sk("auto-agents"), edit];
    const bl = C({ mode: "backlog", passes: [] });
    const pr = C({ passes: [] });
    const blEvs = [triaged, ...evs];
    expect(obs(R.openObligations(bl, blEvs, "card", { codeFilesChanged: 1 }))).toEqual(["qa"]);
    expect(R.openObligations(bl, blEvs, "card", { codeFilesChanged: 0 })).toEqual([]);
    expect(R.openObligations(bl, blEvs, "card", { codeFilesChanged: null })).toEqual([]);
    expect(R.openObligations(pr, evs, "card", { codeFilesChanged: 5 })).toEqual([]);
    expect(obs(R.openObligations(pr, evs, "card", { codeFilesChanged: 6 }))).toEqual(["qa"]);
    expect(R.openObligations(pr, [...evs, qaAgent], "card", { codeFilesChanged: 6 })).toEqual([]);
    expect(R.openObligations(C({ mode: "audit", passes: [] }), evs, "card", { codeFilesChanged: 9 })).toEqual([]);
  });

  test("do-ship: release gate needs the skill, card gate a release or ship-blocked card", () => {
    const c = C({ ship: "auto", passes: [] });
    const evs = [sk("auto-agents"), edit];
    expect(obs(R.openObligations(c, evs, "release"))).toEqual(["do-ship"]);
    expect(R.openObligations(c, [...evs, sk("devops:ship")], "release")).toEqual([]);
    expect(obs(R.openObligations(c, [...evs, sk("do-ship")], "card"))).toEqual(["do-ship"]);
    expect(R.openObligations(c, [...evs, { k: "card", variant: "ship-blocked" }], "card")).toEqual([]);
    expect(R.openObligations(c, [...evs, rel()], "card")).toEqual([]);
    expect(R.openObligations(C({ ship: "manual", passes: [] }), evs, "card")).toEqual([]);
  });

  test("refine per Closes #N: auto-issue anywhere naming the item, or a per-item skip", () => {
    const c = C({ mode: "backlog", passes: [] });
    const evs = [triaged, sk("devops:setup-issue", "refine #473"), sk("auto-agents"), edit];
    expect(R.openObligations(c, evs, "release", { closes: ["473"] })).toEqual([]);
    expect(obs(R.openObligations(c, evs, "release", { closes: ["4730", "477"] }))).toEqual(["refine#4730", "refine#477"]);
    expect(R.openObligations(c, [sk("auto-issue", "issue 477 schärfen"), ...evs], "release", { closes: ["477"] })).toEqual([]);
    expect(R.openObligations(c, [...evs, { k: "skip", ob: "refine", item: "477", reason: "clear" }], "release", { closes: ["477"] })).toEqual([]);
    expect(R.openObligations(C({ mode: "backlog", passes: [], presence: false }), evs, "release", { closes: ["477"] })).toEqual([]);
  });

  test("triage before the first auto-agents of a backlog contract", () => {
    const c = C({ mode: "backlog" });
    expect(obs(R.openObligations(c, [], "auto-agents"))).toEqual(["triage"]);
    expect(R.openObligations(c, [triaged], "auto-agents")).toEqual([]);
    // AUD-020: an unrelated Agent call (e.g. an Explore search with no
    // "triage" description and no queued item name) does NOT satisfy triage.
    expect(obs(R.openObligations(c, [exploreAgent], "auto-agents"))).toEqual(["triage"]);
    expect(R.openObligations(c, [{ k: "skip", ob: "triage", reason: "1 issue" }], "auto-agents")).toEqual([]);
    expect(R.openObligations(c, [sk("auto-agents"), edit, rel()], "auto-agents")).toEqual([]);
    expect(R.openObligations(C({ mode: "backlog", presence: false }), [], "auto-agents")).toEqual([]);
    expect(R.openObligations(C(), [], "auto-agents")).toEqual([]);
  });

  test("R10: a description-less agent event (pre-AUD-020) is grandfathered as satisfying triage", () => {
    const c = C({ mode: "backlog" });
    // No `description` key at all — an event recorded before AUD-020 added
    // it. Must still count, else a backlog run already in flight across the
    // plugin update re-opens triage and blocks.
    const legacyAgent = { k: "agent", type: "Explore" };
    expect(R.openObligations(c, [legacyAgent], "auto-agents")).toEqual([]);
    // A NEW event with an explicit empty description does NOT get the
    // grandfather pass — it must say "triage".
    const newNoDesc = { k: "agent", type: "Explore", description: "" };
    expect(obs(R.openObligations(c, [newNoDesc], "auto-agents"))).toEqual(["triage"]);
  });

  test("R10: an item mention with no \"triage\" word no longer satisfies it (issueNamed alternative dropped)", () => {
    const c = C({ mode: "backlog", items: ["12"] });
    const lookAt = { k: "agent", type: "Explore", description: "look at #12 for context" };
    expect(obs(R.openObligations(c, [lookAt], "auto-agents"))).toEqual(["triage"]);
    const named = { k: "agent", type: "Explore", description: "Triage #12 — fix the thing" };
    expect(R.openObligations(c, [named], "auto-agents")).toEqual([]);
  });

  test("RT2-R10: triage also gates release/card — a typed /auto-agents skips the PreToolUse skill gate but not this", () => {
    const c = C({ mode: "backlog", ship: "auto", passes: [] });
    // The `skill` event here is what prompt.run.contract.js AUD-002 writes for
    // a TYPED `/auto-agents` — it never reaches the PreToolUse "auto-agents"
    // gate (section G), so triage must still be caught somewhere before ship.
    const evs = [sk("auto-agents"), edit];
    expect(obs(R.openObligations(c, evs, "release"))).toEqual(["do-ship", "triage"]);
    expect(obs(R.openObligations(c, evs, "card"))).toEqual(["do-ship", "triage"]);
    // A pre-triage `agent` event (description matching "triage") anywhere in
    // the contract satisfies it; an unrelated one (AUD-020) does not.
    const ok = [triaged, ...evs];
    expect(R.openObligations(c, ok, "release")).not.toContainEqual(expect.objectContaining({ ob: "triage" }));
    const notTriage = [exploreAgent, ...evs];
    expect(R.openObligations(c, notTriage, "release")).toContainEqual(expect.objectContaining({ ob: "triage" }));
    // A triage skip satisfies it too, and presence:false / non-backlog never gates it.
    const skipped = [{ k: "skip", ob: "triage", reason: "1 issue" }, ...evs];
    expect(R.openObligations(c, skipped, "release")).not.toContainEqual(expect.objectContaining({ ob: "triage" }));
    expect(R.openObligations(C({ mode: "backlog", presence: false, ship: "auto", passes: [] }), evs, "release"))
      .not.toContainEqual(expect.objectContaining({ ob: "triage" }));
    expect(R.openObligations(C({ ship: "auto", passes: [] }), evs, "release")).not.toContainEqual(expect.objectContaining({ ob: "triage" }));
  });

  test("branch gate: backlog only, needs edit work, checks the segment being left", () => {
    const c = C({ mode: "backlog", ship: "auto" });
    expect(obs(R.openObligations(c, [sk("auto-agents"), edit, commit], "branch"))).toEqual(["harden", "polish", "do-ship"]);
    expect(R.openObligations(c, [sk("auto-agents")], "branch")).toEqual([]);
    expect(R.openObligations(C({ ship: "auto" }), [sk("auto-agents"), edit], "branch")).toEqual([]);
    expect(R.openObligations(c, [sk("auto-agents"), edit, sk("auto-harden"), sk("auto-polish"), rel()], "branch")).toEqual([]);
  });

  test("card after a successful release is not blocked (empty segment)", () => {
    const c = C({ ship: "auto" });
    const evs = [sk("auto-agents"), edit, sk("auto-harden"), sk("auto-polish"), sk("do-ship"), rel()];
    expect(R.openObligations(c, evs, "card", { codeFilesChanged: 10 })).toEqual([]);
  });

  test("audit contract: only harden / polish / do-ship", () => {
    const c = C({ mode: "audit", ship: "auto" });
    expect(obs(R.openObligations(c, [edit], "release", { codeFilesChanged: 20, closes: ["1"] }))).toEqual(["harden", "polish", "do-ship"]);
  });

  test("unknown gate or no contract → []", () => {
    expect(R.openObligations(null, [], "edit")).toEqual([]);
    expect(R.openObligations(C(), [], "nope")).toEqual([]);
  });
});

// ── messages ───────────────────────────────────────────────────────────────

describe("formatBlock", () => {
  test("autonomous backlog block", () => {
    const c = C({ mode: "backlog", flow: "autonomous", ship: "auto", items: ["1", "2", "3", "4", "5", "6"] });
    const open = R.openObligations(c, [sk("auto-agents"), edit], "release");
    const msg = R.formatBlock(c, open, "release", { libPath: "/p/run-contract.js" });
    expect(msg.split("\n")[0]).toBe("[run-contract] BLOCKED at release: the run the user chose is not finished.");
    expect(msg).toContain("Chosen: Backlog · Autonom · Ship automatisch · Harden + Polish");
    expect(msg).toContain("Open for this item: harden, polish, do-ship");
    expect(msg).toContain('Skill("devops:auto-harden", "--invoked-by=autonomous")');
    expect(msg).toContain('Skill("devops:do-ship", "--queued=1/6 --keep")   ← never the ship_* MCP tools directly');
    expect(msg).toContain('node "/p/run-contract.js" skip <ob> --reason "<why>"');
    expect(msg).toContain('Only when every chosen step ran: node "/p/run-contract.js" done');
    expect(msg).toContain('Run over with open steps (card shows ✗): node "/p/run-contract.js" abort --reason');
    expect(msg).toContain('park <item> --reason');
  });

  test("interactive strict hints and refine skip line", () => {
    const c = C({ strict: true });
    const msg = R.formatBlock(c, R.openObligations(c, [sk("auto-agents"), edit], "card"), "card");
    expect(msg).toContain('Skill("devops:auto-polish", "--invoked-by=do-run --strict")');
    expect(msg).toContain("Strikt");
    expect(msg).toContain(LIB);
    const r = R.formatBlock(C({ mode: "backlog" }), [{ ob: "refine", item: "473", why: "w", fix: "f" }], "release", { libPath: "L" });
    expect(r).toContain('node "L" skip refine --item 473 --reason');
  });

  test("AUD-005: the auto-agents hint names --mode, the backlog do-ship hint names --keep", () => {
    const autonomous = C({ mode: "prompt", flow: "autonomous" });
    const autoMsg = R.formatBlock(autonomous, R.openObligations(autonomous, [edit], "edit"), "edit");
    expect(autoMsg).toContain('Skill("devops:auto-agents", "--from=do-run --ship=manual --mode=background <task>")');

    const interactive = C({ mode: "prompt", flow: "interactive" });
    const interMsg = R.formatBlock(interactive, R.openObligations(interactive, [edit], "edit"), "edit");
    expect(interMsg).toContain('--mode=interactive <task>');
  });
});

describe("summaryForCard", () => {
  test("de, single item with a skip", () => {
    const c = C({ mode: "backlog", flow: "autonomous", ship: "auto", presence: false });
    const evs = [sk("auto-agents"), edit, sk("auto-harden", "--invoked-by=autonomous"),
      { k: "skip", ob: "polish", reason: "keine UI" }, qaAgent, sk("do-ship"), rel()];
    expect(R.summaryForCard(c, evs, "de")).toBe("🧾 Run · Backlog · Autonom · Ship auto — auto-agents ✓ · Harden ✓ · Polish ⚠ (keine UI) · QA ✓ · do-ship ✓");
  });

  test("en, open obligations show ✗", () => {
    const c = C({ ship: "auto" });
    expect(R.summaryForCard(c, [sk("auto-agents"), edit], "en")).toBe("🧾 Run · Prompt · Interactive · Ship auto — auto-agents ✓ · Harden ✗ · Polish ✗ · do-ship ✗");
  });

  test("backlog aggregates over segments with work, plus triage and refine", () => {
    const c = C({ mode: "backlog", flow: "autonomous", ship: "auto", items: ["1", "2"] });
    const item = (n, harden) => [sk("auto-agents"), edit, ...(harden ? [sk("auto-harden")] : []), sk("auto-polish"), sk("do-ship"), rel([n])];
    const evs = [triaged, sk("auto-issue", "#1"), ...item("1", true), ...item("2", false)];
    expect(R.summaryForCard(c, evs, "de")).toBe("🧾 Run · Backlog · Autonom · Ship auto — Triage ✓ · Refine 1/2 ✗ · auto-agents 2/2 ✓ · Harden 1/2 ✗ · Polish 2/2 ✓ · do-ship 2/2 ✓");
  });

  test("aborted contracts say so", () => {
    const c = { ...C(), closedAt: "x", aborted: true, closeReason: "blocked: tests red on CI after three tries" };
    const line = R.summaryForCard(c, [sk("auto-agents"), edit], "de");
    expect(line.startsWith("🧾 Run · Prompt · Interaktiv · Ship manuell · ✗ abgebrochen (blocked: tests red on CI after three tr…)")).toBe(true);
    expect(line).toContain("Harden ✗");
    expect(R.summaryForCard(c, [], "en")).toContain("aborted");
    expect(R.summaryForCard(null, [])).toBeNull();
  });
});

// ── CLI ────────────────────────────────────────────────────────────────────

function run(...args) {
  const r = spawnSync(process.execPath, [LIB, ...args], { cwd, encoding: "utf8", env: { ...process.env, DOTCLAUDE_RUN_CONTRACT: "" } });
  const line = r.stdout.trim().split("\n").pop();
  return { code: r.status, out: line ? JSON.parse(line) : null };
}

describe("CLI", () => {
  test("arm → status → skip → abort", () => {
    expect(run("status").out).toMatchObject({ ok: true, active: false });
    const a = run("arm", "--mode", "backlog", "--flow", "autonomous", "--ship", "auto", "--passes", "harden,polish");
    expect(a.code).toBe(0);
    expect(a.out.contract).toMatchObject({ source: "cli", mode: "backlog", ship: "auto" });
    const s = run("status");
    expect(s.out.active).toBe(true);
    // RT2-R10: a fresh backlog contract has not run pre-triage yet.
    expect(s.out.open.map((o) => o.ob)).toEqual(["triage"]);
    expect(run("skip", "polish").code).toBe(1);
    expect(run("skip", "nope", "--reason", "x").code).toBe(1);
    expect(run("skip", "refine", "--reason", "x").code).toBe(1);
    const sp = run("skip", "polish", "--reason", "keine UI");
    expect(sp).toMatchObject({ code: 0, out: { ok: true, skipped: "polish" } });
    expect(run("skip", "refine", "--item", "#473", "--reason", "klar").out.item).toBe("473");
    expect(R.events(cwd).map(e => e.ob)).toEqual(["polish", "refine"]);
    expect(run("abort").code).toBe(1);
    expect(run("abort", "--reason", "blocked: red").out).toMatchObject({ ok: true, aborted: true });
    expect(R.readContract(cwd)).toBeNull();
  });

  test("items patches only the contract's items — events stay, no archive (do-run row 4)", () => {
    expect(run("items", "12,13")).toMatchObject({ code: 1, out: { ok: false, error: "no active run contract" } });
    const a = run("arm", "--mode", "backlog", "--flow", "autonomous", "--ship", "manual", "--passes", "harden");
    expect(a.out.contract.items).toEqual([]);
    run("skip", "polish", "--reason", "keine UI");
    const r = run("items", "#12,13");
    expect(r).toMatchObject({ code: 0, out: { ok: true, id: a.out.contract.id, items: ["12", "13"] } });
    const c = R.readContract(cwd);
    expect(c).toMatchObject({ id: a.out.contract.id, armedAt: a.out.contract.armedAt, mode: "backlog", ship: "manual", items: ["12", "13"] });
    expect(R.events(cwd).map(e => e.ob)).toEqual(["polish"]);
    expect(fs.existsSync(path.join(cwd, ".claude", "run-contract.prev.json"))).toBe(false);
    // space-separated works too; invalid / empty lists are refused and change nothing
    expect(run("items", "14", "15").out.items).toEqual(["14", "15"]);
    expect(run("items", "12),13").code).toBe(1);
    expect(run("items").code).toBe(1);
    expect(R.readContract(cwd).items).toEqual(["14", "15"]);
  });

  test("done, --cwd, usage errors", () => {
    const other = repo();
    try {
      expect(run("arm", "--cwd", other, "--passes", "none").out.contract.passes).toEqual([]);
      expect(fs.existsSync(path.join(other, ".claude", "run-contract.json"))).toBe(true);
      const doneOk = run("done", "--cwd", other);
      expect(doneOk.out).toMatchObject({ ok: true, closed: true });
      // R13: `done` must not exit 0 while reporting closed:false — a caller
      // reading only the exit code would otherwise believe the run ended.
      expect(doneOk.code).toBe(0);
      // R2 (red-team round 2 Q10): a defensive cleanup `done` with no active
      // contract at all has nothing to refuse — exit 0, not 1. Exit 1 stays
      // reserved for a contract that EXISTS and stays open (refused).
      const doneNothing = run("done");
      expect(doneNothing.out).toEqual({ ok: true, closed: false, reason: "no active contract" });
      expect(doneNothing.code).toBe(0);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
    expect(run().code).toBe(1);
    expect(run("arm", "--mode", "x").code).toBe(1);
    expect(run("arm", "--passes", "harden,rethink").code).toBe(1);
  });

  test("C4: arm blocked by a directory at the contract path → exit 1, 'could not write the contract'", () => {
    fs.mkdirSync(path.join(cwd, ".claude", "run-contract.json"), { recursive: true });
    const r = run("arm", "--mode", "prompt");
    expect(r.code).toBe(1);
    expect(r.out).toEqual({ ok: false, error: "could not write the contract" });
  });

  test("R16: arm refuses over an active contract (exit 1), --replace replaces it", () => {
    const first = run("arm", "--mode", "audit", "--flow", "autonomous", "--ship", "auto", "--passes", "harden,polish");
    expect(first.code).toBe(0);
    const live = first.out.contract;
    R.record(cwd, { k: "skill", name: "auto-harden" });

    const refused = run("arm", "--mode", "prompt", "--passes", "none");
    expect(refused.code).toBe(1);
    expect(refused.out).toEqual({
      ok: false,
      error: expect.any(String),
      active: { id: live.id, mode: "audit", flow: "autonomous", armedAt: live.armedAt },
    });
    for (const part of ["mode audit", "flow autonomous", `armed ${live.armedAt}`, 'run-contract.js" status', "--replace"]) {
      expect(refused.out.error).toContain(part);
    }
    // Nothing moved: the same header, its events, no archive.
    expect(R.readContract(cwd).id).toBe(live.id);
    expect(R.events(cwd).map((e) => e.name)).toEqual(["auto-harden"]);
    expect(fs.existsSync(store.prevPath(cwd))).toBe(false);

    const replaced = run("arm", "--mode", "prompt", "--passes", "none", "--replace");
    expect(replaced.code).toBe(0);
    expect(replaced.out).toMatchObject({ ok: true, armed: true, replaced: live.id, contract: { mode: "prompt", passes: [] } });
    expect(R.readContract(cwd).id).toBe(replaced.out.contract.id);
    expect(R.events(cwd)).toEqual([]);
    const prev = JSON.parse(fs.readFileSync(store.prevPath(cwd), "utf8"));
    expect(prev).toMatchObject({ id: live.id, mode: "audit" });
    expect(prev.events.map((e) => e.name)).toEqual(["auto-harden"]);
  });

  test("R16: the refusal's status line keeps the --cwd it was given", () => {
    const other = repo();
    try {
      expect(run("arm", "--cwd", other, "--passes", "none").code).toBe(0);
      const r = run("arm", "--cwd", other, "--passes", "none");
      expect(r.code).toBe(1);
      expect(r.out.error).toContain(`status --cwd "${other}"`);
      // The session's own work tree was never touched.
      expect(fs.existsSync(store.contractPath(cwd))).toBe(false);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });
});

// ── harden pass ────────────────────────────────────────────────────────────

describe("harden pass", () => {
  const enoent = (code) => Object.assign(new Error(code), { code });

  test("H-B2: the card gate owes triage in a backlog ship-manual run once work happened", () => {
    const c = C({ mode: "backlog", ship: "manual", passes: [] });
    const evs = [sk("auto-agents"), edit];
    expect(obs(R.openObligations(c, evs, "card"))).toEqual(["triage"]);
    expect(R.openObligations(c, [triaged, ...evs], "card")).toEqual([]);
    expect(R.openObligations(c, [{ k: "skip", ob: "triage", reason: "1 issue" }, ...evs], "card")).toEqual([]);
    // No work yet → the card is not re-blocked by triage.
    expect(R.openObligations(c, [], "card")).toEqual([]);
    expect(R.openObligations(C({ mode: "backlog", ship: "manual", passes: [], presence: false }), evs, "card")).toEqual([]);
  });

  test("H-B5: measure / block dedup only within the current segment; the card shows segment 2's QA", () => {
    R.arm(cwd, { mode: "backlog", ship: "manual", passes: [], presence: false }, { now: T0 });
    let t = T0;
    const rec = (ev) => R.record(cwd, ev, { now: (t += 1000) });
    rec(sk("auto-agents")); rec(edit);
    expect(rec({ k: "measure", codeFiles: 3 })).not.toBeNull();
    expect(rec({ k: "block", gate: "card", open: ["qa"] })).not.toBeNull();
    rec(qaAgent); rec(rel());
    rec(sk("auto-agents")); rec(edit);
    expect(rec({ k: "measure", codeFiles: 3 })).not.toBeNull();
    expect(rec({ k: "block", gate: "card", open: ["qa"] })).not.toBeNull();
    expect(rec({ k: "measure", codeFiles: 3 })).toBeNull();
    const evs = R.events(cwd);
    expect(evs.filter(e => e.k === "measure")).toHaveLength(2);
    expect(evs.filter(e => e.k === "block")).toHaveLength(2);
    expect(R.summaryForCard(R.readContract(cwd, { now: t }), evs, "de", { codeFilesChanged: null })).toContain("QA 1/2 ✗");
  });

  test("H-B6: a header without passes / items still gates and renders", () => {
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.writeFileSync(store.contractPath(cwd), JSON.stringify({ v: 1, id: "rc-hand", mode: "backlog", flow: "interactive", ship: "manual", armedAt: new Date(T0).toISOString() }));
    const h = R.readContract(cwd, { now: T0 });
    expect(h).toMatchObject({ passes: [], items: [], milestones: [] });
    expect(obs(R.openObligations(h, [], "edit"))).toEqual(["auto-agents"]);
    expect(() => R.openObligations(h, [sk("auto-agents"), edit], "card")).not.toThrow();
    expect(R.summaryForCard(h, [sk("auto-agents"), edit], "de")).toMatch(/^🧾 Run · Backlog/);
    expect(store.readRawContract(cwd).passes).toEqual([]);
  });

  test("H-B7: an empty / Other Issues answer keeps the recorded queue; only the exact headers match", () => {
    R.arm(cwd, { mode: "backlog", items: ["473"], milestones: ["v1"] }, { now: T0 });
    const q = [{ header: "Issues", question: "Welche Issues?" }, { header: "Milestones", question: "Welche Milestones?" }];
    for (const answer of ["", "Other", []]) {
      const p = R.parseFollowUp(q, { "Welche Issues?": answer, "Welche Milestones?": answer });
      expect(p).not.toHaveProperty("items");
      expect(p).not.toHaveProperty("milestones");
      expect(R.applyFollowUp(cwd, p, { now: T0 + 1000 })).toMatchObject({ items: ["473"], milestones: ["v1"] });
    }
    expect(R.parseFollowUp([{ header: "Issues found", question: "Welche Issues found?" }], { "Welche Issues found?": "#9" })).toBeNull();
    expect(followUpModeHint([{ header: "Issues found", question: "x" }])).toBeNull();
    expect(R.parseFollowUp([{ header: "Issues 2", question: "Mehr?" }], { "Mehr?": "#12 a" })).toMatchObject({ items: ["12"], modeHint: "backlog" });
    expect(followUpModeHint([{ header: "Issues", question: "x" }])).toBe("backlog");
  });

  test("RT3-R7: numbered Issues / Milestones continuations match; look-alike headers do not", () => {
    for (const header of ["Issues", "Issues 2", "Issues (2)", "Issues 2/2", "Issues 3"]) {
      expect(R.parseFollowUp([{ header, question: "q?" }], { "q?": "#7 a" }), header).toMatchObject({ items: ["7"], modeHint: "backlog" });
      expect(followUpModeHint([{ header, question: "q?" }]), header).toBe("backlog");
    }
    for (const header of ["Milestones", "Milestones 2", "Milestones (2)", "Milestones 2/3"]) {
      expect(R.parseFollowUp([{ header, question: "q?" }], { "q?": "v1 (3)" }), header).toMatchObject({ milestones: ["v1 (3)"] });
      expect(followUpModeHint([{ header, question: "q?" }]), header).toBe("backlog");
    }
    for (const header of ["Issues found", "Lose Issues", "Open issues list", "Milestones overview", "Issues 2 extra"]) {
      expect(R.parseFollowUp([{ header, question: "q?" }], { "q?": "#9" }), header).toBeNull();
      expect(followUpModeHint([{ header, question: "q?" }]), header).toBeNull();
    }
    const split = R.parseFollowUp(
      [{ header: "Milestones", question: "a?" }, { header: "Milestones 2", question: "b?" }, { header: "Issues", question: "c?" }, { header: "Issues 2", question: "d?" }],
      { "a?": "v1", "b?": "v2", "c?": "#1 x", "d?": "#2 y" });
    expect(split).toMatchObject({ milestones: ["v1", "v2"], items: ["1", "2"] });
  });

  test("H-B9: markPendingArm / markBatchHandoff retry a transient rename failure", () => {
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw enoent("EPERM"); });
    expect(R.markPendingArm(cwd, { sessionId: "s1", now: T0 })).toMatchObject({ sessionId: "s1" });
    expect(fs.existsSync(store.pendingPath(cwd))).toBe(true);
    spy.mockImplementationOnce(() => { throw enoent("EPERM"); });
    expect(R.markBatchHandoff(cwd, { sessionId: "s1", now: T0 })).toMatchObject({ sessionId: "s1" });
    expect(fs.existsSync(store.batchHandoffPath(cwd))).toBe(true);
    spy.mockRestore();
  });

  test("H-B10: only card events after the last work still expire at 12 h", () => {
    R.arm(cwd, { flow: "interactive" }, { now: T0 });
    R.record(cwd, sk("auto-agents"), { now: T0 + 5 * H });
    R.record(cwd, { k: "card", variant: "ready" }, { now: T0 + 10 * H });
    R.record(cwd, { k: "card", variant: "test" }, { now: T0 + 16.5 * H });
    expect(R.readContract(cwd, { now: T0 + 16.9 * H })).not.toBeNull();
    expect(R.readContract(cwd, { now: T0 + 17.1 * H })).toBeNull();
  });

  test("H-B12: a temp write that throws after creating the file leaves no .tmp behind", () => {
    const real = fs.writeFileSync;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...rest) => {
      if (String(file).endsWith(".tmp")) { real(file, "{partial"); throw enoent("ENOSPC"); }
      return real(file, ...rest);
    });
    expect(R.markPendingArm(cwd, { now: T0 })).toBeNull();
    spy.mockRestore();
    const dir = path.join(cwd, ".claude");
    expect(fs.readdirSync(dir).filter(f => f.endsWith(".tmp"))).toEqual([]);
    expect(fs.existsSync(store.pendingPath(cwd))).toBe(false);
  });

  test("H-B14: an unparseable marker is removed", () => {
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.writeFileSync(store.pendingPath(cwd), "{garbage");
    expect(R.pendingArm(cwd, { now: T0 })).toBeNull();
    expect(fs.existsSync(store.pendingPath(cwd))).toBe(false);
    fs.writeFileSync(store.batchHandoffPath(cwd), "[1,2]");
    expect(R.batchHandoffPending(cwd, { now: T0 })).toBeNull();
    expect(fs.existsSync(store.batchHandoffPath(cwd))).toBe(false);
    fs.writeFileSync(store.batchHandoffPath(cwd), JSON.stringify({ sessionId: "s" }));
    expect(R.batchHandoffPending(cwd, { now: T0 })).toBeNull();
    expect(fs.existsSync(store.batchHandoffPath(cwd))).toBe(false);
  });

  test("H-B14b: a transient read error (EBUSY / EPERM) keeps a valid marker on disk", () => {
    R.markPendingArm(cwd, { now: T0, args: "backlog" });
    R.markBatchHandoff(cwd, { now: T0 });
    const real = fs.readFileSync;
    const spy = vi.spyOn(fs, "readFileSync").mockImplementation((file, ...rest) => {
      if (String(file).endsWith(".pending") || String(file).endsWith("batch-handoff.json")) throw enoent("EBUSY");
      return real(file, ...rest);
    });
    expect(R.pendingArm(cwd, { now: T0 })).toBeNull();
    expect(R.batchHandoffPending(cwd, { now: T0 })).toBeNull();
    spy.mockRestore();
    expect(fs.existsSync(store.pendingPath(cwd))).toBe(true);
    expect(fs.existsSync(store.batchHandoffPath(cwd))).toBe(true);
    expect(R.pendingArm(cwd, { now: T0 })).toMatchObject({ args: "backlog" });
    expect(R.batchHandoffPending(cwd, { now: T0 })).not.toBeNull();
  });

  test("H-F19: a single transient failure still archives the replaced contract", () => {
    const a = R.arm(cwd, {}, { now: T0 });
    const real = fs.renameSync;
    let n = 0;
    const spy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      n++;
      if (n === 2) throw enoent("EPERM"); // 1 = new header, 2 = first archive attempt
      return real(from, to);
    });
    R.arm(cwd, { mode: "audit" }, { now: T0 + 1000 });
    spy.mockRestore();
    expect(JSON.parse(fs.readFileSync(store.prevPath(cwd), "utf8")).id).toBe(a.id);
  });

  test("H-C1: mergeRouterAnswers — partial call of the same session merges", () => {
    const qs = [Q.passes];
    const fields = R.parseRouterAnswers(qs, { [Q.passes.question]: "Harden danach (Recommended)" });
    expect(R.isPartialRouterCall(qs)).toBe(true);
    expect(R.answeredFields(fields)).toMatchObject({ passes: ["harden"] });
    const a = R.arm(cwd, { flow: "autonomous", ship: "auto", sessionId: "s1" }, { now: T0 - 5 * 60_000 });
    const m = R.mergeRouterAnswers(cwd, qs, fields, { now: T0, sessionId: "s1" });
    expect(m).toMatchObject({ id: a.id, flow: "autonomous", ship: "auto", passes: ["harden"] });
    expect(R.mergeRouterAnswers(cwd, qs, fields, { now: T0, sessionId: "s2" })).toBeNull();
    expect(R.mergeRouterAnswers(cwd, CURRENT, fields, { now: T0, sessionId: "s1" })).toBeNull();
  });

  test("RT3-R8: mergeRouterAnswers — an active contract of any age merges; closed / expired do not", () => {
    const qs = [Q.passes];
    const fields = R.parseRouterAnswers(qs, { [Q.passes.question]: "Harden danach (Recommended)" });
    const a = R.arm(cwd, { flow: "autonomous", ship: "auto", passes: [], sessionId: "s1" }, { now: T0 - 40 * 60_000 });
    expect(R.mergeRouterAnswers(cwd, qs, fields, { now: T0, sessionId: "s1" })).toMatchObject({ id: a.id, passes: ["harden"] });
    R.close(cwd, "done", { now: T0 });
    expect(R.mergeRouterAnswers(cwd, qs, fields, { now: T0, sessionId: "s1" })).toBeNull();
    R.arm(cwd, { flow: "interactive", sessionId: "s1" }, { now: T0 - 13 * 3600_000 });
    expect(R.mergeRouterAnswers(cwd, qs, fields, { now: T0, sessionId: "s1" })).toBeNull();
  });

  test("H-C7: cli arm — --flow / --ship failures, bare --passes, --items, --session", () => {
    expect(run("arm", "--flow", "x").code).toBe(1);
    expect(run("arm", "--ship", "x").code).toBe(1);
    expect(run("arm", "--passes").out.contract.passes).toEqual([]);
    // R16: the contract above is active — replacing it takes --replace.
    const r = run("arm", "--passes", "--items", "1,#2", "--session", "s1", "--replace");
    expect(r.code).toBe(0);
    expect(r.out.contract).toMatchObject({ passes: [], items: ["1", "2"], sessionId: "s1" });
  });

  test("H-C8: parseQ1 — option order mapping, audit beats backlog, alsoAudit only with prompt", () => {
    const reordered = { ...Q.was, options: [{ label: "Backlog" }, { label: "Prompt umsetzen (Recommended)" }, { label: "Audit" }] };
    const qs = (was) => [was, Q.ablauf, Q.umfang, Q.passes];
    expect(R.parseRouterAnswers(qs(reordered), ans("1", "Interaktiv · Ship manuell", "Flexibel", []))).toMatchObject({ mode: "backlog", alsoAudit: false });
    expect(R.parseRouterAnswers(qs(Q.was), ans("2 und 3", "Interaktiv · Ship manuell", "Flexibel", []))).toMatchObject({ mode: "audit", alsoAudit: false });
    expect(R.parseRouterAnswers(qs(reordered), ans("2 und 3", "Interaktiv · Ship manuell", "Flexibel", []))).toMatchObject({ mode: "prompt", alsoAudit: true });
  });

  test("H-C9: machinePatch — mode=analyze only clears passes over audit; phase=presence drops triage / refine", () => {
    const analyze = "AUTONOMOUS_AUTOSTART: task=x, mode=analyze";
    expect(R.machinePatch(C({ mode: "prompt" }), analyze)).toEqual({});
    expect(R.machinePatch(C({ mode: "backlog" }), analyze)).toEqual({});
    expect(R.machinePatch(C({ mode: "prompt" }), `${analyze}, passes=harden`)).toEqual({ passes: ["harden"] });
    expect(R.machinePatch(C({ mode: "audit" }), analyze)).toEqual({ passes: [], auditResult: "concept" });
    R.arm(cwd, { mode: "prompt", passes: ["harden", "polish"] }, { now: T0 });
    expect(R.update(cwd, R.machinePatch(R.readContract(cwd, { now: T0 }), analyze), { now: T0 }).passes).toEqual(["harden", "polish"]);

    const bl = C({ mode: "backlog", ship: "manual", passes: [], items: ["1"] });
    const p = R.machinePatch(bl, "RUN_BACKLOG_AUTOSTART: presence timeout. phase=presence, queue=1");
    expect(p).toEqual({ presence: false, items: ["1"], mode: "backlog" });
    const after = { ...bl, ...p };
    expect(R.openObligations(after, [], "auto-agents")).toEqual([]);
    expect(R.openObligations(after, [sk("auto-agents"), edit], "card")).toEqual([]);
    expect(obs(R.openObligations(bl, [sk("auto-agents"), edit], "card"))).toEqual(["refine#1", "triage"]);
  });
});

describe("AUD-015d: OTHER_PLACEHOLDERS is the one list post.ask.answers.js imports", () => {
  test("run-contract.js exports the placeholder list and post.ask.answers.js uses it verbatim", () => {
    expect(R.OTHER_PLACEHOLDERS).toEqual(["something else", "other", "etwas anderes", "sonstiges", "andere"]);
    const postAsk = require("../post-tool-use/post.ask.answers.js");
    expect([...postAsk.PLACEHOLDERS].sort()).toEqual([...R.OTHER_PLACEHOLDERS].sort());
  });
});
