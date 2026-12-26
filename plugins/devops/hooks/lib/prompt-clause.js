/**
 * @module prompt-clause
 * @version 0.1.0
 * @description What a keyword hit means in its own clause: ordered, refused or
 *   only asked about. Shared by the hooks that turn a word of a prompt into an
 *   instruction (lib/ship-intent.js, lib/start-intent.js,
 *   lib/skill-trigger-router.js). Prompts are dictated: commas and question
 *   marks are often missing, so a clause is judged by its words. All functions
 *   take lower-cased text. No dependencies.
 */

'use strict';

/** A negation word (de + en). "bloß nicht" / "lieber nicht" carry "nicht". */
const NEGATION_TOKEN = /^(?:nicht|kein|keine|keinen|keinem|keiner|keines|ohne|nie|niemals|nein|not|no|never|without|nope|dont|don[’']t|doesn[’']t|didn[’']t|shouldn[’']t|mustn[’']t|won[’']t|can[’']t)$/;
/** How many words before a mention may carry its negation. */
const NEGATION_WINDOW = 4;

/** A clause that asks or reports instead of ordering, also without a "?"
 *  ("warum hat er geshippt"). "wie besprochen shippen" stays an order. */
const ASKING_CLAUSE = /^\s*(?:(?:und|and|aber|but|hey|sag\s+mal)\s+)?(?:warum|wieso|weshalb|wann|was|wer|wo|welche[rsmn]?|wie(?!\s+(?:besprochen|gesagt|immer|abgemacht|geplant|gehabt))|why|when(?!\s+(?:done|ready|green|finished))|how|what|who|where|which)\s/;
/** Negated right after: "ship es noch nicht", "starte die app nicht". A
 *  restriction ("nicht nur", "nicht auf stable") negates something else. */
const NOT_AFTER = /^(?:\s+(?:it|this|that|das|es|den|die|dies|hier|bitte|jetzt|doch|lieber|besser|erstmal|erst|noch|mal|brauchst\s+du|brauchen\s+wir))*\s+(?:nicht|not)(?![\p{L}])(?!\s+(?:vergessen|nur|only|just|(?:auf|nach|to|in|into)\s|alpha|beta|stable))/u;
/** "kein Problem dann shippen", "vergiss nicht zu shippen" negate nothing. */
const NO_WORRY = /\b(?:kein(?:e)?|no)\s+(?:problem|ding|sorge|worries|thema)\b|\b(?:vergiss|don[’']?t|do\s+not)\s+(?:nicht|forget)(?:\s+(?:zu|to))?\b/g;

/** Words of `s`, punctuation stripped from their edges. */
function words(s) {
  return s.split(/\s+/).map((w) => w.replace(/^[^\p{L}\p{N}’']+|[^\p{L}\p{N}’']+$/gu, '')).filter(Boolean);
}

/**
 * The clause around the hit at [start, end): the text before and after it up
 * to the next `, ; : . ! ?` or line break. A dot inside a word ends nothing.
 * @returns {{ before: string, after: string, asked: boolean }} `asked`: the
 *   clause is a question, by its mark or its first word
 */
function clauseAt(lower, start, end) {
  const before = lower.slice(0, start).split(/[,;:!?\n…]|\.(?=\s)/).pop();
  const rest = lower.slice(end);
  const stop = rest.search(/[,;:!?\n…]|\.(?:\s|$)/);
  return {
    before,
    after: stop === -1 ? rest : rest.slice(0, stop),
    asked: rest[stop] === '?' || ASKING_CLAUSE.test(before),
  };
}

/** Is the hit between `before` and `after` negated in its clause? "ohne tests
 *  shippen" is an order, "ohne (zu) shippen" is not. */
function isRefused(before, after) {
  const near = words(before.replace(NO_WORRY, ' ').split(/\s(?:sondern|aber|but|dann|then)\s/).pop()).slice(-NEGATION_WINDOW);
  return near.some((w, i) => NEGATION_TOKEN.test(w)
    && (!/^(?:ohne|without)$/.test(w) || i >= near.length - 1 || /^(?:zu|to)$/.test(near[i + 1])))
    || NOT_AFTER.test(after);
}

module.exports = { NEGATION_TOKEN, NEGATION_WINDOW, ASKING_CLAUSE, words, clauseAt, isRefused };
