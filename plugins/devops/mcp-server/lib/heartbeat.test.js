import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { processPidFile, flatPidFile, legacyPidFile, unregister, writeHeartbeat, pruneDead, heartbeatDir } from "./heartbeat.js";

const require = createRequire(import.meta.url);
const reader = require("../../hooks/lib/mcp-heartbeat.js");
const status = require("../../hooks/lib/mcp-status.js");

// Every open Claude session runs its own copy of each MCP server. With ONE
// shared PID file per name, the first server to exit deleted it and every hook
// reported "heartbeat dead" while the other sessions' servers answered fine
// (2026-09-24). These tests pin the per-process files and the reader over them.

const NAME = "dotclaude";

// A second live process standing in for another session's server.
const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
afterAll(() => { try { other.kill(); } catch {} });

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-pp-"));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = dir; process.env.TEMP = dir; process.env.TMP = dir;
  try { return fn(dir); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

/** What register() writes for a server process `pid` in `dir`. */
function registerAs(pid, dir) {
  writeHeartbeat(NAME, pid, dir);
}

// The completion server lost its register call in #93 ("unused import"), so
// every hook read it as dead and put the offline card path first.
// The one devops server must register under its .mcp.json name after connecting.
describe("heartbeat — every devops server registers itself", () => {
  for (const [file, name] of [["../index.js", "dotclaude"]]) {
    test(`${name} registers after server.connect`, () => {
      const src = fs.readFileSync(new URL(file, import.meta.url), "utf8");
      const mcpName = new RegExp(`const SERVER_NAME = "${name}"`);
      expect(src).toMatch(mcpName);
      const reg = src.indexOf("registerHeartbeat(SERVER_NAME)");
      expect(reg).toBeGreaterThan(-1);
      expect(reg).toBeGreaterThan(src.indexOf("server.connect("));
    });
  }
});

describe("heartbeat — one file per server process", () => {
  test("two registrations, the first-registered exits → still alive", () => {
    withTmp((dir) => {
      registerAs(other.pid, dir);
      registerAs(process.pid, dir); // last writer owns the legacy slot
      unregister(NAME, other.pid, dir);
      expect(fs.existsSync(processPidFile(NAME, other.pid, dir))).toBe(false);
      expect(reader.isMcpServerAlive(NAME)).toBe(true);
      expect(status.isServerAlive(NAME)).toBe(true);
    });
  });

  test("two registrations, the legacy-slot owner exits → still alive (the observed bug)", () => {
    withTmp((dir) => {
      registerAs(process.pid, dir);
      registerAs(other.pid, dir);
      unregister(NAME, other.pid, dir);
      expect(fs.existsSync(legacyPidFile(NAME, dir))).toBe(false);
      expect(reader.isMcpServerAlive(NAME)).toBe(true);
    });
  });

  test("an exiting server never deletes a legacy file another server owns", () => {
    withTmp((dir) => {
      registerAs(other.pid, dir);
      registerAs(process.pid, dir);
      unregister(NAME, other.pid, dir);
      expect(fs.readFileSync(legacyPidFile(NAME, dir), "utf8")).toBe(String(process.pid));
    });
  });

  test("all servers gone → dead; dead files are reported for cleanup", () => {
    withTmp((dir) => {
      const gone = 2147483632; // a freed pid can be reused at once on Windows; this one is never handed out
      registerAs(gone, dir);
      const st = reader.heartbeatState(NAME);
      expect(st.any).toBe(true);
      expect(st.alive).toEqual([]);
      expect(st.dead.map((d) => d.pid)).toEqual([gone, gone]);
      expect(reader.isMcpServerAlive(NAME)).toBe(false);
    });
  });

  test("a legacy-only file from an older server still counts (one-release compat)", () => {
    withTmp((dir) => {
      fs.writeFileSync(legacyPidFile(NAME, dir), String(process.pid));
      expect(reader.isMcpServerAlive(NAME)).toBe(true);
    });
  });

  test("another server's files never answer for this one", () => {
    withTmp((dir) => {
      fs.writeFileSync(path.join(dir, `dotclaude-mcp-other-server-${process.pid}.pid`), String(process.pid));
      expect(reader.isMcpServerAlive(NAME)).toBe(false);
    });
  });
});

// AUD-C043: ~170 stale per-process files piled up in TEMP while any server of
// the name lived, and every liveness check listed all ~146 k TEMP entries.
describe("heartbeat — subdir layout, pruning, cheap reads (AUD-C043)", () => {
  test("register writes into the dedicated subdir, not TEMP itself", () => {
    withTmp((dir) => {
      registerAs(process.pid, dir);
      expect(fs.existsSync(path.join(heartbeatDir(dir), `${NAME}-${process.pid}.pid`))).toBe(true);
      expect(fs.existsSync(flatPidFile(NAME, process.pid, dir))).toBe(false);
      expect(reader.processPidFileFor(NAME, process.pid)).toBe(processPidFile(NAME, process.pid, dir));
    });
  });

  test("pruneDead removes dead files of this name in both layouts, keeps live ones and other names", () => {
    withTmp((dir) => {
      const gone = 2147483632; // a freed pid can be reused at once on Windows; this one is never handed out
      writeHeartbeat(NAME, gone, dir);
      writeHeartbeat(NAME, other.pid, dir);
      fs.writeFileSync(flatPidFile(NAME, gone, dir), String(gone));
      fs.writeFileSync(flatPidFile(NAME, other.pid, dir), String(other.pid));
      writeHeartbeat("other-server", gone, dir);
      const alive = (pid) => pid === other.pid;
      expect(pruneDead(NAME, dir, alive)).toBe(2);
      expect(fs.existsSync(processPidFile(NAME, gone, dir))).toBe(false);
      expect(fs.existsSync(flatPidFile(NAME, gone, dir))).toBe(false);
      expect(fs.existsSync(processPidFile(NAME, other.pid, dir))).toBe(true);
      expect(fs.existsSync(flatPidFile(NAME, other.pid, dir))).toBe(true);
      expect(fs.existsSync(processPidFile("other-server", gone, dir))).toBe(true);
    });
  });

  test("unregister also removes this process's flat pre-0.3.0 file", () => {
    withTmp((dir) => {
      fs.writeFileSync(flatPidFile(NAME, other.pid, dir), String(other.pid));
      writeHeartbeat(NAME, other.pid, dir);
      unregister(NAME, other.pid, dir);
      expect(fs.existsSync(flatPidFile(NAME, other.pid, dir))).toBe(false);
      expect(fs.existsSync(processPidFile(NAME, other.pid, dir))).toBe(false);
    });
  });

  test("a flat-layout file of an older server still counts (one-release compat)", () => {
    withTmp((dir) => {
      fs.writeFileSync(flatPidFile(NAME, process.pid, dir), String(process.pid));
      expect(reader.isMcpServerAlive(NAME)).toBe(true);
      expect(reader.heartbeatState(NAME).alive).toEqual([process.pid]);
    });
  });

  test("a live subdir heartbeat skips the TEMP scan; isMcpServerAlive stops at the first live PID", () => {
    withTmp((dir) => {
      registerAs(process.pid, dir);
      const gone = 2147483632; // a freed pid can be reused at once on Windows; this one is never handed out
      fs.writeFileSync(flatPidFile(NAME, gone, dir), String(gone));
      const st = reader.heartbeatState(NAME);
      expect(st.dead.map((d) => d.file)).not.toContain(flatPidFile(NAME, gone, dir));
      expect(reader.heartbeats(NAME, { stopAtLive: true })).toHaveLength(1);
      expect(reader.isMcpServerAlive(NAME)).toBe(true);
    });
  });
});


describe("per-session liveness (isMcpServerAliveForSession)", () => {
  test("a neighbour's live server does not vouch for this session; its own does", () => {
    withTmp((dir) => {
      const mine = 4242; // the hook's parent (this session's Claude Code)
      writeHeartbeat(NAME, other.pid, dir, 9999); // another session's server, live
      expect(reader.isMcpServerAlive(NAME)).toBe(true); // machine-wide: unchanged
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: mine })).toBe(false);
      writeHeartbeat(NAME, process.pid, dir, mine); // own server connected
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: mine })).toBe(true);
      expect(reader.heartbeats(NAME).find((h) => h.pid === process.pid).ppid).toBe(mine);
    });
  });
  test("an entry without a recorded parent counts machine-wide; no own parent falls back too", () => {
    withTmp((dir) => {
      writeHeartbeat(NAME, other.pid, dir, 0); // old server: pid only
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 4242 })).toBe(true);
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 0 })).toBe(true);
    });
  });
  test("nothing alive is false", () => {
    withTmp(() => expect(reader.isMcpServerAliveForSession(NAME, { ppid: 4242 })).toBe(false));
  });
  test("sessionLiveness names the verdict and its evidence", () => {
    withTmp((dir) => {
      expect(reader.sessionLiveness(NAME, { ppid: 4242 })).toMatchObject({ alive: false, verdict: "none", own: 4242 });
      writeHeartbeat(NAME, other.pid, dir, 9999);
      expect(reader.sessionLiveness(NAME, { ppid: 4242 })).toEqual({
        alive: false, verdict: "foreign-only", own: 4242, servers: [{ pid: other.pid, ppid: 9999 }],
      });
      expect(reader.sessionLiveness(NAME, { ppid: 0 })).toMatchObject({ alive: true, verdict: "machine-wide", own: null });
      writeHeartbeat(NAME, process.pid, dir, 4242);
      expect(reader.sessionLiveness(NAME, { ppid: 4242 })).toMatchObject({ alive: true, verdict: "own" });
    });
    withTmp((dir) => {
      writeHeartbeat(NAME, other.pid, dir, 0);
      expect(reader.sessionLiveness(NAME, { ppid: 4242 })).toMatchObject({ alive: true, verdict: "unattributed" });
    });
  });
  test("a foreign-only verdict leaves one trace line per distinct picture; other verdicts none", () => {
    withTmp((dir) => {
      const log = reader.livenessLogFile();
      expect(log.startsWith(dir)).toBe(true);
      writeHeartbeat(NAME, process.pid, dir, 4242);
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 4242 })).toBe(true);
      expect(fs.existsSync(log)).toBe(false);
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 7777 })).toBe(false);
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 7777 })).toBe(false); // same picture
      let lines = fs.readFileSync(log, "utf8").trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`foreign-only server=${NAME} own=7777 servers=${process.pid}:4242`);
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 8888 })).toBe(false); // a new picture
      expect(reader.isMcpServerAliveForSession(NAME, { ppid: 8888, trace: false })).toBe(false);
      lines = fs.readFileSync(log, "utf8").trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(reader.heartbeats(NAME).map((h) => h.file)).not.toContain(log); // the log is no heartbeat
      expect(new Set(reader.heartbeats(NAME).map((h) => h.pid))).toEqual(new Set([process.pid]));
    });
  });
  test("completionMcpDown tells 'no server' from 'none attributed to this session'", () => {
    const card = require("../../hooks/lib/card-guard.js");
    withTmp((dir) => {
      expect(reader.completionMcpDown(NAME, { ppid: 4242 })).toBe(true);
      writeHeartbeat(NAME, other.pid, dir, 9999);
      expect(reader.completionMcpDown(NAME, { ppid: 4242 })).toBe("foreign");
      writeHeartbeat(NAME, process.pid, dir, 4242);
      expect(reader.completionMcpDown(NAME, { ppid: 4242 })).toBe(false);
    });
    // The reminder words the two cases differently: "dead" sends the model offline first,
    // "foreign" lets the tool list decide.
    const dead = card.buildBlockReason("/plugin", { completionMcpDown: true });
    const foreign = card.buildBlockReason("/plugin", { completionMcpDown: "foreign" });
    expect(dead).toContain("NOT running (heartbeat dead)");
    expect(foreign).not.toContain("heartbeat dead");
    expect(foreign).toContain("is in your");
    expect(foreign).toContain("--render-card");
  });
  test("defaults to CLAUDE_PID, not the hook's own parent (a bash wrapper)", () => {
    const saved = process.env.CLAUDE_PID;
    try {
      withTmp((dir) => {
        writeHeartbeat(NAME, other.pid, dir, 4242);
        process.env.CLAUDE_PID = "4242";
        expect(reader.isMcpServerAliveForSession(NAME)).toBe(true);
        process.env.CLAUDE_PID = "9999";
        expect(reader.isMcpServerAliveForSession(NAME)).toBe(false);
        delete process.env.CLAUDE_PID; // unknown session → machine-wide
        expect(reader.isMcpServerAliveForSession(NAME)).toBe(true);
      });
    } finally {
      if (saved === undefined) delete process.env.CLAUDE_PID; else process.env.CLAUDE_PID = saved;
    }
  });
});
