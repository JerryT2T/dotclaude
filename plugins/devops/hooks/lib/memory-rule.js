'use strict';
/**
 * @module memory-rule
 * @version 0.1.0
 * @plugin devops
 * @description Signs that a text states a rule about how devops behaves (#1481). Such a rule belongs in an issue on
 *   the plugin repo, not in the memory of one project (deep-knowledge/project-threads.md, #1480). It takes both in
 *   one sentence: a devops subject and rule wording. A project state that only names a ship is none. Signs, not
 *   understanding: a false hit costs one repeated call (pre.memory.guard).
 */

const SUBJECT = [
  /\b(?:devops|dotclaude)\b/i,
  /(?:^|[\s`"'(/])(?:do|auto)-(?:ship|run|learn|batch|agents|cleanup|concept|extend|fix|guide|harden|issue|polish|setup|update)\b/i,
  /\b(?:completion[- ]?card|abschluss-?karte|abschlusskarte|web[- ]?guide|concept[- ]?(?:page|seite)|konzept-?seite|load[- ]governor|governor|lastw[äa]chter)\b/i,
  /\bship_(?:run|release|preflight|promote|build|cleanup)\b/i,
  // A thread's or session's title and its status head.
  /\b(?:threads?|sessions?|sitzung(?:en)?|chats?)\b.{0,80}\b(?:title|titel|head)\w*/i,
  /\b(?:title|titel)\w*\b.{0,80}(?:\b(?:hourglass|sanduhr|status(?:-?icon|-?symbol)?|emoji)\b|⏳|👉|🟩|🧘)/i,
];
const RULE = /\b(?:always|never|must|should|shall|keeps?|expects?|expected|do not|don't|only (?:when|if|after)|instead of|immer|nie|niemals|stets|muss|m[üu]ssen|soll|sollen|sollte|darf|d[üu]rfen|erwartet|beh[äa]lt|nur (?:wenn|nach|bei)|statt)\b/i;

/** Sentences and list items: a subject here and a rule three lines further down are two things. */
const sentences = (text) => String(text || '').split(/\r?\n|(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);

/** The sentences of `text` that state a devops rule. */
function findRules(text) {
  return sentences(text).filter((s) => {
    const words = s.replace(/https?:\/\/\S+/g, ' ');
    return RULE.test(words) && SUBJECT.some((re) => re.test(words));
  });
}

const MEMORY_WORD = '(?:projekt-?ged[äa]chtnis|ged[äa]chtnis|(?:project |auto-?|claude\\W?s )?memory)';
const ORDER = new RegExp(`\\b(?:schreib\\w*|speicher\\w*|merk\\w*|notier\\w*|leg\\w*|halt\\w*|pack\\w*|save|write|store|remember|keep|put|add|note)\\b[^.!?\\n]{0,80}${MEMORY_WORD}|\\b(?:ins?|im|in)\\s+(?:das |dein |the |your )?${MEMORY_WORD}\\b[^.!?\\n]{0,40}\\b(?:schreib\\w*|speicher\\w*|merk\\w*|notier\\w*|ablegen|aufnehmen)|\\bmerk\\w*\\s+dir\\b[^.!?\\n]{0,40}\\bnur hier\\b`, 'i');
const NEGATED = /\b(?:nicht|nie|niemals|kein\w*|not|never|don't|statt|instead)\b/i;

/** Do the person's own words ask for memory ("merk dir das nur im Projektgedächtnis")? A question about it or a "not" is no order. */
function asksForMemory(text) {
  return sentences(text).some((s) => {
    const m = ORDER.exec(s);
    return Boolean(m) && !NEGATED.test(m[0]);
  });
}

module.exports = { findRules, asksForMemory };
