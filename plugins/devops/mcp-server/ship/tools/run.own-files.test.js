import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
vi.mock("zod", () => {
  const node = new Proxy(() => node, { get: () => () => node });
  return { z: { object: () => node, string: () => node, boolean: () => node, enum: () => node, number: () => node, array: () => node, preprocess: () => node } };
});
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { handler as run } from "./run.js";
import { handler as preflight } from "./preflight.js";

/* ship_run with the real preflight, merge and checkpoint on a real repo; the later stages are stand-ins. */
let dir, cwd;
const git = (at, ...a) => execFileSync("git", a, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commit = (at, file, text) => { fs.writeFileSync(path.join(at, file), text); git(at, "add", file); git(at, "commit", "-qm", `feat: ${file}`); };
const any = { safeParse: (data) => ({ success: true, data }) };

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "own-files-"));
  fs.writeFileSync(path.join(dir, "gitconfig"), "[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(dir, "gitconfig")); // merge.conflictstyle is unset
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("HOME", dir);
  vi.stubEnv("CLAUDE_CODE_REMOTE", "");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed);
  git(seed, "init", "-q");
  commit(seed, "a.txt", "a\n");
  git(dir, "clone", "-q", "--bare", seed, "origin.git");
  git(dir, "clone", "-q", "origin.git", "work");
  cwd = path.join(dir, "work");
  git(cwd, "checkout", "-qb", "feat/x");
  commit(cwd, "x.txt", "x\n");
  git(cwd, "push", "-qu", "origin", "feat/x");
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

function ship() {
  const built = [];
  const stub = (r) => [any, async () => r];
  const tools = {
    ship_preflight: [any, preflight],
    ship_build: [any, async () => { built.push(git(cwd, "rev-parse", "HEAD")); return { success: true, steps: [] }; }],
    ship_version_bump: stub({ success: true, skipped: true }),
    ship_release: stub({ success: true, merged: "main" }),
    ship_cleanup: stub({ success: true }),
    ship_hygiene: stub({}),
  };
  const deps = {
    tools, turn: async () => ({ outcome: "first", waitedMs: 0, position: 1, ahead: [], held: false }),
    survival: () => ({ ok: true, open: [], lost: [], survivedCount: 0, resolvedCount: 0 }),
    recordDecisions: () => null, probe: () => ({ status: "healthy" }), recordTiming: () => {}, summarize: () => null, landedBump: () => null,
  };
  return run({ cwd, title: "feat: x", body: "x", bump: "none", build: {}, earlyPush: false, lang: "en", queued: true }, deps).then((r) => ({ r, built }));
}

describe("ship_run reaches the build", { timeout: 60_000 }, () => {
  test("with merge.conflictstyle unset", async () => {
    const { r, built } = await ship();
    expect(r).toMatchObject({ ok: true });
    expect(built).toHaveLength(1);
  });

  test("its own sentinel and checkpoint are no dirt in a repo without the managed ignore block", async () => {
    git(dir, "clone", "-q", "origin.git", "other");
    commit(path.join(dir, "other"), "b.txt", "b\n");
    git(path.join(dir, "other"), "push", "-q", "origin", "main");
    const { r, built } = await ship(); // the base moved: a merge round, then preflight once more
    expect(r).toMatchObject({ ok: true, rebased: { rounds: 1 } });
    expect(built).toHaveLength(1);
    expect(git(cwd, "status", "--porcelain", "-uall")).toMatch(/\.claude\/\.ship-in-progress/); // it really is not ignored
    expect(git(cwd, "ls-tree", "-r", "--name-only", "HEAD").split("\n")).toEqual(["a.txt", "b.txt", "x.txt"]);
  });

  test("a foreign untracked file still stops it", async () => {
    fs.writeFileSync(path.join(cwd, "forgotten.js"), "");
    const { r, built } = await ship();
    expect(r).toMatchObject({ ok: false, needs: "preflight-failed" });
    expect(built).toHaveLength(0);
  });
});
