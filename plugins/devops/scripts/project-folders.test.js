import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { projectFolders, isThrowaway } from "./project-folders.js";

const made = [];
const mk = () => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "project-folders-"))); made.push(d); return d; };
afterEach(() => { while (made.length) fs.rmSync(made.pop(), { recursive: true, force: true }); });

describe("projectFolders", () => {
  test("every repo below the root by name, also one no session ever ran in; plain folders and worktrees stay out", () => {
    const root = mk();
    for (const n of ["homeassistant-jerry", "dotclaude"]) fs.mkdirSync(path.join(root, n, ".git"), { recursive: true });
    fs.mkdirSync(path.join(root, "notes"));
    fs.mkdirSync(path.join(root, "linked"));
    fs.writeFileSync(path.join(root, "linked", ".git"), "gitdir: elsewhere\n");
    const list = projectFolders({ home: mk(), roots: [root], tmpDir: path.join(root, "none") });
    // The fixture itself lies in the machine's temp folder, which the fixed patterns also know on Windows and macOS.
    const names = list.map((p) => p.name);
    if (isThrowaway(root, path.join(root, "none"))) expect(names).toEqual([]);
    else expect(names).toEqual(["dotclaude", "homeassistant-jerry"]);
  });

  test("temp folders and scratch workspaces are throwaway, a project folder is not", () => {
    expect(isThrowaway("C:/Users/J/AppData/Local/Temp/ab-case-iBSFng")).toBe(true);
    expect(isThrowaway(path.join(os.tmpdir(), "ab-case-x"))).toBe(true);
    expect(isThrowaway("C:/Users/J/AppData/Local/Claude-Data/x/scratch-workspaces/a/b/scratch-1")).toBe(true);
    expect(isThrowaway("P:/Projects/homeassistant-jerry")).toBe(false);
    expect(isThrowaway("P:/Projects/temp-tool")).toBe(false);
  });
});
