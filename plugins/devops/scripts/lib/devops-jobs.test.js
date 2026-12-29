import { describe, test, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { refreshDue, refreshJobs } = require("./devops-jobs.js");
const cfg = require("../../hooks/lib/devops-config.js");

let home;
beforeEach(() => { home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-"))); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("devops jobs: an existing installation gets the current triggers (#1447)", () => {
  test("enabled jobs are registered again once, with the logon trigger; a switched-off one is left alone", () => {
    cfg.setValue("homeBackup.enabled", true, "global", home, { home });
    const scripts = [];
    const run = (cmd, args) => { scripts.push(args.join(" ")); return { status: 0, stdout: "", stderr: "" }; };
    expect(refreshDue(home)).toBe(true);
    expect(refreshJobs({ home, platform: "win32", run }).map((r) => [r.name, r.ok])).toEqual([["home-backup", true]]);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("-AtLogOn");
    expect(refreshDue(home)).toBe(false);
    expect(refreshJobs({ home, platform: "win32", run })).toEqual([]);
    expect(scripts).toHaveLength(1);
  });

  test("a failed registration is tried again", () => {
    let ok = false;
    const jobs = { "home-backup": () => ({ ok, detail: "" }) };
    refreshJobs({ home, jobs });
    ok = true;
    expect(refreshJobs({ home, jobs })).toEqual([{ name: "home-backup", ok: true, detail: "" }]);
    expect(refreshJobs({ home, jobs })).toEqual([]);
  });
});
