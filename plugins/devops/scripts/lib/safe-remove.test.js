import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const { safeRemoveDir, findReparsePoints } = createRequire(import.meta.url)("./safe-remove.js");

const tmps = [];
function tmp() { const d = fs.mkdtempSync(path.join(os.tmpdir(), "safe-rm-")); tmps.push(d); return d; }
afterEach(() => { for (const d of tmps.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* */ } } });

function fixture() {
  const root = tmp();
  const target = path.join(root, "plugin-data", "node_modules");
  fs.mkdirSync(path.join(target, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(target, "pkg", "index.js"), "x");
  fs.writeFileSync(path.join(target, "a.txt"), "a");
  const wt = path.join(root, "worktrees", "x");
  fs.mkdirSync(path.join(wt, "mcp-server"), { recursive: true });
  fs.symlinkSync(target, path.join(wt, "mcp-server", "node_modules"), "junction");
  return { root, target, wt };
}

describe("safeRemoveDir", () => {
  test("removes a folder holding a junction and leaves the target intact", () => {
    const { target, wt } = fixture();
    const r = safeRemoveDir(wt);
    expect(r.removed).toBe(true);
    expect(r.links).toHaveLength(1);
    expect(fs.existsSync(wt)).toBe(false);
    expect(fs.readFileSync(path.join(target, "pkg", "index.js"), "utf8")).toBe("x");
    expect(fs.readFileSync(path.join(target, "a.txt"), "utf8")).toBe("a");
  });

  test("keeps a folder with regular files unless files:true", () => {
    const { target, wt } = fixture();
    fs.writeFileSync(path.join(wt, "mine.txt"), "m");
    const r = safeRemoveDir(wt);
    expect(r.removed).toBe(false);
    expect(fs.existsSync(path.join(wt, "mine.txt"))).toBe(true);
    expect(fs.existsSync(path.join(target, "a.txt"))).toBe(true);
    expect(safeRemoveDir(wt, { files: true }).removed).toBe(true);
    expect(fs.existsSync(path.join(target, "a.txt"))).toBe(true);
  });

  test("unlinks a top-level junction as a link", () => {
    const { target, root } = fixture();
    const link = path.join(root, "lnk");
    fs.symlinkSync(target, link, "junction");
    expect(safeRemoveDir(link, { files: true }).removed).toBe(true);
    expect(fs.existsSync(path.join(target, "a.txt"))).toBe(true);
  });

  test("treats a missing path as removed", () => {
    expect(safeRemoveDir(path.join(tmp(), "nope")).removed).toBe(true);
  });
});

describe("findReparsePoints", () => {
  test("lists links without descending into them", () => {
    const { wt } = fixture();
    expect(findReparsePoints(wt)).toEqual([path.join(wt, "mcp-server", "node_modules")]);
  });
});
