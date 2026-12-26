#!/usr/bin/env node
/**
 * @script build-mcp-vendor
 * @version 0.1.0
 * @plugin devops
 * @description Builds mcp-server/vendor/modules: the MCP server's npm packages, bundled to a few
 *   files that ship with the plugin. A cloud container links them instead of running
 *   `npm install` on every fresh start (lib/ensure-deps.js); the person's computer keeps
 *   installing into its plugin data folder.
 *
 *   Run in this repo after a change of mcp-server/package.json:
 *     node plugins/devops/scripts/build-mcp-vendor.mjs [--from <node_modules with the packages>]
 *   vendor.test.js fails while the bundle does not match package.json, or while the exact versions
 *   in vendor/source.json are not the ones that were bundled.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

const MCP = resolve(dirname(fileURLToPath(import.meta.url)), "..", "mcp-server");
const OUT = join(MCP, "vendor", "modules");
/** The entries the server imports; a new one is added here. */
const ENTRIES = {
  "zod/index": "zod",
  "@modelcontextprotocol/sdk/server/mcp": "@modelcontextprotocol/sdk/server/mcp.js",
  "@modelcontextprotocol/sdk/server/stdio": "@modelcontextprotocol/sdk/server/stdio.js",
  "@modelcontextprotocol/sdk/types": "@modelcontextprotocol/sdk/types.js",
};

const at = process.argv.indexOf("--from");
const work = mkdtempSync(join(tmpdir(), "mcp-vendor-"));
try {
  cpSync(join(MCP, "package.json"), join(work, "package.json"));
  if (at > 0) cpSync(resolve(process.argv[at + 1]), join(work, "node_modules"), { recursive: true });
  else execFileSync("npm", ["install", "--omit=dev", "--no-fund", "--no-audit"], { cwd: work, stdio: "inherit", shell: process.platform === "win32", windowsHide: true });

  const input = {};
  for (const [name, from] of Object.entries(ENTRIES)) {
    const file = join(work, `${name.replace(/[^a-z]/gi, "_")}.mjs`);
    writeFileSync(file, `export * from ${JSON.stringify(from)};\n`);
    input[name] = file;
  }
  rmSync(OUT, { recursive: true, force: true });
  const bundle = await rolldown({ input, cwd: work, platform: "node", logLevel: "warn" });
  const { output } = await bundle.write({ dir: OUT, format: "esm", entryFileNames: "[name].js", chunkFileNames: "shared/[name].js", minify: true, comments: { legal: true } });

  const version = (pkg) => JSON.parse(readFileSync(join(work, "node_modules", ...pkg.split("/"), "package.json"), "utf8")).version;
  const put = (pkg, extra) => {
    mkdirSync(join(OUT, pkg), { recursive: true });
    writeFileSync(join(OUT, pkg, "package.json"), `${JSON.stringify({ name: pkg, version: version(pkg), type: "module", ...extra }, null, 2)}\n`);
  };
  put("zod", { main: "index.js", exports: "./index.js" });
  put("@modelcontextprotocol/sdk", { exports: { "./*": "./*" } });
  writeFileSync(join(OUT, "package.json"), `${JSON.stringify({ private: true, type: "module" })}\n`);

  // Everything bundled is MIT / BSD / ISC: their notices travel along.
  const pkgs = new Set(output.flatMap((c) => Object.keys(c.modules || {})).map((id) => /node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/.exec(id)?.[1]).filter(Boolean));
  const notices = [...pkgs].sort().map((p) => {
    const dir = join(work, "node_modules", p);
    const meta = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
    return `${meta.name} ${meta.version} (${meta.license})\n\n${file ? readFileSync(join(dir, file), "utf8").trim() : ""}\n`;
  });
  writeFileSync(join(MCP, "vendor", "NOTICES.txt"), notices.join(`\n${"-".repeat(72)}\n\n`));
  writeFileSync(join(MCP, "vendor", "source.json"), `${JSON.stringify({ dependencies: JSON.parse(readFileSync(join(MCP, "package.json"), "utf8")).dependencies, bundled: Object.fromEntries([...pkgs].sort().map((p) => [p, version(p)])) }, null, 2)}\n`);
  if (!existsSync(join(OUT, "zod", "index.js"))) throw new Error("no zod entry was written");
  console.log(`vendored ${pkgs.size} package(s) into ${OUT}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
