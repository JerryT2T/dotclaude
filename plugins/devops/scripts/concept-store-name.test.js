import { describe, test, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import conceptState from "../hooks/lib/concept-state.js";
import { slugOf } from "./concept-artifact.js";
import { substitute } from "./concept-build.js";
import { storeDirFor, sweepConceptStores } from "../hooks/session-start/ss.concept.resume.js";

// The bridge server writes a page's durable store, the hooks read it: both must
// come to the same folder, and two pages of the same name need two folders.

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "concept-server.py");
const PY = ["python", "python3"].find((c) => spawnSync(c, ["--version"]).status === 0);
const FLAT = ["docs/concepts/2026-10-01-x.html", "./docs/concepts/übersicht 2.html", "docs\\concepts\\v1.2.html", "x.html"];
const NESTED = ["docs/concepts/a/index.html", "docs/concepts/b/index.html", "docs\\concepts\\ä ö\\Index.HTML",
  `docs/concepts/${"lang/".repeat(20)}x.html`, "C:\\repo\\docs\\concepts\\a\\b.html"];

let root;
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = null; });

describe("store name of a concept page", () => {
  test("a page directly in docs/concepts keeps the folder it always had", () => {
    expect(FLAT.map(conceptState.storeName)).toEqual(["2026-10-01-x", "übersicht 2", "v1.2", "x"]);
  });

  test("pages of the same name in two folders have two stores, records and attachment paths", () => {
    const [a, b] = NESTED;
    expect(storeDirFor(a, "/r")).not.toBe(storeDirFor(b, "/r"));
    expect(slugOf(a)).toBe(conceptState.storeName(a));
    expect(slugOf(a.replace(".html", ".artifact.html"))).toBe(slugOf(a));
    expect(slugOf(a)).not.toBe(slugOf(b));
    const html = "<script>p = '.claude/concepts/{{slug}}/attachments/'; s = '{{slug}}/assets'</script>";
    expect(substitute(html, new Map(), "index", "a-index-1")).toContain("'.claude/concepts/a-index-1/attachments/'; s = 'index/assets'");
  });

  test.skipIf(!PY)("the bridge server uses the same rule", () => {
    const code = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('cs', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "print(json.dumps([m._store_name(h) for h in json.loads(sys.argv[2])]))",
    ].join("\n");
    const all = [...FLAT, ...NESTED];
    // -B: no __pycache__ beside the script.
    const r = spawnSync(PY, ["-B", "-X", "utf8", "-c", code, SERVER, JSON.stringify(all)], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(all.map(conceptState.storeName));
  });

  test("the orphan sweep finds the page of a nested store", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "store-name-"));
    fs.mkdirSync(path.join(root, "docs", "concepts", "a"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "concepts", "a", "index.html"), "");
    for (const p of NESTED.slice(0, 2)) fs.mkdirSync(storeDirFor(p, root), { recursive: true });
    const later = Date.now() + 60 * 24 * 3600 * 1000;
    expect(sweepConceptStores(root, later)).toEqual([conceptState.storeName(NESTED[1])]);
  });
});
