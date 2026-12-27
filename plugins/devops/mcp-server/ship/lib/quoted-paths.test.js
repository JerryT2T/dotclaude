import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { scanConflictMarkers } from "./conflict-markers.js";
import { fileOverlap, parkedConceptPaths } from "./git.js";
import { changedVsBase } from "./test-step.js";
import { tagStartersAt } from "./tag-triggers.js";

// git quotes a name with non-ASCII letters ("gr\303\274n.md") unless it is asked for -z.
let dir;
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (f, text) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); };
const commit = (m) => { git("add", "-A"); git("commit", "-qm", m); };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "quoted-"));
  git("init", "-q", "-b", "main");
  write("grün.md", "a\n"); write("weg-ö.js", "x\n");
  commit("init");
  git("checkout", "-qb", "feat/x");
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe("files with umlauts in their name", () => {
  test("a committed conflict marker blocks the ship", () => {
    write("grün.md", "a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> main\n");
    commit("bad");
    const r = scanConflictMarkers(dir, { base: "main" });
    expect(r.clean).toBe(false);
    expect(r.offenders[0].file).toBe("grün.md");
  });

  test("overlap, test scope, parked concepts and workflows name the real file", () => {
    write("grün.md", "b\n"); fs.unlinkSync(path.join(dir, "weg-ö.js"));
    write(".github/workflows/veröffentlichen.yml", "on:\n  push:\n    tags: ['v*']\njobs: {}\n");
    commit("work");
    write("neu ä.js", "n\n");
    expect(fileOverlap("main", { cwd: dir }).branchFiles).toEqual(expect.arrayContaining(["grün.md", "weg-ö.js"]));
    const c = changedVsBase(dir);
    expect(c.files).toEqual(expect.arrayContaining(["grün.md", "neu ä.js"]));
    expect(c.deleted).toEqual(["weg-ö.js"]);
    expect(tagStartersAt("HEAD", ["v1.0.0"], { cwd: dir }).map((s) => s.file)).toEqual(["veröffentlichen.yml"]);
    git("checkout", "-qb", "parked/autosave/1");
    write("docs/concepts/prüfung.html", "x"); commit("concept");
    git("checkout", "-q", "feat/x");
    expect(parkedConceptPaths("main", { cwd: dir }).map((p) => p.path)).toEqual(["docs/concepts/prüfung.html"]);
  });
});
