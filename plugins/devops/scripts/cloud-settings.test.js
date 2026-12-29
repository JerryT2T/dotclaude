import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// A container's home folder is lost with the container: no settings script may
// report "saved" for a value that only lives there.
const require = createRequire(import.meta.url);
const P = require("../hooks/lib/cloud-profile.js");
const here = path.dirname(fileURLToPath(import.meta.url));

let dir, home, repo;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-settings-"));
  home = path.join(dir, "home");
  repo = path.join(dir, "repo");
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".claude"));
  fs.writeFileSync(path.join(repo, P.REL_PATH), P.render({ channel: "alpha" }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

function run(script, args, { cloud = true } = {}) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.CLAUDE_CODE_REMOTE;
  if (cloud) env.CLAUDE_CODE_REMOTE = "true";
  try {
    const out = execFileSync(process.execPath, [path.join(here, script), ...args], { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { code: 0, out, err: "" };
  } catch (e) {
    return { code: e.status, out: String(e.stdout), err: String(e.stderr) };
  }
}
const homeFiles = () => fs.readdirSync(home, { recursive: true });

describe("settings scripts in a cloud container", () => {
  test("threadLocation goes into the repo, set and unset", () => {
    for (const [script, args] of [
      ["thread-location.js", ["set", "ask"]],
      ["devops-config.js", ["set", "threadLocation.default", "cloud-first", "--global"]],
    ]) {
      const r = run(script, args);
      expect(r.err).toBe("");
      expect(r.out).toContain("commit it");
    }
    expect(P.readFile(repo)).toEqual({ channel: "alpha", threadLocation: "cloud-first" });
    expect(run("devops-config.js", ["unset", "threadLocation.default", "--global"]).code).toBe(0);
    expect(P.readFile(repo)).toEqual({ channel: "alpha" });
    expect(homeFiles()).toEqual([]);
  });

  test("threadEffort goes into the repo, set and unset", () => {
    expect(run("devops-config.js", ["set", "threadEffort.mode", "by-task", "--global"]).out).toContain("commit it");
    expect(P.readFile(repo)).toEqual({ channel: "alpha", threadEffort: "by-task" });
    expect(run("devops-config.js", ["unset", "threadEffort.mode", "--global"]).code).toBe(0);
    expect(P.readFile(repo)).toEqual({ channel: "alpha" });
  });

  test.each([
    ["devops-config.js", ["set", "cleanup.autoClean", "false", "--global"]],
    ["devops-config.js", ["set", "cleanup.autoClean", "false", "--project"]],
    ["devops-config.js", ["unset", "cleanup.autoClean", "--global"]],
    ["thread-location.js", ["set", "ask", "--project", "chan_abc"]],
    ["thread-location.js", ["name", "chan_abc", "My project"]],
    ["output-style.js", ["set", "Quiet"]],
    ["browser-choice.js", ["set", "in-app"]],
    ["devops-optout.js", ["off", "--scope", "global"]],
    ["devops-optout.js", ["off", "--scope", "project"]],
    ["permission-audit.js", ["--apply=Bash(ls:*)"]],
    ["home-backup.js", ["setup", "--repo", "o/r"]],
    ["wip-watch.js", ["enable"]],
  ])("refused with one line, nothing written: %s %j", (script, args) => {
    const r = run(script, args);
    expect(r.code).not.toBe(0);
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(r.err).toContain("cloud container");
    expect(r.out).toBe("");
    expect(homeFiles()).toEqual([]);
    expect(fs.readdirSync(path.join(repo, ".claude"))).toEqual(["devops-cloud.json"]);
  });

  test("a session-scoped opt-out works and says how long it lasts", () => {
    const r = run("devops-optout.js", ["off", "--scope", "session", "--session", "s1"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("until the container");
  });

  test("on the computer nothing changes", () => {
    expect(run("devops-config.js", ["set", "cleanup.autoClean", "false", "--global"], { cloud: false }).out).toContain("cleanup.autoClean = false");
    expect(run("devops-optout.js", ["off", "--scope", "global"], { cloud: false }).code).toBe(0);
  });
});
