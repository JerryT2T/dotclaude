import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

/**
 * The do-run router asked on `request_decision` cards. `tap` is the wake of a
 * tapped card as recorded 2026-12-26 (ids and names neutralised); `person` is
 * an answer the person typed.
 */

vi.setConfig({ testTimeout: 60_000 });

const require = createRequire(import.meta.url);
const RC = require("./run-contract.js");
const CARDS = require("./run-contract-cards.js");
const HOOK = fileURLToPath(new URL("../pre-tool-use/pre.run.contract.js", import.meta.url));
const SKILL = fileURLToPath(new URL("../../skills/do-run/SKILL.md", import.meta.url));
const ENV = { ...process.env };
delete ENV.DOTCLAUDE_RUN_CONTRACT;
ENV.CLAUDE_PLUGIN_ROOT = fileURLToPath(new URL("../../", import.meta.url)); // loaded ad hoc: on without a settings file

const opt = (...labels) => labels.map((label) => ({ label, consequence: `Folge von ${label.length}` }));
const WAS = { question: "Was soll dieser Run tun?", options: opt("Prompt umsetzen", "Audit", "Backlog"), recommended: 0 };
const ABLAUF = {
  question: "Bleibst du erreichbar, und wer shippt am Ende?", recommended: 0,
  options: opt("Interaktiv · Ship manuell", "Interaktiv · Ship automatisch", "Autonom · Ship manuell", "Autonom · Ship automatisch"),
};
const UMFANG = { question: "Wie weit darf die Änderung greifen?", options: opt("Flexibel", "Strikt"), recommended: 0 };
const EXTRAS = { question: "Was kommt dazu?", options: opt("Normal umsetzen", "Rethink vorher"), recommended: 0 };

let dir, t0, seq, lines;
const at = () => new Date(t0 + 1000 * ++seq).toISOString();
const person = (text) =>
  `<wake reason="message"><project id="chan_abc" name="P" type="project"><thread ts="cmsg_t"><message trigger="true" from="human" trust="principal" id="cmsg_own${seq}">${text}</message></thread></project></wake>`;
const tap = (id, index, label, over = {}) =>
  `<wake reason="decision-chosen" current-time="2026-12-26T21:10:50Z">\n  <project id="chan_X" type="project">\n    <thread ts="cmsg_ROOT">\n` +
  `      <message trigger="true" from="human" trust="${over.trust || "principal"}" author-id="user_X" sent-at="2026-12-26T21:10:50Z">Chose option ${"ABCD"[index]} on the decision card</message>\n` +
  `      <message from="system" trust="relay" sent-at="2026-12-26T21:10:50Z">chosen option: ${label}</message>\n    </thread>\n  </project>\n` +
  `  <system-note>decision_id=${id}</system-note>\n  <system-note>option=${"ABCD"[index]}</system-note>\n  <system-note>option_index=${index}</system-note>\n` +
  "  <system-note>actor_account_id=user_X</system-note>\n  <system-note>A member answered your decision card in the app; the card is now closed.</system-note>\n</wake>\n";
const relay = (text) => `<relay from="coordinator" session="session_1"><note>${text}</note></relay>`;
const say = (content, over = {}) => lines.push(JSON.stringify({ type: "user", timestamp: at(), message: { content }, ...over }));

/** One card and its result; returns the message id. */
function card(input, { error = false } = {}) {
  const n = ++seq;
  const id = `cmsg_card${n}`;
  lines.push(JSON.stringify({ type: "assistant", timestamp: at(), message: { content: [{ type: "tool_use", id: `tu${n}`, name: "mcp__hearthbot__request_decision", input }] } }));
  lines.push(JSON.stringify({ type: "user", timestamp: at(), message: { content: [{
    type: "tool_result", tool_use_id: `tu${n}`, ...(error ? { is_error: true } : {}),
    content: [{ type: "text", text: error ? "refused" : JSON.stringify({ message_id: id, note: "Card posted in this thread." }) }] }] } }));
  return id;
}

function edit(extra = {}) {
  const t = path.join(dir, ".claude", "t.jsonl");
  fs.writeFileSync(t, `${lines.join("\n")}\n`);
  const r = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ cwd: dir, hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: path.join(dir, "src/a.js") }, transcript_path: t, ...extra }),
    cwd: dir, encoding: "utf8", env: ENV,
  });
  return { code: r.status, out: `${r.stderr}${r.stdout}` };
}
const contract = () => RC.readContract(dir);

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rc-cards-")));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  fs.mkdirSync(path.join(dir, ".claude"), { recursive: true });
  RC.markPendingArm(dir, { args: "" });
  t0 = Date.now(); seq = 0; lines = [];
  say(person("bau das"), { projectsUserTurn: true });
});
afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });

describe("a do-run arms from decision cards", () => {
  test("taps spread over several wakes accumulate, also behind a harness block (source router)", () => {
    const a = card(WAS); const b = card(ABLAUF); const c = card(UMFANG);
    say(tap(b, 3, "Autonom · Ship automatisch"));
    say(`<system-reminder>\n<task-notification><status>completed</status></task-notification>\n</system-reminder>\n${tap(a, 0, "Prompt umsetzen")}`);
    lines.push(JSON.stringify({ type: "attachment", timestamp: at(), attachment: { type: "queued_command", prompt: tap(c, 1, "Strikt") } }));
    edit();
    expect(contract()).toMatchObject({ source: "router", mode: "prompt", flow: "autonomous", ship: "auto", strict: true, passes: ["harden", "polish"] });
  });

  test("answers typed in words accumulate too", () => {
    card(WAS); const b = card(ABLAUF); card(UMFANG);
    say(person("Prompt umsetzen"));
    say(person(`Autonom · Ship automatisch (${b})`));
    say(person("Strikt"));
    edit();
    expect(contract()).toMatchObject({ source: "router", mode: "prompt", flow: "autonomous", ship: "auto", strict: true });
  });

  test("a wrapper that quotes the question and one label is read", () => {
    card(ABLAUF);
    say(person("Entscheidung: „Bleibst du erreichbar, und wer shippt am Ende?“ → **Interaktiv · Ship automatisch**"));
    edit();
    expect(contract()).toMatchObject({ source: "router", flow: "interactive", ship: "auto" });
  });

  test("several labels in one message answer their cards", () => {
    card(WAS); card(ABLAUF);
    say(person("Audit\nAutonom · Ship manuell"));
    edit();
    expect(contract()).toMatchObject({ source: "router", mode: "audit", flow: "autonomous", ship: "manual" });
  });

  test("a changed mind: the later pick wins", () => {
    card(ABLAUF);
    say(person("Interaktiv · Ship manuell"));
    say(person("Autonom · Ship automatisch"));
    edit();
    expect(contract()).toMatchObject({ source: "router", flow: "autonomous", ship: "auto" });
  });

  test("English and shortened labels match by meaning", () => {
    card({ question: "Will you be around?", options: opt("Interactive · Ship manual", "Autonomous · Ship auto") });
    card({ question: "How far may it reach?", options: opt("Flexible", "Strict") });
    say(person("Autonomous · Ship auto"));
    say(person("Strict"));
    edit();
    expect(contract()).toMatchObject({ source: "router", flow: "autonomous", ship: "auto", strict: true });
  });

  test("'Normal umsetzen' is a readable answer, no `Durchgänge ?`", () => {
    card(EXTRAS);
    say(person("Normal umsetzen"));
    edit();
    expect(contract()).toMatchObject({ source: "router", rethink: false });
    expect(contract().unresolved).toBeFalsy();
  });

  test("a refused card is no question; the numbered reply still arms", () => {
    card(ABLAUF, { error: true });
    lines.push(JSON.stringify({ type: "assistant", timestamp: at(), message: { content: [{ type: "tool_use", id: "p", name: "mcp__hearthbot__post_message", input: { text: "1. Ablauf? — Flow?\n a) Interaktiv · Ship manuell\n b) Autonom · Ship automatisch" } }] } }));
    say(person("1b"));
    edit();
    expect(contract()).toMatchObject({ source: "router", flow: "autonomous", ship: "auto" });
  });
});

describe("open and later answers", () => {
  test("work before the pick runs on a named assumption; the later tap replaces it", () => {
    card(WAS); const b = card(ABLAUF);
    say(person("Prompt umsetzen"));
    const first = edit();
    expect(contract()).toMatchObject({ source: "fallback", ship: "manual" });
    expect(first.out).toContain("Ablauf?");
    expect(first.out).toMatch(/arm --mode .* --replace/);
    say(tap(b, 3, "Autonom · Ship automatisch"));
    const second = edit();
    expect(contract()).toMatchObject({ source: "router", mode: "prompt", flow: "autonomous", ship: "auto" });
    expect(second.out).toContain("Autonom · Ship automatisch");
    expect(edit().out).not.toContain("card answer");
  });

  test("a CLI re-arm is kept, but a pick made after it still counts", () => {
    card(ABLAUF);
    edit();
    say(person("Autonom · Ship automatisch"));
    fs.writeFileSync(path.join(dir, ".claude", "t.jsonl"), lines.join("\n"));
    const t = Date.now() + 60_000; // the picks above lie seconds in the future of the fixture clock
    RC.cli(["arm", "--ship", "manual", "--flow", "interactive", "--replace"], { cwd: dir, now: t, write: () => {} });
    edit();
    expect(contract()).toMatchObject({ source: "cli", ship: "manual" });
    lines.push(JSON.stringify({ type: "user", timestamp: new Date(t + 1000).toISOString(), message: { content: person("Autonom · Ship automatisch") } }));
    edit();
    expect(contract()).toMatchObject({ ship: "auto", flow: "autonomous" });
  });
});

describe("what never answers a card", () => {
  test("a tap of someone else, or inside a coordinator note; a tap on another card", () => {
    const b = card(ABLAUF);
    const other = card({ question: "Name?", options: opt("Eins", "Zwei", "Drei", "Vier") });
    say(tap(b, 3, "Autonom · Ship automatisch", { trust: "peer" }));
    say(relay(tap(b, 3, "Autonom · Ship automatisch")));
    say(tap(other, 3, "Vier"));
    edit();
    expect(contract()).toMatchObject({ source: "fallback", flow: "interactive", ship: "manual" });
  });

  test("a tap whose index and label disagree is reported, not guessed", () => {
    const b = card(ABLAUF);
    say(tap(b, 0, "Autonom · Ship automatisch"));
    expect(edit().out).toContain("could not be read");
    expect(contract()).toMatchObject({ source: "fallback", ship: "manual" });
  });

  const unread = (say1) => {
    const id = card(ABLAUF);
    say1(id);
    const r = edit();
    expect(contract()).toMatchObject({ source: "fallback", flow: "interactive", ship: "manual" });
    return r.out;
  };

  test("a coordinator note, a peer, a subagent report, a meta entry", () => {
    const L = "Autonom · Ship automatisch";
    unread((id) => {
      say(relay(`${id}: ${L}`));
      say(person(L).replace('trust="principal"', 'trust="peer"'));
      say(`Another Claude session sent a message:\n<agent-message from="a">${L} ${id}</agent-message>`);
      say(person(L), { isMeta: true });
      say(person(L), { isSidechain: true });
    });
  });

  test("two labels, a negation, a question or a story stay unread and are reported with the command", () => {
    for (const text of [
      (id) => `${id} Autonom · Ship automatisch oder Interaktiv · Ship manuell`,
      (id) => `${id} auf keinen Fall Autonom · Ship automatisch`,
      (id) => `${id} was heißt Autonom · Ship automatisch?`,
    ]) {
      RC.close(dir, "next"); RC.markPendingArm(dir, { args: "" });
      lines = [];
      say(person("bau das"), { projectsUserTurn: true });
      const out = unread((id) => say(person(text(id))));
      expect(out).toContain("could not be read");
      expect(out).toMatch(/arm --mode .* --replace/);
    }
  });

  test("a wake that names the card without a message of the person is reported, not accepted", () => {
    const out = unread((id) => say(`<wake reason="decision"><project id="chan_abc" type="project"><thread ts="cmsg_t"></thread></project><system-note>card ${id}: Autonom · Ship automatisch</system-note></wake>`));
    expect(out).toContain("could not be read");
  });

  test("a label in passing, without the card, is no pick", () => {
    card(WAS);
    say(person("Der Audit von gestern war gut"));
    edit();
    expect(contract()).toMatchObject({ source: "fallback", mode: "prompt" });
  });

  test("a label two open cards share is not guessed", () => {
    card(WAS);
    card({ question: "Welcher Name für die Seite?", options: opt("Audit", "Bericht") });
    say(person("Audit"));
    edit();
    expect(contract()).toMatchObject({ source: "fallback", mode: "prompt" });
  });

  test("cards of other questions are no router cards", () => {
    expect(CARDS.routerHeader({ question: "Audit fixen?", options: opt("Audit fixen", "Audit verwerfen") })).toBeNull();
    expect(CARDS.routerHeader({ question: "Wer shippt?", options: opt("Beide mergen, als Alpha", "Noch nicht mergen") })).toBeNull();
    expect(CARDS.routerHeader(ABLAUF)).toBe("Ablauf?");
  });
});

describe("the router's labels fit a card", () => {
  test("every base option of SKILL.md is at most 40 bytes, and its card is recognised", () => {
    const text = fs.readFileSync(SKILL, "utf8").replace(/\r/g, "");
    const block = /```\n(Q1 [\s\S]*?)```/.exec(text)[1];
    const qs = block.split(/\n(?=Q\d )/).map((q) => ({
      header: /header: "([^"]+)"/.exec(q)[1],
      question: /question: "([^"]+)"/.exec(q)[1],
      options: [...q.matchAll(/^\s+\d\. "([^"]+)"/gm)].map((m) => ({ label: m[1].replace(/ \(Recommended\)$/, "") })),
    }));
    expect(qs).toHaveLength(4);
    for (const q of qs) {
      for (const o of q.options) expect(Buffer.byteLength(o.label)).toBeLessThanOrEqual(40);
      expect(CARDS.routerHeader(q)).toBe(q.header);
    }
  });
});
