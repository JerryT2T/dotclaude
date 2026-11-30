#!/usr/bin/env node
/**
 * @hook pre.title.topic
 * @version 0.3.0
 * @event PreToolUse
 * @plugin devops
 * @matcher mcp__ccd_session_mgmt__set_session_title|mcp__hearthbot__rename_thread
 * @description Enforces the 30-character session-title topic (user decision
 *   d-len, 2026-11-17: 20; 30 since the head lost its keyword, 2026-11-22):
 *   a set_session_title whose topic — the text after the
 *   `<status> ➜ <icon> ` head — is longer than TOPIC_MAX is refused
 *   once per topic with the reason and the length, so the model shortens it
 *   itself (abbreviations welcome, d-abbr). Never refused: a call that keeps
 *   the title's current topic (a status-prefix swap — most title calls of the
 *   other hooks), a title without a `➜` head, a batch title (its skill owns
 *   it), an unknown current title (no Desktop app / no transcript), and a
 *   repeat of a topic already refused (no loop). Silent inside a subagent.
 *   Fail-open.
 *
 *   Also (#1269, both tools — set_session_title and the Projects thread's
 *   hearthbot rename_thread): a status or activity icon inside the topic
 *   (`⏳ ➜ 🤖 👉 Topic`) is refused EVERY time, no once-per-topic memory — the
 *   status belongs in the head only, the hooks own it.
 */

require('../lib/plugin-guard');

const { TOPIC_MAX, topicOf } = require('../lib/title-budget');

const MARKER = '[title-topic]';
const SET_TOOL = 'mcp__ccd_session_mgmt__set_session_title';
const RENAME_TOOL = 'mcp__hearthbot__rename_thread';

/** Every icon the head owns: the status icons and the activity icons of the scheme. */
function headIcons() {
  const { STATUS, STATES } = require('../lib/title-scheme');
  const icons = new Set([...Object.values(STATUS), '⏸️', '🤖🤖🤖']);
  for (const v of Object.values(STATES)) icons.add(v[2]);
  return [...icons].filter(Boolean);
}

/** The refusal for a head icon inside the topic, or null. */
function iconRefusal(title) {
  const topic = topicOf(title);
  if (!topic) return null;
  const hit = headIcons().find((i) => topic.includes(i));
  if (!hit) return null;
  return { block: `${MARKER} The title topic «${topic}» contains the icon ${hit} — a status or activity icon belongs only in the head ` +
    '(`<status> ➜ <icon> `), which the hooks set. Send the call again with the same head and a topic of plain words. Do not mention this to the user.' };
}

function length(s) { return Array.from(s).length; }

function refusalText(topic) {
  return `${MARKER} The session title topic «${topic}» is ${length(topic)} characters — the limit is ${TOPIC_MAX}. ` +
    `Send ${SET_TOOL} again with the same prefix and a topic of at most ${TOPIC_MAX} characters ` +
    '(a noun phrase naming the subject; abbreviations allowed, if needed). Do not mention this to the user.';
}

/** The text of a message line's content blocks (tool_result strings or text blocks). */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((b) => (b && (typeof b.content === 'string' ? b.content : textOf(b.content || b.text))) || '').join('\n');
}

/** True when an earlier tool result in the transcript tail refused this very topic. */
function alreadyRefused(text, topic) {
  const needle = `«${topic}»`;
  for (const line of String(text || '').split('\n')) {
    if (!line.includes(MARKER)) continue;
    try {
      const t = textOf(JSON.parse(line).message.content);
      if (t.includes(MARKER) && t.includes(needle)) return true;
    } catch { /* not a message line */ }
  }
  return false;
}

/** The refusal for a too-long NEW topic, or null. */
function refusal(hook) {
  const title = hook.tool_input && hook.tool_input.title;
  const topic = topicOf(title);
  if (!topic || length(topic) <= TOPIC_MAX) return null;
  const { classify } = require('../lib/title-scheme');
  if (classify(title) === 'batch') return null;
  const { readCurrentTitle } = require('../lib/session-title');
  const current = readCurrentTitle(hook.transcript_path);
  if (current === null || current === undefined) return null;
  if (topicOf(current) === topic) return null;
  const text = require('../lib/agent-card-relay').readTail(hook.transcript_path);
  if (alreadyRefused(text, topic)) return null;
  return { block: refusalText(topic) };
}

function main(hook) {
  if (hook.tool_name && hook.tool_name !== SET_TOOL && hook.tool_name !== RENAME_TOOL) return null;
  if (hook.agent_id) return null;
  const icon = iconRefusal(hook.tool_input && hook.tool_input.title);
  if (icon) return icon;
  return hook.tool_name === RENAME_TOOL ? null : refusal(hook);
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook(main, { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main, refusalText, MARKER };
