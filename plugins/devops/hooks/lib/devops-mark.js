'use strict';
/**
 * @module devops-mark
 * @version 0.1.0
 * @plugin devops
 * @description One small sender mark for every line the plugin itself shows a
 *   person (start notices, toasts, block panels, stop messages): users could
 *   not tell plugin output from Claude's or the app's own.
 *
 *   `mark(text)` puts "devops: " behind the leading icon of the FIRST line, so
 *   the mark costs no extra line and survives a cut at the end. A text that
 *   already opens with the word stays as it is; the older "[devops] " tag becomes the same "devops: ". Only text the plugin wrote is
 *   marked, never text Claude wrote.
 *
 *   hooks/mods/format.ts carries the same rule for the mods (`marked`);
 *   devops-mark.test.js pins the two together.
 */

/** Leading icon(s): an emoji or one of the plain signs the notices use. */
const ICON = /^(?:[\p{Extended_Pictographic}✓✗◷ℹ][\uFE0F\u200D]*)+\s+/u;
/** The first word is already the name (also "devops-Mod", "**devops"). */
const NAMED = /^\**devops(?!\w)/i;
/** The tag form some lines carry. */
const TAG = /^\[devops\]\s*/i;

/** @param {string} text @returns {string} the text with the mark in its first line */
function mark(text) {
  const s = String(text == null ? '' : text);
  if (!s.trim()) return s;
  const icon = (ICON.exec(s) || [''])[0];
  const rest = s.slice(icon.length).replace(TAG, 'devops: ');
  return NAMED.test(rest) ? icon + rest : `${icon}devops: ${rest}`;
}

module.exports = { mark, ICON, NAMED, TAG };
