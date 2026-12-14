import { describe, test, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const cfg = require("./devops-config.js");

const SCRIPT = path.resolve(import.meta.dirname, "..", "..", "scripts", "devops-config.js");

const tmp = [];
function mkTmp(prefix) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmp.push(d);
  return d;
}
afterEach(() => {
  while (tmp.length) fs.rmSync(tmp.pop(), { recursive: true, force: true });
});

/** A fake clone: main checkout with a `.git` dir and one linked worktree (no git needed). */
function fakeClone() {
  const main = mkTmp("cfg-main-");
  const admin = path.join(main, ".git", "worktrees", "wt");
  fs.mkdirSync(admin, { recursive: true });
  fs.writeFileSync(path.join(admin, "commondir"), "../..\n");
  const wt = path.join(main, ".claude", "worktrees", "wt");
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${admin}\n`);
  return { main, wt };
}

const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
};

describe("devops-config — resolution project > global > default", () => {
  test("defaults when neither file exists", () => {
    const { main } = fakeClone();
    const { values, sources } = cfg.load(main, { home: mkTmp("cfg-home-") });
    expect(values.cleanup).toEqual({
      autoClean: true, autoCleanGateDays: 3, autoCleanMinAgeDays: 3,
      autoCleanKeepNewest: 5, autoCleanMaxGB: 10, remoteStaleDays: 14,
      nudge: true, nudgeThreshold: 50, nudgeCooldownDays: 7,
    });
    expect(sources["cleanup.nudgeThreshold"]).toBe("default");
  });

  test("global beats default, project beats global, per key", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    write(path.join(home, ".claude", "devops-config.json"), { cleanup: { nudgeThreshold: 80, autoClean: false } });
    write(path.join(main, ".claude", "devops-config.json"), { cleanup: { nudgeThreshold: 20 } });
    const { values, sources } = cfg.load(main, { home });
    expect(values.cleanup.nudgeThreshold).toBe(20);
    expect(sources["cleanup.nudgeThreshold"]).toBe("project");
    expect(values.cleanup.autoClean).toBe(false);
    expect(sources["cleanup.autoClean"]).toBe("global");
    expect(sources["cleanup.nudge"]).toBe("default");
  });

  test("a linked worktree reads the MAIN checkout's project file, never its own copy", () => {
    const { main, wt } = fakeClone();
    const home = mkTmp("cfg-home-");
    write(path.join(main, ".claude", "devops-config.json"), { cleanup: { nudgeThreshold: 33 } });
    write(path.join(wt, ".claude", "devops-config.json"), { cleanup: { nudgeThreshold: 99 } });
    expect(cfg.mainCheckoutRoot(wt)).toBe(main);
    expect(cfg.load(wt, { home }).values.cleanup.nudgeThreshold).toBe(33);
  });

  test("an unreadable stored value falls through to the next layer; a broken file counts as absent", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    write(path.join(home, ".claude", "devops-config.json"), { cleanup: { nudgeThreshold: 70 } });
    write(path.join(main, ".claude", "devops-config.json"), { cleanup: { nudgeThreshold: -5, autoClean: "vielleicht" } });
    const { values } = cfg.load(main, { home });
    expect(values.cleanup.nudgeThreshold).toBe(70);
    expect(values.cleanup.autoClean).toBe(true);
    fs.writeFileSync(path.join(main, ".claude", "devops-config.json"), "{ not json");
    expect(cfg.load(main, { home }).values.cleanup.nudgeThreshold).toBe(70);
  });

  test("a hand-edited string is read the way `set` parses it — \"false\" never cleans (AUD-C053)", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    write(path.join(home, ".claude", "devops-config.json"), { cleanup: { autoClean: true, nudgeThreshold: 70 } });
    write(path.join(main, ".claude", "devops-config.json"), { cleanup: { autoClean: "false", nudgeThreshold: " 80 " } });
    const { values, sources } = cfg.load(main, { home });
    expect(values.cleanup.autoClean).toBe(false);
    expect(sources["cleanup.autoClean"]).toBe("project");
    expect(values.cleanup.nudgeThreshold).toBe(80);
  });
});

describe("devops-config — machine-wide keys ignore the project layer", () => {
  test("apiCredit.enabled and shutdown.busyProcesses from a project file are ignored on read", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    write(path.join(main, ".claude", "devops-config.json"), { apiCredit: { enabled: true }, shutdown: { busyProcesses: ["x"] } });
    let r = cfg.load(main, { home });
    expect(r.values.apiCredit.enabled).toBe(false);
    expect(r.values.shutdown.busyProcesses).toEqual([]);
    expect(r.sources["apiCredit.enabled"]).toBe("default");
    write(path.join(home, ".claude", "devops-config.json"), { apiCredit: { enabled: true } });
    r = cfg.load(main, { home });
    expect(r.values.apiCredit.enabled).toBe(true);
    expect(r.sources["apiCredit.enabled"]).toBe("global");
  });
});

describe("devops-config — parse, set, unset", () => {
  test.each([
    ["cleanup.autoClean", "ja", true], ["cleanup.autoClean", "off", false], ["cleanup.nudge", "true", true],
    ["cleanup.nudgeThreshold", "80", 80], ["cleanup.nudgeCooldownDays", "0", 0],
  ])("%s = %j → %j", (key, raw, want) => {
    expect(cfg.parseValue(key, raw)).toBe(want);
  });

  test.each([
    ["cleanup.nudgeThreshold", "0"], ["cleanup.nudgeThreshold", "1.5"], ["cleanup.autoClean", "vielleicht"],
    ["cleanup.autoCleanGateDays", "-1"],
  ])("%s = %j is rejected with the valid range", (key, raw) => {
    expect(() => cfg.parseValue(key, raw)).toThrow(/expected/);
  });

  test("sessionEnd.autosave is an enum: default local, valid words parse, others throw", () => {
    expect(cfg.load(os.tmpdir(), { home: os.tmpdir() }).values.sessionEnd.autosave).toBe("local");
    expect(cfg.parseValue("sessionEnd.autosave", " Local ")).toBe("local");
    expect(() => cfg.parseValue("sessionEnd.autosave", "force")).toThrow(/one of push, local, off/);
  });

  test("learn.crossRepoRoute is an enum: default ask, valid words parse, others throw", () => {
    expect(cfg.load(os.tmpdir(), { home: os.tmpdir() }).values.learn.crossRepoRoute).toBe("ask");
    expect(cfg.parseValue("learn.crossRepoRoute", " Issue ")).toBe("issue");
    expect(cfg.parseValue("learn.crossRepoRoute", "session")).toBe("session");
    expect(() => cfg.parseValue("learn.crossRepoRoute", "always")).toThrow(/one of ask, issue, session/);
  });

  test("an unknown key is rejected and the valid keys are named", () => {
    expect(() => cfg.parseValue("cleanup.treshold", "5")).toThrow(/cleanup\.nudgeThreshold/);
    expect(() => cfg.parseValue("cleanup", "5")).toThrow(/unknown setting/);
  });

  test("set and unset round-trip per scope and keep other keys", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    cfg.setValue("cleanup.nudgeThreshold", "80", "project", main, { home });
    cfg.setValue("cleanup.autoClean", "aus", "global", main, { home });
    let { values } = cfg.load(main, { home });
    expect(values.cleanup.nudgeThreshold).toBe(80);
    expect(values.cleanup.autoClean).toBe(false);
    expect(cfg.unsetValue("cleanup.nudgeThreshold", "project", main, { home }).removed).toBe(true);
    expect(cfg.unsetValue("cleanup.nudgeThreshold", "project", main, { home }).removed).toBe(false);
    ({ values } = cfg.load(main, { home }));
    expect(values.cleanup.nudgeThreshold).toBe(50);
    expect(values.cleanup.autoClean).toBe(false);
    expect(() => cfg.setValue("cleanup.nudge", "true", "everywhere", main, { home })).toThrow(/scope/);
  });
});

describe("scripts/devops-config.js — the CLI Claude calls", () => {
  const run = (args, env) => execFileSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env },
  });

  test("set needs an explicit scope; with one it writes and list shows the source", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    const env = { HOME: home, USERPROFILE: home };
    expect(() => run(["set", "cleanup.nudgeThreshold", "80", "--cwd", main], env)).toThrow();
    expect(run(["set", "cleanup.nudgeThreshold", "80", "--project", "--cwd", main], env)).toContain("cleanup.nudgeThreshold = 80");
    const list = run(["list", "--cwd", main], env);
    expect(list).toContain("cleanup.nudgeThreshold = 80  (project; default 50)");
    expect(JSON.parse(run(["list", "--json", "--cwd", main], env)).values.cleanup.nudgeThreshold).toBe(80);
  });

  test("an invalid value exits non-zero with the reason", () => {
    const { main } = fakeClone();
    const home = mkTmp("cfg-home-");
    let err = "";
    try {
      run(["set", "cleanup.nudgeThreshold", "viele", "--global", "--cwd", main], { HOME: home, USERPROFILE: home });
    } catch (e) {
      err = String(e.stderr);
    }
    expect(err).toMatch(/invalid value "viele"/);
  });
});

describe("machine-level opt-ins: string, enum and list settings (homeBackup, wipWatch)", () => {
  test("defaults are off and typed", () => {
    const home = mkTmp("cfg-home-");
    const v = cfg.load(home, { home }).values;
    expect(v.homeBackup).toEqual({
      enabled: false, repo: "", target: "github", path: "", remote: "", command: "", keepDays: 14, keepWeeks: 4, onRoutineChange: "ask", portalInventory: true, inventoryRoots: [],
    });
    expect(v.wipWatch).toEqual({ enabled: false, roots: [], day: "sun", discardAfterWeeks: 8 });
  });

  test("shutdown.busyProcesses is a global-only string list, empty by default", () => {
    const home = mkTmp("cfg-home-");
    expect(cfg.load(home, { home }).values.shutdown).toEqual({ busyProcesses: [] });
    expect(cfg.parseValue("shutdown.busyProcesses", "ffmpeg, Train.py ,")).toEqual(["ffmpeg", "Train.py"]);
    expect(() => cfg.setValue("shutdown.busyProcesses", "x", "project", home, { home })).toThrow(/machine-wide/);
  });

  test("parseValue: repo pattern, weekday words, comma lists", () => {
    expect(cfg.parseValue("homeBackup.repo", " Jerry0022/claude-home ")).toBe("Jerry0022/claude-home");
    expect(() => cfg.parseValue("homeBackup.repo", "not a repo")).toThrow(/expected text matching/);
    expect(cfg.parseValue("homeBackup.remote", "gdrive:claude-home-backup")).toBe("gdrive:claude-home-backup");
    expect(() => cfg.parseValue("homeBackup.remote", "no colon")).toThrow(/expected text matching/);
    expect(cfg.parseValue("homeBackup.onRoutineChange", "auto")).toBe("auto");
    expect(() => cfg.parseValue("homeBackup.target", "ftp")).toThrow(/one of github/);
    expect(cfg.parseValue("wipWatch.day", "Sunday")).toBe("sun");
    expect(() => cfg.parseValue("wipWatch.day", "someday")).toThrow(/one of mon/);
    expect(cfg.parseValue("wipWatch.roots", "~/IdeaProjects, D:/code ,")).toEqual(["~/IdeaProjects", "D:/code"]);
    expect(() => cfg.parseValue("wipWatch.roots", " , ")).toThrow(/comma-separated/);
  });

  test("they are global only, and a hand-edited wrong type falls back to the default", () => {
    const home = mkTmp("cfg-home-");
    expect(() => cfg.setValue("wipWatch.enabled", "true", "project", home, { home })).toThrow(/machine-wide/);
    cfg.setValue("wipWatch.roots", ["C:/a", "C:/b"], "global", home, { home });
    expect(cfg.load(home, { home }).values.wipWatch.roots).toEqual(["C:/a", "C:/b"]);
    fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), JSON.stringify({ wipWatch: { roots: 7, day: 7 } }));
    expect(cfg.load(home, { home }).values.wipWatch).toMatchObject({ roots: [], day: "sun" });
  });
});
