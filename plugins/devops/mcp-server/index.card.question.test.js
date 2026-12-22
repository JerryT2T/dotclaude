import { describe, test, expect, vi, beforeAll, afterEach } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import { CARD_CLIENT_SOURCE } from "./lib/card-widget.js";

// The card's actions as one question under it (hooks/lib/card-question.js):
// only on a Desktop session no mod band carries, and never where it would hold work up.
process.env.DEVOPS_COMPLETION_NO_USAGE = "1";
process.env.DEVOPS_CARD_PREGATE = "0";
process.env.CLAUDE_CODE_ENTRYPOINT = "claude-desktop";

const captured = vi.hoisted(() => ({ handlers: {} }));
vi.mock("./lib/ensure-deps.js", () => ({ ensureDeps: async () => {} }));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    registerTool(name, _cfg, handler) { captured.handlers[name] = handler; }
    async connect() {}
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: new Proxy({}, { get: () => () => node }) };
});

let render;
beforeAll(async () => {
  await import("./index.js");
  render = captured.handlers["render_completion_card"];
}, 60_000);

const restore = [];
afterEach(() => { while (restore.length) restore.pop()(); });
function setup(sessions = {}) {
  const home = mkdtempSync(join(tmpdir(), "card-question-home-"));
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", "devops-band-active.json"), JSON.stringify({ sessions }));
  for (const key of ["HOME", "USERPROFILE"]) {
    const prev = process.env[key];
    process.env[key] = home;
    restore.push(() => { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; });
  }
  restore.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
const owed = (sid) => join(tmpdir(), `dotclaude-devops-card-question-${sid}`);
async function card(sid, extra = {}) {
  const cwd = setup(extra.sessions);
  delete extra.sessions;
  restore.push(() => rmSync(owed(sid), { force: true }));
  const res = await render({ variant: "ready", summary: "Rand der Karte", lang: "de", session_id: sid, cwd, state: { mode: "git" }, ...extra });
  const text = res.content.map((c) => c.text).join("\n");
  const m = text.match(/id="dc-card-data">([\s\S]*?)<\/script>/);
  return { text, data: m ? JSON.parse(m[1]) : null, question: existsSync(owed(sid)) ? JSON.parse(readFileSync(owed(sid), "utf8")) : null };
}

describe("the question under the card", () => {
  test("no mod band: the question carries exactly the buttons, the widget draws none", async () => {
    const { text, data, question } = await card("cq-1");
    expect(question.actions.map((a) => a.prompt)).toEqual(data.bt.map((b) => b.p));
    expect(question.input.questions[0].question).toContain("Rand der Karte");
    expect(data.nb).toBe(1);
    expect(text).not.toContain("WRAP_UP_ARGS {");
    const code = text.slice(text.indexOf("----- widget_code -----\n") + 24, text.indexOf("\n----- end widget_code"));
    const html = code.replace(/<script src="[^"]*"( onerror="[^"]*")><\/script>/, () => `<script>${CARD_CLIENT_SOURCE}</script>`);
    const doc = new JSDOM(`<body>${html}</body>`, { runScripts: "dangerously" }).window.document;
    expect(doc.querySelector(".card-heading")).toBeTruthy();
    expect(doc.querySelector('[role="button"]')).toBeNull();
  });

  test("the mod band carries the card: no question", async () => {
    expect((await card("cq-2", { sessions: { "cq-2": { at: Date.now(), remoteControl: null } } })).question).toBeNull();
  });

  test.each([
    ["background work", { pending: [{ name: "npm test", kind: "task" }] }],
    ["a side session under way", { linked: [{ title: "x", id: "local_1", mode: "handoff", state: "running" }] }],
    ["nothing to decide", { variant: "fallback" }],
  ])("%s: no question", async (_n, extra) => {
    const { data, question } = await card("cq-3", extra);
    expect(question).toBeNull();
    expect(data.nb).toBeUndefined();
  });

  test("a card without a question clears the owed one of the card before", async () => {
    expect((await card("cq-4")).question).not.toBeNull();
    writeFileSync(owed("cq-4"), "{}");
    expect((await card("cq-4", { variant: "fallback" })).question).toBeNull();
  });
});
