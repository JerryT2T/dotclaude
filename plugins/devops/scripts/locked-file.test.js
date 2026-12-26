import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const realFs = require("node:fs");

// Windows: a file another program holds open for writing (sync client, virus scanner,
// editor) can fail to be read for a moment with EBUSY. "Cannot read it" is not
// "it is not there": every script here writes the file back.
let dir;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "locked-"))); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

function lock(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  const read = realFs.readFileSync;
  vi.spyOn(realFs, "readFileSync").mockImplementation((f, ...rest) => {
    if (f === file) throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: "EBUSY" });
    return read(f, ...rest);
  });
  return () => { vi.restoreAllMocks(); return fs.readFileSync(file, "utf8"); };
}

describe("a file that cannot be read right now is not overwritten", () => {
  test("output-style: ~/.claude/settings.json", () => {
    const text = '{"permissions":{"allow":["Bash"]}}';
    const after = lock(path.join(dir, ".claude", "settings.json"), text);
    expect(() => require("./output-style.js").set("Quiet", { home: dir })).toThrow(/EBUSY/);
    expect(after()).toBe(text);
  });

  test("claude-ignore: .gitignore", () => {
    execFileSync("git", ["init", "-q", dir]);
    const after = lock(path.join(dir, ".gitignore"), "node_modules/\n");
    expect(() => require("./claude-ignore.js").migrateRepo(dir)).toThrow(/EBUSY/);
    expect(after()).toBe("node_modules/\n");
  });

  test("secret-inventory: the history in key-portals.json", () => {
    const text = '{"version":1,"entries":[]}';
    const after = lock(path.join(dir, ".claude", "key-portals.json"), text);
    expect(() => require("./secret-inventory.js").record({ project: "p", portal: "Vercel" }, { home: dir })).toThrow(/EBUSY/);
    expect(after()).toBe(text);
  });
});
