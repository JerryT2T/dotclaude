'use strict';
/**
 * @module run-contract-cards
 * @version 0.1.0
 * @plugin devops
 * @description The decision-card half of the do-run router answers (Claude
 *   Projects): in a thread each router question goes out on its own
 *   `request_decision` card and the picks arrive later, one by one, as new
 *   prompts. Reads cards and picks off the transcript and returns them in the
 *   shape `parseRouterAnswers` takes.
 *
 *   Two things answer a card, both only from the PERSON (origin rules of
 *   lib/project-thread.js):
 *     - a tap: the platform's `decision-chosen` wake names the card's message
 *       id and the option index (`decisionPick`);
 *     - an answer in words, taken only when it is unmistakable: it names the
 *       card (its id or its question) and exactly one of its labels, without a
 *       negation, a question or a longer story, or it consists of nothing but
 *       labels, each of which only one card has.
 *   An answer that names a card and fails that is `unread`: reported to the
 *   model, never guessed. A coordinator's retelling is neither.
 *
 *   A card carries no header chip, so its router header is told from the
 *   MEANING of its options (`routerHeader`): shortened or English labels work.
 */

const THREAD = require('./project-thread');

const CARD_TOOL_RE = /^mcp__.+__request_decision$/;
/** Words a wrapper around a pick may add before it counts as a message of its own. */
const MAX_EXTRA_WORDS = 12;
const DOUBT_RE = /(?:^| )(?:nicht|nichts|kein|keine|keinen|keinem|keiner|nie|niemals|ohne|statt|anstatt|außer|aber|oder|not|no|none|never|don|dont|without|instead|except|but|or)(?= |$)/;

// ── text ───────────────────────────────────────────────────────────────────

/** Letters and digits only, lower case, single spaces: "**Autonom · Ship auto**" → "autonom ship auto". */
function norm(s) {
  return String(s == null ? '' : s).normalize('NFC').toLowerCase()
    .replace(/\((?:recommended|empfohlen|standard)\)/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** `text` (normalised) without every whole-word `part` (normalised). */
function without(text, part) {
  return part ? ` ${text} `.split(` ${part} `).join(' | ').trim() : text;
}

const has = (text, part) => !!part && ` ${text} `.includes(` ${part} `);

// ── router meaning ─────────────────────────────────────────────────────────

const flowOf = (l) => (/^(?:autonom|autonomous|weg|away)(?: |$)/.test(l) ? 'Autonom' : /^(?:interaktiv|interactive|dabei|present)(?: |$)/.test(l) ? 'Interaktiv' : null);
const shipOf = (l) => (/(?:^| )ship (?:auto|automatisch|automatic|automatically)(?: |$)/.test(l) ? 'Ship automatisch'
  : /(?:^| )ship (?:manuell|manual|manually)(?: |$)/.test(l) ? 'Ship manuell' : null);

/** Per router header: a normalised label → the label `parseRouterAnswers` / `parseFollowUp` reads, or null. */
const MEANING = {
  'Was?': (l) => (/^(?:prompt umsetzen|prompt|implement (?:the )?prompt)$/.test(l) ? 'Prompt umsetzen'
    : /^(?:(?:voller |full )?audit)$/.test(l) ? 'Audit' : /^backlog(?: abarbeiten)?$/.test(l) ? 'Backlog' : null),
  'Ablauf?': (l) => (flowOf(l) && shipOf(l) ? `${flowOf(l)} · ${shipOf(l)}` : null),
  'Umfang?': (l) => (/^(?:flexibel|flexible)$/.test(l) ? 'Flexibel' : /^(?:strikt|strict)$/.test(l) ? 'Strikt' : null),
  'Durchgänge?': (l) => (/^(?:normal umsetzen|nichts davon|implement normally|none of these)$/.test(l) ? 'Nichts davon'
    : /^(?:alle|all|beide|both)$/.test(l) ? 'Rethink vorher, Budget verbrennen'
      : [/rethink/.test(l) && 'Rethink vorher', /budget|\bburn\b/.test(l) && 'Budget verbrennen'].filter(Boolean).join(', ') || null),
  Ergebnis: (l) => (/^audit umsetzen$|^implement (?:the )?audit$/.test(l) ? 'Audit umsetzen' : /^audit (?:als|as)(?: a)? concept$/.test(l) ? 'Audit als Concept' : null),
};
/** The contract field a router header decides (Ergebnis is a follow-up). */
const FIELD_OF = { 'Was?': 'mode', 'Ablauf?': 'flow', 'Umfang?': 'strict', 'Durchgänge?': 'passes' };

const labelsOf = (input) => (Array.isArray(input && input.options) ? input.options : [])
  .map((o) => (typeof o === 'string' ? o : o && o.label)).filter((l) => typeof l === 'string' && l.trim());

/**
 * The router header a card asks, or null. Every option must carry that
 * header's meaning and at least two must differ; Durchgänge may hold one
 * channel extra beside a known "none" and a known pass.
 */
function routerHeader(input) {
  const labels = labelsOf(input).map(norm);
  if (labels.length < 2) return null;
  for (const [header, meaning] of Object.entries(MEANING)) {
    const known = new Set(labels.map(meaning).filter(Boolean));
    if (known.size < 2) continue;
    if (header === 'Durchgänge?' ? known.has('Nichts davon') : labels.every(meaning)) return header;
  }
  return null;
}

// ── transcript ─────────────────────────────────────────────────────────────

function resultText(b) {
  const c = b && b.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n') : '';
}

/** The words of a user prompt entry (typed, wake, or queued while a turn ran), or null. */
function promptText(e) {
  if (e.isMeta === true || e.isCompactSummary === true) return null;
  const c = e.type === 'attachment'
    ? (e.attachment && e.attachment.type === 'queued_command' && e.attachment.isMeta !== true ? e.attachment.prompt : null)
    : e.type === 'user' && e.message ? e.message.content : null;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c) || c.some((b) => b && b.type === 'tool_result')) return null;
  return c.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('\n');
}

/** Entries since `since`, oldest first. Only lines that can hold a card, its result or a prompt are parsed. */
function entriesSince(file, since, C, budget, stats) {
  const out = [];
  for (const line of C.linesBackward(file, { budget, stats })) {
    const isResult = line.includes('"tool_result"');
    if (!(isResult ? /cmsg_|is_error/.test(line) : /request_decision|"user"|queued_command/.test(line))) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || e.isSidechain) continue;
    const t = Date.parse(e.timestamp);
    if (Number.isFinite(t) && t < since) break;
    out.push({ e, t });
  }
  return out.reverse();
}

// ── picks ──────────────────────────────────────────────────────────────────

/** Does `raw` name the card by its message id? */
const namesId = (raw, card) => !!card.id && new RegExp(`(?<![\\w-])${card.id}(?![\\w-])`).test(raw);

/**
 * What one person message says about the cards so far.
 * @param {string} words the person's words
 * @returns {{picks: {card: object, label: string}[], unread: object[]}}
 */
function readTurn(words, cards, { byReference }) {
  const flat = norm(words);
  const named = byReference ? cards.filter((c) => namesId(words, c) || has(flat, norm(c.question))) : [];
  if (named.length) {
    // The same question asked twice, named by its text: the newer card.
    const asked = named.filter((c, i) => !named.slice(i + 1).some((d) => d.question === c.question));
    let rest = words;
    for (const c of asked) if (c.id) rest = rest.split(c.id).join(' ');
    rest = norm(rest);
    for (const c of asked) for (const part of [c.question, ...c.consequences]) rest = without(rest, norm(part));
    const picks = [];
    const unread = [];
    let extra = rest;
    for (const c of asked) {
      let left = rest;
      const hits = [];
      // Longest first: a label inside a longer one is not a second pick.
      for (const label of [...c.labels].sort((a, b) => norm(b).length - norm(a).length)) {
        if (!has(left, norm(label))) continue;
        hits.push(label);
        left = without(left, norm(label));
        extra = without(extra, norm(label));
      }
      if (hits.length === 1) picks.push({ card: c, label: hits[0] });
      else unread.push(c);
    }
    let raw = words;
    for (const c of asked) raw = raw.split(c.question).join(' ');
    const doubt = raw.includes('?') || DOUBT_RE.test(extra) || extra.split(/[ |]+/).filter(Boolean).length > MAX_EXTRA_WORDS;
    return doubt ? { picks: [], unread: asked } : { picks, unread };
  }
  // Nothing but labels: the whole message, else each line / list item.
  const owners = (part) => {
    const byQuestion = new Map(); // a question asked again counts once: its newer card
    for (const c of cards) {
      const label = c.labels.find((l) => norm(l) === norm(part));
      if (label) byQuestion.set(c.header || c.question, { card: c, label });
    }
    return [...byQuestion.values()];
  };
  const parts = owners(words).length ? [words] : words.split(/[\n,;|]+/).filter((p) => norm(p));
  const found = parts.map(owners);
  if (!found.length || found.some((f) => !f.length)) return { picks: [], unread: [] };
  return { picks: found.filter((f) => f.length === 1).map((f) => f[0]), unread: found.filter((f) => f.length > 1).flat().map((f) => f.card) };
}

/** One prompt → its picks and its unreadable card mentions. */
function readPrompt(raw, cards) {
  const tap = THREAD.decisionPick(raw);
  if (tap) {
    const card = cards.find((c) => c.id === tap.cardId);
    if (!card) return { picks: [], unread: [] };
    const label = card.options[tap.index];
    // Index and label must name the same option; the wake may carry no label.
    return label && (!tap.label || norm(tap.label) === norm(label)) ? { picks: [{ card, label }], unread: [] } : { picks: [], unread: [card] };
  }
  const view = THREAD.classifyPrompt(raw);
  if (view.prompt_origin === 'person') return readTurn(view.prompt, cards, { byReference: true });
  if (view.prompt_origin === 'typed') return readTurn(view.prompt, cards, { byReference: false });
  // A wake about a card that is no message of the person: said, not taken.
  if (view.prompt_origin !== 'thread' || !THREAD.isWholeWake(raw) || /<relay\b/.test(raw)) return { picks: [], unread: [] };
  const frame = raw.replace(/<message\b[^>]*>[\s\S]*?<\/message>/g, ' ');
  return { picks: [], unread: cards.filter((c) => namesId(frame, c)) };
}

/**
 * The router's cards and picks since the do-run started.
 *
 * @param {string} transcriptPath
 * @param {{since: string, until?: string|null, C: object, budget?: object, info?: object}} o
 *   `since` the do-run marker's time · `until` picks up to here are settled
 *   already · `C` run-contract-calls (linesBackward) · `info.stoppedOnBudget`
 *   is set when the walk was cut short (the result is then incomplete)
 * @returns {{calls: {questions: object[], answers: object, at: number}[], picked: string[], pending: string[],
 *   unread: string[], upTo: string|null}} `calls` oldest first, one per message with router picks ·
 *   `pending` headers of cards nobody answered readably · `unread` questions with an answer that could
 *   not be read · `upTo` the time of the newest prompt seen
 */
function routerFromCards(transcriptPath, { since, until = null, C, budget, info }) {
  const out = { calls: [], picked: [], pending: [], unread: [], upTo: until };
  if (typeof transcriptPath !== 'string' || !transcriptPath) return out;
  const stats = { stoppedOnBudget: false };
  const from = Date.parse(since) - 5000;
  const settled = until ? Date.parse(until) : -Infinity;
  const asked = new Map(); // tool_use id → card, not yet posted
  const cards = [];
  const answered = new Set();
  const unread = new Map();
  for (const { e, t } of entriesSince(transcriptPath, Number.isFinite(from) ? from : -Infinity, C, budget, stats)) {
    const blocks = e.message && Array.isArray(e.message.content) ? e.message.content : [];
    if (e.type === 'assistant') {
      for (const b of blocks) {
        if (!b || b.type !== 'tool_use' || !CARD_TOOL_RE.test(b.name || '') || !b.input) continue;
        const options = Array.isArray(b.input.options) ? b.input.options : [];
        asked.set(b.id, {
          id: null, question: String(b.input.question || ''), labels: labelsOf(b.input), header: routerHeader(b.input),
          options: options.map((o) => (typeof o === 'string' ? o : (o && o.label) || '')), // by index, gaps kept
          consequences: options.map((o) => o && o.consequence).filter((c) => typeof c === 'string'),
        });
      }
      continue;
    }
    for (const b of blocks) {
      const card = b && b.type === 'tool_result' && asked.get(b.tool_use_id);
      if (!card) continue;
      asked.delete(b.tool_use_id);
      if (b.is_error === true) continue; // refused: nobody saw it
      const m = /"message_id"\s*:\s*"(cmsg_[\w-]+)"/.exec(resultText(b));
      cards.push({ ...card, id: m ? m[1] : null });
    }
    const raw = cards.length ? promptText(e) : null;
    if (!raw) continue;
    const r = readPrompt(raw, cards);
    const fresh = !(Number.isFinite(t) && t <= settled);
    const picks = r.picks.filter((p) => p.card.header);
    for (const p of picks) {
      answered.add(p.card.header);
      unread.delete(p.card.header);
      if (fresh && !out.picked.includes(p.card.header)) out.picked.push(p.card.header);
    }
    if (!fresh) continue;
    for (const c of r.unread) if (c.header) unread.set(c.header, c.question);
    if (Number.isFinite(t)) out.upTo = e.timestamp;
    if (picks.length) out.calls.push({ ...toCall(picks), at: Number.isFinite(t) ? t : 0 });
  }
  if (info) info.stoppedOnBudget = stats.stoppedOnBudget;
  out.pending = [...new Set(cards.map((c) => c.header).filter((h) => h && !answered.has(h)))];
  out.unread = [...unread.values()];
  return out;
}

/** Picks as an AskUserQuestion-shaped call with the router's own headers and labels. */
function toCall(picks) {
  const questions = [];
  const answers = {};
  for (const { card, label } of picks) {
    const known = MEANING[card.header](norm(label));
    questions.push({ header: card.header, question: card.header, options: [{ label: known || label }] });
    answers[card.header] = known || label;
  }
  // `parseRouterAnswers` reads a call only with Ablauf or Durchgänge in it.
  if (!questions.some((q) => q.header === 'Ablauf?' || q.header === 'Durchgänge?')) questions.push({ header: 'Ablauf?', question: 'Ablauf?', options: [] });
  return { questions, answers };
}

/** What the model has to know about cards whose answer the contract does not hold; '' for nothing. */
function cardNote({ pending = [], unread = [] } = {}, rearm) {
  const parts = [];
  if (unread.length) {
    parts.push(`An answer to ${unread.map((q) => `"${q}"`).join(', ')} arrived but could not be read, so the contract does NOT hold it. Read the pick in the person's message yourself and record it: ${rearm}`);
  }
  if (pending.length) {
    parts.push(`Assumed, not chosen by the person: ${pending.join(', ')} (decision card without a readable answer). A pick that arrives later replaces the assumption by itself; an answer in other words needs the arm call.`);
  }
  return parts.join('\n');
}

module.exports = { routerFromCards, routerHeader, cardNote, FIELD_OF };
