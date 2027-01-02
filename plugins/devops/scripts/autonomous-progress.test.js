import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { check } from "./autonomous-progress.js";

const MIN = 60_000;
let dir;
const git = (args, env = {}) => execFileSync("git", args, { cwd: dir, stdio: "pipe", env: { ...process.env, ...env } });
const age = (file, minutes) => { const t = new Date(Date.now() - minutes * MIN); fs.utimesSync(path.join(dir, file), t, t); };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "progress-"));
  git(["init", "-q"]);
  const old = new Date(Date.now() - 300 * MIN).toISOString();
  fs.writeFileSync(path.join(dir, "a.txt"), "1");
  git(["add", "."]);
  git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "x"], { GIT_COMMITTER_DATE: old, GIT_AUTHOR_DATE: old });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("does the watched run still get somewhere (#1487)", () => {
  it("an old commit alone is no progress", () => {
    expect(check(dir)).toMatchObject({ progress: false, mark: "commit" });
  });

  it("a state file, a changed file or a commit five minutes old is", () => {
    fs.writeFileSync(path.join(dir, "AUTONOMOUS-LOG.md"), "x");
    age("AUTONOMOUS-LOG.md", 5);
    expect(check(dir)).toMatchObject({ progress: true, mark: "AUTONOMOUS-LOG.md" });
    age("AUTONOMOUS-LOG.md", 90);
    expect(check(dir).progress).toBe(false);
    fs.writeFileSync(path.join(dir, "a.txt"), "2");
    age("a.txt", 5);
    expect(check(dir)).toMatchObject({ progress: true, mark: "a.txt" });
    age("a.txt", 90);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "y"]);
    expect(check(dir)).toMatchObject({ progress: true, mark: "commit" });
  });

  it("the one fresh file among more than 500 old ones is found", () => {
    for (let i = 0; i < 520; i++) { const f = `u${String(i).padStart(3, "0")}.txt`; fs.writeFileSync(path.join(dir, f), ""); age(f, 90); }
    fs.writeFileSync(path.join(dir, "zz.txt"), "");
    age("zz.txt", 5);
    expect(check(dir)).toMatchObject({ progress: true, mark: "zz.txt" });
  });

  it("a folder without git and without marks is none", () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "progress-bare-"));
    expect(check(bare)).toEqual({ progress: false, mark: null, ageMin: null });
    fs.rmSync(bare, { recursive: true, force: true });
  });
});
