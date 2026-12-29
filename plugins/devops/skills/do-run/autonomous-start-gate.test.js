import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Benchmark item 8 (2026-09-27): a clean autonomous run starts without a
// second "start now?" click — the router's "Autonom" answer and the granted
// permissions already are that decision. The start gate with its 3-minute
// autostart stays for the cases where the user has something new to see.
const here = path.dirname(fileURLToPath(import.meta.url));
const read = (...p) => fs.readFileSync(path.join(here, ...p), "utf8");
const AUTO = read("modes", "autonomous.md");
const BACKLOG = read("modes", "backlog.md");
const BURN = read("modes", "burn.md");
const COMPOSITE = read("modes", "burn", "deep-knowledge", "composite-prompt.md");

function section(text, start, end) {
  const a = text.indexOf(start);
  expect(a, `heading not found: ${start}`).toBeGreaterThan(-1);
  const b = end ? text.indexOf(end, a + 1) : -1;
  return text.slice(a, b === -1 ? text.length : b);
}

describe("autonomous Step 4 — direct start unless a gate reason applies", () => {
  const decide = section(AUTO, "### 4a — Decide", "### 4b");
  const gate = section(AUTO, "### 4b — Start gate", "### 4c");
  const resolve = section(AUTO, "### 4c — Resolve", "### 4d");

  test("the gate reasons are a closed table: failed priming, tools that will prompt", () => {
    expect(decide).toMatch(/\| G1 \| A priming is not granted: a Step 3e line is neither `\[OK\]` nor `\[--\]`/);
    expect(decide).toMatch(/\| G2 \| Tools will still prompt during the run: Step 0\.7 applied fewer rules than it suggested, or `tamper_protected_writes` is non-empty/);
    expect(decide).not.toMatch(/\| G[34] /);
    expect(decide).toMatch(/no reason → direct start; one reason → gate/);
    expect(decide).toMatch(/Never open\s+the gate "to be safe" without a reason from the table, and never skip it\s+when one applies/);
  });

  test("the checklist is shown in both paths", () => {
    expect(decide).toMatch(/Show the Step 3e checklist first, in both cases/);
  });

  test("direct start: one line, no autostart cron, resume + watchdog armed, lockout on", () => {
    expect(decide).toContain('**"Alle Berechtigungen erteilt — starte jetzt autonom."**');
    expect(decide).toMatch(/Arm no autostart\s+cron/);
    expect(decide).toMatch(/If `\$AUTO_RESUME=yes`, arm the resume\s+cron now \(Step 4e\)/);
    expect(decide).toMatch(/Arm the watchdog \(Step 4d\), then go to Step 5/);
    expect(decide).toMatch(/Post-Confirmation Lockout is active from this line on/);
  });

  // 2026-12-06: a scheduled prompt fires only into an idle session, and an open
  // AskUserQuestion keeps the turn open — the gate's dialog held its own
  // three-minute autostart until somebody answered. The gate asks in text now.
  test("the gate keeps its timeout safety: cron first, then the question in text with the turn ended", () => {
    const cron = gate.indexOf("CronCreate");
    const ask = gate.search(/\*\*ask in text, never as a\s+dialog\*\*/);
    expect(cron).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(cron);
    expect(gate).toContain("AUTONOMOUS_AUTOSTART:");
    expect(gate).toMatch(/a scheduled\s+prompt fires only into an idle session/);
    expect(gate).toMatch(/the turn's\s+\*\*last text\*\* and end the turn/);
    expect(gate).not.toMatch(/header: "Start"|label: "/);
    expect(gate).toMatch(/\*\*Start\?\*\* <Grund aus 4a, eine Zeile>\./);
    expect(gate).toMatch(/1 · Jetzt starten \(Standard\)/);
    expect(gate).toMatch(/2 · Später starten/);
    expect(gate).toMatch(/Ohne Antwort starte ich um <HH:MM> automatisch\./);
    expect(resolve).toMatch(/The next prompt is the user's reply or the cron/);
    expect(resolve).toMatch(/CronDelete\(\$TIMEOUT_JOB_ID\)/);
    // any reply that is not the start re-arms: a question never lets the old timer run out under the user
    expect(resolve).toMatch(/\*\*"Später starten"\*\* \("2", or any other reply: a question, a remark\)/);
    expect(resolve).toMatch(/\*\*No dialog while the autostart is armed\.\*\*/);
    expect(resolve).not.toMatch(/Re-arm guard/);
  });

  // 4d is "always armed", yet the two starts behind the gate named only the
  // resume cron and then went to Step 5: no net under the run nobody watches.
  test("every start arms the watchdog, also the timeout and \"Jetzt starten\"", () => {
    const autostart = section(AUTO, "## Step 0.1", "**With `gate=bedtime`**");
    expect(autostart).toMatch(/Arm the\s+watchdog\s+\(Step 4d\)/);
    const start = section(resolve, '- **"Jetzt starten"**', '- **"Später starten"**');
    expect(start).toMatch(/Arm the\s+watchdog\s+\(Step 4d\)/);
  });

  // The backlog registered by the autonomous text (AUTONOMOUS-DONE.flag) and
  // wrote BACKLOG-DONE.flag: the watchdog would have acted on a finished run.
  test("backlog registers the flag it writes, and the resume scan knows it as done", () => {
    expect(BACKLOG).toMatch(/`register "\$PWD\/BACKLOG-DONE\.flag"/);
    expect(section(AUTO, "## Step 0.2", "## Step 0.5")).toMatch(/`AUTONOMOUS-DONE\.flag`\s+or `BACKLOG-DONE\.flag`/);
  });

  test("the autostart handler (Step 0.1) starts at once — a cron that fired met no open dialog", () => {
    const autostart = section(AUTO, "## Step 0.1", "## Step 0.2");
    expect(autostart).toMatch(/3-minute timeout of the Step 4b start gate firing/);
    expect(autostart).toMatch(/\*\*The cron fired, so nobody answered\.\*\*/);
    expect(autostart).toMatch(/A scheduled prompt reaches only an\s+idle session/);
    for (const text of [AUTO, BACKLOG]) expect(text).not.toMatch(/Pending-question guard|pending-question guard|Autostart verschoben/);
  });

  test("every place that arms on the start names the direct start too", () => {
    expect(AUTO).not.toMatch(/after confirming "Jetzt starten"/);
    expect(AUTO).toMatch(/direct start \(Step 4a\), "Jetzt starten" \(Step 4c\) or auto-start \(Step 0\.1\) — via Step 4e/);
    expect(AUTO).toMatch(/Armed at the direct start \(Step 4a\), "Jetzt starten" \(Step 4c\) or on auto-start/);
    expect(AUTO).toMatch(/\*\*Once the run has started — direct start \(Step 4a\), "Jetzt starten" or the autostart — ZERO user interaction is allowed\.\*\*/);
  });
});

// 2026-12-06: a burn is the last prompt before the user leaves. Its own Step 1
// is the gate — one question call, a one-minute autostart — so the autonomous
// start gate with its three minutes never opens on top of it.
describe("a burn never opens the autonomous start gate — its own Step 1 was the gate", () => {
  test("Step 4 names the burn case with the same test as Step 5, and opens nothing", () => {
    const step4 = section(AUTO, "## Step 4 — Start", "### 4b");
    expect(step4).toMatch(/\*\*Under burn\*\* \(the task is burn's composite prompt and `BURN-STATE\.json`\s+exists\) this step opens no gate and arms neither 4e nor 5\.0/);
    expect(step4).toMatch(/A burn never reaches the gate/);
    expect(AUTO).not.toMatch(/Burn-Plan oben/);
    expect(AUTO).toMatch(/\*\*Under burn\*\* \(the task is burn's composite prompt and `BURN-STATE\.json`\s+exists\), add `--burn=/);
  });

  test("burn.md asks its one question in the first minute — in text, cron first, turn ended", () => {
    const one = section(BURN, "## Step 1 — The one question, in the first minute", "## Step 2");
    // An open AskUserQuestion keeps the turn open and a cron fires only into an
    // idle session: a dialog nobody answers would hold the burn all night
    // (redteam 11, 2026-12-06). So: the cron, then the question as the last text.
    expect(one).toMatch(/\*\*Ask in text, never as a dialog\.\*\*/);
    expect(one).toMatch(/a cron fires only into an idle session/);
    expect(one.indexOf("CronCreate")).toBeGreaterThan(-1);
    expect(one.indexOf("CronCreate")).toBeLessThan(one.indexOf("the turn's **last text** and end the turn"));
    expect(one).not.toMatch(/ONE `AskUserQuestion` call|header: "PC danach"/);
    expect(one).toMatch(/1 · 🔴 PC ausmachen \(Standard\)/u);
    expect(one).toMatch(/2 · 🟢 PC anlassen/u);
    // both options name where the week ends up — the start line is read by nobody who left
    expect(one).toMatch(/bringt die Woche auf \{100 − ifPcOff\.keepPct\} %/);
    expect(one).toMatch(/bis die Woche bei \{100 − ifPcOn\.keepPct\} % steht/);
    expect(one).toMatch(/Ohne Antwort starte ich um \{autostart\.fireAtLocal\} mit dem Standard/);
    expect(one).toMatch(/a · Sofort autonom \(Standard\)/);
    expect(one).toMatch(/b · Erst ~10 Min\. klären/);
    expect(one).toMatch(/`pc` set → the PC decision of this evening exists already/);
    expect(one).toMatch(/`pcPending: true` → another burn session is asking this minute: do not\s+ask/);
    expect(one).toMatch(/\*\*An answer after the start still counts\.\*\*/);
    const auto = section(BURN, "## Step 0.3 — Autostart", "## Step 0.5");
    expect(auto).toMatch(/No question, now or\s+later/);
    expect(auto).toMatch(/a\s+session with an open question dialog is not idle, and its crons wait/);
  });

  test("burn.md and the composite prompt say the frame opens no start gate under burn", () => {
    const frame = section(BURN, "## Step 3 — Run", "## Rules");
    expect(frame).toMatch(/\| Step 4 \(start gate\) \| never opened: Step 1 was the gate/);
    expect(frame).toMatch(/no 4e resume cron, no 5\.0 fail-safe timer/);
    expect(COMPOSITE).toMatch(/under burn it opens no\s+start gate \(burn Step 1 was the gate\)/);
    for (const text of [BURN, COMPOSITE]) expect(text).not.toMatch(/reason G3|3-minute start\s+confirmation/);
  });
});

// 2026-12-06: the bedtime round ("gute Nacht") was a dialog with a documented
// limit — "an unanswered base call waits". The user who says good night is the
// one most likely to be gone before the dialog shows, so the run never started.
// The round is text now: cron first, turn ended, the reply or the cron resolves.
describe("the bedtime round is text with an autostart — never a dialog", () => {
  const norm = (s) => s.replace(/\r\n/g, "\n");
  const SKILL = norm(read("SKILL.md"));
  const QUESTIONS = norm(read("deep-knowledge", "questions.md"));
  const round = section(QUESTIONS, "## Bedtime round");
  const auto = norm(AUTO);

  test("the router's preset row and Step 3 send the round to text", () => {
    const presets = section(SKILL, "## Step 1", "## Step 2");
    expect(presets).toMatch(/\*\*The round is text, never a dialog\*\*/);
    expect(presets).toContain("`deep-knowledge/questions.md` § Bedtime round");
    expect(presets).not.toMatch(/the base call gets the 3-minute autostart/);
    expect(section(SKILL, "## Step 3 — Base call", "## Step 4")).toMatch(/Under\s+`sleep` this call is never opened/);
  });

  test("the known limit is gone and the reason is named", () => {
    expect(QUESTIONS).not.toMatch(/Known limit: an unanswered base call waits/);
    expect(round).toMatch(/\*\*text\s+with a 3-minute autostart, never a dialog\*\*/);
    expect(round).toMatch(/a scheduled prompt fires only into an idle session/);
  });

  test("cron first, then the round as the turn's last text, then reply or cron", () => {
    const arm = round.indexOf("**Arm the autostart first.**");
    const ask = round.indexOf("**Ask as the turn's last text, then end the turn.**");
    const resolve = round.indexOf("**Resolve.**");
    expect(arm).toBeGreaterThan(-1);
    expect(ask).toBeGreaterThan(arm);
    expect(resolve).toBeGreaterThan(ask);
    expect(round).toMatch(/Ohne Antwort starte ich um <HH:MM> mit dem Standard\./);
    expect(round).toMatch(/\*\*A reply that asks instead of answering\*\* → answer in text, re-arm the\s+cron fresh/);
    expect(round).toMatch(/\*\*No dialog while the autostart is armed, and none after it\.\*\*/);
  });

  test("a timeout switches nothing on: the first option of every question is the Standard", () => {
    // the rule covers every question that can appear (F5, Durchgänge included), the block shows three
    expect(round).toMatch(/In each question the first option carries\s+`\(Standard\)` instead of `\(Recommended\)`/);
    expect(round).toMatch(/desktop=no, shutdown=no, autoResume=yes, ship=manual/);
    expect(round).toMatch(/no shutdown, no desktop takeover, no burn/);
    expect(round).toMatch(/a · Prompt umsetzen \(Standard\)/);
    expect(round).toMatch(/a · Ship manuell \(Standard\)/);
    expect(round).toMatch(/a · 🟢 PC anlassen · ➕ Resume \(Standard\)/u);
    expect(round).not.toMatch(/PC ausmachen \(Standard\)/);
    expect(round).not.toMatch(/\(Recommended\) —/);
  });

  test("the autostart prompt arms the run contract through the machine-prompt parser", async () => {
    const { createRequire } = await import("node:module");
    const RC = createRequire(import.meta.url)("../../hooks/lib/run-contract.js");
    const prompt = round.match(/^\s*(AUTONOMOUS_AUTOSTART: bedtime timeout[^\n]+)$/m);
    expect(prompt, "autostart prompt template").toBeTruthy();
    const fields = RC.parseMachinePrompt(prompt[1].replace("<prompt|audit>", "prompt").replace("<on|off>", "off"));
    expect(fields).toMatchObject({ mode: "prompt", flow: "autonomous", ship: "manual", passes: ["harden", "polish"], strict: false });
    expect(RC.parseMachinePrompt(prompt[1].replace("<prompt|audit>", "audit")).mode).toBe("audit");
    expect(prompt[1]).toMatch(/gate=bedtime\./);
    expect(prompt[1]).toMatch(/shutdown=no, autoResume=yes/);
    // a reply has no machine prompt behind it: the router arms through the CLI
    expect(round).toMatch(/run-contract\.js" arm --mode <prompt\|audit\|backlog>\s+--flow autonomous --ship <auto\|manual> --passes harden,polish/);
  });

  test("autonomous mode asks nothing under sleep: handler, permission audit, start gate", () => {
    const handler = section(auto, "## Step 0.1", "## Step 0.2");
    expect(handler).toMatch(/\*\*With `gate=bedtime`\*\* the prompt is the timeout of the router's bedtime\s+round/);
    expect(handler).toMatch(/skip only\s+Steps 1–2 and continue with Step 0\.7/);
    expect(section(auto, "## Step 0.7", "## Step 1 —")).toMatch(/\*\*Under `sleep`\*\* \(the router's bedtime round, answered or timed out\) ask\s+nothing and apply nothing/);
    const step4 = section(auto, "## Step 4 — Start", "### 4b");
    expect(step4).toMatch(/\*\*Under `sleep`\*\* \(the router's bedtime round\) this step opens no gate/);
    expect(step4).toMatch(/Neither does a run\s+under `sleep`/);
  });

  test("a backlog preset uses the presence cron as the round's autostart, without a shutdown", () => {
    expect(round).toMatch(/A backlog\s+preset → the autostart is backlog mode's presence cron instead/);
    // armed before the round is written: a round nobody answers must still start the backlog (ship review)
    expect(round).toMatch(/fetch, trust gate and cron arm \*\*now, before\s+this round is written\*\*/);
    const step1 = section(norm(BACKLOG), "## Step 1 — Fetch & Select", "1. **Fetch open milestones");
    expect(step1).toMatch(/The router's bedtime round \(`sleep`[\s\S]*?its Standard counts until a\s+reply names another option: `shutdown=no`/);
    expect(step1).toMatch(/the selection \(step 2\) opens only after a reply to it/);
  });

  test("nothing left to do and the mid-run comment ask in text too", () => {
    expect(round).toMatch(/\*\*Nothing left to do\*\* \("Rest machen wir morgen"\) → no run, so no autostart:\s+ask F6 alone, as the turn's last text/);
    expect(round).toMatch(/Without a reply the PC stays on and nothing is armed/);
    expect(round).toMatch(/\*\*Mid-run comment\.\*\*[\s\S]*as the turn's last text — the\s+running work wakes the session again, a dialog would hold it/);
  });
});
