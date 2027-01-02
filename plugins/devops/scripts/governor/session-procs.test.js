import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const SP = require("./session-procs.js");
const { createLineage } = require("./lineage.js");
const { attributedPids } = require("./policy.js");
const { paths } = require("./config.js");

const CLAUDE = "C:\\Users\\x\\AppData\\Local\\claude-code\\2.1.0\\claude.exe";
const claude = (pid) => ({ pid, ppid: 1, name: "claude.exe", path: CLAUDE, cmd: "claude.exe --verbose", startMs: 1000 });
const proc = (pid, ppid, cmd, startMs = 100000, name = "node.exe") => ({ pid, ppid, name, path: `C:\\x\\${name}`, cmd, startMs });

let dir, p;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "sproc-")); p = paths(dir); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("processes a session left running (#1484)", () => {
  const A = claude(10);
  const B = claude(20);
  const shell = proc(11, 10, "bash -c 'npm run dev &'", 90000, "bash.exe");
  const dev = proc(12, 11, "node vite --port 5173");
  const worker = proc(13, 12, "node esbuild-worker", 101000);
  const other = proc(21, 20, "node vite --port 6000");
  const mcp = proc(14, 10, "node C:/p/mcp-server/index.js", 2000);

  it("lists the session's own work once, with its children; servers of the session and other sessions stay out", () => {
    const rows = SP.ofSession([A, B, shell, dev, worker, other, mcp], { rootPid: 10 });
    expect(rows.map((r) => [r.pid, r.children])).toEqual([[11, 2]]);
  });

  it("finds a server whose shell has ended, through the watcher's memory", () => {
    const lineage = createLineage({});
    const first = [A, B, shell, dev, worker, other];
    lineage.remember(first, attributedPids(first));
    SP.remember(p, first, (x) => lineage.rootIdOf(x));
    const owned = JSON.parse(fs.readFileSync(SP.fileOf(p), "utf8"));
    const later = [A, B, dev, worker, other];
    expect(SP.ofSession(later, { rootPid: 10 })).toEqual([]);
    expect(SP.ofSession(later, { rootPid: 10, owned }).map((r) => r.pid)).toEqual([12]);
    expect(SP.ofSession(later, { rootPid: 20, owned }).map((r) => r.pid)).toEqual([21]);
  });

  it("leaves itself out, names what stays on purpose, and knows no answer for an unknown session", () => {
    const self = [proc(30, 10, "bash -c node cli.js processes", 200000, "bash.exe"), proc(31, 30, "node cli.js processes", 200001), proc(32, 31, "powershell helper", 200002, "powershell.exe")];
    const wait = proc(40, 10, 'node "C:/p/scripts/governor/cli.js" wait q1 --timeout 60m');
    const rows = SP.ofSession([A, ...self, wait], { rootPid: 10, selfPids: [31, 32] });
    expect(rows.map((r) => [r.pid, r.keep])).toEqual([[40, "load wait"]]);
    expect(SP.render(rows)).toMatch(/^nothing of this session is left running\nstays on purpose:/);
    expect(SP.render([], { watcher: false })).toContain("the watcher has noted nothing");
    expect(SP.ofSession([A], { rootPid: 99 })).toBeNull();
  });
});
