#!/usr/bin/env node
/**
 * @hook pre.cloud.wake
 * @version 0.1.0
 * @event PreToolUse
 * @plugin devops
 * @matcher CronCreate|ScheduleWakeup
 * @description Cloud container only (manifest `only: "cloud"`): a timer that would outlive the
 *   container. One a devops skill arms (`…_AUTOSTART:`, `…_RESUME:`, `…_TICK:`) is refused with
 *   the way that works, any other one goes through with a note. Rules: lib/cloud-wake.js.
 */

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    const { isCloud } = require('../lib/environment');
    const { judge } = require('../lib/cloud-wake');
    require('../lib/hook-input').runHook((hook) => (isCloud()
      ? judge({ tool: hook.tool_name, input: hook.tool_input, sessionId: hook.session_id })
      : null), { event: 'PreToolUse' });
  } catch { /* fail open */ }
}
