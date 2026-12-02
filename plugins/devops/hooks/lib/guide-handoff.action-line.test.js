// #1288: a 👉 action line that names a web service is a hand-off.
import { describe, test, expect } from "vitest";
import { detectWebHandoff, hasActionLineHandoff } from "./guide-handoff.js";
import { turnAssistantTexts, threadReplyText } from "./skill-invocations.js";

describe("hasActionLineHandoff (#1288)", () => {
  test.each([
    ["👉 In Supabase unter Org → Billing das Zyklusende prüfen. Liegt es nach dem 3. Dez., brauchst du Pro für diesen Monat", "Supabase"],
    ["👉 Bei Vercel das Projekt auf Pro upgraden", "Vercel"],
    ["👉 Check the Stripe dashboard for the failed payout", "Stripe"],
    ["👉 In Cloudflare die DNS-Einträge bestätigen", "Cloudflare"],
  ])("triggers: %s", (line, service) => {
    expect(hasActionLineHandoff(line)).toEqual({ service });
    expect(detectWebHandoff(`Kurzer Stand.\n\n**Was nun?**\n${line}`)).toEqual({ service });
  });

  test.each([
    "👉 „Umsetzen“ klicken",
    "👉 PR #12 mergen",
    "👉 Die Supabase-Migration lokal mit `npx supabase db reset` prüfen",
    "👉 Soll ich in Supabase die Billing-Seite prüfen?",
    "👉 Ich habe in Supabase das Zyklusende geprüft und den Plan angelegt",
    "Supabase unter Org → Billing prüfen", // no 👉 marker, one arrow only
  ])("stays quiet: %s", (line) => {
    expect(hasActionLineHandoff(line)).toBeNull();
  });
});

describe("turnAssistantTexts threadReplies (#1288)", () => {
  const entry = (content) => JSON.stringify({ type: "assistant", message: { role: "assistant", content } });
  const prompt = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "<wake>x</wake>" }] } });
  const transcript = [
    prompt,
    entry([{ type: "text", text: "intern" }]),
    entry([{ type: "tool_use", name: "mcp__hearthbot__post_message", input: { text: "👉 reply" } }]),
    entry([{ type: "tool_use", name: "Bash", input: { command: "ls" } }]),
  ].join("\n");

  test("off by default: only text blocks", () => {
    expect(turnAssistantTexts(transcript)).toEqual(["intern"]);
  });

  test("on: hearthbot reply text in turn order", () => {
    expect(turnAssistantTexts(transcript, { threadReplies: true })).toEqual(["intern", "👉 reply"]);
  });

  test("threadReplyText reads post_message, post_widget and edit_message only", () => {
    expect(threadReplyText({ type: "tool_use", name: "mcp__hearthbot__post_widget", input: { text: "t" } })).toBe("t");
    expect(threadReplyText({ type: "tool_use", name: "mcp__hearthbot__edit_message", input: { text: "e" } })).toBe("e");
    expect(threadReplyText({ type: "tool_use", name: "mcp__hearthbot__rename_thread", input: { text: "x" } })).toBe("");
    expect(threadReplyText({ type: "text", text: "x" })).toBe("");
  });
});
