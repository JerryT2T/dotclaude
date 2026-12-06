/**
 * Static-text regression test for the backlog presence-timeout cron.
 *
 * Red-team R4 (skill restructure PR 2): the presence-timeout cron always
 * carried `shutdown=yes`, even when the do-run router's Q2 was answered
 * "Interaktiv" (the user stays at the PC). A timeout fired while the user was
 * still there would then arm the shutdown watchdog and power the PC down
 * under them. The cron's `shutdown` now follows the router answer.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const runner = readFileSync(join(here, "..", "backlog.md"), "utf8");

function section(text, startHeading, endHeading) {
  const start = text.indexOf(startHeading);
  expect(start, `heading not found: ${startHeading}`).toBeGreaterThan(-1);
  const end = endHeading ? text.indexOf(endHeading, start + 1) : text.length;
  return text.slice(start, end === -1 ? text.length : end);
}

describe("backlog presence-timeout cron — shutdown follows the router's Q2", () => {
  const step1 = section(runner, "## Step 1 — Fetch & Select", "1. **Fetch open milestones");
  const reentry = section(runner, "## Step 0.1", "## Step 1 — Fetch & Select");

  it("the armed cron never hard-codes shutdown=yes", () => {
    const cron = step1.slice(step1.indexOf("CronCreate("), step1.indexOf("```", step1.indexOf("CronCreate(")));
    expect(cron).toContain("RUN_BACKLOG_AUTOSTART: presence timeout");
    expect(cron).not.toMatch(/shutdown=yes/);
    expect(cron).toMatch(/shutdown=<presence default below>/);
  });

  it("Interaktiv → shutdown=no in every arm and re-arm; Autonom → yes until F6 answers", () => {
    expect(step1).toMatch(/\*\*Interaktiv\*\* → `shutdown=no`, in every arm and re-arm/);
    expect(step1).toMatch(/\*\*Autonom\*\* → `shutdown=yes` until F6 "PC danach" is answered/);
    expect(step1).toMatch(/updating `queue`\/`milestones`\/`shutdown`/);
    expect(step1).not.toMatch(/Keep `shutdown=yes` as the\s+timeout default throughout/);
  });

  it("the re-entry uses the cron's value — no forced shutdown on a presence timeout", () => {
    expect(reentry).not.toMatch(/`shutdown=yes` always/);
    expect(reentry).toMatch(/\*\*Interaktiv → `shutdown=no`\*\*, always/);
    expect(reentry).toMatch(/watchdog with the cron's `shutdown` value/);
  });

  it("the summary rule names the router-driven default", () => {
    const rules = runner.slice(runner.indexOf("**Presence phase is timeout-safe**"));
    expect(rules).toMatch(/Interaktiv never shuts down/);
  });
});

// 2026-12-06: a scheduled prompt fires only into an idle session. The presence
// cron was armed "before the first question", but every question was a dialog,
// and an open dialog keeps the turn open — the timeout could not fire while one
// was on screen. After the selection the questions are text with the turn ended.
describe("backlog presence timeout — it can fire: no dialog after the selection", () => {
  const norm = runner.replace(/\r\n/g, "\n");
  const step1 = section(norm, "## Step 1 — Fetch & Select", "1. **Fetch open milestones");
  const reentry = section(norm, "## Step 0.1", "## Step 1 — Fetch & Select");
  const gate = section(norm, "## Step 3 — Gate", "## Step 4 — Per-Issue Lifecycle Loop");

  it("names the rule and where it leaves a dialog", () => {
    expect(step1).toMatch(/\*\*A dialog holds the cron\.\*\* A scheduled prompt fires only into an idle\s+session/);
    expect(step1).toMatch(/\*\*The selection \(step 2\) stays a dialog\.\*\*/);
    expect(step1).toMatch(/\*\*Everything after the selection asks in text and ends its turn\*\*/);
    expect(step1).toMatch(/Never an `AskUserQuestion` after the\s+selection/);
  });

  it("re-arms fresh before a turn ends, so an overdue cron never fires at once", () => {
    expect(step1).toMatch(/\*\*Re-arm fresh before every turn that ends in this phase\*\*/);
    expect(step1).toMatch(/fires the moment the turn ends/);
  });

  it("the re-entry waits for no dialog", () => {
    expect(reentry).toMatch(/\*\*The cron fired, so the session was idle\.\*\*/);
    expect(reentry).not.toMatch(/Pending-question guard|re-arm a fresh\s+one-shot cron/);
    expect(step1).not.toMatch(/pending-question guard/);
  });

  it("the permission audit and the start gate of Step 3 are text questions", () => {
    expect(gate).toMatch(/\*\*The audit's question is asked in text here\*\*/);
    expect(gate).toMatch(/\*\*Permissions\?\*\* Diese MCP-Tools wurden zuletzt genutzt, sind aber nicht erlaubt\./);
    expect(gate).toMatch(/Ohne Antwort starte ich um <HH:MM> ohne neue Regeln\./);
    // never auto-apply: the timeout applies no rule
    expect(gate).toMatch(/nothing is ever applied without the user's\s+word/);
    // the reply turn re-arms first: the old cron must not fire when that turn ends (ship review)
    expect(gate).toMatch(/A reply → first re-arm the cron/);
    expect(gate).toMatch(/no\s+gate reason → `CronDelete` this cron and start the loop at once/);
    expect(gate).toMatch(/autonomous mode Step 4b's — \*\*in text, never as a\s+dialog\*\*/);
  });
});
