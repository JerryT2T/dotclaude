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

// #1263: unshipped work of other sessions / repos (kind "ship-foreign") is shown
// with 🚀, ships through its own buttons and never lands on Nachbessern.
const item = (n, over = {}) => ({ text: `r#${n} — offener PR`, kind: "ship-foreign", repo: "r", pr: String(n), ...over });
const state = { mode: "git" };

async function decide(open, key = "ready") {
  const mod = await import("./index.js");
  return mod.buildDecisionBlock({ variant: key, summary: "x", open }, "de", key, {}, state);
}
async function labels(d) {
  const { buttonsFor } = await import("./lib/card-widget.js");
  return buttonsFor(d.buttonsKey, "de", { replies: d.replies, cleanup: d.cleanup, shipForeign: d.shipForeign }).map(b => b.label);
}

describe("ship-foreign items on the completion card", () => {
  test("shown with 🚀, no Nachbessern reply, a Shippen button each for 1-2 items", async () => {
    const d = await decide([item(1, { ownerSession: "local_a" }), item(2)]);
    expect(d.points).toEqual(expect.arrayContaining(["🚀 r#1 — offener PR", "🚀 r#2 — offener PR"]));
    expect(d.replies).toEqual([]);
    const l = await labels(d);
    expect(l).toEqual(expect.arrayContaining(["Shippen r#1", "Shippen r#2"]));
    expect(l).not.toContain("Nachbessern");
    expect(d.shipForeign[0]).toMatchObject({ repo: "r", pr: "1", owner: "local_a", dependabot: false });
  });

  test("3 items collapse to 'Alle shippen'; Dependabot (flag or text) stays out of it", async () => {
    const d = await decide([item(1), item(2), item(3), item(4, { text: "r#4 — Dependabot: bump x" })]);
    expect(d.shipForeign[3].dependabot).toBe(true);
    expect(await labels(d)).toEqual(expect.arrayContaining(["Alle shippen", "Dependabot shippen r#4"]));
    expect(await labels(d)).not.toContain("Shippen r#1");
  });

  test("only a well-formed, non-in-scope ship-foreign item is held out of the drop guards", async () => {
    const { heldShipForeign } = await import("./index.js");
    const ok = item(2);
    const inScope = item(1, { finding: "in-scope" });
    const noPr = { text: "x", kind: "ship-foreign", repo: "r" };
    const plain = { text: "y" };
    expect(heldShipForeign([inScope, ok, noPr, plain, null])).toEqual([ok]);
    expect(heldShipForeign(undefined)).toEqual([]);
  });

  test("an item without repo or pr stays a plain open point", async () => {
    const d = await decide([{ text: "r#9 offen", kind: "ship-foreign" }]);
    expect(d.shipForeign).toEqual([]);
    expect(d.replies.length).toBe(1);
  });
});
