import { describe, test, expect, vi } from "vitest";

// Same boot mocks as index.card.cleanup.test.js (index.js starts an MCP server at import).
process.env.DEVOPS_COMPLETION_NO_USAGE = "1";
vi.mock("./lib/ensure-deps.js", () => ({ ensureDeps: async () => {} }));
vi.mock("@modelcontextprotocol/sdk/server/mcp.js", () => ({
  McpServer: class { registerTool() {} async connect() {} },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: new Proxy({}, { get: () => () => node }) };
});

// #1264: while the claude.ai copy trails by 3+ minor versions the card names the update as its next step.
const state = { mode: "git" };
const gap = { gap: 12, local: "0.414.0", cloud: "0.402.1" };

async function decide(input, lang = "de") {
  const mod = await import("./index.js");
  return mod.buildDecisionBlock({ variant: "ship-successful", summary: "x", ...input }, lang, "ship-successful", {}, state);
}

describe("cloud-update next step on the completion card", () => {
  test("a gap adds the point and the Cloud updaten button, a finished card stays finished", async () => {
    const d = await decide({ _cloudGap: gap });
    expect(d.points.some(p => p.startsWith("⬆️ Cloud-Kopie 0.402.1 liegt 12 Versionen zurück"))).toBe(true);
    expect(d.cloudUpdate).toBe(true);
    const { buttonsFor } = await import("./lib/card-widget.js");
    const b = buttonsFor(d.buttonsKey, "de", { replies: d.replies, cloudUpdate: d.cloudUpdate }).find(x => x.label === "Cloud updaten");
    expect(b).toMatchObject({ prompt: "Cloud updaten", icon: "refresh" });
    expect(b.primary).toBeUndefined();
    expect(buttonsFor(d.buttonsKey, "en", { cloudUpdate: true }).some(x => x.prompt === "update cloud")).toBe(true);
  });

  test("no gap, no point and no button", async () => {
    const d = await decide({});
    expect(d.cloudUpdate).toBe(false);
    expect(d.points.some(p => /Cloud/.test(p))).toBe(false);
  });
});
