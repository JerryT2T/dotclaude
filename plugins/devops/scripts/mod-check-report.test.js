import { describe, expect, test } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const { report, median, HOOK_KEY } = require("./mod-check-report.js");
const hook = require("../hooks/pre-tool-use/pre.session.list.limit.js");

describe("mod-check-report", () => {
  test("puts the mod's median next to the hook process of the same call", () => {
    const ms = new Array(15).fill(0);
    ms[7] = 3; // three runs in the ≤ 200 ms bucket
    const r = report('{"ms":2,"denied":true}\n{"ms":4,"denied":false}\nbroken\n{"ms":3,"denied":false}\n', { days: { a: { [HOOK_KEY]: { runs: 3, ms } } } });
    expect(r.mod).toEqual({ runs: 3, denied: 1, medianMs: 3 });
    expect(r.hook).toEqual({ runs: 3, medianMsAtMost: 200 });
  });

  test("no data yet", () => {
    expect(report("", null)).toEqual({ mod: { runs: 0, denied: 0, medianMs: null }, hook: { runs: 0, medianMsAtMost: null } });
    expect(median([])).toBeNull();
  });

  test("mod and hook refuse with the same words", () => {
    const src = fs.readFileSync(path.join(import.meta.dirname, "..", "hooks", "mods", "checks.ts"), "utf8");
    expect(src).toContain(hook.main({ tool_input: {} }).block);
    expect(hook.main({ tool_input: { limit: 50 } })).toBeNull();
  });
});
