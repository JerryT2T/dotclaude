import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createRequire } from "node:module";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// #1488: what devops writes into the person's files by itself follows their answer, and can be taken back.
const require = createRequire(import.meta.url);
const { inspect, undo } = require("./devops-changes.js");
const { IDS } = require("../hooks/lib/auto-changes.js");
const { BLOCK_START } = require("../hooks/lib/runtime-ignores.js");
const { setupProject } = require("../hooks/session-start/ss.project.setup.js");

const START = path.resolve(import.meta.dirname, "..", "hooks", "session-start");
const HOOKS = ["ss.permissions.ensure.js", "ss.statusline.ensure.js", "ss.thinking.display.js"];
let dir, home, repo;
const settings = () => path.join(home, ".claude", "settings.json");
const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8", windowsHide: true });
const answerAll = (value) => fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), JSON.stringify({ autoChanges: Object.fromEntries(IDS.map((id) => [id, value])) }));
const start = () => HOOKS.map((h) => spawnSync(process.execPath, [path.join(START, h)], { env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CODE_REMOTE: "" }, input: "{}", encoding: "utf8", windowsHide: true }).stdout);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "devops-changes-"));
  home = path.join(dir, "home");
  repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
  fs.mkdirSync(repo);
  fs.writeFileSync(settings(), '{"model":"opus"}');
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), `dist/\n\n${BLOCK_START}\n**/.claude/batch.md\n# <<< claude (managed) <<<\n\nlocal/\n`);
  git("add", "."); git("commit", "-qm", "init");
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("changes devops makes by itself", () => {
  test('"none": a session start leaves settings.json and .gitignore byte-identical', () => {
    answerAll("no");
    const before = [settings(), path.join(repo, ".gitignore")].map((f) => fs.readFileSync(f, "utf8"));
    expect(start().join("")).toBe("");
    expect(setupProject({ cwd: repo, home }).offer).toBeNull();
    expect([settings(), path.join(repo, ".gitignore")].map((f) => fs.readFileSync(f, "utf8"))).toEqual(before);
  });

  test("no answer: settings changes are made and named once, .gitignore is only offered, once", () => {
    const ignore = fs.readFileSync(path.join(repo, ".gitignore"), "utf8");
    for (const out of start()) expect(out).toMatch(/Show the user this line verbatim/);
    expect(start().join("")).toBe("");
    expect(setupProject({ cwd: repo, home })).toMatchObject({ gitignore: "offer", offer: expect.stringContaining("out of date") });
    expect(setupProject({ cwd: repo, home }).offer).toBeNull();
    expect(fs.readFileSync(path.join(repo, ".gitignore"), "utf8")).toBe(ignore);
  });

  test('"all": made without a word', () => {
    answerAll("yes");
    expect(start().join("")).toBe("");
    expect(setupProject({ cwd: repo, home })).toMatchObject({ gitignore: "written", offer: null });
    expect(inspect({ home, cwd: repo }).map((r) => [r.id, r.there])).toEqual(IDS.map((id) => [id, true]));
  });

  test("undo takes everything back, keeps the person's own lines and lets nothing return", () => {
    answerAll("yes");
    start();
    setupProject({ cwd: repo, home });
    expect(undo("all", { home, cwd: repo })).toEqual([...IDS]);
    const now = JSON.parse(fs.readFileSync(settings(), "utf8"));
    expect(now).toEqual({ model: "opus", permissions: { allow: [] } });
    expect(fs.readFileSync(path.join(repo, ".gitignore"), "utf8")).toBe("dist/\n\nlocal/\n");
    start();
    setupProject({ cwd: repo, home });
    expect(JSON.parse(fs.readFileSync(settings(), "utf8"))).toEqual(now);
    expect(fs.readFileSync(path.join(repo, ".gitignore"), "utf8")).toBe("dist/\n\nlocal/\n");
  });

  test("the full-text switch without a note of devops can be the person's own: only its id takes it back", () => {
    fs.writeFileSync(settings(), '{"env":{"CLAUDE_CODE_THINKING_DISPLAY_UPDATES":"0"}}');
    expect(undo("all", { home, cwd: repo })).not.toContain("thinkingDisplay");
    expect(JSON.parse(fs.readFileSync(settings(), "utf8")).env).toBeDefined();
    expect(undo("thinkingDisplay", { home, cwd: repo })).toEqual(["thinkingDisplay"]);
  });

  test("a status line of the person's own is never taken for devops'", () => {
    fs.writeFileSync(settings(), '{"statusLine":{"type":"command","command":"my-line"}}');
    expect(undo("statusline", { home, cwd: repo })).toEqual([]);
    expect(JSON.parse(fs.readFileSync(settings(), "utf8")).statusLine.command).toBe("my-line");
  });

  test("merge.conflictstyle is shown, but only its own id removes it", () => {
    git("config", "merge.conflictstyle", "diff3");
    expect(undo("all", { home, cwd: repo })).not.toContain("conflictStyle");
    expect(undo("conflictStyle", { home, cwd: repo })).toEqual(["conflictStyle"]);
    expect(() => git("config", "--local", "--get", "merge.conflictstyle")).toThrow();
  });
});
