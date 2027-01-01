import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectDefaultBranch } from "./git.js";
import { handler as preflight } from "../tools/preflight.js";

// #1485: a cloud clone without origin/HEAD took `main` for the default branch and shipped the real one
// as an intermediate branch, without a version. Real repos: git.test.js mocks child_process.
let root, clone;
const run = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "default-branch-"));
  const origin = join(root, "origin.git");
  clone = join(root, "clone");
  run(root, "init", "-q", "--bare", "-b", "trunk-x", origin);
  run(root, "init", "-q", "-b", "trunk-x", clone);
  run(clone, "config", "user.email", "t@t");
  run(clone, "config", "user.name", "t");
  writeFileSync(join(clone, "package.json"), JSON.stringify({ name: "x", version: "1.0.0" }));
  run(clone, "add", ".");
  run(clone, "commit", "-qm", "base");
  run(clone, "remote", "add", "origin", origin);
  run(clone, "push", "-q", "origin", "trunk-x");
  run(clone, "branch", "main"); // the trap: a local main next to the real default branch
  run(clone, "update-ref", "-d", "refs/remotes/origin/trunk-x"); // a narrow clone has no tracking ref
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("default branch without origin/HEAD (#1485)", () => {
  test("the remote is asked and the answer is stored for every later reader", () => {
    expect(detectDefaultBranch({ cwd: clone })).toBe("trunk-x");
    expect(run(clone, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe("origin/trunk-x");
  });

  test("an unreachable remote is unknown, not the local main", () => {
    run(clone, "remote", "set-url", "origin", join(root, "gone.git"));
    expect(detectDefaultBranch({ cwd: clone })).toBeNull();
  });

  test("without a remote the local branch still decides", () => {
    run(clone, "remote", "remove", "origin");
    expect(detectDefaultBranch({ cwd: clone })).toBe("main");
  });

  test("preflight ships onto the real default branch as a final ship", async () => {
    run(clone, "switch", "-qc", "feat/a");
    writeFileSync(join(clone, "a.txt"), "a");
    run(clone, "add", ".");
    run(clone, "commit", "-qm", "feat: a");
    const r = await preflight({ cwd: clone, autoPush: false });
    expect(r.checks.find((c) => c.name === "default-branch").value).toBe("trunk-x");
    expect(r).toMatchObject({ base: "trunk-x", intermediate: false });
  }, 60_000);

  test("preflight says unknown and pushes nothing when the remote does not answer", async () => {
    run(clone, "switch", "-qc", "feat/a");
    run(clone, "remote", "set-url", "origin", join(root, "gone.git"));
    const r = await preflight({ cwd: clone });
    expect(r.ready).toBe(false);
    expect(r.checks.find((c) => c.name === "default-branch")).toMatchObject({ value: "unknown", ok: false });
    expect(r.errors.join("\n")).toMatch(/Default branch unknown/);
  }, 60_000);
});
