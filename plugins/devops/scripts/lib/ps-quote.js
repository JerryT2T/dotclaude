'use strict';
/**
 * @module scripts/lib/ps-quote
 * @version 0.1.0
 * @plugin devops
 * @description Text inside a PowerShell '…' literal. PowerShell ends such a
 *   literal at the typographic quotes U+2018–U+201B as well as at `'`, so a
 *   folder named O’Brien closes it and the rest runs as code. A doubled quote
 *   of any of these kinds stands for itself. Prefer passing text as data
 *   (environment, see desktop-notify.js); this is for scripts that run later.
 */

/** The inside of a '…' literal. */
function psEscape(s) {
  return String(s).replace(/['\u2018-\u201B]/g, '$&$&');
}

/** `s` as a complete '…' literal. */
function psQuote(s) {
  return `'${psEscape(s)}'`;
}

module.exports = { psEscape, psQuote };
