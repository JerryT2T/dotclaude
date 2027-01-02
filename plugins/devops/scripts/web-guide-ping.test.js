import { describe, test, expect, afterAll } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

// Spike 2026-11-15 (protocol.md § Spike): the wake ping must only ever drop a
// marker for an armed 32-hex key, and `listen` must exit on that marker.

const CLI = path.join(__dirname, "web-guide-ping.js");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wg-ping-"));
process.env.WEB_GUIDE_PING_DIR = root;
afterAll(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });

const ping = require("./web-guide-ping.js");
const KEY = "0123456789abcdef0123456789abcdef";

describe("web-guide-ping", () => {
  test("parseUrl accepts only claude-guide://ping/<32 hex>", () => {
    expect(ping.parseUrl(`claude-guide://ping/${KEY}/`)).toBe(KEY);
    expect(ping.parseUrl(`claude-guide://ping/${KEY}`)).toBe(KEY);
    expect(ping.parseUrl("claude-guide://ping/../../evil")).toBeNull();
    expect(ping.parseUrl(`claude-guide://other/${KEY}/`)).toBeNull();
    expect(ping.parseUrl(`claude-guide://ping/${KEY}/x`)).toBeNull();
    expect(ping.parseUrl(42)).toBeNull();
  });

  test("handle writes nothing for an unarmed key", () => {
    expect(ping.handle(`claude-guide://ping/${KEY}/`)).toBe(false);
    expect(fs.existsSync(path.join(root, "pings", `${KEY}.ping`))).toBe(false);
  });

  test("listen exits with PING once an armed key is pinged", async () => {
    const child = spawn(process.execPath, [CLI, "listen", KEY, "--hours", "0.01"], {
      env: { ...process.env, WEB_GUIDE_PING_DIR: root },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    const armed = path.join(root, "pings", `${KEY}.armed`);
    for (let i = 0; i < 200 && !fs.existsSync(armed); i++) await new Promise((r) => setTimeout(r, 50));
    expect(ping.handle(`claude-guide://ping/${KEY}/`)).toBe(true);
    const code = await new Promise((r) => child.on("exit", r));
    expect(code).toBe(0);
    expect(out.trim()).toBe(`PING ${KEY}`);
    expect(fs.existsSync(path.join(root, "pings", `${KEY}.ping`))).toBe(false);
  }, 15000);

  test("--check ends with CHECK and keeps the key armed; a click in between is not lost (#1476)", async () => {
    const run = (...args) => new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "listen", KEY, ...args], { env: { ...process.env, WEB_GUIDE_PING_DIR: root } });
      let out = "";
      child.stdout.on("data", (d) => { out += d; });
      child.on("exit", (code) => resolve([code, out.trim()]));
    });
    expect(await run("--check", "0.01")).toEqual([5, `CHECK ${KEY}`]);
    expect(ping.handle(`claude-guide://ping/${KEY}/`)).toBe(true);
    expect(await run("--check", "5")).toEqual([0, `PING ${KEY}`]);
    expect((await run("--check", "soon"))[0]).toBe(2);
  }, 20000);

  test("disarm drops a leftover ping, so the next sleep does not wake at once", () => {
    ping.arm(KEY);
    expect(ping.handle(`claude-guide://ping/${KEY}/`)).toBe(true); // a second click after the wake
    ping.disarm(KEY); // the resume
    expect(fs.existsSync(path.join(root, "pings", `${KEY}.ping`))).toBe(false);
  });

  test("listen exits DISARMED once the arm file is removed", async () => {
    ping.disarm(KEY); // the previous test's listener left its arm behind
    const child = spawn(process.execPath, [CLI, "listen", KEY, "--hours", "0.01"], {
      env: { ...process.env, WEB_GUIDE_PING_DIR: root },
    });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    const armed = path.join(root, "pings", `${KEY}.armed`);
    for (let i = 0; i < 200 && !fs.existsSync(armed); i++) await new Promise((r) => setTimeout(r, 50));
    expect(ping.disarm(KEY)).toBe(true);
    const code = await new Promise((r) => child.on("exit", r));
    expect(code).toBe(4);
    expect(out.trim()).toBe(`DISARMED ${KEY}`);
  }, 15000);
});
