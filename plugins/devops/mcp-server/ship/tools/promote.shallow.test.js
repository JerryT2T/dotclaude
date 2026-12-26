import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, enum: () => node, number: () => node } };
});
vi.mock("../lib/github.js", () => ({ createRelease: vi.fn(), releaseExists: vi.fn(() => true), dispatchWorkflow: vi.fn(), compareCommits: vi.fn() }));
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { handler } from "./promote.js";
import { compareCommits } from "../lib/github.js";

/* The ancestry guard in real clones: "not there" needs the whole history. */
let dir, bare;
const git = (at, ...a) => execFileSync("git", a, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const clone = (...flags) => { git(dir, "clone", "-q", ...flags, pathToFileURL(bare).href, "work"); return path.join(dir, "work"); };
const promote = (cwd) => handler({ cwd, version: "1.0.0", from: "alpha", to: "beta", releasePollAttempts: 1, releasePollDelayMs: 0, tagPushAttempts: 1, tagVerifyAttempts: 1, tagRetryDelayMs: 0 });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "promote-shallow-"));
  fs.writeFileSync(path.join(dir, "gitconfig"), "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("CLAUDE_CODE_REMOTE", "");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q");
  for (const n of ["one", "two", "three"]) git(seed, "commit", "-q", "--allow-empty", "-m", n);
  git(seed, "tag", "-a", "alpha/v1.0.0", "HEAD~2", "-m", "x");
  bare = path.join(dir, "origin.git");
  git(dir, "clone", "-q", "--bare", seed, bare);
  compareCommits.mockReset().mockImplementation(() => { throw new Error("offline"); });
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("ship_promote ancestry guard", { timeout: 60_000 }, () => {
  test("shallow clone, merged version: the history is completed and the promotion goes through", async () => {
    const r = await promote(clone("--depth=1"));
    expect(r).toMatchObject({ success: true, pushed: ["beta/v1.0.0"] });
    expect(git(bare, "rev-parse", "beta/v1.0.0^{commit}")).toBe(git(bare, "rev-parse", "main~2"));
  });

  test("a commit that is not in the base is refused as foreign, full or shallow", async () => {
    const stray = git(bare, "commit-tree", "main^{tree}", "-p", "main~2", "-m", "stray");
    git(bare, "tag", "-f", "-a", "alpha/v1.0.0", stray, "-m", "x");
    const r = await promote(clone("--depth=1"));
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/refusing to promote an unmerged/) });
  });

  /** A shallow clone whose fetch fails while ls-remote still answers. */
  const cut = () => {
    const cwd = clone("--depth=1");
    fs.writeFileSync(path.join(cwd, ".git", "shallow.lock"), "");
    return cwd;
  };

  test("history cannot be completed: GitHub's comparison decides", async () => {
    const cwd = cut();
    compareCommits.mockReturnValue("diverged");
    expect((await promote(cwd)).error).toMatch(/refusing to promote an unmerged/);
    compareCommits.mockReturnValue("ahead");
    expect((await promote(cwd)).error || "").not.toMatch(/ancestry/);
  });

  test("neither works: says it cannot tell, and refuses", async () => {
    const r = await promote(cut());
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/cannot tell whether/) });
    expect(r.error).not.toMatch(/foreign/);
  });
});
