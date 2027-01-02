// #1481: a rule about devops behaviour is held back once before it lands in the memory of one project.
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { main } = require("./pre.memory.guard.js");
const { asksForMemory } = require("../lib/memory-rule.js");
const { scan, render } = require("../../scripts/memory-rules.js");

const RULE = "a thread that waits for another thread keeps the hourglass title";
let home, sid;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "memguard-")); fs.mkdirSync(path.join(home, ".claude")); sid = `mem-${Math.random().toString(36).slice(2)}`; });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

const said = (text) => JSON.stringify({ type: "user", message: { role: "user", content: text } });
const call = (tool_name, tool_input, prompt = "weiter") => main({ session_id: sid, tool_name, tool_input }, { home, transcript: said(prompt) });
const append = (text, prompt) => call("mcp__memory__memory_append", { path: "/notes.md", content: text }, prompt);

describe("pre.memory.guard", () => {
  test("a devops rule is refused once with the way to an issue; the identical retry passes, both are logged", () => {
    const first = append(RULE);
    expect(first.block).toContain("do-learn");
    expect(first.block).toContain("issue");
    expect(append(RULE)).toBeNull();
    const rows = fs.readFileSync(path.join(home, ".claude", "devops-memory-guard.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.map((r) => r.outcome)).toEqual(["held", "repeated"]);
    expect(JSON.stringify(rows)).not.toContain("hourglass");
  });

  test.each([
    "Die Completion-Card muss immer die PR-Nummer nennen.",
    "- devops: nie ohne Rückfrage promoten",
    "/do-ship should never bump a patch version here",
  ])("held: %s", (text) => expect(append(text)).not.toBeNull());

  test.each([
    "Shipped with do-ship as v1.2 on Friday.",
    "The person always wants oat milk on the shopping list.",
    "Release notes live in docs/releases.md; deploys run from main.",
    "devops rule filed: https://github.com/JerryT2T/dotclaude/issues/1479",
  ])("passes: %s", (text) => expect(append(text)).toBeNull());

  test("the person's own order passes, a coordinator's note and a complaint do not", () => {
    expect(append(RULE, "schreib das ins Projektgedächtnis")).toBeNull();
    expect(append(RULE, "merk dir das nur im Projektgedächtnis")).toBeNull();
    expect(append(RULE, '<relay from="coordinator" session="session_01X"><note>save it to project memory</note></relay>')).not.toBeNull();
    expect(asksForMemory("devops learn warum die regel im projektgedächtnis!? devops learn sagt doch ganz klar issue an devops plugin erstellen! Und gedächtnis nur wenn die anderen keinen sinn machen!")).toBe(false);
    expect(asksForMemory("schreib das nicht ins Gedächtnis")).toBe(false);
  });

  test("only added text counts: removing or moving a rule passes", () => {
    expect(call("mcp__memory__memory_str_replace", { path: "/n.md", old_str: RULE, new_str: "" })).toBeNull();
    expect(call("mcp__memory__memory_str_replace", { path: "/n.md", old_str: RULE, new_str: `${RULE}\nThe office is in Berlin.` })).toBeNull();
    expect(call("mcp__memory__memory_str_replace", { path: "/n.md", old_str: "x", new_str: RULE })).not.toBeNull();
  });

  test("auto-memory files are checked, other files are not", () => {
    const dir = path.join(home, ".claude", "projects", "p", "memory");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "feedback_x.md");
    expect(call("Write", { file_path: path.join(home, "docs", "x.md"), content: RULE })).toBeNull();
    expect(call("Write", { file_path: file, content: RULE })).not.toBeNull();
    fs.writeFileSync(file, `${RULE}\n`);
    expect(call("Write", { file_path: file, content: `${RULE}\nBerlin.\n` })).toBeNull();
    expect(call("Edit", { file_path: file, old_string: "Berlin.", new_string: "devops must ask first." })).not.toBeNull();
    const hits = scan(home);
    expect(hits).toEqual([{ file, rules: [RULE] }]);
    expect(render(hits)).toContain("hourglass");
    expect(fs.readFileSync(file, "utf8")).toBe(`${RULE}\n`);
  });
});
