/**
 * @module prompt-clause
 * @version 0.2.0
 * @description What a keyword hit means in its own clause: ordered, refused or
 *   only asked about. Shared by the hooks that turn a word of a prompt into an
 *   instruction (lib/ship-intent.js, lib/start-intent.js,
 *   lib/skill-trigger-router.js). Prompts are dictated: commas and question
 *   marks are often missing, so a clause is judged by its words. All functions
 *   take lower-cased text. No dependencies.
 */

'use strict';

/** Stems people type without umlauts. A list, because "neue", "queue", "does" are words. */
const UMLAUT_STEMS = /ueber|spaet|naechst|naeh|muess|koenn|moecht|moeg|duerf|wuerd|waer|haett|fuer|fuehr|fueg|fuell|aender|pruef|kuemmer|oeffn|rueck|raeum|laeuf|haeng|haert|hoer|gruen|frueh|noetig|gehoer|schoen|stueck|bestaetig|erklaer|waehl|waehr|zaehl|ausloes|loes(?=e|t|ch|ung)|menue|gaengig|gefaellt|schliess|heiss|weiss|groess|ausser/gi;
const UMLAUTS = { ae: 'ä', oe: 'ö', ue: 'ü', ss: 'ß', Ae: 'Ä', Oe: 'Ö', Ue: 'Ü' };

/** "uebermorgen", "naechste", "schliess" as the matchers write them; also
 *  composes decomposed umlauts (macOS). */
function foldUmlauts(text) {
  return String(text).normalize('NFC').replace(UMLAUT_STEMS, (w) => w.replace(/ae|oe|ue|ss/i, (d) => UMLAUTS[d] || UMLAUTS[d.toLowerCase()]));
}

/** A negation word (de + en). "bloß nicht" / "lieber nicht" carry "nicht". */
const NEGATION_TOKEN = /^(?:nicht|kein|keine|keinen|keinem|keiner|keines|ohne|nie|niemals|nein|not|no|never|without|nope|dont|don[’']t|doesn[’']t|didn[’']t|shouldn[’']t|mustn[’']t|won[’']t|can[’']t)$/;
/** How many words before a mention may carry its negation. */
const NEGATION_WINDOW = 4;

/** A clause that asks or reports instead of ordering, also without a "?"
 *  ("warum hat er geshippt"). "wie besprochen shippen" stays an order. */
const ASKING_CLAUSE = /^\s*(?:(?:und|and|aber|but|hey|sag\s+mal)\s+)?(?:warum|wieso|weshalb|wann|was|wer|wo|welche[rsmn]?|wie(?!\s+(?:besprochen|gesagt|immer|abgemacht|geplant|gehabt|gestern|vorhin|eben|sonst|oben)(?!\p{L}))|why|when(?!\s+(?:done|ready|green|finished))|how|what|who|where|which)\s/u;
/** "when the tests are green ship it": a condition that is complete, no question. */
const WHEN_DONE = /^\s*(?:(?:ok|okay|and|then)\s+)?when\s+(?!(?:is|are|was|were|will|do|does|did|can|could|should)\s)(?:\S+\s+){1,5}(?:done|ready|green|finished|through|passing|passed|complete)\s+(?:(?:please|then|just)\s+)*$/;
/** "warum nicht gleich shippen? mach das": the question answers itself. */
const WHY_NOT = /^(\s*(?:(?:und|and|aber|but|ja|ok|okay)\s+)?)(?:warum|wieso|why)\s+(?:nicht|not)\s+/;
const JUST_DO_IT = /^(?:\s+(?:it|das|es|now|jetzt))*\s*[?,.!]?\s*(?:(?:ja|dann|also|bitte|yes|please)[\s,]+)*(?:mach(?:\s+(?:das|es|mal))?|do\s+(?:it|that)|go(?:\s+ahead)?|los)(?:\s+(?:bitte|jetzt|einfach|please|now))*[\s.!]*$/;
/** Negated right after: "ship es noch nicht", "starte die app nicht". A
 *  restriction ("nicht nur", "nicht auf stable") negates something else. */
const NOT_AFTER = /^(?:\s+(?:it|this|that|das|es|den|die|dies|hier|bitte|jetzt|doch|lieber|besser|erstmal|erst|noch|mal|heute|today|diesmal|alles|brauchst\s+du|brauchen\s+wir))*\s+(?:nicht|not)(?![\p{L}])(?!\s+(?:(?:vergessen|nur|only|just|erst\s+(?:morgen|später|nachher)|tomorrow|later|alpha|beta|stable)(?!\p{L})|(?:auf|nach|to|in|into|im|ins|via|per)\s(?!(?:\S+\s+)?(?:zustand|state|moment|augenblick|form|fall|case)(?!\p{L}))))/u;
/** "kein Problem dann shippen", "vergiss nicht zu shippen" negate nothing. */
const NOT_FORGET = /^(\s*(?:(?:und|and|aber|bitte|auch|dann|please)\s+)*)nicht\s+vergessen\s+(?:zu\s+)?/;
/** "nicht nochmal testen einfach shippen", "keine fragen mehr shippen": what is
 *  waived ends there, the order follows. Only these words, or "bitte nicht den
 *  anderen branch einfach shippen" would order one. */
const WAIVED = /(?:^|\s)(?:(?:nicht|don[’']?t|do\s+not|not)(?:\s+(?:so|mehr|nochmal|noch|lange|lang|erst|wieder|again|even))*\s+(?:fragen|nachfragen|warten|testen|prüfen|reden|diskutieren|shippen|ask|wait|test)(?:\s+(?:mehr|again|me|mich|first))*|(?:keine?|no)\s+(?:(?:weiteren|more)\s+)?(?:rückfragen|fragen|questions)(?:\s+(?:mehr|anymore))?|ohne\s+(?:\S+\s+)?zu\s+(?:fragen|testen|warten))\s+(?=$|(?:einfach|just|direkt|gleich|sofort|erst)\s)/g;
/** "nein einfach shippen": the no answers something else. */
const NO_JUST = /^\s*(?:nein|nope|no)\s+(?=(?:einfach|just)\s)/;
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
  const after = stop === -1 ? rest : rest.slice(0, stop);
  if (WHY_NOT.test(before) && JUST_DO_IT.test(rest)) return { before: before.replace(WHY_NOT, '$1'), after, asked: false };
  return { before, after, asked: rest[stop] === '?' || isAsking(before) };
}

/** Does the clause whose text before the hit is `before` ask or report? */
function isAsking(before) {
  return ASKING_CLAUSE.test(before) && !WHEN_DONE.test(before);
}

/** `before` without the negations that turn down something else than the hit. */
function dropWaived(before) {
  return before.replace(NOT_FORGET, '$1').replace(NO_JUST, '').replace(NO_WORRY, ' ').replace(WAIVED, ' ')
    .split(/\s(?:sondern|aber|but|dann|then)\s/).pop();
}

/** Is the hit between `before` and `after` negated in its clause? "ohne tests
 *  shippen" is an order, "ohne (jetzt zu) shippen" is not. */
function isRefused(before, after) {
  const near = words(dropWaived(before)).slice(-NEGATION_WINDOW);
  return near.some((w, i) => NEGATION_TOKEN.test(w)
    && (!/^(?:ohne|without)$/.test(w) || i >= near.length - 1 || /^(?:zu|to)$/.test(near[near.length - 1])))
    || NOT_AFTER.test(after);
}

module.exports = { foldUmlauts, NEGATION_TOKEN, NEGATION_WINDOW, ASKING_CLAUSE, words, clauseAt, isAsking, dropWaived, isRefused };
