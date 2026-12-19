import { describe, test, expect, vi, beforeAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

// index.js boots an MCP server over stdio at import time and pulls in the
// @modelcontextprotocol SDK + zod (the SDK is not a devDependency of this repo).
// Mock all three so the module imports cleanly and we can capture the
// render_completion_card handler to exercise the pure card renderer.
// Never spawn the real headless usage scraper (Edge) from a unit test — it is
// slow and flaky under parallel load. The card renders without a budget line.
process.env.DEVOPS_COMPLETION_NO_USAGE = "1";
// These cards carry requirement gaps on purpose — the pre-check (hooks/lib/card-pregate)
// would refuse the first render; its own tests live next to it.
process.env.DEVOPS_CARD_PREGATE = "0";
// These tests assert the terminal markdown. On the Desktop app the markdown
// shrinks to the title line (§ 4, the widget draws the body), and a vitest run
// started from a Desktop session inherits that entrypoint — pin the terminal.
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

const captured = vi.hoisted(() => ({ handlers: {} }));

// the SDK is mocked, so the #824 dependency guard must not wait for it on disk
vi.mock("./lib/ensure-deps.js", () => ({ ensureDeps: async () => {} }));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class {
    registerTool(name, _cfg, handler) { captured.handlers[name] = handler; }
    async connect() {}
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: class {},
}));
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  const z = new Proxy({}, { get: () => () => node });
  return { z };
});

let render;

beforeAll(async () => {
  await import("./index.js");
  render = captured.handlers["render_completion_card"];
  await render({ variant: "analysis", summary: "warmup", lang: "en", session_id: "test-warmup" });
}, 60_000);

async function blocks(params) {
  const res = await render(params);
  return res.content.map((c) => c.text);
}

/** A project dir holding a BURN-STATE.json of `sessionId`. */
function burnProject(state) {
  const dir = mkdtempSync(join(tmpdir(), "card-burn-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["remote", "add", "origin", "https://example.invalid/r.git"], { cwd: dir });
  writeFileSync(join(dir, "BURN-STATE.json"), JSON.stringify(state));
  return dir;
}

describe("burn: closing card ends green (2026-12-19)", () => {
  test("a ready card right after state finish reads 🟩 Committed — Burn fertig", async () => {
    const sid = "test-burn-done-1";
    const dir = burnProject({ status: "finished", finishedAt: new Date().toISOString(), sessionId: sid, queue: [], inFlight: [] });
    try {
      const out = await blocks({ variant: "ready", summary: "Burn", lang: "de", session_id: sid, cwd: dir });
      expect(out[out.length - 1]).toMatch(/^## 🟩 📦 Committed — Burn fertig — alles gelandet, Ship wenn du willst\.$/m);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a mandatory user step keeps the finger", async () => {
    const sid = "test-burn-done-2";
    const dir = burnProject({ status: "finished", finishedAt: new Date().toISOString(), sessionId: sid });
    try {
      const out = await blocks({ variant: "ready", summary: "Burn", lang: "de", session_id: sid, cwd: dir, userFinalTest: ["API-Key in der Konsole anlegen"] });
      expect(out[out.length - 1]).not.toContain("Burn fertig");
      expect(out[out.length - 1]).toMatch(/^## 👉 /m);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("another session's burn, or one finished long ago, changes nothing", async () => {
    const old = new Date(Date.now() - 5 * 3600 * 1000).toISOString();
    for (const [sid, state] of [["test-burn-done-3", { status: "finished", finishedAt: new Date().toISOString(), sessionId: "someone-else" }],
      ["test-burn-done-4", { status: "finished", finishedAt: old, sessionId: "test-burn-done-4" }]]) {
      const dir = burnProject(state);
      try {
        const out = await blocks({ variant: "ready", summary: "Burn", lang: "de", session_id: sid, cwd: dir });
        expect(out[out.length - 1]).toMatch(/^## 👉 📦 Ready — Shippen\?$/m);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
});
