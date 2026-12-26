import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { run } = require("./devops-setup.js");
const P = require("../hooks/lib/cloud-profile.js");

const env = { CLAUDE_CODE_REMOTE: "true" };
let dir, repo;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "devops-setup-"));
  repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".claude"));
  fs.writeFileSync(path.join(repo, P.REL_PATH), P.render({ channel: "alpha", threadLocation: "ask" }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("devops-setup in a cloud container", () => {
  test("language and global delegation go into the repo, committed values stay", () => {
    // from the folder above the clone, where a cloud session starts
    expect(run(["language", "de"], { env, cwd: dir })).toContain("commit it");
    run(["delegation", "off", "--global"], { env, cwd: dir });
    expect(P.readFile(repo)).toEqual({ channel: "alpha", delegation: "off", language: "de", threadLocation: "ask" });
  });

  test("--project goes into the clone", () => {
    run(["delegation", "ask", "--project"], { env, cwd: dir });
    expect(JSON.parse(fs.readFileSync(path.join(repo, ".claude", "delegation.json"), "utf8"))).toEqual({ mode: "ask" });
  });

  test("refuses quiet, bad values and a place without one repository", () => {
    expect(() => run(["quiet"], { env, cwd: repo })).toThrow(/skipped in the cloud/);
    expect(() => run(["language", "fr"], { env, cwd: repo })).toThrow(/invalid value/);
    expect(() => run(["delegation", "never", "--global"], { env, cwd: repo })).toThrow(/mode must be/);
    const empty = fs.mkdtempSync(path.join(dir, "empty-"));
    expect(() => run(["language", "de"], { env, cwd: empty })).toThrow(/inside the repository/);
  });
});
