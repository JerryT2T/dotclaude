import { describe, test, expect, afterEach } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import conceptState from "../hooks/lib/concept-state.js";
import { recordPath, slugOf } from "./concept-artifact.js";
import { substitute } from "./concept-build.js";
import { readStore, storeDirFor, sweepConceptStores } from "../hooks/session-start/ss.concept.resume.js";

// The bridge server writes a page's durable store, the hooks read it: both must
// come to the same folder, and two pages of the same name need two folders.

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "concept-server.py");
const PY = ["python", "python3"].find((c) => spawnSync(c, ["--version"]).status === 0);
const FLAT = ["docs/concepts/2026-10-01-x.html", "./docs/concepts/übersicht 2.html", "docs\\concepts\\v1.2.html", "x.html", "docs/concepts/old.htm", "docs/concepts/z.html/", "docs/concepts/v1.3", "docs/concepts/.html"];
const NESTED = ["docs/concepts/a/index.html", "docs/concepts/b/index.html", "docs/concepts/c/x.htm", "docs/concepts/c/y.html/", "docs\\concepts\\ä ö\\Index.HTML",
  `docs/concepts/${"lang/".repeat(20)}x.html`, "C:\\repo\\docs\\concepts\\a\\b.html"];

let root;
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = null; });

describe("store name of a concept page", () => {
  test("a page directly in docs/concepts keeps the folder it always had", () => {
    expect(FLAT.map((h) => conceptState.storeName(h))).toEqual(["2026-10-01-x", "übersicht 2", "v1.2", "x", "old", "z", "v1.3", ".html"]);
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
    expect(JSON.parse(r.stdout)).toEqual(all.map((h) => conceptState.storeName(h)));
  });

  // The store name both sides find on disk, for the same folder and page.
  const both = (html) => {
    const js = conceptState.storeName(html, root);
    if (!PY) return js;
    const code = [
      "import importlib.util, sys",
      "spec = importlib.util.spec_from_file_location('cs', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "print(m._store_name(sys.argv[2], sys.argv[3]))",
    ].join("\n");
    const r = spawnSync(PY, ["-B", "-X", "utf8", "-c", code, SERVER, html, root], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe(js);
    return js;
  };
  const put = (rel, text = "") => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  const SHOP = "docs/concepts/shop/index.html";
  const CAFE = "docs/concepts/café/index.html";

  test("a nested page keeps the store it wrote under the plain name, while that is its own", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "store-old-"));
    put(SHOP);
    const key = conceptState.storeName(SHOP);
    expect(both(SHOP)).toBe(key); // nothing written yet
    put(".claude/concepts/index/state.json", JSON.stringify({ version: 3, decisions: '{"submitted": true}' }));
    expect(both(SHOP)).toBe("index");
    expect(readStore(storeDirFor(SHOP, root))).toMatchObject({ unprocessed: true, version: 3 });
    expect(recordPath(SHOP, root)).toBe(path.join(root, ".claude", "concepts", "index", "artifact.json"));
    // the sweep leaves it alone
    expect(sweepConceptStores(root, Date.now() + 60 * 24 * 3600 * 1000)).toEqual([]);
    // a second page of the name: nobody knows whose it is, until an open concept says so
    put(CAFE);
    expect([both(SHOP), both(CAFE)]).toEqual([key, conceptState.storeName(CAFE)]);
    put(".claude/concept-active.x.json", JSON.stringify({ html_path: SHOP, port: 1 }));
    expect([both(SHOP), both(CAFE)]).toEqual(["index", conceptState.storeName(CAFE)]);
    // … or the store itself
    put(".claude/concepts/index/PAGE", `${CAFE}\n`);
    expect([both(SHOP), both(CAFE)]).toEqual([key, "index"]);
    // a store of its own always wins
    fs.mkdirSync(path.join(root, ".claude", "concepts", conceptState.storeName(CAFE)));
    expect(both(CAFE)).toBe(conceptState.storeName(CAFE));
  });

  test("the store of a page directly in docs/concepts is never taken over", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "store-old-"));
    put(SHOP); put("docs/concepts/index.html"); put(".claude/concepts/index/state.json", "{}");
    expect(both(SHOP)).toBe(conceptState.storeName(SHOP));
    expect(both("docs/concepts/index.html")).toBe("index");
  });

  test("the bridge resumes the round in the old store and signs it", async (ctx) => {
    if (!PY) ctx.skip();
    root = fs.mkdtempSync(path.join(os.tmpdir(), "store-old-"));
    put(SHOP, "<html></html>");
    put(".claude/concepts/index/state.json", JSON.stringify({ version: 3, decisions: '{"submitted": true}' }));
    const port = 21000 + (process.pid % 1000);
    const proc = spawn(PY, [SERVER, String(port), root, "--html", SHOP], { stdio: "ignore", env: { ...process.env, CONCEPT_BRIDGE_REGISTRY_DIR: path.join(root, "reg") } });
    try {
      let r = null;
      for (let i = 0; i < 80 && !r; i++) {
        try { r = await (await fetch(`http://127.0.0.1:${port}/pending`)).json(); } catch { await new Promise((ok) => setTimeout(ok, 125)); }
      }
      expect(r).toMatchObject({ pending: true, version: 3 });
      expect(fs.readFileSync(path.join(root, ".claude", "concepts", "index", "PAGE"), "utf8").trim()).toBe(SHOP);
    } finally { await new Promise((ok) => { if (proc.exitCode !== null) return ok(); proc.once("exit", ok); proc.kill("SIGKILL"); }); }
  }, 30000);

  test("the orphan sweep finds the page of a nested store", () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "store-name-"));
    fs.mkdirSync(path.join(root, "docs", "concepts", "a"), { recursive: true });
    fs.writeFileSync(path.join(root, "docs", "concepts", "a", "index.html"), "");
    for (const p of NESTED.slice(0, 2)) fs.mkdirSync(storeDirFor(p, root), { recursive: true });
    const later = Date.now() + 60 * 24 * 3600 * 1000;
    expect(sweepConceptStores(root, later)).toEqual([conceptState.storeName(NESTED[1])]);
  });
});
