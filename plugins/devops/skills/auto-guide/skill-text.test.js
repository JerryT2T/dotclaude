import { describe, test, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8").replace(/\r\n/g, "\n");
const skill = read("skills/auto-guide/SKILL.md");
const recovery = read("skills/auto-guide/deep-knowledge/recovery.md");
const part = (text, from, to) => { const a = text.indexOf(from); expect(a).toBeGreaterThan(-1); return text.slice(a, text.indexOf(to, a + from.length)); };

// #1470: a cloud thread can hold tools that drive the user's Edge, without the upload the panel needs.
describe("the web guide in a cloud session", () => {
  const step3 = part(skill, "## Step 3", "## Step 4");

  test("the offered tools decide, not the container alone", () => {
    expect(step3).toMatch(/No `mcp__claude-in-chrome__\*` tool:[\s\S]*Start a session on\s+their computer/);
    expect(step3).toMatch(/They are there:[\s\S]*real Edge/);
  });

  test("a missing panel is said before the first browser action, and its section exists", () => {
    expect(step3).toMatch(/\*\*before the first browser action\*\* say\s+so in one line/);
    expect(step3).toContain("§ Without the panel");
    const section = part(recovery, "## Without the panel", "\n## ");
    expect(section).toMatch(/A secret never goes through the chat/);
    expect(section).toMatch(/no `guide active`/);
  });

  test("the cloud session text agrees", () => {
    const { rules } = require("../../hooks/session-start/ss.cloud.rules.js");
    const text = rules({ thread: true, pluginRoot: "/p" });
    expect(text).not.toMatch(/Edge and computer-use do not exist/);
    expect(text).toMatch(/Offered `mcp__claude-in-chrome__\*` tools drive the person's own Edge/);
  });
});

// #1471: only the tab the user goes on in is left.
describe("tabs that are no longer needed", () => {
  const rule = part(read("deep-knowledge/browser-tool-strategy.md"), "6. **Close what is no longer needed.**", "\n## ");

  test("the Edge rules say when to close, and what stays", () => {
    expect(rule).toContain("tabs_close_mcp");
    expect(rule).toMatch(/Only tabs this session created/);
    expect(rule).toMatch(/something unfinished[\s\S]*name it and leave it/);
  });

  test("the guide points there and may close tabs", () => {
    expect(part(skill, "## Step 6", "## Step 7")).toContain("§ Edge rules 6");
    expect(skill.match(/^allowed-tools:.*$/m)[0]).toContain("mcp__claude-in-chrome__tabs_close_mcp");
    expect(skill.match(/^ToolSearch: select:.*$/m)[0]).toContain("mcp__claude-in-chrome__tabs_close_mcp");
  });
});

// #1476: a payment took the panel away, the user closed the tab, and Claude slept on.
test("a sleeping guide looks after a step that left the site", () => {
  const recovery = read("skills/auto-guide/deep-knowledge/recovery.md");
  expect(part(recovery, "## Sleeping", "### Looking after")).toMatch(/leave the site[\s\S]*--check 2[\s\S]*`CHECK <key>` \(exit 5\)/);
  const look = part(recovery, "### Looking after a step elsewhere", "## Resuming");
  expect(look).toMatch(/tab is gone[\s\S]*open no new tab[\s\S]*guide clear/);
  expect(look).toMatch(/No screenshot/);
  expect(look).toMatch(/a last `listen` with\s+`--no-watch`/); // else a look every 5 min for a day
  expect(look).toMatch(/Never `W guide active` for a look/);
});

// 2027-01-02: a reload took the panel away while Claude slept, and only „weiter" in the chat brought it back.
test("a sleeping guide puts a vanished panel back by itself", () => {
  expect(part(recovery, "## Sleeping", "### Panel gone")).toMatch(/`GONE <key>` \(exit 6\)[^\n]*§ Panel gone while asleep/);
  const gone = part(recovery, "### Panel gone while asleep", "### Looking after");
  expect(gone).toMatch(/may not touch \(a payment or bank page[\s\S]*nothing is loaded\s+there and nothing read/);
  expect(gone).toMatch(/`W guide active` and LISTEN/);
  expect(gone).toMatch(/sleep again at once/);
});

// #1475: nobody has to ask for the voucher search.
test("a purchase route tries vouchers before the payment step", () => {
  expect(part(skill, "## Step 2", "## Step 3")).toMatch(/A purchase\*\* always gets a step[\s\S]*deep-knowledge\/checkout\.md/);
  const checkout = read("skills/auto-guide/deep-knowledge/checkout.md");
  expect(checkout).toMatch(/\*\*before\*\* the step with `why: "payment"`/);
  expect(checkout).toMatch(/masked code[\s\S]*never guessed/);
});
