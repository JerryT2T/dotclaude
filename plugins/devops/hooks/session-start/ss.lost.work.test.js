import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { lostWork } = require("../lib/lost-work.js");
const { buildContext } = require("./ss.lost.work.js");

// #1472: a reboot ends the background work a card promised to report on.
const BOOT = Date.parse("2026-12-30T10:57:00Z");
const BEFORE = "2026-12-29T12:41:00Z";
const AFTER = "2026-12-30T12:14:00Z";
const card = (input, timestamp = BEFORE) => ({ type: "assistant", timestamp, message: { role: "assistant", content: [{ type: "tool_use", id: "c", name: "mcp__plugin_devops_dotclaude__render_completion_card", input }] } });
const launch = (out) => ({ type: "user", timestamp: BEFORE, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "b", content: `Command running in background with ID: x1. Output is being written to: ${out}. You will be notified when it completes.` }] } });
const say = (timestamp) => ({ type: "assistant", timestamp, message: { role: "assistant", content: [{ type: "text", text: "ok" }] } });

let dir, file;
const write = (...entries) => fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
const lost = () => lostWork(file, { bootMs: BOOT });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "lost-work-")); file = path.join(dir, "s.jsonl"); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("ss.lost.work", () => {
  test("a card with pending work before the boot: names and output file, also when the resume already wrote the prompt", () => {
    const out = "C:\\Users\\x\\tasks\\x1.output";
    write(launch(out), card({ pending: [{ name: "npm test", kind: "task", doing: "Testkette" }, "lint"] }), say(BEFORE), { type: "user", timestamp: AFTER, message: { role: "user", content: "weiter" } });
    expect(lost()).toEqual({ names: ["npm test: Testkette", "lint"], at: Date.parse(BEFORE), outputs: [out], ended: 0 });
    const text = buildContext(lost());
    expect(text).toContain("- npm test: Testkette");
    expect(text).toContain(out);
    expect(text).toMatch(/opens with ONE line/);
  });

  test("pending as a JSON string counts too", () => {
    write(card({ pending: '[{"name":"build"}]' }));
    expect(lost().names).toEqual(["build"]);
  });

  test("work that reported back before the boot is not lost", () => {
    const done = (id) => ({ type: "user", timestamp: BEFORE, message: { role: "user", content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });
    write(done("old"), card({ pending: ["build"] }), done("b1"), say(BEFORE));
    expect(lost()).toBeNull();
    write(done("old"), card({ pending: ["build", "npm test"] }), done("b1"), done("b1"), say(BEFORE));
    expect(lost()).toMatchObject({ names: ["build", "npm test"], ended: 1 });
    expect(buildContext(lost())).toContain("1 of them reported back");
  });

  test("a task started after the card does not count as the card's work", () => {
    const done = (id) => ({ type: "user", timestamp: BEFORE, message: { role: "user", content: `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>` } });
    write(card({ pending: ["build"] }), launch("C:\\t\\x1.output"), done("x1"), say(BEFORE));
    expect(lost()).toMatchObject({ names: ["build"], ended: 0 });
  });

  test("nothing to say: no pending, a later card without it, an answer since the boot, no transcript", () => {
    write(card({ variant: "ready" }));
    expect(lost()).toBeNull();
    write(card({ pending: ["build"] }), card({ variant: "ready" }));
    expect(lost()).toBeNull();
    write(card({ pending: ["build"] }), say(AFTER));
    expect(lost()).toBeNull();
    fs.rmSync(file);
    expect(lost()).toBeNull();
  });
});
