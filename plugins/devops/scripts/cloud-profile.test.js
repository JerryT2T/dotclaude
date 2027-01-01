import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { main, applyArgs } = require("./cloud-profile.js");
const P = require("../hooks/lib/cloud-profile.js");

let dir, home, repo, out;
const log = (s) => out.push(s);
beforeEach(() => {
  out = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-profile-"));
  home = path.join(dir, "home");
  repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(home, ".claude", "plugins"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("cloud-profile", () => {
  test("writes this computer's values, then check passes", () => {
    fs.writeFileSync(path.join(home, ".claude", "plugins", ".channels.json"), '{"dotclaude":"alpha"}');
    fs.writeFileSync(path.join(home, ".claude", "settings.json"), '{"language":"Deutsch"}');
    expect(main(["check", repo], { home, log })).toBe(1);
    expect(main(["write", repo], { home, log })).toBe(0);
    expect(P.readFile(repo)).toEqual({ channel: "alpha", delegation: "auto", language: "de", threadLocation: "local-first" });
    expect(main(["check", repo], { home, log })).toBe(0);
  });

  test("the thread effort is written only when the person set it", () => {
    fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), '{"threadEffort":{"mode":"off"}}');
    expect(main(["write", repo], { home, log })).toBe(0);
    expect(P.readFile(repo).threadEffort).toBe("off");
  });

  test("the place of a concept is written only when the person set it (#1482)", () => {
    fs.writeFileSync(path.join(home, ".claude", "devops-config.json"), '{"concept":{"place":"computer"}}');
    expect(main(["write", repo], { home, log })).toBe(0);
    expect(P.readFile(repo).conceptPlace).toBe("computer");
  });

  test("only the closed list of keys and values gets in or out", () => {
    expect(() => applyArgs({}, ["mail=x@example.com"])).toThrow(/unknown key/);
    expect(() => applyArgs({}, ["channel=nightly"])).toThrow(/invalid value/);
    expect(P.clean({ channel: "alpha", language: "fr", token: "abc" })).toEqual({ channel: "alpha" });
    expect(P.render({ token: "abc", channel: "beta" })).toBe('{\n  "channel": "beta"\n}\n');
  });

  test("read only in a container; several clones must agree", () => {
    const two = path.join(dir, "two");
    for (const [n, c, l] of [["a", "alpha", "de"], ["b", "alpha", "en"]]) {
      fs.mkdirSync(path.join(two, n, ".git"), { recursive: true });
      fs.mkdirSync(path.join(two, n, ".claude"));
      fs.writeFileSync(path.join(two, n, P.REL_PATH), P.render({ channel: c, language: l }));
    }
    expect(P.readProfile({ cwd: path.join(two, "a"), env: {} })).toEqual({});
    expect(P.readProfile({ cwd: path.join(two, "a"), env: { CLAUDE_CODE_REMOTE: "true" } })).toEqual({ channel: "alpha", language: "de" });
    expect(P.readProfile({ cwd: two, env: { CLAUDE_CODE_REMOTE: "true" } })).toEqual({ channel: "alpha" });
  });

  test("a broken file is no profile", () => {
    fs.mkdirSync(path.join(repo, ".claude"));
    fs.writeFileSync(path.join(repo, P.REL_PATH), "{");
    expect(P.readFile(repo)).toEqual({});
  });
});
