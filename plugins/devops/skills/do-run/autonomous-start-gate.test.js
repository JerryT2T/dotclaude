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

  test("the gate keeps its timeout safety: cron before the question, both options, re-arm", () => {
    expect(gate.indexOf("CronCreate")).toBeGreaterThan(-1);
    expect(gate.indexOf("CronCreate")).toBeLessThan(gate.indexOf("AskUserQuestion"));
    expect(gate).toContain("AUTONOMOUS_AUTOSTART:");
    expect(gate).toMatch(/<Grund aus 4a, eine Zeile>/);
    expect(gate).toContain('label: "Jetzt starten"');
    expect(gate).toContain('label: "Später starten"');
    expect(resolve).toMatch(/CronDelete\(\$TIMEOUT_JOB_ID\)/);
    expect(resolve).toMatch(/Re-arm guard/);
  });

  test("the autostart handler (Step 0.1) still exists for the gate path", () => {
    const autostart = section(AUTO, "## Step 0.1", "## Step 0.2");
    expect(autostart).toMatch(/3-minute timeout of the Step 4b start gate firing/);
    expect(autostart).toMatch(/Pending-question guard/);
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

  test("burn.md asks its one question in the first minute, cron before the question", () => {
    const one = section(BURN, "## Step 1 — The one question, in the first minute", "## Step 2");
    expect(one.indexOf("CronCreate")).toBeGreaterThan(-1);
    expect(one.indexOf("CronCreate")).toBeLessThan(one.indexOf("ONE `AskUserQuestion` call"));
    expect(one).toMatch(/"🔴 PC ausmachen \(Recommended\)"/u);
    expect(one).toMatch(/Ohne Antwort in einer Minute: PC ausmachen/);
    expect(one).toMatch(/"Sofort autonom \(Recommended\)"/);
    expect(one).toMatch(/"Erst ~10 Min\. klären"/);
    expect(one).toMatch(/`askPc: false` → the PC decision of this evening exists already/);
    expect(section(BURN, "## Step 0.3 — Autostart", "## Step 0.5")).toMatch(/No question, now or\s+later/);
  });

  test("burn.md and the composite prompt say the frame opens no start gate under burn", () => {
    const frame = section(BURN, "## Step 3 — Run", "## Rules");
    expect(frame).toMatch(/\| Step 4 \(start gate\) \| never opened: Step 1 was the gate/);
    expect(frame).toMatch(/no 4e resume cron, no 5\.0 fail-safe timer/);
    expect(COMPOSITE).toMatch(/under burn it opens no\s+start gate \(burn Step 1 was the gate\)/);
    for (const text of [BURN, COMPOSITE]) expect(text).not.toMatch(/reason G3|3-minute start\s+confirmation/);
  });
});
