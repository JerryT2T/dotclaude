import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { main } = createRequire(import.meta.url)("./prompt.cloud.state.js");
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-state-"));
execFileSync("git", ["init", "-q", "-b", "claude/x", cwd]);
let n = 0;
const session = () => `cs-${process.pid}-${n++}`;
const ask = (sid, pr, at, prompt = "weiter") => main({ session_id: sid, cwd, prompt }, { now: at, read: () => pr })?.context || "";
const MIN = 60_000;

// An empty home: in a cloud container the live session's own week reading (~/.claude) would add the [budget] line.
const HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeAll(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-home-"));
  for (const k of Object.keys(HOME)) process.env[k] = home;
});
afterAll(() => { for (const [k, v] of Object.entries(HOME)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

describe("prompt.cloud.state", () => {
  test("a pull request merged while the thread slept is said once", () => {
    const s = session();
    expect(ask(s, { number: 5, state: "OPEN" }, 0 + 10 * MIN)).toBe("");
    expect(ask(s, { number: 5, state: "MERGED" }, 11 * MIN)).toBe(""); // not asked again yet
    expect(ask(s, { number: 5, state: "MERGED" }, 20 * MIN)).toMatch(/#5 of claude\/x is MERGED/);
    expect(ask(s, { number: 5, state: "MERGED" }, 40 * MIN)).toBe("");
  });

  test("no answer from GitHub says nothing and is asked again", () => {
    const s = session();
    expect(ask(s, null, 10 * MIN)).toBe("");
    expect(ask(s, { number: 5, state: "MERGED" }, 11 * MIN)).toMatch(/MERGED/);
  });

  test("devops status hands out the script", () => {
    expect(ask(session(), null, 10 * MIN, "devops status")).toMatch(/cloud-status\.js/);
    expect(ask(session(), null, 10 * MIN, "was ist der status?")).toBe("");
  });
});
