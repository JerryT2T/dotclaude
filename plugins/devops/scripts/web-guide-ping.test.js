import { describe, test, expect, afterAll } from "vitest";
import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { EventEmitter } from "events";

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

// protocol.md § Noticing that the panel is gone
describe("the title watch of a sleeping guide", () => {
  const run = (letters, judge = ping.tabJudge()) => letters.split("").map((l) => judge(l) || "-").join(" ");

  test("gone = seen once, then missed twice in a row", () => {
    expect(run("TNN")).toBe("seen - gone");
    expect(run("BXX")).toBe("seen - gone");
    expect(run("TNBNTN")).toBe("seen - seen - seen -"); // a tab change, a slow page
    expect(run("NNXXUU")).toBe("- - - - - -"); // never seen: nothing to miss
  });

  test("an unreadable tab strip counts only after a minute", () => {
    const judge = ping.tabJudge();
    judge("T", 0);
    expect(judge("U", 1000)).toBe("");
    expect(judge("U", 40000)).toBe("");
    expect(judge("U", 61001)).toBe("gone");
  });

  test("the watcher gets five digits of the key, and its letters may arrive in pieces", () => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: () => {} });
    const calls = [];
    let args;
    ping.watchTabs(KEY, { onSeen: () => calls.push("seen"), onGone: () => calls.push("gone"), onEnd: () => calls.push("end") },
      (_exe, a) => { args = a; return child; });
    expect(args.join(" ")).toContain("-Beacon 01234 ");
    expect(args.join(" ")).not.toContain(KEY);
    for (const d of ["T\r", "\nN\r\n", "N\r\n"]) child.stdout.emit("data", d);
    child.emit("exit");
    expect(calls).toEqual(["seen", "gone", "end"]);
  });

  test("a page that keeps throwing the panel out stops the watching for a while", () => {
    const now = Date.now();
    for (let i = 0; i < 5; i++) {
      expect(ping.goneTooOften(KEY, now)).toBe(false);
      ping.goneLog(KEY, now, true);
    }
    expect(ping.goneTooOften(KEY, now)).toBe(true);
    expect(ping.goneTooOften("f".repeat(32), now)).toBe(false);
    expect(ping.goneTooOften(KEY, now + 11 * 60000)).toBe(false);
  });

  test.runIf(process.platform === "win32")("the real script answers with a letter and ends with its parent", async () => {
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(exe, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path.join(__dirname, "web-guide-tabs.ps1"),
      "-Beacon", "01234", "-ParentPid", String(holder.pid), "-TickMs", "200"], { windowsHide: true });
    const first = await new Promise((r) => { child.stdout.once("data", (d) => r(String(d).trim()[0])); child.once("exit", () => r("exit")); });
    expect("NUX").toContain(first);
    const ended = new Promise((r) => child.once("exit", r));
    holder.kill();
    expect(await ended).toBe(0);
  }, 45000);
});
