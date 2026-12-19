#!/usr/bin/env node
/**
 * @hook pre.session.list.limit
 * @version 0.1.0
 * @event PreToolUse
 * @plugin devops
 * @matcher mcp__ccd_session_mgmt__list_sessions
 * @description list_sessions without a `limit` returns every session (~18k
 *   tokens a call in the token log). Refuses a call that has none and names
 *   the bounded form; the retry with a limit goes through. Fail-open.
 */

require('../lib/plugin-guard');

const DENY = '[tokens] list_sessions without `limit` returns every session (~18k tokens). Retry with a limit, e.g. {limit: 50}.';

function main(hook) {
  const input = (hook && hook.tool_input) || {};
  return Number(input.limit) > 0 ? null : { block: DENY };
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook(main, { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main };
