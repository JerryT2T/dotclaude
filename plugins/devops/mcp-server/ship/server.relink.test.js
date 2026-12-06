import { test, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { runShipTool, missingPackage, moduleGone, resetPluginSwapped } from "./server.js";

// The claude.ai account copy is synced in place and drops the node_modules link while the server runs:
// every ship child then died on `Cannot find package 'zod'` until the next session start (2026-12-03).
const CLI = fileURLToPath(new URL("./cli.js", import.meta.url));
const ZOD_GONE = "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'zod' imported from …/ship/tools/preflight.js";

test("missingPackage spots a child that died on an absent package", () => {
  expect(missingPackage(ZOD_GONE)).toBe(true);
  expect(missingPackage("Error: Cannot find module './x.js'")).toBe(false);
  expect(missingPackage("")).toBe(false);
});

test("the deps are relinked before the child starts", async () => {
  const order = [];
  const r = await runShipTool("ship_preflight", {}, {
    cliPath: CLI,
    ensureDeps: async () => { order.push("relink"); },
    runChild: async () => { order.push("child"); return { code: 0, stdout: '{"ok":true}', stderr: "" }; },
  });
  expect(order).toEqual(["relink", "child"]);
  expect(r.isError).toBeUndefined();
});

test("a child that died on a missing package is relinked and run once more", async () => {
  let runs = 0;
  let relinks = 0;
  const r = await runShipTool("ship_preflight", {}, {
    cliPath: CLI,
    ensureDeps: async () => { relinks++; },
    runChild: async () => (++runs === 1
      ? { code: 1, stdout: "", stderr: ZOD_GONE }
      : { code: 0, stdout: '{"ok":true}', stderr: "" }),
  });
  expect(runs).toBe(2);
  expect(relinks).toBe(2);
  expect(JSON.parse(r.content[0].text)).toEqual({ ok: true });
});

test("any other failure is not retried", async () => {
  let runs = 0;
  const r = await runShipTool("ship_preflight", {}, {
    cliPath: CLI,
    ensureDeps: async () => {},
    runChild: async () => { runs++; return { code: 1, stdout: "", stderr: "TypeError: boom" }; },
  });
  expect(runs).toBe(1);
  expect(r.isError).toBe(true);
});

test("#1325: still missing after the retry → one plain restart message, later calls fail at once", async () => {
  resetPluginSwapped();
  let runs = 0;
  const opts = {
    cliPath: CLI,
    ensureDeps: async () => {},
    runChild: async () => { runs++; return { code: 1, stdout: "", stderr: ZOD_GONE }; },
  };
  const r = await runShipTool("ship_preflight", {}, opts);
  expect(runs).toBe(2);
  expect(r.isError).toBe(true);
  const msg = JSON.parse(r.content[0].text).message;
  expect(msg).toContain("Restart the session");
  expect(msg).not.toMatch(/ERR_MODULE_NOT_FOUND/);
  const again = await runShipTool("ship_build", {}, opts);
  expect(runs).toBe(2);
  expect(JSON.parse(again.content[0].text).message).toContain("ship_build cannot run");
  resetPluginSwapped();
});

test("#1325: a missing own module (not a package) is reported in plain words too", async () => {
  resetPluginSwapped();
  const gone = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '…/ship/tools/preflight.js' imported from …/ship/cli.js";
  expect(moduleGone(gone)).toBe(true);
  expect(missingPackage(gone)).toBe(false);
  let runs = 0;
  const r = await runShipTool("ship_preflight", {}, {
    cliPath: CLI,
    ensureDeps: async () => {},
    runChild: async () => { runs++; return { code: 1, stdout: "", stderr: gone }; },
  });
  expect(runs).toBe(1);
  expect(JSON.parse(r.content[0].text).message).toContain("was updated or re-synced");
  resetPluginSwapped();
});

test("a relink that throws never breaks the call", async () => {
  const r = await runShipTool("ship_preflight", {}, {
    cliPath: CLI,
    ensureDeps: async () => { throw new Error("no data dir"); },
    runChild: async () => ({ code: 0, stdout: '{"ok":true}', stderr: "" }),
  });
  expect(r.isError).toBeUndefined();
});
