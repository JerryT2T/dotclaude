// #1288: the thread reply with a web hand-off is held back before it posts.
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SUPABASE = "**Was nun?**\n👉 In Supabase unter Org → Billing das Zyklusende prüfen. Liegt es nach dem 3. Dez., brauchst du Pro für diesen Monat";

let tmp;
let saved;
let main;
let sessionId;

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pre-thread-guide-"));
  saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  Object.assign(process.env, { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  sessionId = "pre-thread-guide-" + Math.random().toString(36).slice(2);
  ({ main } = await import("./pre.thread.guide.js"));
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
});

const hook = (text, extra = {}) => ({
  session_id: sessionId, cwd: tmp, tool_name: "mcp__hearthbot__post_message", tool_input: { text }, ...extra,
});
const seams = { transcript: "", guideActive: false };

describe("pre.thread.guide (#1288)", () => {
  test("denies the post with the guide-or-blocker instruction, once per service", () => {
    const first = main(hook(SUPABASE), seams);
    expect(first.block).toContain("Supabase");
    expect(first.block).toContain("auto-guide");
    expect(first.block).toContain("Claude in Chrome");
    expect(main(hook(SUPABASE), seams)).toBeNull();
  });

  test("a reply without a hand-off passes", () => {
    expect(main(hook("Fertig.\n👉 „Umsetzen“ klicken"), seams)).toBeNull();
  });

  test("a subagent, a running guide or a guide started this turn pass", () => {
    expect(main(hook(SUPABASE, { agent_id: "a1" }), seams)).toBeNull();
    expect(main(hook(SUPABASE), { ...seams, guideActive: true })).toBeNull();
    const started = [
      JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "<wake>x</wake>" }] } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Skill", input: { skill: "devops:auto-guide" } }] } }),
    ].join("\n");
    expect(main(hook(SUPABASE), { ...seams, transcript: started })).toBeNull();
  });

  test("the card text of a post_widget is not scanned past its ✨ marker", () => {
    const widget = { session_id: sessionId, cwd: tmp, tool_name: "mcp__hearthbot__post_widget", tool_input: { text: "✨✨✨ Fertig ✨✨✨ · 👉 In Supabase unter Org → Billing prüfen" } };
    expect(main(widget, seams)).toBeNull();
  });
});
