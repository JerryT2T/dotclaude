/**
 * Checks the mod answers in its own process (no node start per call). Pure.
 * The hook of the same rule stays registered for sessions without the mod, so
 * both must say the same: hooks/pre-tool-use/pre.session.list.limit.js.
 */
export const SESSION_LIST_TOOL = 'mcp__ccd_session_mgmt__list_sessions'
export const SESSION_LIST_DENY = '[tokens] list_sessions without `limit` returns every session (~18k tokens). Retry with a limit, e.g. {limit: 50}.'

/** True for a call that would return every session. */
export function sessionListUnbounded(input: { limit?: unknown } | null | undefined): boolean {
  return !(Number(input && input.limit) > 0)
}
