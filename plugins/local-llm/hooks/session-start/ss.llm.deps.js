#!/usr/bin/env node
/**
 * @hook ss.llm.deps
 * @version 0.2.0
 * @event SessionStart
 * @plugin local-llm
 * @description Install MCP server dependencies into CLAUDE_PLUGIN_DATA.
 *   Same pattern as devops plugin's ss.mcp.deps.js.
 */

import { execSync } from "node:child_process";
import { readFileSync, writeFileSync, symlinkSync, mkdirSync, existsSync, unlinkSync, lstatSync, rmSync, statSync, renameSync, linkSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || resolve(__dirname, "../..");

const PLUGIN_DATA = process.env.CLAUDE_PLUGIN_DATA;
if (!PLUGIN_DATA) {
  console.error("[local-llm] ⚠ CLAUDE_PLUGIN_DATA not set — skipping MCP dependency install. Local-LLM features will be unavailable.");
  process.exit(0);
}

const SOURCE_PKG = join(PLUGIN_ROOT, "mcp-server", "package.json");
const CACHED_PKG = join(PLUGIN_DATA, "package.json");
const DATA_MODULES = join(PLUGIN_DATA, "node_modules");
// Present while npm runs: a hook killed mid-install (timeout) never reaches its catch,
// and without this marker the stamped package.json + partial node_modules would count as intact.
const INSTALLING = join(PLUGIN_DATA, ".installing");

// Required top-level deps that must be present after install. Add any new
// runtime dep here so a corrupt/partial node_modules gets detected and redone.
const REQUIRED_DEPS = ["@modelcontextprotocol/sdk", "zod"];

// The manifest, not the folder: an interrupted install leaves folders without one.
function hasDeps(modules) {
  return REQUIRED_DEPS.every((dep) => existsSync(join(modules, dep, "package.json")));
}

/** Another session's hook is installing right now (its marker names a live process, younger than the hook limit). */
function installingElsewhere() {
  try {
    if (Date.now() - statSync(INSTALLING).mtimeMs > 90_000) return false;
    process.kill(Number(readFileSync(INSTALLING, "utf8")), 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Take the marker before anything is deleted: only one of two sessions starting together gets it.
 * @returns {"fresh"|"takeover"|null} "takeover": an earlier install was cut off; null: another session has it
 */
function claimInstall() {
  const create = () => {
    try { writeFileSync(INSTALLING, String(process.pid), { flag: "wx" }); return true; } catch (err) {
      if (err.code === "EEXIST") return false;
      throw err;
    }
  };
  if (create()) return "fresh";
  let stale;
  try { stale = readFileSync(INSTALLING, "utf8"); } catch { return create() ? "takeover" : null; }
  if (installingElsewhere()) return null;
  // Move the dead marker aside; if another session took over meanwhile, what moved is its marker: put it back.
  const aside = `${INSTALLING}.${process.pid}`;
  try { renameSync(INSTALLING, aside); } catch { return null; }
  let moved = "";
  try { moved = readFileSync(aside, "utf8"); } catch { /* unreadable: not ours to judge */ }
  if (moved !== stale) {
    try { linkSync(aside, INSTALLING); } catch { /* a third one has it */ }
    rmSync(aside, { force: true });
    return null;
  }
  rmSync(aside, { force: true });
  return create() ? "takeover" : null;
}

function needsInstall() {
  if (!existsSync(CACHED_PKG) || !hasDeps(DATA_MODULES)) return true;
  try {
    const source = readFileSync(SOURCE_PKG, "utf8");
    const cached = readFileSync(CACHED_PKG, "utf8");
    return source !== cached;
  } catch {
    return true;
  }
}

if (existsSync(INSTALLING) || needsInstall()) {
  try {
    mkdirSync(PLUGIN_DATA, { recursive: true });
    const claim = claimInstall();
    if (!claim) {
      console.error("[local-llm] MCP dependencies are being installed by another session.");
    } else if (claim === "takeover" || needsInstall()) {
      console.error("[local-llm] Installing MCP dependencies...");
      // npm trusts node_modules/.package-lock.json and reports "up to date" over a broken folder.
      if (claim === "takeover" || !hasDeps(DATA_MODULES)) rmSync(DATA_MODULES, { recursive: true, force: true });
      writeFileSync(CACHED_PKG, readFileSync(SOURCE_PKG, "utf8"));

      execSync("npm install --omit=dev --no-fund --no-audit", {
        cwd: PLUGIN_DATA,
        timeout: 60000,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      try { unlinkSync(INSTALLING); } catch {}
      console.error("[local-llm] MCP dependencies installed.");
    } else {
      try { unlinkSync(INSTALLING); } catch {} // another session finished between the check and the claim
    }
  } catch (err) {
    console.error("[local-llm] Failed to install MCP dependencies:", err.message);
    try { unlinkSync(CACHED_PKG); } catch {}
    process.exit(0);
  }
}

// Symlink node_modules into mcp-server/ for ESM resolution.
// If a real directory is already there, verify it has the required deps —
// if not, it's a stale/corrupt leftover and we replace it with a symlink
// pointing at the authoritative PLUGIN_DATA install.
const target = join(PLUGIN_ROOT, "mcp-server", "node_modules");

try {
  // dangling symlink/junction: existsSync() is false, symlinkSync would hit EEXIST
  try { if (!existsSync(target) && lstatSync(target).isSymbolicLink()) rmSync(target, { force: true }); } catch { /* absent */ }
  if (existsSync(target)) {
    const stat = lstatSync(target);
    if (stat.isSymbolicLink()) process.exit(0);
    if (stat.isDirectory()) {
      if (hasDeps(target)) process.exit(0);
      // Corrupt leftover — wipe and re-symlink.
      console.error("[local-llm] mcp-server/node_modules is incomplete — replacing with symlink.");
      rmSync(target, { recursive: true, force: true });
    }
  }
  symlinkSync(DATA_MODULES, target, "junction");
} catch (err) {
  console.error("[local-llm] Symlink step failed:", err.message);
}
