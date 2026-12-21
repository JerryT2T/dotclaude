/**
 * @module agent-card-relay
 * @version 0.5.0
 * @description Did the user actually see the agent card?
 *
 *   pre.agent.announce hands Claude the agent card on every spawn with "show
 *   the user this card verbatim". Transcripts of 2026-09-25..27 (v0.203.0 →
 *   0.214): 83 spawn messages got the card, 10 relayed it (12 %). The typical
 *   miss: after a parallel spawn a one-line progress note ("Linsen laufen
 *   noch; …") or, under the Quiet style, no text at all before the next tool
 *   call. Instructions alone do not carry it, so pre.agent.relay refuses the
 *   next tool call once and stop.agent.relay blocks the turn end once while a
 *   card is still unshown.
 *
 *   Everything is read from the transcript: the Agent tool_use lines (their
 *   `message.id` groups a parallel launch), the hook_additional_context
 *   attachment that carries each spawn's card, and the assistant text written
 *   after the launch. A card counts as shown when a later assistant text (or
 *   a show_widget call) carries its header phrase — "3 Agents gestartet",
 *   "1 agent started". Only the current turn is looked at.
 *
 *   One nudge per launch: the ids already nudged sit in a session file, so a
 *   model that still does not relay is never refused twice (no loops).
 *
 *   Three blind spots, found 2026-10-13 on Opus 5.5:
 *   - Progress updates. Claude Code asks the 5.x models that support it for
 *     `thinking.display: "updates"`; text the model writes BETWEEN tool calls
 *     then comes back as a short, rephrased `thinking` summary — the card
 *     never exists as a text block, whatever the model does. Holding back
 *     the next tool call cannot fix that, it only costs a call per launch
 *     (`progressUpdates`). The final text of a turn is still verbatim, so the
 *     turn-end check (stop.agent.relay) keeps its one nudge.
 *   - A blocked or failed spawn (a PreToolUse refusal, an unknown agent type)
 *     still got its card from pre.agent.announce, so every retry left a new
 *     unshown "launch" behind and the next call was refused again. A launch
 *     whose every tool_result is an error never ran and is skipped.
 *   - A card relayed in the user's language ("1 Agent gestartet" for "1 agent
 *     started") missed the header match; its agent rows count as well.
 *
 *   A fourth, found 2026-10-25: progress updates ran although the session had
 *   opted out (CLAUDE_CODE_THINKING_DISPLAY_UPDATES=0), so the env check said
 *   "verbatim" and the card written before the next call was held as missing.
 *   The transcript itself shows the mode — the text becomes a thinking block
 *   whose signature names `narration` (`isNarration`) — and that evidence wins.
 */

'use strict';

const fs = require('fs');
const { sessionFile, writeSessionFile } = require('./session-id');

const TAIL_BYTES = 512 * 1024;
const CARD_PREFIX = 'Agent card';
const NAG_PREFIX = 'dotclaude-devops-agent-card-nag';

/** Is this transcript entry the user's prompt (not a tool result, not meta)? */
function isPromptEntry(entry) {
  if (!entry || entry.type !== 'user' || entry.isMeta === true) return false;
  const content = entry.message && entry.message.content;
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  return content.some(b => b && b.type !== 'tool_result');
}

/** The card markdown inside an announce context (between the --- fences). */
function cardFromContext(text) {
  const s = String(text || '');
  if (!s.startsWith(CARD_PREFIX)) return null;
  const at = s.indexOf('\n---');
  return at === -1 ? null : s.slice(at + 1).trim();
}

/** `### 🤖 **3 Agents gestartet** · Hintergrund` → `3 Agents gestartet`. */
function cardHeader(card) {
  const m = String(card || '').match(/^###[^\n]*?\*\*([^*\n]+)\*\*/m);
  return m ? m[1].trim() : null;
}

/**
 * The locale-free part of each agent row: `**qa** | Run tests` for
 * `| 🧪 | **qa** | Run tests | sonnet | ●● medium |`. Name and task come from
 * the spawn itself, so a translated card still carries them.
 */
function cardRows(card) {
  const rows = [];
  for (const line of String(card || '').split('\n')) {
    const m = line.match(/\|\s*(\*\*[^*|]+\*\*)\s*\|\s*([^|]*?)\s*\|/);
    if (m && m[2]) rows.push(`${m[1]} | ${m[2]}`);
  }
  return rows;
}

/** Lower-case, markdown-free, single-spaced — for tolerant matching. */
function norm(t) {
  return String(t || '').toLowerCase().replace(/[*_`|#>]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Does `shown` carry the card? Header phrase (case/markdown-insensitive), or
 * every agent row, or — a rephrased card — every agent name plus an "agent"
 * and a "started" word. Strict matching produced false holds when the model
 * re-cased or re-formatted the card (2026-10-24).
 */
function cardShownIn(shown, header, rows) {
  if (!shown) return false;
  const s = norm(shown);
  if (header && s.includes(norm(header))) return true;
  if (rows.length > 0 && rows.every(r => s.includes(norm(r)))) return true;
  const names = rows.map(r => (r.match(/\*\*([^*|]+)\*\*/) || [])[1]).filter(Boolean).map(norm);
  return names.length > 0
    && names.every(n => s.includes(n))
    && /\bagent(s|en)?\b/.test(s)
    && /gestartet|started|launched/.test(s);
}

/**
 * Claude Projects thread tools: the person sees only what these post, so a
 * card posted through one of them IS shown (the relay held back the
 * very post_message that carried the card, and plain text never reached the
 * person).
 */
const THREAD_POST_TOOL = /(^|__)hearthbot__(post_message|post_widget|edit_message)$/;

/** Text a tool call shows the user: show_widget code or a thread post. */
function toolShownText(name, input) {
  if (!input) return '';
  const n = String(name || '');
  if (/show_widget$/.test(n)) return String(input.widget_code || '');
  if (THREAD_POST_TOOL.test(n)) {
    return [input.text, input.input && input.input.widget_code].filter(t => typeof t === 'string').join('\n');
  }
  return '';
}

/** Text an assistant entry shows the user: text blocks, show_widget code, thread posts. */
function shownText(entry) {
  const content = entry && entry.message && entry.message.content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    if (b.type === 'tool_use') {
      const t = toolShownText(b.name, b.input);
      if (t) parts.push(t);
    }
  }
  return parts.join('\n');
}

/** Parsed entries of the current turn (after the last prompt), in order. */
function currentTurn(transcriptText) {
  const entries = [];
  for (const line of String(transcriptText || '').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    if (isPromptEntry(e)) entries.length = 0;
    else entries.push(e);
  }
  return entries;
}

/**
 * The spawn launches of the current turn whose card was never shown.
 * @returns {Array<{msgId:string, ids:string[], lastId:string, card:string, header:string}>}
 */
function unrelayedLaunches(transcriptText) {
  if (!String(transcriptText || '').includes(CARD_PREFIX)) return [];
  const turn = currentTurn(transcriptText);

  const launches = new Map(); // msgId → { msgId, ids, lastIdx, lastId }
  const cardFor = new Map();  // toolUseID → card
  const failed = new Set();   // tool_use ids whose result is an error
  turn.forEach((e, i) => {
    if (e.type === 'user' && Array.isArray(e.message && e.message.content)) {
      for (const b of e.message.content) {
        if (b && b.type === 'tool_result' && b.is_error === true && b.tool_use_id) failed.add(b.tool_use_id);
      }
    }
    if (e.type === 'assistant' && Array.isArray(e.message && e.message.content)) {
      for (const b of e.message.content) {
        if (!b || b.type !== 'tool_use' || b.name !== 'Agent') continue;
        const msgId = (e.message && e.message.id) || b.id;
        if (!launches.has(msgId)) launches.set(msgId, { msgId, ids: [], lastIdx: i, lastId: b.id });
        const l = launches.get(msgId);
        l.ids.push(b.id);
        l.lastIdx = i;
        l.lastId = b.id;
      }
    }
    const a = e.attachment;
    if (a && a.type === 'hook_additional_context' && a.toolUseID) {
      const content = Array.isArray(a.content) ? a.content.join('\n') : a.content;
      const card = cardFromContext(content);
      if (card) cardFor.set(a.toolUseID, card);
    }
  });

  const out = [];
  for (const l of launches.values()) {
    // A spawn that was refused or failed never ran: its card announces nothing.
    if (l.ids.every(id => failed.has(id))) continue;
    // The last card of a launch lists every agent of it.
    let card = null;
    for (const id of l.ids) if (cardFor.has(id)) card = cardFor.get(id);
    const header = cardHeader(card);
    if (!card || !header) continue;
    const rows = cardRows(card);
    let shown = false;
    for (let j = l.lastIdx + 1; j < turn.length && !shown; j++) {
      if (turn[j].type === 'assistant' && cardShownIn(shownText(turn[j]), header, rows)) shown = true;
    }
    if (!shown) out.push({ msgId: l.msgId, ids: l.ids, lastId: l.lastId, card, header });
  }
  return out;
}

/**
 * Models that return text between tool calls as progress-update `thinking`
 * blocks when Claude Code asks for `display: "updates"` (Claude API docs:
 * Opus 5.5 / 5.6, Sonnet 5.5 / 5.6, Fable 5.x, Mythos 5.x).
 */
const PROGRESS_UPDATE_MODELS = /claude-(?:opus-5-[56]|sonnet-5-[56]|fable-5|mythos-5)/;

/**
 * Is Claude Code's progress-update display switched off? Hooks inherit the
 * session's env, settings.json `env` included (ss.thinking.display sets it);
 * the falsy spellings match Claude Code's own parser.
 */
function updatesOptedOut(env = process.env) {
  const v = String(env.CLAUDE_CODE_THINKING_DISPLAY_UPDATES ?? '').toLowerCase().trim();
  return ['0', 'false', 'no', 'off'].includes(v);
}

/**
 * A thinking block that stands in for text the model wrote between tool
 * calls: empty or a short rephrased summary, and its signature (base64 of a
 * protobuf) names the kind `narration` near the start — real reasoning says
 * `thinking` there.
 */
function isNarration(block) {
  if (!block || block.type !== 'thinking' || typeof block.signature !== 'string') return false;
  try {
    return Buffer.from(block.signature.slice(0, 64), 'base64').toString('latin1').includes('narration');
  } catch { return false; }
}

/**
 * Does the transcript prove that mid-turn text comes back as narration? Any
 * assistant entry of the tail with a narration block — the session-wide
 * mode, so an earlier turn counts too.
 */
function narrationSeen(transcriptText) {
  for (const line of String(transcriptText || '').split('\n')) {
    if (!line.includes('"thinking"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain || e.type !== 'assistant') continue;
    const c = e.message && e.message.content;
    if (Array.isArray(c) && c.some(isNarration)) return true;
  }
  return false;
}

/**
 * Does the session's model turn mid-turn text into progress summaries? A
 * narration block in the transcript is proof and outranks the opt-out env:
 * on 2026-10-25 the Desktop app narrated with
 * CLAUDE_CODE_THINKING_DISPLAY_UPDATES=0 set, and every hold was false.
 * Without one, read the newest assistant entry's model of the current turn.
 * When it does, a card the model writes before its next tool call never
 * reaches the user verbatim.
 */
const NARRATION_FLAG = 'dotclaude-devops-narration-seen';

/**
 * narrationSeen, remembered per session. Narration blocks are rare (one per
 * mid-turn text) and the hooks read only a 512 KB tail: in a long turn with
 * large tool results the last one scrolled out, the verdict flipped back to
 * the opt-out env, and pre.agent.relay held a call the announce text had told
 * to relay at the turn end (2026-12-06, four holds in one session). The mode
 * is session-wide, so once seen it stays seen. No session id → tail only.
 */
function narrationSticky(transcriptText, sessionId) {
  let file = null;
  if (sessionId) {
    try {
      file = require('./session-id').sessionFile(NARRATION_FLAG, String(sessionId).replace(/[^A-Za-z0-9_-]/g, ''));
      if (fs.existsSync(file)) return true;
    } catch { file = null; }
  }
  if (!narrationSeen(transcriptText)) return false;
  if (file) { try { require('./session-id').writeSessionFile(file, '1'); } catch { /* tail still decides */ } }
  return true;
}

function progressUpdates(transcriptText, env = process.env, sessionId = null) {
  if (narrationSticky(transcriptText, sessionId)) return true;
  if (updatesOptedOut(env)) return false;
  const turn = currentTurn(transcriptText);
  for (let i = turn.length - 1; i >= 0; i--) {
    const e = turn[i];
    if (e.type === 'assistant' && e.message && typeof e.message.model === 'string') {
      return PROGRESS_UPDATE_MODELS.test(e.message.model);
    }
  }
  return false;
}

/** The message id of a tool_use in the current turn, or null. */
function messageIdOf(transcriptText, toolUseId) {
  if (!toolUseId) return null;
  for (const e of currentTurn(transcriptText)) {
    if (e.type !== 'assistant' || !Array.isArray(e.message && e.message.content)) continue;
    if (e.message.content.some(b => b && b.type === 'tool_use' && b.id === toolUseId)) {
      return (e.message && e.message.id) || null;
    }
  }
  return null;
}

function readTail(transcriptPath, tailBytes = TAIL_BYTES) {
  if (!transcriptPath) return '';
  let fd;
  try {
    const size = fs.statSync(transcriptPath).size;
    const start = Math.max(0, size - tailBytes);
    fd = fs.openSync(transcriptPath, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, size - start, start);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed — nothing to release */ }
  }
}

function nagFile(sessionId) {
  return sessionFile(NAG_PREFIX, sessionId);
}

function nagged(sessionId) {
  try { return new Set(fs.readFileSync(nagFile(sessionId), 'utf8').split('\n').filter(Boolean)); } catch { return new Set(); }
}

function markNagged(sessionId, ids) {
  try {
    const all = [...nagged(sessionId), ...[].concat(ids)].slice(-200);
    writeSessionFile(nagFile(sessionId), all.join('\n') + '\n');
  } catch { /* fail open: a lost mark costs one more nudge at most */ }
}

/**
 * The launch to nudge about now, or null: the newest unshown card of the
 * turn that was never nudged. Launches in `skipMsgId` (the message of the
 * tool call being gated — a parallel sibling of the spawn) are left alone.
 * `covers` lists every open launch: the newest card is the one worth showing,
 * and one nudge settles them all.
 */
function launchToNudge(transcriptText, sessionId, { skipMsgId = null } = {}) {
  const done = nagged(sessionId);
  const open = unrelayedLaunches(transcriptText).filter(l => l.msgId !== skipMsgId && !done.has(l.lastId));
  if (!open.length) return null;
  return { ...open[open.length - 1], covers: open.map(l => l.lastId) };
}

function nudgeText(launch, { atStop = false } = {}) {
  const when = atStop
    ? 'The turn was about to end without it.'
    : 'This tool call was held back once so the card comes first — write the card, then repeat the call.';
  return (
    `[agent-card-relay] The agent card of your last launch never reached the user. ${when} ` +
    'Show it now verbatim as your next text (the Quiet output style relays it too; no prose summary in its place):\n' +
    launch.card
  );
}

module.exports = {
  CARD_PREFIX,
  PROGRESS_UPDATE_MODELS,
  THREAD_POST_TOOL,
  toolShownText,
  cardFromContext,
  cardHeader,
  cardRows,
  cardShownIn,
  isNarration,
  narrationSeen,
  narrationSticky,
  NARRATION_FLAG,
  progressUpdates,
  updatesOptedOut,
  currentTurn,
  unrelayedLaunches,
  messageIdOf,
  readTail,
  nagged,
  markNagged,
  launchToNudge,
  nudgeText,
};
