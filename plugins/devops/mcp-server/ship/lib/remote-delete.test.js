import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { deleteRemoteBranch, resetRestMode } from "./github.js";

let dir, work, bare, first, second;
const git = (cwd, ...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tip = () => git(bare, "for-each-ref", "--format=%(objectname)", "refs/heads/feat/x");
const ghCalls = () => (fs.existsSync(path.join(dir, "gh.log")) ? fs.readFileSync(path.join(dir, "gh.log"), "utf8") : "");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-delete-"));
  work = path.join(dir, "work");
  bare = path.join(dir, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", work]);
  git(work, "remote", "add", "origin", bare);
  git(work, "commit", "-q", "--allow-empty", "-m", "a");
  first = git(work, "rev-parse", "HEAD");
  git(work, "commit", "-q", "--allow-empty", "-m", "b");
  second = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", "origin", `${first}:refs/heads/feat/x`);
  // a gh whose DELETE works on the bare repository, as GitHub's does: no question about the tip
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "gh"), `#!/bin/sh\necho "$*" >> "${dir}/gh.log"\ngit --git-dir="${bare}" update-ref -d refs/heads/feat/x\n`);
  fs.chmodSync(path.join(dir, "bin", "gh"), 0o755);
  vi.stubEnv("PATH", `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`);
});
afterEach(() => { vi.unstubAllEnvs(); resetRestMode(); fs.rmSync(dir, { recursive: true, force: true }); });

describe.skipIf(process.platform === "win32").each([["on a computer", ""], ["in the cloud", "true"]])("deleteRemoteBranch pinned to the merged head, %s", (_n, cloud) => {
  beforeEach(() => { vi.stubEnv("CLAUDE_CODE_REMOTE", cloud); resetRestMode(); });

  test("the branch goes while it holds the merged commit", () => {
    expect(deleteRemoteBranch("feat/x", { cwd: work, expectSha: first })).toEqual({ ok: true, method: cloud ? "gh-api" : "git-push" });
    expect(tip()).toBe("");
    expect(deleteRemoteBranch("feat/x", { cwd: work, expectSha: first })).toEqual({ ok: true, method: "already-gone" });
  });

  test("a commit pushed since stays", () => {
    git(work, "push", "-q", "origin", `${second}:refs/heads/feat/x`);
    expect(deleteRemoteBranch("feat/x", { cwd: work, expectSha: first })).toMatchObject({ ok: false, moved: true });
    expect(tip()).toBe(second);
  });

  test("an unknown merged commit or an origin that does not answer deletes nothing", () => {
    expect(deleteRemoteBranch("feat/x", { cwd: work, expectSha: null }).ok).toBe(false);
    git(work, "remote", "set-url", "origin", path.join(dir, "gone.git"));
    const r = deleteRemoteBranch("feat/x", { cwd: work, expectSha: first });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/did not say/);
    expect(tip()).toBe(first);
    expect(ghCalls()).toBe("");
  });

  test("refused one way it goes the other way", () => {
    if (cloud) fs.writeFileSync(path.join(dir, "bin", "gh"), "#!/bin/sh\nexit 1\n");
    else { fs.writeFileSync(path.join(bare, "hooks", "update"), "#!/bin/sh\nexit 1\n"); fs.chmodSync(path.join(bare, "hooks", "update"), 0o755); }
    expect(deleteRemoteBranch("feat/x", { cwd: work, expectSha: first })).toEqual({ ok: true, method: cloud ? "git-push" : "gh-api" });
    expect(tip()).toBe("");
  });
});
