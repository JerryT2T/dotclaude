import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateVersionFiles, verifyVersionFiles, readVersion } from "./version.js";

// Project-declared version files (#941): bumped with the built-in files and
// checked by version-consistent. Real files in a temp npm project.

let dir;
const TS = "src/app/version.ts";
const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");
const write = (rel, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf941-"));
  write("package.json", JSON.stringify({ name: "app", version: "0.86.0" }, null, 2) + "\n");
  write("CHANGELOG.md", "# Changelog\n"); // the built-in check requires the file
  write(TS, "export const APP_VERSION = '0.86.0';\nexport const OTHER = '9.9.9';\n");
  write("app.json", JSON.stringify({ expo: { version: "0.86.0" } }, null, 2) + "\n");
});

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const DECLARED = [
  { path: TS, pattern: "APP_VERSION = '([^']+)'" },
  { path: "app.json", key: "expo.version" },
];

describe("npm lock files", () => {
  const lock = (v) => ({ name: "app", version: v, lockfileVersion: 3, packages: { "": { name: "app", version: v }, "node_modules/dep": { version: "0.85.0" } } });

  test("the bump takes package-lock.json along, also one an earlier ship left behind", () => {
    write("package-lock.json", JSON.stringify(lock("0.85.0"), null, 2) + "\n");
    expect(updateVersionFiles("0.86.0", "0.86.1", dir)).toContainEqual({ file: "package-lock.json", updated: true });
    const want = lock("0.86.1");
    expect(read("package-lock.json")).toBe(JSON.stringify(want, null, 2) + "\n");
  });

  test("a lock file without a version, and a project without one, stay as they are", () => {
    updateVersionFiles("0.86.0", "0.86.1", dir);
    expect(fs.existsSync(path.join(dir, "package-lock.json"))).toBe(false);
    const bare = '{"lockfileVersion":3,"packages":{"":{"name":"app"}}}';
    write("package-lock.json", bare);
    updateVersionFiles("0.86.1", "0.86.2", dir);
    expect(read("package-lock.json")).toBe(bare);
  });
});

describe("declared version files (#941)", () => {
  test("bump writes a pattern file and a JSON key; nothing else in the file moves", () => {
    const res = updateVersionFiles("0.86.0", "0.86.1", dir, DECLARED);
    expect(res).toEqual(expect.arrayContaining([
      { file: TS, updated: true, declared: true },
      { file: "app.json", updated: true, declared: true },
    ]));
    expect(read(TS)).toBe("export const APP_VERSION = '0.86.1';\nexport const OTHER = '9.9.9';\n");
    expect(JSON.parse(read("app.json")).expo.version).toBe("0.86.1");
    expect(verifyVersionFiles("0.86.1", dir, DECLARED)).toEqual({ consistent: true, mismatches: [] });
  });

  test("a declared file left behind fails version-consistent", () => {
    updateVersionFiles("0.86.0", "0.86.1", dir); // without the declaration: the #941 symptom
    const v = verifyVersionFiles("0.86.1", dir, DECLARED);
    expect(v.consistent).toBe(false);
    expect(v.mismatches).toEqual(expect.arrayContaining([
      { file: TS, expected: "0.86.1", found: "0.86.0" },
      { file: "app.json", expected: "0.86.1", found: "0.86.0" },
    ]));
  });

  test("missing file, unmatched pattern or a path outside the project → mismatch, never a silent skip", () => {
    const v = verifyVersionFiles("0.86.0", dir, [
      { path: "nope.ts", pattern: "V = '([^']+)'" },
      { path: TS, pattern: "NOT_THERE = '([^']+)'" },
      { path: "../outside.json", key: "version" },
    ]);
    expect(v.mismatches.map((m) => m.found)).toEqual(["(not found)", "(pattern not found)", "(path outside the project)"]);
  });

  test("a project file whose name starts with '..' is inside the project", () => {
    write("..gen/version.json", JSON.stringify({ version: "0.86.0" }));
    expect(verifyVersionFiles("0.86.0", dir, [{ path: "..gen/version.json", key: "version" }]).consistent).toBe(true);
  });

  test("the capture group is replaced at its own offset, not at an earlier identical text", () => {
    write("build.txt", "0.86.0 built as v0.86.0\n");
    updateVersionFiles("0.86.0", "0.86.1", dir, [{ path: "build.txt", pattern: "0\\.86\\.0 built as v(\\d+\\.\\d+\\.\\d+)" }]);
    expect(read("build.txt")).toBe("0.86.0 built as v0.86.1\n");
  });

  test("without declared files the behaviour is unchanged", () => {
    updateVersionFiles("0.86.0", "0.86.1", dir);
    expect(read(TS)).toContain("'0.86.0'");
    expect(verifyVersionFiles("0.86.1", dir).consistent).toBe(true);
  });
});

describe("versionFiles / Home Assistant fallback (#1017)", () => {
  const HA = "custom_components/fin/manifest.json";
  let bare;
  beforeEach(() => {
    bare = fs.mkdtempSync(path.join(os.tmpdir(), "vf1017-"));
    fs.mkdirSync(path.join(bare, "custom_components/fin"), { recursive: true });
    fs.writeFileSync(path.join(bare, HA), JSON.stringify({ domain: "fin", version: "0.26.0" }, null, 2) + "\n");
    fs.writeFileSync(path.join(bare, "const.py"), 'VERSION = "0.26.0"\n');
    fs.writeFileSync(path.join(bare, "CHANGELOG.md"), "## [0.26.0]\n");
  });
  afterEach(() => fs.rmSync(bare, { recursive: true, force: true }));

  test("reads the first declared file when no built-in manifest exists", () => {
    const r = readVersion(bare, [{ path: "const.py", pattern: 'VERSION = "([^"]+)"' }]);
    expect(r).toEqual({ version: "0.26.0", type: "declared", file: "const.py" });
  });

  test("detects the HA manifest without versionFiles and bumps it", () => {
    expect(readVersion(bare)).toEqual({ version: "0.26.0", type: "home-assistant", file: HA });
    const res = updateVersionFiles("0.26.0", "0.27.0", bare);
    expect(res).toEqual(expect.arrayContaining([{ file: HA, updated: true }]));
    expect(readVersion(bare).version).toBe("0.27.0");
    expect(verifyVersionFiles("0.27.0", bare).mismatches.some((m) => m.file === HA)).toBe(false);
  });

  test("declared files take precedence over the HA probe", () => {
    const r = readVersion(bare, [{ path: "const.py", pattern: 'VERSION = "([^"]+)"' }]);
    expect(r.type).toBe("declared");
  });

  test("built-in package.json still wins and nothing found stays null", () => {
    expect(readVersion(dir, [{ path: TS, pattern: "APP_VERSION = '([^']+)'" }]).type).toBe("npm");
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "vf1017e-"));
    try { expect(readVersion(empty)).toEqual({ version: null, type: null, file: null }); }
    finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });
});
