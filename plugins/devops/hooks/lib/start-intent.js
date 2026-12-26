/**
 * @module start-intent
 * @version 0.1.0
 * @description Does the prompt ask to start the app? For
 *   prompt.flow.appstart, which then demands a completion card. The words
 *   alone ("preview", "server start", "npm run dev") are in every bug report
 *   about a server, so a hit counts only as the order of its clause: not
 *   negated, not asked about, not the subject of a sentence, not in code,
 *   quotes or pasted output.
 */

'use strict';

const { maskNonProse } = require('./issue-refs');
const { foldUmlauts, clauseAt, isAsking, isRefused } = require('./prompt-clause');

const FILL = '(?:(?:mal|bitte|jetzt|nochmal|kurz|erst|erstmal|einfach|dann|neu|please|now)\\s+)*';
const ART = '(?:(?:die|den|das|der|the|my|our|unsere?n?|eine?n?|a|an)\\s+)?';
const THING = '(?:app|server|dev(?:-?server)?|frontend|backend|anwendung|projekt|project)';

// A bare "starte"/"starten" needs an app-ish object: "ja, die session
// starten" asked for a side session and got the app-start card mandate.
const BARE_START = /^\s*start(?:e|en)?\s*[.!]?\s*$/;
/** The verb leads: what follows does not matter. */
const VERB_FIRST = new RegExp(`(?<!npm\\s)(?<![\\p{L}\\p{N}_])(?:(?:start(?:e|en)?|run)\\s+${FILL}${ART}${THING}|(?:start(?:e|en)?|open|öffne|launch|show|zeig(?:e)?)\\s+(?:mir\\s+|me\\s+)?${FILL}${ART}preview)\\b`, 'gu');
/** The verb or the command comes last: an order only when the clause ends there. */
const VERB_LAST = /\b(?:(?:app|server|dev-?server|dev|frontend|backend|anwendung|local(?:host)?|preview)\s+(?:(?:bitte|mal|jetzt|nochmal|einmal|kurz|lokal|neu)\s+){0,2}start(?:en)?|npm\s+(?:run\s+)?(?:dev|start|serve))\b/g;
const PREVIEW_ONLY = /^\s*(?:(?:ok|okay|ja|yes|bitte|jetzt|mal|please)\s+)*preview(?:\s+(?:bitte|please))?[\s.!]*$/;
/** What may follow the verb or command of VERB_LAST. */
const CLAUSE_END = /^(?:\s+(?:bitte|please|jetzt|now|mal|neu|nochmal|again|lokal|locally|aus|und|and|dann|then)\b.*|\s*[.!]?\s*)$/;
/** "beim app starten", "nach npm start", "when i run the app": the occasion, no order. */
const OCCASION = /(?:\b(?:beim|nach|bei|vor|seit|after|on|during|before|der|steht)\s+|\b(?:when|if|whenever|wenn|sobald|time)\s+(?:i|we|you|ich|wir|man)\s+(?!\S+\s+(?:fertig|done|ready|finished)\s)(?:\S+\s+){0,2})$/;

/**
 * @param {string} text the user's own words
 * @returns {boolean}
 */
function isStartIntent(text) {
  const lower = foldUmlauts(maskNonProse(text)).toLowerCase();
  if (BARE_START.test(lower) || PREVIEW_ONLY.test(lower)) return true;
  const ordered = (re, last) => [...lower.matchAll(re)].some((m) => {
    const { before, after } = clauseAt(lower, m.index, m.index + m[0].length);
    if (!isAsking(before) && /^\s*(?:(?:ok|okay)\s+)?when\s/.test(before)) { /* "when you are done start the app" */ } else if (/(?:^|\s)(?:warum|wieso|wie|wann|was|why|how|when|what)\s/.test(` ${before}`)) return false;
    if (OCCASION.test(before) || isRefused(before, after)) return false;
    return !last || CLAUSE_END.test(after);
  });
  return ordered(VERB_FIRST, false) || ordered(VERB_LAST, true);
}

module.exports = { isStartIntent };
