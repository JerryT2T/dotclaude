import { describe, test, expect, vi, beforeAll } from "vitest";

// #1356: a merged ship whose ship_run / ship_release created no ring tag
// (`tag: null`, `tagSkipped`, e.g. bump none) must never read "Released
// Alpha" — not in the card heading, not in the band's `h`, not in the title.
// Same harness as index.card.components.test.js.
process.env.DEVOPS_COMPLETION_NO_USAGE = "1";
process.env.DEVOPS_CARD_PREGATE = "0";
process.env.CLAUDE_CODE_ENTRYPOINT = "cli";

const captured = vi.hoisted(() => ({ handlers: {} }));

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
let mod;

beforeAll(async () => {
  mod = await import("./index.js");
  render = captured.handlers["render_completion_card"];
  await render({ variant: "analysis", summary: "warmup", lang: "en", session_id: "test-untag-warmup" });
}, 60_000);

async function cardText(params) {
  const res = await render(params);
  return res.content[res.content.length - 1].text;
}

const SHIPPED = { branch: "feat/x", pushed: true, merged: "main", commit: "abc1234", pr: { number: 12, title: "Joiner" } };
const REASON = "bump: none — version unchanged, so no new ring tag; nothing to promote for this ship";

describe("ship-successful without a ring tag (#1356)", () => {
  const input = (lang, extra = {}) => ({
    variant: "ship-successful", summary: "Joiner", lang, session_id: `test-untag-${lang}`, buildId: "b1",
    state: SHIPPED,
    delivery: {
      ship: { version: "Joiner 1.2.0", base: "main", tag: null, tagSkipReason: REASON },
      promote: { channels: { alpha: "1.1.0" }, current: "alpha" },
      ...extra,
    },
  });

  test("de: heading names the missing tag, never Released Alpha or a promote question", async () => {
    const text = await cardText(input("de"));
    const heading = text.split("\n").find((l) => l.startsWith("## "));
    expect(heading).toMatch(/Merged — Joiner 1\.2\.0 → main — gemergt, kein Release-Tag\.$/);
    expect(heading).not.toMatch(/Released|Alpha|promoten/);
    expect(text).toMatch(/Kein Promote: bump none ließ die Version unverändert/);
  });

  test("en: heading and context line", async () => {
    const text = await cardText(input("en"));
    const heading = text.split("\n").find((l) => l.startsWith("## "));
    expect(heading).toMatch(/Merged — Joiner 1\.2\.0 → main — merged, no release tag\.$/);
    expect(heading).not.toMatch(/Released|promote/);
    expect(text).toMatch(/No Promote: bump none left the version unchanged/);
  });

  test("band `h` (decision block heading) and title prefix carry no Released claim, no promote buttons", () => {
    const p = input("de");
    const key = mod.resolveCardKey(p);
    const block = mod.buildDecisionBlock(p, "de", key, p.delivery, p.state);
    expect(block.heading).not.toMatch(/Released|Alpha/);
    expect(block.context).toMatch(/Kein Promote/);
    expect(block.buttonsKey).not.toBe("ship-successful");
    // The title drops the keyword (title = CTA, the heading spells it): 🟩 ➜ 🚀.
    expect(mod.outcomeTitlePrefix(p)).toMatch(/^🟩 ➜ 🚀 $/u);
  });

  test("kept ship without a ring tag: heading says Merged, never Released Alpha", async () => {
    const p = input("en");
    p.session_id = "test-untag-kept";
    p.state = { ...SHIPPED, kept: true };
    const text = await cardText(p);
    const heading = text.split("\n").find((l) => l.startsWith("## "));
    expect(heading).toMatch(/Merged/);
    expect(heading).not.toMatch(/Released|Alpha|promote/);
  });

  test("the ladder never puts the untagged version on alpha", async () => {
    const p = input("de");
    p.session_id = "test-untag-ladder";
    p.delivery.ship.version = "1.4.0";
    p.delivery.promote = { channels: { beta: "1.1.0" }, current: "alpha" };
    const text = await cardText(p);
    expect(text).toMatch(/^alpha — › beta \*\*v1\.1\.0\*\*/m);
    expect(text).not.toMatch(/alpha \*\*v1\.4\.0/);
  });

  test("a non-bump-none skip reason is shown as given", () => {
    const p = input("en");
    p.delivery.ship.tagSkipReason = "tag: null — shipped without a ring tag.";
    const block = mod.buildDecisionBlock(p, "en", mod.resolveCardKey(p), p.delivery, p.state);
    expect(block.context).toBe("› No Promote: tag: null — shipped without a ring tag. To release, bump the version (or tag the component) and ship again.");
  });

  test("a tagged or tag-less (unknown) ship keeps the Released Alpha heading", async () => {
    const tagged = await cardText({ ...input("en"), session_id: "test-untag-tagged", delivery: { ship: { version: "1.2.0", base: "main", tag: "v1.2.0" } } });
    expect(tagged).toMatch(/^## 🟩 🚀 Released Alpha — v1\.2\.0 → main\.$/m);
    const unknown = await cardText({ ...input("en"), session_id: "test-untag-unknown", delivery: { ship: { version: "1.2.0", base: "main" } } });
    expect(unknown).toMatch(/^## 🟩 🚀 Released Alpha — v1\.2\.0 → main\.$/m);
  });
});
