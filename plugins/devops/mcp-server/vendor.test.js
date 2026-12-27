import { describe, test, expect, afterAll, beforeAll } from "vitest";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { linkVendored } from "./lib/ensure-deps.js";

const MCP = path.dirname(fileURLToPath(import.meta.url));
const json = (...p) => JSON.parse(fs.readFileSync(path.join(MCP, ...p), "utf8"));

test("the bundled packages are the ones package.json asks for", () => {
  // Red after a dependency change: node plugins/devops/scripts/build-mcp-vendor.mjs
  expect(json("vendor", "source.json").dependencies).toEqual(json("package.json").dependencies);
});

test("source.json names the exact versions that were bundled", () => {
  const { bundled } = json("vendor", "source.json");
  const notices = fs.readFileSync(path.join(MCP, "vendor", "NOTICES.txt"), "utf8").replaceAll("\r\n", "\n");
  const noticed = Object.fromEntries([...notices.matchAll(/^(@?[a-z][\w./-]*) (\d+\.\d+\.\d+\S*) \([^)]+\)$/gm)].map((m) => [m[1], m[2]]));
  expect(bundled).toEqual(noticed);
  for (const pkg of Object.keys(json("package.json").dependencies)) {
    expect(bundled[pkg]).toBe(json("vendor", "modules", pkg, "package.json").version);
  }
});

test("on the person's computer nothing is linked", () => {
  const modules = path.join(MCP, "node_modules"); // a checkout may have its own
  const before = fs.existsSync(modules);
  expect(linkVendored(MCP, {})).toBe(false);
  expect(fs.existsSync(modules)).toBe(before);
});

describe("a fresh cloud container", () => {
  let dir, plugin;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-vendor-"));
    plugin = path.join(dir, "devops");
    const filter = (f) => !/\.test\.js$|[\\/]node_modules($|[\\/])/.test(f);
    for (const d of ["mcp-server", "hooks", "scripts", ".claude-plugin", "features.json"]) {
      fs.cpSync(path.join(MCP, "..", d), path.join(plugin, d), { recursive: true, filter });
    }
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

  test("the tools answer without npm, registry or plugin data", async () => {
    // PATH holds nothing: an attempt to install could only fail.
    const child = spawn(process.execPath, [path.join(plugin, "mcp-server", "index.js")], {
      cwd: plugin, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...process.env, PATH: dir, CLAUDE_CODE_REMOTE: "true", CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PLUGIN_DATA: path.join(dir, "data"), HOME: dir, USERPROFILE: dir },
    });
    const t = Date.now();
    let out = "", err = "";
    child.stderr.on("data", (d) => { err += d; });
    const answer = (id) => new Promise((resolve, reject) => {
      const look = () => {
        const hit = out.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return {}; } }).find((m) => m.id === id);
        if (hit) resolve(hit);
      };
      child.stdout.on("data", (d) => { out += d; look(); });
      child.on("exit", (code) => reject(new Error(`exit ${code}: ${err}`)));
      look();
    });
    const send = (m) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
    try {
      send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      await answer(1);
      const ms = Date.now() - t;
      send({ method: "notifications/initialized" });
      send({ id: 2, method: "tools/list" });
      const names = (await answer(2)).result.tools.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(["render_completion_card", "ship_run", "match_issues"]));
      expect(fs.existsSync(path.join(dir, "data", "node_modules"))).toBe(false);
      // Generous for a loaded machine; measured 0.3 to 0.6 s in a container.
      expect(ms).toBeLessThan(8000);
      console.error(`[vendor] initialize answered after ${ms} ms`);
    } finally {
      // Windows locks the folder a live process runs in: the clean-up waits for its end.
      const ended = child.exitCode !== null || child.signalCode !== null ? null : new Promise((r) => child.once("close", r));
      child.kill();
      await ended;
    }
  }, 30_000);
});
