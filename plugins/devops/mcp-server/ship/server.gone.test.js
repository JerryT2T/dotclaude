import { test, expect } from "vitest";
import { runShipTool } from "./server.js";

test("a vanished plugin dir names the situation instead of 'Cannot find module' (#1268)", async () => {
  const r = await runShipTool("ship_preflight", {}, { cliPath: "/definitely/gone/cli.js" });
  expect(r.isError).toBe(true);
  const msg = JSON.parse(r.content[0].text).message;
  expect(msg).toMatch(/plugin directory .* is gone/);
  expect(msg).not.toMatch(/Cannot find module/);
});
