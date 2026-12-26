import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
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

  test("task-queue: the list other sessions work on", () => {
    const file = path.join(dir, "queue", "r.json");
    const Q = require("./task-queue.js");
    expect(Q.run(["init", "a", "--max", "2", "--hours", "1"], { file, session: "s1" }).ok).toBe(true);
    const text = fs.readFileSync(file, "utf8");
    const after = lock(file, text);
    expect(Q.run(["init", "b", "--max", "2", "--hours", "1"], { file, session: "s2" })).toMatchObject({ ok: false, error: expect.stringMatching(/EBUSY/) });
    expect(after()).toBe(text);
  });

  test("concept-artifact: the url and the processed ids of a concept", () => {
    const { run, recordPath } = require("./concept-artifact.js");
    const o = { page: "docs/concepts/x.html", root: dir };
    const url = "https://claude.ai/artifact/abcdef123";
    run({ ...o, cmd: "record", url });
    expect(run({ ...o, cmd: "mark", ids: "s1" }).ok).toBe(true);
    const file = recordPath(o.page, dir);
    const text = fs.readFileSync(file, "utf8");
    const after = lock(file, text);
    expect(run({ ...o, cmd: "mark", ids: "s2" })).toMatchObject({ ok: false, reason: expect.stringMatching(/EBUSY/) });
    expect(run({ ...o, cmd: "record", url })).toMatchObject({ ok: false });
    expect(after()).toBe(text);
  });

  test("batch: no image is pruned while a note that may name it cannot be read", () => {
    const B = require("../hooks/lib/batch-state.js");
    const img = path.join(B.assetsDir(dir), "2026-01-01T00-00-00-000Z-1.png");
    fs.mkdirSync(path.dirname(img), { recursive: true });
    fs.writeFileSync(img, "png");
    fs.utimesSync(img, new Date(0), new Date(0));
    lock(B.notesPath(dir), `[Anhang-Datei] ${img}\n`);
    expect(B.pruneAssets(dir)).toEqual([]);
    expect(fs.existsSync(img)).toBe(true);
  });

  test("devops-setup: ~/.claude/settings.json", () => {
    const text = '{"permissions":{"allow":["Bash"]}}';
    const after = lock(path.join(dir, ".claude", "settings.json"), text);
    expect(() => require("../hooks/lib/devops-setup.js").setLanguage("de", dir)).toThrow(/EBUSY/);
    expect(after()).toBe(text);
  });

  test("cloud-rules: the repo's own lines in .claude/rules/devops.md", () => {
    execFileSync("git", ["init", "-q", dir]);
    const rules = require("./cloud-rules.js");
    const after = lock(rules.check(dir).file, "our own rule\n");
    expect(() => rules.write(dir)).toThrow(/EBUSY/);
    expect(after()).toBe("our own rule\n");
  });

  test("project setup at session start: .gitignore and .git/info/exclude", () => {
    execFileSync("git", ["init", "-q", dir]);
    const { syncGitignore } = require("../hooks/session-start/ss.project.setup.js");
    let after = lock(path.join(dir, ".git", "info", "exclude"), "/mine\n");
    expect(syncGitignore(dir, false, path.join(dir, ".git"))).toBe("error");
    expect(after()).toBe("/mine\n");
    after = lock(path.join(dir, ".gitignore"), "node_modules/\n");
    expect(syncGitignore(dir, true, path.join(dir, ".git"))).toBe("error");
    expect(after()).toBe("node_modules/\n");
  });
});

describe("a settings file with a typo is not overwritten", () => {
  const run = (script, args, env) => spawnSync(process.execPath, [path.join(import.meta.dirname, script), ...args], { cwd: dir, encoding: "utf8", env: { ...process.env, ...env } });

  test("governor: config.json", () => {
    const { paths } = require("./governor/config.js");
    const p = paths(dir);
    fs.mkdirSync(path.dirname(p.config), { recursive: true });
    fs.writeFileSync(p.config, '{"enabled": true,}');
    const r = run("governor/cli.js", ["not-priority", "game.exe"], { DOTCLAUDE_GOVERNOR_HOME: dir, HOME: dir, USERPROFILE: dir });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/cannot be read as JSON/);
    expect(fs.readFileSync(p.config, "utf8")).toBe('{"enabled": true,}');
  });

  test("token scan: .claude/token-config.json", () => {
    execFileSync("git", ["init", "-q", dir]);
    const file = path.join(dir, ".claude", "token-config.json");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"plan":"pro",}');
    fs.utimesSync(file, new Date(0), new Date(0));
    const r = run("../hooks/session-start/ss.tokens.scan.js", [], { DEVOPS_DEFERRED_PHASE: "1", HOME: dir, USERPROFILE: dir });
    expect(r.stderr).toMatch(/cannot be read as JSON/);
    expect(fs.readFileSync(file, "utf8")).toBe('{"plan":"pro",}');
  });
});
