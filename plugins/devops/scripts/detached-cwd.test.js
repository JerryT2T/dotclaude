import { describe, test, expect, afterEach } from "vitest";
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Windows does not remove a folder that is some process's working directory:
// a watcher that outlives its session must not stay in the session's worktree.
const DIR = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const watchdog = require("./batch-watchdog.js");
const B = require("../hooks/lib/batch-state.js");
const g = (cwd, ...a) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const cwdOf = (pid) => fs.readlinkSync(`/proc/${pid}/cwd`);
const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 50)); return ok(); };

describe.skipIf(process.platform !== "linux")("detached watchers leave the start folder", () => {
  let root;
  let pid;
  afterEach(() => {
    if (pid) try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("post-merge-watcher asks gh from the main repo, so the ship may remove its worktree", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pmw-")));
    const main = path.join(root, "main");
    const wt = path.join(root, "wt");
    fs.mkdirSync(main);
    g(main, "init", "-q", "-b", "main");
    g(main, "commit", "-q", "--allow-empty", "-m", "x");
    g(main, "worktree", "add", "-q", "-b", "feat/x", wt);
    const bin = path.join(root, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\npwd > "${root}/gh-cwd.tmp"; mv "${root}/gh-cwd.tmp" "${root}/gh-cwd"; echo "[]"\n`, { mode: 0o755 });
    pid = spawn(process.execPath, [path.join(DIR, "post-merge-watcher.js"), "--cwd", wt, "--base", "main", "--merge-sha", "a".repeat(40)], {
      cwd: wt, stdio: "ignore", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    }).pid;
    expect(await until(() => fs.existsSync(path.join(root, "gh-cwd")))).toBe(true);
    expect(fs.readFileSync(path.join(root, "gh-cwd"), "utf8").trim()).toBe(main);
    expect(cwdOf(pid)).not.toBe(wt);
  });

  test("batch-watchdog", async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "bwd-")));
    B.activate(root);
    pid = watchdog.start(path.relative(process.cwd(), root)); // the skill passes "."
    expect(await until(() => { try { return cwdOf(pid) !== process.cwd(); } catch { return false; } })).toBe(true);
    expect(cwdOf(pid)).not.toBe(root);
    expect(fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")).toContain(root); // still the right project
  });
});
