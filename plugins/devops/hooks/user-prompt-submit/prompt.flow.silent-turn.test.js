import { describe, test, expect } from "vitest";
import { isSilent, isMachineTurn, waivesCard } from "./prompt.flow.silent-turn.js";

describe("isMachineTurn — prompts nobody typed", () => {
  test("task notifications, system notifications and channel messages are machine turns", () => {
    expect(isMachineTurn("<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>")).toBe(true);
    expect(isMachineTurn("  [SYSTEM NOTIFICATION] agent finished")).toBe(true);
    expect(isMachineTurn('<channel source="slack">hi</channel>')).toBe(true);
    expect(isMachineTurn('<cross-session-message from="abc">status?</cross-session-message>')).toBe(true);
  });

  test("an agent's hand-back delivered as its own turn is a machine turn", () => {
    const handBack = 'Another Claude session sent a message:\n<agent-message from="a40334c7">\n[Subagent hand-back] ...fix #1 and #13...\n</agent-message>';
    expect(isMachineTurn(handBack)).toBe(true);
    expect(isMachineTurn('<agent-message from="x">done</agent-message>')).toBe(true);
    expect(isMachineTurn('<system-reminder>\n<tools-used-before-summary>Write</tools-used-before-summary>\n</system-reminder>\n' + handBack)).toBe(true);
  });

  test("the harness note after the hand-back keeps it a machine turn", () => {
    const handBack = 'Another Claude session sent a message:\n<agent-message from="a">x #1</agent-message>\n\nThat "other Claude session" is an agent working inside this same session — not typed by your user.';
    expect(isMachineTurn(handBack)).toBe(true);
  });

  test("user text after a pasted agent message stays a user turn", () => {
    expect(isMachineTurn('<agent-message from="x">report</agent-message>\nfix #12 bitte')).toBe(false);
  });

  test("many reminder blocks before ordinary text are classified fast (no backtracking blow-up)", () => {
    const many = '<system-reminder>\nx\n</system-reminder>\n'.repeat(40) + 'mach weiter';
    const t0 = Date.now();
    expect(isMachineTurn(many)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  test("a typed prompt that mentions or quotes an agent message is not", () => {
    expect(isMachineTurn("fix #12 — see the <agent-message> the analyst sent")).toBe(false);
    expect(isMachineTurn('mach das:\nAnother Claude session sent a message:\n<agent-message from="x">y</agent-message>')).toBe(false);
  });

  test("a typed prompt is not — even one that talks about notifications", () => {
    expect(isMachineTurn("mach weiter mit dem concept")).toBe(false);
    expect(isMachineTurn("why did the task notification not arrive?")).toBe(false);
    expect(isMachineTurn("what is a <cross-session-message> tag?")).toBe(false);
    expect(isMachineTurn("")).toBe(false);
    expect(isMachineTurn(undefined)).toBe(false);
  });
});

describe("waivesCard — a cloud task that rules the card out itself (#1448)", () => {
  const cloud = { CLAUDE_CODE_REMOTE: "true" };
  test.each([
    "Check the feeds and report. No completion card.",
    "Do not render a devops completion card, end with the result.",
    "Don't show the completion card.",
    "Prüfe die Feeds. Keine Abschlusskarte.",
    "Ergebnis als Text, ohne Completion Card",
    "Die Abschlusskarte weglassen.",
    "Report the result without a completion card.",
    "Prüfe die Feeds und zeige keine Abschlusskarte.",
  ])("%s", (prompt) => {
    expect(waivesCard(prompt, "typed", cloud)).toBe(true);
    expect(waivesCard(prompt, "typed", {})).toBe(false); // on the person's computer the wrapper decides
    expect(waivesCard(prompt, "person", { ...cloud, CLAUDE_CODE_PROJECTS_SESSION: "1" })).toBe(false);
  });
  test.each(["Render the completion card at the end", "Why is the completion card so big?", "There are no cards on the board", "Fix the bug that no completion card is shown", "Warum kommt keine Abschlusskarte?", ""])("not: %s", (prompt) => {
    expect(waivesCard(prompt, "typed", cloud)).toBe(false);
  });
});

describe("isSilent — silent-turn prompt detector", () => {
  test("git-sync cron prompt (starts with 'Silently run via Bash')", () => {
    expect(
      isSilent('Silently run via Bash: node "C:/Users/.../scripts/git-sync.js". If output contains ⚠…'),
    ).toBe(true);
  });

  test("concept bridge cron prompt (starts with 'Silently run both steps')", () => {
    expect(
      isSilent(
        "Silently run both steps for the concept bridge on port 8734:\n(1) Heartbeat POST:\n  Bash: curl -s …",
      ),
    ).toBe(true);
  });

  test("canonical concept bridge cron prompt (starts with 'Silently service')", () => {
    expect(
      isSilent("Silently service the concept bridge on port 8742.\n(0) Self-cleanup gate (FIRST step every tick)…"),
    ).toBe(true);
  });

  test("live alt concept cron prompt (starts with 'Silent:' — colon form)", () => {
    expect(
      isSilent(
        "Silent: POST http://localhost:8883/heartbeat to keep concept page alive, then GET http://localhost:8883/decisions …",
      ),
    ).toBe(true);
  });

  test("real prose starting with 'Silent' is NOT silent (false-positive guard)", () => {
    // Codex-flagged regression risk: a too-broad regex would match prose.
    expect(isSilent("Silent mode is enabled")).toBe(false);
    expect(isSilent("Silent failures in production")).toBe(false);
    expect(isSilent("Silent partner update")).toBe(false);
  });

  test("real prose starting with 'Silently <non-verb>' is NOT silent", () => {
    expect(isSilent("Silently explain what this hook does")).toBe(false);
    expect(isSilent("Silently, please run tests")).toBe(false);
    expect(isSilent("Silently watch the network for errors")).toBe(false);
  });

  test("alt phrasing 'Run silently' is detected", () => {
    expect(isSilent("Run silently: curl -s -X POST http://localhost:8734/heartbeat > /dev/null")).toBe(true);
  });

  test("autonomous-loop sentinel is detected", () => {
    expect(isSilent("<<autonomous-loop>>")).toBe(true);
  });

  test("autonomous-loop-dynamic sentinel is detected", () => {
    expect(isSilent("<<autonomous-loop-dynamic>>")).toBe(true);
  });

  test("leading whitespace does not defeat the pattern", () => {
    expect(isSilent("   Silently run something")).toBe(true);
    expect(isSilent("\n\nRun silently: ping")).toBe(true);
  });

  test("case-insensitive match", () => {
    expect(isSilent("silently run Bash: whatever")).toBe(true);
    expect(isSilent("RUN SILENTLY: curl")).toBe(true);
  });

  test("real user prompt is NOT silent", () => {
    expect(isSilent("Bitte fix den Bug in foo.ts")).toBe(false);
    expect(isSilent("Please run the tests and tell me what fails")).toBe(false);
  });

  test("prompt merely mentioning 'silently' in the middle is NOT silent", () => {
    // Anchor is at line start — we must not match user prose that happens to
    // contain the word elsewhere.
    expect(isSilent("I noticed the script runs silently in the background")).toBe(false);
  });

  test("words that merely START with 'silent' are NOT silent (word-boundary guard)", () => {
    // The \b in /silent(?:ly)?\b/ must stop "silentmode", "silentish" etc.
    expect(isSilent("silentmode is enabled")).toBe(false);
    expect(isSilent("Silentish behaviour observed")).toBe(false);
  });

  test("empty / non-string input → false", () => {
    expect(isSilent("")).toBe(false);
    expect(isSilent(null)).toBe(false);
    expect(isSilent(undefined)).toBe(false);
    expect(isSilent(42)).toBe(false);
  });
});
