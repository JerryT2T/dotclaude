import { describe, test, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { writeHeartbeat } from "../../mcp-server/lib/heartbeat.js";

const require = createRequire(import.meta.url);
const reader = require("./mcp-heartbeat.js");
const NAME = "dotclaude";

const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
afterAll(() => { try { live.kill(); } catch {} });

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-sid-"));
  const saved = { TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP };
  process.env.TMPDIR = dir; process.env.TEMP = dir; process.env.TMP = dir;
  try { return fn(dir); } finally {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

describe("session-id match (#1262)", () => {
  test("the heartbeat carries the server env's session id as line 4", () => {
    withTmp((dir) => {
      writeHeartbeat(NAME, live.pid, dir, 9999, "/root", "sess-1");
      expect(reader.heartbeats(NAME).find((h) => !h.legacy)).toMatchObject({ pid: live.pid, ppid: 9999, root: "/root", sessionId: "sess-1" });
      writeHeartbeat(NAME, live.pid, dir, 9999, "/root", "");
      expect(reader.heartbeats(NAME).find((h) => !h.legacy).sessionId).toBeNull();
    });
  });

  test("a server with this session's id is own even when its parent differs", () => {
    withTmp((dir) => {
      writeHeartbeat(NAME, live.pid, dir, 9999, "/root", "sess-1");
      expect(reader.sessionLiveness(NAME, { ppid: 4242, sessionId: "sess-1" }))
        .toMatchObject({ alive: true, verdict: "own", by: "session-id" });
    });
  });

  test("another session's id or none falls back to the parent match", () => {
    withTmp((dir) => {
      writeHeartbeat(NAME, live.pid, dir, 4242, "/root", "sess-other");
      const r = reader.sessionLiveness(NAME, { ppid: 4242, sessionId: "sess-1" });
      expect(r).toMatchObject({ alive: true, verdict: "own" });
      expect(r.by).toBeUndefined();
      expect(reader.sessionLiveness(NAME, { ppid: 7777, sessionId: "sess-1", trace: false }))
        .toMatchObject({ alive: false, verdict: "foreign-only" });
    });
  });

  test("foreign-only logs the ancestor chains and session ids; the reminder says foreign, not dead", () => {
    withTmp(() => {
      const detail = { alive: false, verdict: "foreign-only", own: 7777, servers: [{ pid: 11, ppid: 22, sessionId: "sess-x" }] };
      reader.traceForeignOnly(NAME, detail, (p) => [p, 1000 + p]);
      const line = fs.readFileSync(reader.livenessLogFile(), "utf8");
      expect(line).toContain("chains=own:7777>8777 11:11>1011");
      expect(line).toContain("serverSids=11=sess-x");
    });
    withTmp(() => {
      const detail = { alive: false, verdict: "foreign-only", own: 7777, servers: [{ pid: 11, ppid: 22, sessionId: "sess-x" }] };
      let probes = 0;
      const chainOf = (p) => { probes++; return [p]; };
      reader.traceForeignOnly(NAME, detail, chainOf);
      expect(probes).toBe(2);
      reader.traceForeignOnly(NAME, detail, chainOf);
      expect(probes).toBe(2); // a repeat within 10 minutes never probes the chain
      const file = reader.livenessLogFile();
      const old = fs.readFileSync(file, "utf8").replace(/^\S+/, new Date(Date.now() - 11 * 60 * 1000).toISOString());
      fs.writeFileSync(file, old);
      reader.traceForeignOnly(NAME, detail, chainOf);
      expect(probes).toBe(4); // past the window it probes again, but an identical picture is not rewritten
      expect(fs.readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    });
    withTmp((dir) => {
      writeHeartbeat(NAME, live.pid, dir, 9999, "/root", "");
      expect(reader.completionMcpDown(NAME, { ppid: 7777, sessionId: "" })).toBe("foreign");
    });
  });
});
