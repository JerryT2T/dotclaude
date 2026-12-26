#!/usr/bin/env node
/**
 * @hook pre.mcp.health
 * @version 0.6.0
 * @event PreToolUse
 * @plugin devops
 * @description Detects dead or stale MCP servers before tool calls fail cryptically.
 *   Each MCP server process writes its own PID file on startup (via
 *   mcp-server/lib/heartbeat.js); lib/mcp-heartbeat.js reads them all.
 *   This hook checks two conditions in order:
 *
 *   1. Stale-after-update: ss.plugin.update writes ~/.claude/plugins/.mcp-stale.json
 *      when a plugin's installPath moves (real version upgrade). If that sentinel
 *      is newer than the server's PID file, the running MCP process was started
 *      from the old installPath. That dir survives the update (the cache prune
 *      skips dirs held by `.in_use` markers or an `.mcp-lease/<pid>` of a live
 *      server), so the call is allowed with a one-time restart notice. Block only
 *      when the server's own files (its heartbeat names the root) are really gone.
 *
 *      This check tolerates a known false-pass: heartbeats are not scoped to a
 *      session, so a neighbour session's freshly-respawned server can make this
 *      session's own (still-stale) server look fine for one call. What it must
 *      NOT do is turn that into a permanent false-pass — so unlike earlier
 *      versions, it never deletes the shared sentinel file. Every call
 *      re-evaluates PID-file mtime against the sentinel fresh; once no
 *      respawned server is left live, the block reliably reappears. Cleanup of
 *      the sentinel file itself is ss.plugin.update's job (next session start).
 *
 *   2. Dead process: heartbeat files exist but none names a running process
 *      (typical cause: hard PC shutdown). Block with a restart message and clean
 *      up the stale files. One live server of any session is enough to pass —
 *      a neighbour's exited server is no reason to block this one.
 *
 *      A live older-version server (pre-0.3.0 heartbeat.js, or the #93
 *      window where the completion server registered no heartbeat at all)
 *      writes nothing here. If some OTHER session's server of the same name
 *      was hard-killed, its per-process file lingers dead on disk with no
 *      relation to this session at all — every PID reads dead, yet a live
 *      server is answering the actual tool call. A single stray per-process
 *      file cannot be told apart from a genuine same-session crash, so this
 *      hook requires corroboration from the shared legacy PID file
 *      (`dotclaude-mcp-<name>.pid`, overwritten by whichever server started
 *      most recently machine-wide, of any session) before blocking: only
 *      when THAT most-recently-started server is also dead do we call it
 *      DOWN. Dead per-process evidence without a dead legacy file is treated
 *      as inconclusive leftover — fail open with a warning instead of
 *      blocking a live pre-0.3.0 server.
 *
 *   Since v0.309 there is ONE devops server, `dotclaude` (tool prefix
 *   mcp__plugin_devops_dotclaude__). Its tools map to that server. Every block names the exact recovery step: the
 *   offline card renderer (mcp-server/index.js --render-card) and the offline
 *   ship CLI (mcp-server/ship/cli.js) work without the server; the server
 *   itself only comes back with a new session.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const os = require('os');
const path = require('path');
const { heartbeatState } = require('../lib/mcp-heartbeat');

const home = process.env.HOME || process.env.USERPROFILE || '';
const sentinelFile = path.join(home, '.claude', 'plugins', '.mcp-stale.json');

// Map tool-name prefixes to MCP server names (heartbeat names).
const SERVER_MAP = {
  'dotclaude': 'dotclaude',
};

const PLUGIN_ROOT = (process.env.CLAUDE_PLUGIN_ROOT || path.resolve(__dirname, '..', '..')).split(path.sep).join('/');

/** The exact way to keep working while the server is gone, for the tool about to be called. */
function recoveryLines(toolName) {
  const tool = toolName.split('__').pop() || '';
  const lines = [];
  if (tool === 'render_completion_card') {
    lines.push('Now: render the card offline — write the same arguments as JSON to a file, then');
    lines.push(`  node "${PLUGIN_ROOT}/mcp-server/index.js" --render-card <payload.json>`);
    lines.push('and relay its stdout verbatim.');
  } else if (tool.startsWith('ship_')) {
    lines.push('Now: run the same step through the offline ship CLI (same handlers,');
    lines.push('same gates, same checkpoint — a resumed ship continues where it stopped):');
    lines.push(`  node "${PLUGIN_ROOT}/mcp-server/ship/cli.js" ${tool} <params.json>`);
  } else if (tool === 'match_issues') {
    lines.push('Now: skip issue matching for this prompt (a hint, not a gate).');
  }
  if (lines.length) lines.push('');
  lines.push('Then: start a new Claude Code session — MCP servers are only');
  lines.push('spawned on session init and cannot be restarted mid-conversation.');
  lines.push('Crash details, if any: <TEMP>/dotclaude-mcp-crash.log');
  return lines;
}

/** Files a running server still loads lazily from its version dir (lazy imports in handlers). */
const SERVER_FILES = [
  'mcp-server/index.js',
  'mcp-server/lib/heartbeat.js',
  'mcp-server/ship/server.js',
  'mcp-server/ship/tools/run.js',
  'mcp-server/ship/lib/test-results.js',
  'mcp-server/issues/server.js',
  'hooks/lib/ship-checkpoint.js',
  'hooks/lib/devops-optout.js',
];

/** @returns {string[]} the SERVER_FILES missing under `root` (empty = intact) */
function missingServerFiles(root) {
  return SERVER_FILES.filter((rel) => !fs.existsSync(path.join(root, ...rel.split('/'))));
}

/** Tell the model once per update and session that the server runs the old version. */
function noticeOnce(sentinel) {
  const file = path.join(os.tmpdir(), `dotclaude-mcp-stale-notice-${Math.floor(sentinel.mtimeMs)}-${process.env.CLAUDE_PID || 'x'}`);
  if (fs.existsSync(file)) return;
  try { fs.writeFileSync(file, ''); } catch { /* a repeated notice is harmless */ }
  const text = `devops plugin updated mid-session (${sentinel.upgrades}). The MCP tools keep working on the version this session started with; ${require('../lib/environment').isCloud() ? 'a new session gets' : 'restart Claude Code to get'} the new one.`;
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: text } }));
  console.error(text);
}

function resolveServer(toolName) {
  // tool names look like: mcp__plugin_devops_dotclaude__ship_build
  // extract the server key between "plugin_devops_" and the next "__"
  if (typeof toolName !== 'string') return null;
  const match = toolName.match(/plugin_devops_([a-z0-9-]+)__/);
  if (!match) return null;
  const key = match[1];
  return SERVER_MAP[key] || null;
}

/**
 * Reads the stale-update sentinel, if any. Corrupt/unparseable sentinels are
 * deleted rather than treated as hard blocks; otherwise a truncated file
 * would wedge every MCP call until the user removed it manually.
 * @returns {{ mtimeMs: number, affectsThisServer: boolean, upgrades: string } | null}
 */
function readSentinel() {
  if (!fs.existsSync(sentinelFile)) return null;
  let sentinel = null;
  try { sentinel = JSON.parse(fs.readFileSync(sentinelFile, 'utf8')); }
  catch {
    try { fs.unlinkSync(sentinelFile); } catch { /* ignore */ }
    return null;
  }
  const mtimeMs = fs.statSync(sentinelFile).mtimeMs;
  const affectsThisServer = sentinel?.plugins?.some(p => p.name === 'devops') ?? true;
  const upgrades = (sentinel?.plugins || [])
    .map(p => `${p.name} ${p.from} → ${p.to}`)
    .join(', ') || 'plugin';
  return { mtimeMs, affectsThisServer, upgrades };
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  let hook;
  try { hook = JSON.parse(inputData); }
  catch { process.exit(0); }
  if (!hook || typeof hook !== 'object') process.exit(0);

  const toolName = typeof hook.tool_name === 'string' ? hook.tool_name : '';
  const serverName = resolveServer(toolName);
  if (!serverName) process.exit(0);

  const hb = heartbeatState(serverName);
  // The newest LIVE server — one respawned after the upgrade is enough to pass.
  const pidMtime = hb.latestLiveMtimeMs;

  const sentinel = readSentinel();

  // Stale-after-update check: if the sentinel is newer than the PID file, the
  // running MCP process was spawned before the plugin upgrade wiped its
  // installPath. If the PID file is newer-or-equal (>= handles same-millisecond
  // writes on fast disks), a server was respawned after the upgrade — pass
  // through. The sentinel file itself is never deleted here (see header):
  // that respawn evidence is re-derived fresh on every call, so the block
  // still fires once no respawned server is left live.
  if (sentinel && sentinel.affectsThisServer) {
    if (!(pidMtime >= sentinel.mtimeMs && pidMtime > 0)) {
      // The running server keeps working from the version dir it started in (its
      // modules load lazily from there) as long as that dir is intact — the cache
      // prune skips dirs a live session or server holds. Block only when files
      // the server still needs are really gone.
      const roots = hb.liveRoots.length ? hb.liveRoots : [PLUGIN_ROOT];
      const missing = roots.map(missingServerFiles);
      if (missing.some((m) => m.length === 0)) {
        noticeOnce(sentinel);
        process.exit(0);
      }
      const gone = missing[0];
      const W = 60;
      const line = '─'.repeat(W);
      console.error('');
      console.error(`⚠️  MCP SERVER STALE — ${serverName}`);
      console.error(line);
      console.error(`Plugin upgraded this session: ${sentinel.upgrades}.`);
      console.error(`The running MCP server's files are gone (${roots[0]}:`);
      console.error(`${gone.slice(0, 3).join(', ')}${gone.length > 3 ? ', …' : ''} missing), so it cannot load them.`);
      console.error('');
      for (const l of recoveryLines(toolName)) console.error(l);
      console.error(line);
      process.exit(2);
    }
  }

  // No heartbeat file → server never registered (old version or first run) — pass through
  if (!hb.any) process.exit(0);

  // Any live server → running, all good
  if (hb.alive.length > 0) process.exit(0);

  // All heartbeat evidence is dead. Require the shared legacy PID file (the
  // most-recently-started server of this name, of any session) to also be
  // dead before calling it DOWN — a lone dead per-process file with no
  // legacy corroboration can't be told apart from another session's
  // hard-killed server and is not proof that THIS session's (possibly
  // pre-0.3.0, never-registering) server is down. Fail open instead.
  const legacyDead = hb.dead.some(d => d.legacy);
  if (!legacyDead) {
    console.error('');
    console.error(`⚠️  MCP heartbeat inconclusive for ${serverName} — only a`);
    console.error('stray per-process file is dead, with no corroborating');
    console.error('legacy heartbeat. Likely another session\'s leftover.');
    console.error('Not blocking.');
    process.exit(0);
  }

  // Dead server detected — block and warn
  const W = 54;
  const line = '─'.repeat(W);
  console.error('');
  console.error(`⚠️  MCP SERVER DOWN — ${serverName}`);
  console.error(line);
  console.error(`PID ${hb.dead.map(d => d.pid).filter(Boolean).join(', ') || '?'} no longer running.`);
  console.error('The server process ended (hard PC shutdown, or a crash');
  console.error('it could not survive).');
  console.error('');
  for (const l of recoveryLines(toolName)) console.error(l);
  console.error(line);

  // Clean up the stale PID files so the message doesn't repeat after the user
  // starts a new session (the new server will write a fresh one)
  for (const d of hb.dead) { try { fs.unlinkSync(d.file); } catch { /* ignore */ } }

  process.exit(2);
});
