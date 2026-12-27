import { readFileSync } from "node:fs";
import { test, expect } from "vitest";
import { SHIP_TIMEOUTS_MS } from "./server.js";

// A claude.ai cloud container sets MCP_TOOL_TIMEOUT=60000: Claude gave up on every ship_run longer than a
// minute while it went on to merge and tag. The server entry's own `timeout` wins over that variable.
test("Claude waits longer for a ship tool than the server lets it run", () => {
  const { mcpServers } = JSON.parse(readFileSync(new URL("../../.mcp.json", import.meta.url), "utf8"));
  expect(mcpServers.dotclaude.timeout).toBeGreaterThan(Math.max(...Object.values(SHIP_TIMEOUTS_MS)));
});
