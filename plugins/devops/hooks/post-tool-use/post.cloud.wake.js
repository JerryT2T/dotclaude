#!/usr/bin/env node
/**
 * @hook post.cloud.wake
 * @version 0.1.0
 * @event PostToolUse, PostToolUseFailure
 * @plugin devops
 * @matcher mcp__claude-code-remote__send_later
 * @description Cloud container only (manifest `only: "cloud"`): remembers that the platform
 *   refused `send_later` for this session and says what follows, so no reply promises a
 *   continuation that cannot come (lib/cloud-wake.js).
 */

const REFUSED = /persistent_session_binding_mismatch|session_device_bound/;

function main(hook) {
  const said = JSON.stringify([hook.tool_response, hook.error, hook.tool_output]);
  if (!REFUSED.test(said)) return null;
  const W = require('../lib/cloud-wake');
  W.markSendLaterRefused(hook.session_id);
  // One file, two events: the envelope names the one that fired.
  return require('../lib/hook-input').contextOutput(hook.hook_event_name || 'PostToolUse',
    `[cloud-wake] Refused because this thread is linked to the person's computer. Do not retry. ${W.NO_WAKE}`);
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    if (require('../lib/environment').isCloud()) {
      require('../lib/hook-input').runHook(main);
    }
  } catch { /* fail open */ }
}

module.exports = { main };
