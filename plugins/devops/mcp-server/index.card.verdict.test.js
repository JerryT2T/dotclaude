import { describe, test, expect, vi, beforeAll } from "vitest";

// Same harness as index.card.test.js: the real renderer behind a mocked SDK.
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
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: new Proxy({}, { get: () => () => node }) };
});

let mod, buttonsFor;
beforeAll(async () => {
  mod = await import("./index.js");
  ({ buttonsFor } = await import("./lib/card-widget.js"));
}, 60_000);

let n = 0;
async function cardText(params) {
  const res = await captured.handlers.render_completion_card({ variant: "ready", summary: "x", lang: "de", session_id: "test-verdict-" + n++, ...params });
  return res.content[res.content.length - 1].text;
}
const heading = (text) => /^## (.*)$/m.exec(text)[1];
const npm = (result) => [{ method: "npm test", result }];
const labels = (input, key, state = { mode: "git" }) => {
  const d = mod.buildDecisionBlock({ summary: "x", ...input }, input.lang || "de", key, {}, state);
  return buttonsFor(d.buttonsKey, input.lang || "de", { replies: d.replies, noShip: d.noShip }).map((b) => b.label);
};

describe("render_completion_card — a gate result reads as what it says", () => {
  test.each([
    ["3400 grün, 2 Tests sind rot", "✗ 2 Tests rot", "Trotzdem shippen mit 2 roten Tests?"],
    ["340 passed, failures: 2", "✗ 2 Tests rot", "Trotzdem shippen mit 2 roten Tests?"],
    ["Passed: 340, Failed: 2", "✗ 2 Tests rot", "Trotzdem shippen mit 2 roten Tests?"],
    ["3 of 5 passed", "✗ 2 Tests rot", "Trotzdem shippen mit 2 roten Tests?"],
    ["340 passed, 1 failed", "✗ 1 Test rot", "Trotzdem shippen mit 1 rotem Test?"],
    ["exit code 1", "✗ exit code 1", "Trotzdem shippen mit roten Tests?"],
    ["crashed with SIGSEGV", "✗ crashed with SIGSEGV", "Trotzdem shippen mit roten Tests?"],
    ["340 grün, E2E nicht gelaufen", "◐ 340 grün, E2E nicht gelaufen", "Trotzdem shippen mit unvollständigem Testergebnis?"],
    ["timed out after 600 s", "◐ timed out after 600 s", "Ungeprüft shippen?"],
    ["not run (timeout) — 120 tests", "◐ not run (timeout) — 120 tests", "Ungeprüft shippen?"],
    ["nicht gelaufen", "◐ nicht gelaufen", "Ungeprüft shippen?"],
    ["0 tests", "◐ 0 tests", "Ungeprüft shippen?"],
    ["12 tests", "◐ 12 tests", "Ungeprüft shippen?"],
    ["Passed! - Failed: 0, Passed: 42, Skipped: 0, Total: 42", "✓ 42 Tests grün", "Shippen?"],
    ["Fehler: 0, Tests: 12", "✓ 12 Tests grün", "Shippen?"],
    ["Failures: 0, Errors: 0", "✓ Failures: 0, Errors: 0", "Shippen?"],
    ["ok", "✓ ok", "Shippen?"],
  ])("%s", async (result, post, sentence) => {
    const text = await cardText({ tests: npm(result) });
    expect(text).toContain(post);
    expect(heading(text).split(" — ").pop()).toBe(sentence);
    if (!post.startsWith("✓")) expect(text).not.toMatch(/Tests? grün/);
    if (!post.startsWith("✗")) expect(text).not.toMatch(/Tests? rot/);
  });

  test("a run without a result is named in the box and offers the tests first, never a plain Ship", async () => {
    const text = await cardText({ tests: npm("timed out after 600 s") });
    expect(text).toContain("npm test: timed out after 600 s — kein Testergebnis");
    expect(mod.resolveCardKey({ variant: "ready", tests: npm("timed out after 600 s") })).toBe("vv-unverified");
    expect(labels({ variant: "ready", tests: npm("timed out after 600 s") }, "vv-unverified")).toEqual(["Tests laufen lassen", "Trotzdem shippen"]);
  });

  test("a red run leads the row and the reason although another entry came first", async () => {
    const tests = [{ method: "npm test", result: "3 Warnungen" }, { method: "e2e tests", result: "2 failed" }];
    expect(await cardText({ tests })).toContain("✗ 2 Tests rot");
    expect(await cardText({ variant: "ship-blocked", tests })).toContain("e2e tests: 2 failed");
  });

  test("prose next to a red run is no finding to fix", () => {
    const tests = [{ method: "Handtest", result: "Overlay sichtbar" }, ...npm("2 failed")];
    expect(mod.buildDecisionBlock({ variant: "ready", summary: "x", tests }, "de", "ready-red", {}, { mode: "git" }).points).toEqual(["npm test: 2 failed"]);
  });

  test("prose next to a green run changes nothing; alone on disk-only work it asks nothing", async () => {
    const text = await cardText({ tests: [{ method: "Handtest", result: "Overlay sichtbar" }, ...npm("340 grün")] });
    expect(text).toContain("✓ 340 Tests grün");
    expect(heading(text)).toContain("Shippen?");
    expect(mod.resolveCardKey({ variant: "ready-files", tests: [{ method: "Handtest", result: "Datei offen" }] })).toBe("ready-files");
  });
});

describe("render_completion_card — a test card with red tests", () => {
  const red = { variant: "test", tests: npm("340 passed, failures: 2"), userTest: ["Karte öffnen", "Knopf drücken", "Text lesen", "Schließen"] };

  test("Fix first, Trotzdem shippen second; every step to test stays", async () => {
    const text = await cardText(red);
    expect(heading(text)).toContain("Trotzdem shippen mit 2 roten Tests?");
    for (const step of red.userTest) expect(text).toContain(step);
    expect(text).toContain("npm test: 340 passed, failures: 2");
    const key = mod.resolveCardKey(red);
    expect(labels(red, key)).toEqual(["Fix", "Trotzdem shippen"]);
    expect(labels({ ...red, lang: "en" }, key)).toEqual(["Fix", "Ship anyway"]);
  });

  test("green tests keep the test card; without a repo there is no Ship to offer", () => {
    expect(mod.resolveCardKey({ ...red, tests: npm("340 passed") })).toBe("test");
    expect(mod.resolveCardKey({ ...red, state: { mode: "file-only" } })).toBe("test");
  });
});

describe("render_completion_card — push and release claims", () => {
  test("merged with pushed:false never says the push is done", async () => {
    const text = await cardText({ variant: "ship-successful", state: { branch: "feat/x", pushed: false, merged: "main" } });
    expect(text).toContain("○ push");
    expect(text).not.toContain("✓ push");
    expect(text).toContain("im Aufruf ist `state.pushed` nicht gesetzt");
    expect(mod.renderPipelineLine({ variant: "ready", state: { merged: "main" } }, "de", "b")).toContain("✓ push");
  });

  test("released with pushed:false offers no Promote stable", async () => {
    const delivery = { promote: { current: "beta", channels: { beta: "0.2.0" } } };
    const text = await cardText({ variant: "released", state: { branch: "feat/x", pushed: false }, delivery });
    expect(text).not.toMatch(/nach Stable/);
    expect(text).toContain("`state.pushed: false`");
    expect(await cardText({ variant: "released", delivery })).toMatch(/nach Stable\?/);
  });
});
