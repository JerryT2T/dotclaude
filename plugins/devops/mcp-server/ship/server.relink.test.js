import { test, expect } from "vitest";
import { fileURLToPath } from "node:url";
import { runShipTool, missingPackage } from "./server.js";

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

test("a relink that throws never breaks the call", async () => {
  const r = await runShipTool("ship_preflight", {}, {
    cliPath: CLI,
    ensureDeps: async () => { throw new Error("no data dir"); },
    runChild: async () => ({ code: 0, stdout: '{"ok":true}', stderr: "" }),
  });
  expect(r.isError).toBeUndefined();
});
