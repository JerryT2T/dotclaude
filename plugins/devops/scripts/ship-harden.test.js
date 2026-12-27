import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { run, addedLines } = require("./ship-harden.js");
const SCRIPT = path.join(import.meta.dirname, "ship-harden.js");

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
const lf = (s) => s.replace(/\r\n/g, "\n");

let root;
let work;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ship-harden-"));
  const origin = path.join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  work = path.join(root, "work");
  git(root, "clone", "-q", origin, work);
  git(work, "config", "user.email", "t@t");
  git(work, "config", "user.name", "t");
  fs.writeFileSync(path.join(work, "a.js"), "export function a() {\n  return 1;\n}\n");
  fs.writeFileSync(path.join(work, "old.test.js"), "test.only('pre-existing', () => {});\n");
  git(work, "add", "-A"); git(work, "commit", "-q", "-m", "init"); git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-q", "-b", "feat/x");
});
afterEach(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows */ } });

function commit(files) {
  for (const [f, body] of Object.entries(files)) fs.writeFileSync(path.join(work, f), body);
  git(work, "add", "-A"); git(work, "commit", "-q", "-m", "change");
}

describe("ship-harden — the auto-harden ship path as a script", () => {
  test("empty diff → not applicable, but checked", () => {
    expect(run({ base: "main", cwd: work, files: [] })).toMatchObject({ applicable: false, checked: true, reason: "empty diff" });
  });

  test("a missing origin/<base> is not checked, never an empty diff", () => {
    commit({ "c.js": "const apiKey = '" + "abcdefghijklmnopqrstuvwxyz" + "';\n" });
    const r = run({ base: "nope", cwd: work, files: [] });
    expect(r).toMatchObject({ applicable: false, checked: false });
    expect(r.reason).toMatch(/^not checked: .*origin\/nope/);
    expect(r.skipped).toEqual([r.reason]);
  });

  test("outside a repository → not checked", () => {
    const r = run({ base: "main", cwd: root, files: [] });
    expect(r).toMatchObject({ applicable: false, checked: false });
    expect(r.reason).toMatch(/^not checked: /);
  });

  test("unrelated histories (no merge base) → not checked", () => {
    git(work, "checkout", "-q", "--orphan", "lone");
    git(work, "commit", "-q", "-m", "orphan");
    expect(run({ base: "main", cwd: work, files: [] })).toMatchObject({ checked: false, reason: expect.stringMatching(/merge base/) });
  });

  test("H1 and H2 are fixed mechanically, only on added lines", () => {
    commit({
      "b.test.js": "describe.only('x', () => {\n  fit('y', () => {});\n});\n",
      "a.js": "export function a() {\n  debugger;\n  return 1;\n}\n",
    });
    const r = run({ base: "main", cwd: work, files: [] });
    expect(r.applicable).toBe(true);
    expect(r.fixed.map((f) => f.id).sort()).toEqual(["H1", "H1", "H2"]);
    expect(lf(fs.readFileSync(path.join(work, "b.test.js"), "utf8"))).toBe("describe('x', () => {\n  it('y', () => {});\n});\n");
    expect(lf(fs.readFileSync(path.join(work, "a.js"), "utf8"))).toBe("export function a() {\n  return 1;\n}\n");
    // The pre-existing .only in an untouched file is not this ship's finding.
    expect(fs.readFileSync(path.join(work, "old.test.js"), "utf8")).toContain("test.only");
  });

  test("strict: nothing is applied, every finding reported", () => {
    commit({ "a.js": "export function a() {\n  debugger;\n  return 1;\n}\n" });
    const r = run({ base: "main", cwd: work, strict: true, files: [] });
    expect(r.fixed).toEqual([]);
    expect(r.findings).toEqual([expect.objectContaining({ id: "H2", file: "a.js", line: 2 })]);
    expect(fs.readFileSync(path.join(work, "a.js"), "utf8")).toContain("debugger;");
  });

  test("report-only checks H3–H7, H3 first", () => {
    commit({
      "c.js": [
        "// TODO tidy this",
        "try { x(); } catch {}",
        "setInterval(tick, 1000);",
        "const apiKey = '" + "abcdefghijklmnopqrstuvwxyz" + "';", // split so this fixture is no finding itself
      ].join("\n") + "\n",
      "d.test.js": "test.skip('later', () => {});\n",
    });
    const r = run({ base: "main", cwd: work, files: [] });
    expect(r.findings[0].id).toBe("H3");
    expect(r.findings.map((f) => f.id).sort()).toEqual(["H3", "H4", "H5", "H6", "H7"]);
    expect(r.fixed).toEqual([]);
  });

  test("a catch with a comment, clearInterval in the file, and CHANGELOG are no findings", () => {
    commit({
      "e.js": "try { x(); } catch { /* optional */ }\nconst t = setInterval(f, 1);\nclearInterval(t);\n",
      "CHANGELOG.md": "- TODO in prose\n",
    });
    expect(run({ base: "main", cwd: work, files: [] }).findings).toEqual([]);
  });

  test("uncommitted changes count too; the file scope narrows", () => {
    fs.writeFileSync(path.join(work, "f.js"), "debugger;\n");
    fs.writeFileSync(path.join(work, "g.js"), "debugger;\n");
    git(work, "add", "-N", "f.js", "g.js");
    const r = run({ base: "main", cwd: work, strict: true, files: ["f.js"] });
    expect(r.findings.map((f) => f.file)).toEqual(["f.js"]);
  });

  test("CLI prints one JSON object and exits 0", () => {
    commit({ "a.js": "export function a() {\n  debugger;\n  return 1;\n}\n" });
    const res = spawnSync(process.execPath, [SCRIPT, "--invoked-by=ship", "--base=main", `--cwd=${work}`, "--dry-run"], { encoding: "utf8" });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout);
    expect(out.findings).toEqual([expect.objectContaining({ id: "H2", detail: "mechanical fix available (dry run)" })]);
    expect(fs.readFileSync(path.join(work, "a.js"), "utf8")).toContain("debugger;");
  });

  test("CLI: a missing base prints checked:false", () => {
    const res = spawnSync(process.execPath, [SCRIPT, "--base=nope", `--cwd=${work}`], { encoding: "utf8" });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ applicable: false, checked: false });
  });

  test("addedLines reads -U0 hunks with their new line numbers", () => {
    const diff = "+++ b/x.js\n@@ -1,0 +3,2 @@\n+one\n+two\n";
    expect([...addedLines(diff)]).toEqual([["x.js", [{ line: 3, text: "one" }, { line: 4, text: "two" }]]]);
  });
});

describe("ship-harden — fixture strings are no code (first real run, 2026-09-27)", () => {
  test("a .only / debugger / TODO / setInterval inside a string literal or regex is left alone", () => {
    commit({
      "h.test.js": [
        "const fixture = \"describe.only('x', () => {})\";",
        "const src = 'debugger;';",
        "const re = /\b(TODO|FIXME)\b/;",
        "const code = `setInterval(tick, 1)`;",
        "it('real', () => {}); // TODO: a real comment",
      ].join("\n") + "\n",
    });
    const r = run({ base: "main", cwd: work, files: [] });
    expect(r.fixed).toEqual([]);
    expect(r.findings).toEqual([expect.objectContaining({ id: "H7", line: 5 })]);
    expect(fs.readFileSync(path.join(work, "h.test.js"), "utf8")).toContain("describe.only('x'");
  });
});

describe("ship-harden — auto-fix never rewrites code that is no focused test", () => {
  const read = (f) => fs.readFileSync(path.join(work, f), "utf8");
  const ship = () => run({ base: "main", cwd: work, files: [] });
  /** Commit the file, ship it, expect the bytes untouched and nothing reported as fixed. */
  function untouched(file, body) {
    commit({ [file]: body });
    const r = ship();
    expect(r.fixed).toEqual([]);
    expect(read(file)).toBe(body);
    return r;
  }

  test.each([
    ["a method call", "clf.fit(X, y);\n"],
    ["an xterm addon", "  fitAddon.fit();\n"],
    ["optional chaining", "addon?.fit('x', 1);\n"],
    ["a $-prefixed name", "$fit('x', () => {});\n"],
    ["a function declaration", "function fit(el) { return el; }\n"],
    ["a method definition", "class Fake {\n  fit(data) { return data; }\n}\n"],
    ["a data call", "  fit(samples, labels);\n"],
    ["an empty call", "  fit();\n"],
    ["a one-string helper", "  fit('contain');\n"],
    ["a locally defined helper", "const fit = (a, b) => a;\nfit('name', 2);\n"],
    ["an imported helper", "import { fit } from './layout';\nfit('name', 2);\n"],
    ["a member named test.only", "model.test.only('x', 1);\n"],
    ["a non-string .only", "context.only(userId);\n"],
    ["a multi-line template fixture", "const src = `\nfit('x', () => {});\ndescribe.only('y', () => {});\ndebugger;\n`;\n"],
    ["a block comment", "/*\nfit('x', () => {});\ndebugger;\n*/\n"],
  ])("%s stays as it is", (_name, body) => {
    untouched("n.test.js", body);
  });

  test("python and non-code files in a test folder are never rewritten", () => {
    untouched("test_model.py", "fit('x', 1)\nit.only('x', 2)\ndebugger\n");
    fs.mkdirSync(path.join(work, "__tests__"));
    untouched("__tests__/notes.md", "fit('x', () => {});\nit.only('a', b);\n");
  });

  test.each([
    ["after if", "if (x)\n  debugger;\nrun();\n"],
    ["after else", "if (x) a(); else\n  debugger;\nrun();\n"],
    ["semicolon-less before a paren line", "a = b\ndebugger\n(function () {})()\n"],
    ["a JSX text line", "const a = (\n  <p>\n    debugger\n  </p>\n);\n"],
  ])("debugger %s is reported, not deleted", (_name, body) => {
    const r = untouched("n.jsx", body);
    for (const f of r.findings) expect(f.id).toBe("H2");
  });

  test("a string on the same line is left alone while the real call is fixed", () => {
    commit({ "s.test.js": "const a = \"it.only('s')\"; it.only('real', () => {}); // fit('c', x)\n" });
    ship();
    expect(read("s.test.js")).toBe("const a = \"it.only('s')\"; it('real', () => {}); // fit('c', x)\n");
  });

  test("real focused calls are still fixed, mixed line endings and other lines survive", () => {
    commit({ "r.test.ts": "const x = 1;\r\nfdescribe(\"d\", () => {\n  fit(`n`, async () => {});\r\n  test.describe.only('p', () => {});\n  fit(\n    'multi', () => {});\n});\n" });
    const r = ship();
    expect(r.fixed.map((f) => f.line)).toEqual([5, 4, 3, 2]);
    expect(read("r.test.ts")).toBe("const x = 1;\r\ndescribe(\"d\", () => {\n  it(`n`, async () => {});\r\n  test.describe('p', () => {});\n  it(\n    'multi', () => {});\n});\n");
  });

  test("a file that is not valid UTF-8 is not rewritten", () => {
    const body = Buffer.concat([Buffer.from("// caf"), Buffer.from([0xe9]), Buffer.from("\ndebugger;\n")]);
    fs.writeFileSync(path.join(work, "l.js"), body);
    git(work, "add", "-A"); git(work, "commit", "-q", "-m", "latin1");
    const r = ship();
    expect(r.fixed).toEqual([]);
    expect(fs.readFileSync(path.join(work, "l.js")).equals(body)).toBe(true);
    expect(r.findings).toEqual([expect.objectContaining({ id: "H2" })]);
  });

  test("a file with an umlaut is checked like any other", () => {
    commit({ "größe.js": "debugger;\n" });
    const r = ship();
    expect(r.fixed).toEqual([expect.objectContaining({ file: "größe.js" })]);
    expect(fs.readFileSync(path.join(work, "größe.js"), "utf8")).not.toContain("debugger");
  });
});
