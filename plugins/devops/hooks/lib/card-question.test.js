import { afterEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const Q = require("./card-question.js");
const { isPromptEntry, lastUserPromptText } = require("./skill-invocations.js");
const { turnRights } = require("./project-thread.js");
const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

const SHIP = { label: "Ship", prompt: "ship", tooltip: "Startet die Ship-Pipeline.", primary: true };
const REWORK = { label: "Nachbessern", prompt: "Bitte den Rand anpassen.", tooltip: "Legt die Antwort ins Eingabefeld, Enter sendet." };
const GUIDE = { label: "Web-Guide starten", prompt: "Führ mich per Web-Guide durch Stripe", tooltip: "Führt dich live im Browser durch die Einrichtung." };
const card = (buttons, extra = {}) => ({ title: "Rand der Karte", heading: "👉 📦 Ready — Fertig, shippen?", lang: "de", buttons, ...extra });
const answered = (question, answer) => ({ type: "user", uuid: "a1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: `Your questions have been answered: "${question}"="${answer}". You can now continue.` }] } });

const dirs = [];
function project() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "card-question-"));
  dirs.push(dir);
  fs.mkdirSync(path.join(dir, ".claude"));
  fs.mkdirSync(path.join(dir, ".tmp"));
  fs.writeFileSync(path.join(dir, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "devops@dotclaude": true } }));
  spawnSync("git", ["init", "-q"], { cwd: dir, windowsHide: true });
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function run(dir, rel, payload) {
  const tmp = path.join(dir, ".tmp");
  const res = spawnSync(process.execPath, [path.join(HOOKS, rel)], {
    cwd: dir, encoding: "utf8", windowsHide: true, input: JSON.stringify({ session_id: "s1", cwd: dir, ...payload }),
    env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp, DOTCLAUDE_CARD_HARD_STOP: "0" },
  });
  return { out: res.stdout, err: res.stderr, status: res.status };
}

// #1469: only Ship and the web guide are decided in the project chat.
describe("where a project thread's card is decided", () => {
  const GUIDES = ["Web-Guide starten", "Start web guide"];
  const ANYWAY = { label: "Trotzdem shippen", prompt: "Ship trotzdem, die Tests sind bekannt rot." };
  const APP = { label: "App starten", prompt: "Starte die App." };
  test.each([
    ["only Ship", [SHIP], true],
    ["only the web guide", [GUIDE], true],
    ["Ship and the web guide", [SHIP, GUIDE], true],
    ["rework next to Ship", [SHIP, REWORK], false],
    ["rework alone", [REWORK], false],
    ["ship despite red tests", [ANYWAY], false],
    ["starting the app next to Ship", [SHIP, APP], false],
    ["nothing to click", [], false],
  ])("%s", (_n, buttons, inChat) => {
    expect(Q.asksInProjectChat(buttons, GUIDES)).toBe(inChat);
  });

  test("the project chat question always ends on \"Not now\", the Desktop one only when it stands alone", () => {
    const labels = (q) => q.input.questions[0].options.map((o) => o.label);
    expect(labels(Q.buildCardQuestion(card([SHIP], { wayOut: true })))).toEqual(["Ship", "Jetzt nicht"]);
    expect(labels(Q.buildCardQuestion(card([SHIP, GUIDE], { wayOut: true })))).toEqual(["Ship", "Web-Guide starten", "Jetzt nicht"]);
    expect(labels(Q.buildCardQuestion(card([SHIP, GUIDE], { wayOut: true, lang: "en" })))).toEqual(["Ship", "Web-Guide starten", "Not now"]);
    expect(labels(Q.buildCardQuestion(card([SHIP, GUIDE])))).toEqual(["Ship", "Web-Guide starten"]);
  });
});

describe("card question", () => {
  test("offers exactly the card's actions, primary first, and names the card", () => {
    const q = Q.buildCardQuestion(card([REWORK, SHIP]));
    const [one] = q.input.questions;
    expect(one.header.length).toBeLessThanOrEqual(12);
    expect(one.question).toBe("✨ Card „Rand der Karte“: Ready — Fertig, shippen?");
    expect(one.options.map((o) => o.label)).toEqual(["Ship", "Nachbessern"]);
    expect(one.options[1].description).toBe("Bitte den Rand anpassen."); // never the input-box tooltip
    expect(Q.isCardQuestion(q.input)).toBe(true);
  });

  test("no action: no question; one action: a way out is added; five: four plus a hint", () => {
    expect(Q.buildCardQuestion(card([]))).toBeNull();
    expect(Q.buildCardQuestion(card([SHIP])).input.questions[0].options.map((o) => o.label)).toEqual(["Ship", "Jetzt nicht"]);
    const five = Q.buildCardQuestion(card(["A", "B", "C", "D", "E"].map((l) => ({ label: l, prompt: `do ${l}` }))));
    expect(five.input.questions[0].options).toHaveLength(4);
    expect(five.input.questions[0].question).toContain("(Per Freitext auch: E)");
  });

  test("the pick is a prompt of the person; another question's answer is not", () => {
    const q = Q.buildCardQuestion(card([SHIP], { title: 'Der "Rand"' })).input.questions[0].question;
    const entry = answered(q, "Ship");
    expect(isPromptEntry(entry)).toBe(true);
    expect(lastUserPromptText(JSON.stringify(entry))).toBe("Ship");
    expect(turnRights({}, JSON.stringify(entry))).toBe("person");
    expect(isPromptEntry(answered("Welche Farbe?", "Blau"))).toBe(false);
  });

  test("the widget hands over the question once, a repeated card asks nothing", () => {
    const dir = project();
    const q = Q.buildCardQuestion(card([SHIP, REWORK]));
    fs.writeFileSync(path.join(dir, ".tmp", `${Q.OWED_FLAG}-s1`), JSON.stringify(q));
    const widget = { hook_event_name: "PostToolUse", tool_name: "mcp__visualize__show_widget", tool_input: { title: "completion_card_body", widget_code: '<div id="dc-card"><h3>x</h3></div>' } };
    const first = JSON.parse(run(dir, "post-tool-use/post.flow.completion.js", widget).out);
    expect(first.hookSpecificOutput.additionalContext).toContain(JSON.stringify(q.input));
    expect(run(dir, "post-tool-use/post.flow.completion.js", widget).out).not.toContain("[card-question]");
  });

  test("Ship counts as the approval and starts do-ship; Jetzt nicht ends the turn", () => {
    const dir = project();
    const q = Q.buildCardQuestion(card([SHIP]));
    fs.writeFileSync(path.join(dir, ".tmp", `${Q.ASKED_FLAG}-s1`), JSON.stringify(q));
    const answer = (a) => ({ hook_event_name: "PostToolUse", tool_name: "AskUserQuestion", tool_input: q.input, tool_response: { questions: q.input.questions, answers: { [q.input.questions[0].question]: a } } });
    const ship = JSON.parse(run(dir, "post-tool-use/post.card.answer.js", answer("Ship")).out).hookSpecificOutput.additionalContext;
    expect(ship).toContain("their approval");
    expect(ship).toContain('Skill("devops:do-ship")');
    expect(JSON.parse(run(dir, "post-tool-use/post.card.answer.js", answer("Jetzt nicht")).out).continue).toBe(false);
    expect(JSON.parse(run(dir, "post-tool-use/post.card.answer.js", answer("mach den Rand blau")).out).hookSpecificOutput.additionalContext).toContain("Prompt: mach den Rand blau");
    // No work flag from the answer: "not now" runs no Stop hook that would clear it.
    expect(run(dir, "post-tool-use/post.flow.completion.js", answer("Ship")).out).toBe("");
    expect(fs.existsSync(path.join(dir, ".tmp", "dotclaude-devops-work-happened-s1"))).toBe(false);
  });

  test("any other question passes post.card.answer untouched", () => {
    const dir = project();
    const input = { questions: [{ header: "Farbe", question: "Welche?", options: [] }] };
    expect(run(dir, "post-tool-use/post.card.answer.js", { tool_name: "AskUserQuestion", tool_input: input, tool_response: { answers: { "Welche?": "ship" } } }).out).toBe("");
  });
});
