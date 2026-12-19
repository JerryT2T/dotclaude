#!/usr/bin/env node
/**
 * @hook post.governor.clear
 * @version 0.2.0
 * @event PostToolUse
 * @plugin devops
 * @matcher Bash|PowerShell
 * @description Clears the foreground marker pre.governor.gate recorded for
 *   this tool call: Claude no longer waits on it, so the watcher may pause a
 *   leftover generator. Also registered for PostToolUseFailure. Fail open.
 *   Once the session has no deferred command left in the governor queue, a
 *   🧘 title goes back to ⏳ (lib/load-wait-title restoreText).
 */

require('../lib/plugin-guard');

const path = require('path');

function main(hook, deps = {}) {
  if (hook.tool_name !== 'Bash' && hook.tool_name !== 'PowerShell') return null;
  const restore = () => {
    // A PostToolUseFailure reply would go out in the wrong envelope: the next call or the card restores instead.
    if (hook.hook_event_name === 'PostToolUseFailure') return null;
    const text = require('../lib/load-wait-title').restoreText(hook, deps);
    return text ? { context: text } : null;
  };
  const { paths } = require('../../scripts/governor/config');
  const fs = require('fs');
  const p = paths();
  const sid = String(hook.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '');
  const tid = String(hook.tool_use_id || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (tid) try { fs.unlinkSync(path.join(p.foreground, `${sid}-${tid}.json`)); } catch {}
  return restore();
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUse' }); } catch { /* fail open */ }
}

module.exports = { main };
