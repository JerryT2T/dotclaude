#!/usr/bin/env node
/**
 * @hook stop.governor.turn
 * @version 0.2.0
 * @event Stop
 * @plugin devops
 * @description Records that the session's turn ended (turnRunning false + time) in the load
 *   governor's turn state; prompt.governor.resume sets it back to running on the next prompt.
 *   The watcher wakes a live, idle session once when its deferred command turns ready (#1386).
 *   Background work still running at the Stop is counted (`pending`): it wakes the session itself.
 *   Silent, never blocks, fail-open; ignores subagent stops and a disabled governor.
 */

require('../lib/plugin-guard');

function main(hook) {
  if (!hook || hook.agent_id) return null;
  const { hasAdapter } = require('../../scripts/governor/adapters');
  if (!hasAdapter()) return null;
  const { paths, loadConfig } = require('../../scripts/governor/config');
  const p = paths();
  if (!loadConfig(p).enabled) return null;
  const { payloadOpenTasks } = require('../lib/pending-tasks');
  require('../../scripts/governor/turn').markTurn(p, String(hook.session_id || '').replace(/[^A-Za-z0-9_-]/g, ''), false, Date.now(),
    payloadOpenTasks(hook.background_tasks).length);
  return null;
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'Stop' }); } catch { /* fail open */ }
}

module.exports = { main };
