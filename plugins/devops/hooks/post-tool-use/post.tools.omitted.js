#!/usr/bin/env node
/**
 * @hook post.tools.omitted
 * @version 0.1.0
 * @event PostToolUse
 * @plugin devops
 * @matcher ^mcp__(?!ccd_|plugin_devops_|hearthbot__)
 * @description When a connector's result says it left items out (Gmail's
 *   `account_mail_notice`, an `omittedContent` field, "N results were hidden",
 *   "left out of these results"), reminds Claude that the target may be
 *   exactly the omitted item: name it in the answer and ask for it another
 *   way (screenshot, paste, other source) instead of concluding "not found"
 *   or presenting the next-best hit (#1349). Rule:
 *   deep-knowledge/fact-verification.md § Omitted results. Silent on every
 *   other result, fail open.
 */

require('../lib/plugin-guard');

// Each marker is specific to an omission notice; plain "truncated" or
// "hidden" in content would fire on ordinary mail and page text.
const MARKERS = [
  /\baccount_mail_notice\b/i,
  /\bomitted_?(content|results|items|count)\b/i,
  /\bomittedContent\b/,
  /\bleft out of (these|the) results\b/i,
  /\b\d+\s+(?:results?|items?|e-?mails?|messages?|files?|events?)\s+(?:were|was|have been|has been)\s+(?:hidden|omitted|filtered out|left out|excluded)\b/i,
];

const MAX_SCAN = 200_000;

function responseText(hook) {
  const r = hook.tool_response;
  if (r == null) return '';
  try {
    const s = typeof r === 'string' ? r : JSON.stringify(r);
    return s.length > MAX_SCAN ? s.slice(0, MAX_SCAN) : s;
  } catch {
    return '';
  }
}

/** The first omission notice in a tool result, or '' (exported for tests). */
function findNotice(text) {
  for (const re of MARKERS) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return '';
}

function main(hook) {
  const name = String(hook.tool_name || '');
  if (!/^mcp__/.test(name) || /^mcp__(ccd_|plugin_devops_|hearthbot__)/.test(name)) return null;
  const notice = findNotice(responseText(hook));
  if (!notice) return null;
  return {
    context:
      `[omitted-results] ${name} reports items left out of its result ("${notice}"). ` +
      'If what the user asked for may be among them, that omitted item is your likely answer: say so plainly ' +
      'and ask for it another way (screenshot, paste, another source). Never conclude "not found" and never ' +
      'present the next-best hit as the answer. An ambiguous referent ("Claudes Mail") covers mails sent by ' +
      'Claude and mails from Anthropic / Claude services alike (deep-knowledge/fact-verification.md § Omitted results).',
  };
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, findNotice };
