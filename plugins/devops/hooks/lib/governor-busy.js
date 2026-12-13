'use strict';
/**
 * What the load governor (scripts/governor, deep-knowledge/load-governor.md)
 * says about the PC right now, for code that must not get in the user's way:
 * the burn gate (no extra lanes) and every browser open (no focus steal).
 *
 * Reads `~/.claude/governor/state.json` (or $DOTCLAUDE_GOVERNOR_HOME). A
 * heartbeat older than FRESH_MS says nothing: no watcher, no claim. Never
 * throws. DOTCLAUDE_GOVERNOR_BUSY_OFF=1 turns it off (the test suite sets it,
 * so a game running on the developer's PC never changes a test's result).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const FRESH_MS = 2 * 60000;

function stateFile(env = process.env) {
  return path.join(env.DOTCLAUDE_GOVERNOR_HOME || path.join(os.homedir(), '.claude', 'governor'), 'state.json');
}

/**
 * @param {{ now?: number, file?: string, env?: object }} [o]
 * @returns {string|null} `priority:<app>` while a foreign app (a game, the
 *   user's foreground app) holds priority, `ram` while memory is over budget,
 *   else null.
 */
function busyReason({ now = Date.now(), file, env = process.env } = {}) {
  if (!file && env.DOTCLAUDE_GOVERNOR_BUSY_OFF === '1') return null;
  try {
    const st = JSON.parse(fs.readFileSync(file || stateFile(env), 'utf8'));
    if (!st || now - (Number(st.heartbeat) || 0) > FRESH_MS) return null;
    const pr = st.pressure || {};
    if (Array.isArray(pr.priority) && pr.priority.length && st.priorityBy) return `priority:${st.priorityBy}`;
    if (Array.isArray(pr.over) && pr.over.includes('ram')) return 'ram';
    return null;
  } catch {
    return null;
  }
}

/** The foreign app holding priority right now, or null. */
function priorityApp(o) {
  const r = busyReason(o);
  return r && r.startsWith('priority:') ? r.slice('priority:'.length) : null;
}

module.exports = { FRESH_MS, stateFile, busyReason, priorityApp };
