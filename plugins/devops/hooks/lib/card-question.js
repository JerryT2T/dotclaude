/**
 * @module card-question
 * @version 0.2.0
 * @description The completion card's buttons as ONE AskUserQuestion right under
 *   the card, for a Desktop session whose card no mod band carries.
 *
 *   A widget button can only prefill the input box, and the host refuses even
 *   that while the box holds text, right after typing, or without a fresh
 *   click (deep-knowledge/completion-card-widget.md § Delivery). A question's
 *   answer always arrives. So without the mod the card is drawn without its
 *   button row and the same actions, no more, follow as a question that names
 *   the card in its header chip and its text.
 *
 *   Flow: the renderer (mcp-server/index.js) decides, builds the question and
 *   saves it → post.flow.completion takes it once when the widget is shown
 *   (the plugin's Stop hooks already passed) and hands Claude the exact call →
 *   post.card.answer turns the pick into the button's prompt, as if the user
 *   had typed it.
 *
 *   In a Claude Projects thread the same builder makes the thread's decision
 *   card (mcp-server/index.js threadDecisionNote); `asksInProjectChat` says
 *   where the person decides it (#1469).
 */

const fs = require('fs');
const { sessionFile, readSessionFile, writeSessionFile } = require('./session-id');

/** Header chip of the question (AskUserQuestion allows 12 characters) and the start of its text. */
const HEADER = '✨ Card';
/** Saved by the renderer: a question the next card widget owes. */
const OWED_FLAG = 'dotclaude-devops-card-question';
/** The question that was handed to Claude: its label → prompt map for the answer. */
const ASKED_FLAG = 'dotclaude-devops-card-asked';
/** AskUserQuestion takes 2 to 4 options. */
const MAX_OPTIONS = 4;
const DESCRIPTION_MAX = 140;

const TEXT = {
  de: { none: 'Jetzt nicht', noneTip: 'Nichts tun, die Session wartet auf deine nächste Nachricht.', more: 'Per Freitext auch' },
  en: { none: 'Not now', noneTip: 'Do nothing, the session waits for your next message.', more: 'As free text also' },
};

/** A tooltip that explains the input box makes no sense on a question option. */
const INPUT_BOX_RE = /Eingabefeld|input box|\bEnter\b/i;

const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
const clamp = (s, max) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
/** The tool result quotes the question with `"`; the text itself must not. */
const unquoted = (s) => oneLine(s).replace(/"/g, "'").replace(/\*\*|`/g, '');

/**
 * The question for a card, or null when the card offers nothing to click.
 * @param {{ title?: string, heading?: string, lang?: string, buttons: Array<{label:string,prompt:string,tooltip?:string,primary?:boolean}>, wayOut?: boolean }} card
 *   `wayOut`: always end on "Not now", not only when the tool would refuse a single option
 * @returns {{ input: object, actions: Array<{label:string,prompt:string}>, none: string }|null}
 */
function buildCardQuestion({ title, heading, lang, buttons, wayOut = false }) {
  const t = TEXT[lang] || TEXT.de;
  const actions = [];
  for (const b of [...(buttons || []).filter((x) => x.primary), ...(buttons || []).filter((x) => !x.primary)]) {
    const label = oneLine(b.label);
    if (!label || !b.prompt || actions.some((a) => a.label === label)) continue;
    const tip = oneLine(b.tooltip);
    actions.push({ label, prompt: String(b.prompt), description: clamp(tip && !INPUT_BOX_RE.test(tip) ? tip : oneLine(b.prompt), DESCRIPTION_MAX) });
  }
  if (!actions.length) return null;
  const shown = wayOut ? MAX_OPTIONS - 1 : MAX_OPTIONS;
  const options = actions.slice(0, shown).map(({ label, description }) => ({ label, description }));
  // The tool refuses a single option: a way out is added then, or on request.
  if (wayOut || options.length === 1) options.push({ label: t.none, description: t.noneTip });
  const rest = actions.slice(shown).map((a) => a.label);
  const what = unquoted(heading).replace(/^(?:[^\p{L}\p{N}]+\s*)+/u, '');
  const question = `${HEADER} „${unquoted(title)}“: ${what}${rest.length ? ` (${t.more}: ${unquoted(rest.join(', '))})` : ''}`;
  return {
    input: { questions: [{ header: HEADER, question, multiSelect: false, options }] },
    actions: actions.map(({ label, prompt }) => ({ label, prompt })),
    none: t.none,
  };
}

/**
 * Where the person decides a thread's card (#1469): true = in the project chat,
 * because every action is the plain ship or the web guide. Any other action
 * (rework, "ship anyway", start the app) needs the details, so it stays in the thread.
 * @param {Array<{label:string,prompt:string}>} buttons
 * @param {string[]} guideLabels the web guide button's label in every language
 */
function asksInProjectChat(buttons, guideLabels) {
  const list = (buttons || []).filter((b) => b && b.prompt);
  return list.length > 0 && list.every((b) => b.prompt === 'ship' || guideLabels.includes(b.label));
}

/** Is this AskUserQuestion input the card's question? */
function isCardQuestion(input) {
  const qs = input && input.questions;
  return Array.isArray(qs) && qs.length === 1 && !!qs[0] && qs[0].header === HEADER && String(qs[0].question || '').startsWith(HEADER);
}

/** Save the question the card widget owes, or clear a stale one (`null`). Best effort. @returns {boolean} saved */
function saveOwed(sessionId, question) {
  const file = sessionFile(OWED_FLAG, sessionId);
  try {
    if (question) { writeSessionFile(file, JSON.stringify(question)); return true; }
    fs.unlinkSync(file);
  } catch { /* nothing saved / nothing to clear */ }
  return false;
}

function readJson(flag, sessionId) {
  try {
    const f = readSessionFile(flag, sessionId, { exact: true });
    const v = f && JSON.parse(f.content);
    return v && isCardQuestion(v.input) && Array.isArray(v.actions) ? v : null;
  } catch {
    return null;
  }
}

/** Take the owed question. Once per render: showing the same card again asks nothing twice. */
function takeOwed(sessionId) {
  const q = sessionId ? readJson(OWED_FLAG, sessionId) : null;
  if (!q) return null;
  try {
    writeSessionFile(sessionFile(ASKED_FLAG, sessionId), JSON.stringify(q));
    fs.unlinkSync(sessionFile(OWED_FLAG, sessionId));
  } catch { /* the pick's label alone still names the action */ }
  return q;
}

/** The lines that hand Claude the call, right after the card widget. */
function askLines(q) {
  return [
    '[card-question] Card shown. Its actions follow as a question instead of buttons. Your next and only output is ONE',
    'AskUserQuestion call with EXACTLY this input (verbatim, no option added or dropped, no text, no title call):',
    JSON.stringify(q.input),
    'If the call is refused or skipped: end the turn, no text, no second try.',
  ];
}

/**
 * What the user answered: the button's prompt, their own words, or nothing.
 * @param {string} sessionId
 * @param {string} answer the picked label or free text
 * @returns {{ prompt: string, label: string }|null} null = do nothing
 */
function resolveAnswer(sessionId, answer) {
  const text = oneLine(answer);
  if (!text) return null;
  const asked = readJson(ASKED_FLAG, sessionId);
  if (asked ? text === asked.none : Object.values(TEXT).some((t) => t.none === text)) return null;
  const hit = asked && asked.actions.find((a) => a.label.toLowerCase() === text.toLowerCase());
  return { prompt: hit ? hit.prompt : String(answer).trim(), label: hit ? hit.label : '' };
}

const ANSWERED_RE = new RegExp(`^(?:Your questions have been answered|The user answered): "${HEADER} [^"]*"="([^"]*)`);

/**
 * The answer in a transcript entry that answers the card's question, '' for any
 * other entry. Such an entry opens new work like a typed prompt
 * (lib/skill-invocations.js isPromptEntry).
 */
function answerOfEntry(entry) {
  const content = entry && entry.message && entry.message.content;
  if (!Array.isArray(content)) return '';
  for (const b of content) {
    if (!b || b.type !== 'tool_result' || b.is_error === true) continue;
    const text = typeof b.content === 'string' ? b.content
      : Array.isArray(b.content) ? b.content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join('') : '';
    const m = ANSWERED_RE.exec(text);
    if (m) return m[1].trim();
  }
  return '';
}

module.exports = { HEADER, OWED_FLAG, ASKED_FLAG, buildCardQuestion, asksInProjectChat, isCardQuestion, saveOwed, takeOwed, askLines, resolveAnswer, answerOfEntry };
