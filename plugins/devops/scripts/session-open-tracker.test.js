import { afterEach, beforeEach, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "session-open-tracker.js");
let root;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sot-"))); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// Linux only: a stand-in browser on PATH records what it is asked to open.
test.runIf(process.platform === "linux")("reopen-main opens a path with # and % as the file, not cut at the fragment", async () => {
  const main = path.join(root, "main");
  const wt = path.join(root, "wt");
  const rel = path.join("docs", "C# 100% plan", "Übersicht.html");
  const bin = path.join(root, "bin");
  const log = path.join(root, "opened.txt");
  fs.mkdirSync(path.join(main, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(main, rel), "x");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "microsoft-edge"), `#!/bin/sh\nprintf '%s' "$1" > "${log}.tmp" && mv "${log}.tmp" "${log}"\n`, { mode: 0o755 });
  const opts = { cwd: main, encoding: "utf8", env: { ...process.env, HOME: root, PATH: `${bin}:${process.env.PATH}` } };
  spawnSync("git", ["init", "-q"], opts);
  spawnSync(process.execPath, [SCRIPT, "track", path.join(wt, rel)], opts);
  const r = spawnSync(process.execPath, [SCRIPT, "reopen-main", `--worktree=${wt}`], opts);
  expect(JSON.parse(r.stdout).reopened).toEqual([path.join(main, rel)]);
  for (let i = 0; i < 100 && !fs.existsSync(log); i++) await new Promise((ok) => { setTimeout(ok, 50); });
  const url = new URL(fs.readFileSync(log, "utf8"));
  expect([url.hash, fileURLToPath(url)]).toEqual(["", path.join(main, rel)]);
});
