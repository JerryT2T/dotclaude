import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = fileURLToPath(new URL("./ss.mcp.envcheck.js", import.meta.url));
let home;

function run(locale) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, DOTCLAUDE_OS_LOCALE: locale };
  delete env.WIDGET_TOKEN_X;
  return spawnSync(process.execPath, [HOOK], { cwd: home, env, input: "{}", encoding: "utf8" }).stdout;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "envcheck-"));
  const dir = path.join(home, ".claude", "plugins", "cache", "mk", "widget", "1.0.0");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".mcp.json"), '{"mcpServers":{"w":{"env":{"T":"${WIDGET_TOKEN_X}"}}}}');
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "widget@mk": true } }));
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("ss.mcp.envcheck", () => {
  test("an English session gets the block in English", () => {
    const out = run("en");
    expect(out).toContain("MCP server configuration incomplete");
    expect(out).toContain("- **widget** (`mk`) → missing: `WIDGET_TOKEN_X`");
    expect(out).not.toMatch(/unvollständig|fehlt|Frag den/);
  });
  test("a German one in German", () => {
    expect(run("de")).toContain("- **widget** (`mk`) → fehlt: `WIDGET_TOKEN_X`");
  });
});
