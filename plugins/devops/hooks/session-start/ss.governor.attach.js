#!/usr/bin/env node
/**
 * @hook ss.governor.attach
 * @version 0.2.0
 * @event SessionStart
 * @plugin devops
 * @description Registers the session with the Claude load governor and starts
 *   its watcher detached (a running watcher makes the new one exit at once).
 *   Writes ~/.claude/governor/sessions/<id>.json (the session's claude pid,
 *   cwd, plugin version); the watcher attributes by claude ancestry, expires
 *   the session when that pid is gone, and reverses orphaned throttles on start.
 *   A headless run of this session that still works is ended first (scripts/governor/runs.js
 *   takeOver, #1428): never two processes on one session id. The next prompt tells Claude.
 *   No-op when disabled (`"enabled": false` in governor/config.json) or on a
 *   platform without an adapter. Never blocks: fail open, no waiting.
 */

require('../lib/plugin-guard');

const path = require('path');

/**
 * Write the session's governor record. A headless run never replaces the record of a session that is still
 * open: with its end the open session would count as gone, and a second run would start beside it (#1428).
 */
function register(p, hook, env = process.env) {
  const S = require('../../scripts/governor/state');
  const id = String(hook.session_id || '').replace(/[^A-Za-z0-9_-]/g, '');
  const file = path.join(p.sessions, `${id}.json`);
  if (require('../lib/title-pending').isHeadless(env)) {
    const cur = S.readJson(file, null);
    if (cur && S.isAlive(cur.claudePid)) return false;
  }
  let version = '0.0.0';
  try { version = require('../../.claude-plugin/plugin.json').version; } catch { /* unreadable manifest: 0.0.0 marks the version as unknown */ }
  S.writeJson(file, {
    // The session's Claude Code process: Claude exports CLAUDE_PID to its children; the hook's own
    // parent may be a short-lived shell. The watcher walks up from here to the Claude root.
    sessionId: id, claudePid: Number(env.CLAUDE_PID) || process.ppid, hookPid: process.pid, cwd: hook.cwd || null, startedAt: Date.now(), pluginVersion: version,
  });
  return true;
}

function main(hook) {
  const { hasAdapter } = require('../../scripts/governor/adapters');
  if (!hasAdapter()) return null;
  const { paths, loadConfig } = require('../../scripts/governor/config');
  const p = paths();
  if (!loadConfig(p).enabled) return null;
  const id = String(hook.session_id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return null;
  register(p, hook);
  try { require('../../scripts/governor/runs').takeOver(p, id, { transcript: hook.transcript_path, atStart: true }); } catch { /* fail open */ }
  require('../../scripts/governor/log').hookLogger(p, loadConfig(p), 'attach').event('session-start', { session: id, claudePid: Number(process.env.CLAUDE_PID) || process.ppid });
  if (process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN === '1') return null; // test seam
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'governor', 'watcher.js')], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref();
  return null;
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'SessionStart' }); } catch { /* fail open */ }
}

module.exports = { main, register };
