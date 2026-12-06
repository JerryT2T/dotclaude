#!/usr/bin/env node
/**
 * @hook pre.thread.card
 * @version 0.1.0
 * @event PreToolUse
 * @plugin devops
 * @matcher mcp__hearthbot__post_message|mcp__hearthbot__post_widget
 * @description #1294: a Claude Projects thread that relays a finished result
 *   from another session (a Remote Control session on the person's PC sends
 *   its result, completion card included, as a cross-session message) retold
 *   it in prose: the other session's card never reaches the person, only this
 *   thread's posts do, and the card contract of the thread's first tool call
 *   may be long compacted away. When the turn's prompt carries another
 *   session's completion card (the `✨✨✨` heading) and the reply about to be
 *   posted is no card, the post is held back once per prompt with the
 *   instruction: render the card, or post the relayed card verbatim. A
 *   re-post passes (a short acknowledgement that is not the result).
 *   Thread feature `on` only; never for a subagent or an edit_message.
 *   Before the post, because a Stop block did not reliably continue a thread
 *   turn (deep-knowledge/project-threads.md § What differs in a thread).
 *   Fail-open.
 */

require('../lib/plugin-guard');

const crypto = require('crypto');

const CARD_MARKER = '✨✨✨';
const STATE_KEY = 'threadRelayCardHeld';
/** A card heading line: `✨✨✨ <title> ✨✨✨`. */
const CARD_HEADING = /✨✨✨[^\n]{1,200}✨✨✨/u;

/**
 * True when `prompt` relays another session's completion card: the card
 * heading is in it and the prompt is not the person's own typed words (it
 * opens with a tag — a relay, a cross-session message, a wake envelope).
 */
function relaysCard(prompt) {
  if (typeof prompt !== 'string' || !CARD_HEADING.test(prompt)) return false;
  return /^\s*(?:@"[^"\n]*"\s*)*</.test(prompt);
}

function reason() {
  return [
    '[thread card] This turn relays a finished result from another session — its completion card (✨✨✨ heading) is in the prompt.',
    'The person never sees that session\'s card: only what this thread posts. Your result reply IS the completion card, not a retelling:',
    'call render_completion_card for the relayed result and post its widget with mcp__hearthbot__post_widget (title completion_card_body; post_message with the markdown only as its fallback),',
    'or post the relayed card markdown verbatim with mcp__hearthbot__post_message.',
    'This reply is not the result (a short acknowledgement while work continues) → send it again unchanged; it passes.',
  ].join(' ');
}

/**
 * @param {object} hook PreToolUse payload
 * @param {{transcript?: string, threadMode?: string}} [seams] test seams
 */
function main(hook, seams = {}) {
  if (!hook || hook.agent_id) return null;
  if (hook.tool_name !== 'mcp__hearthbot__post_message' && hook.tool_name !== 'mcp__hearthbot__post_widget') return null;
  const text = String((hook.tool_input && hook.tool_input.text) || '');
  if (text.includes(CARD_MARKER)) return null;

  const mode = seams.threadMode !== undefined ? seams.threadMode : require('../lib/project-thread').threadMode(hook);
  if (mode !== 'on') return null;

  let transcript = seams.transcript;
  if (transcript === undefined) {
    const { safeReadTranscript, TRANSCRIPT_TAIL_BYTES } = require('../lib/card-guard');
    transcript = safeReadTranscript(hook.transcript_path, TRANSCRIPT_TAIL_BYTES) || '';
  }
  const { lastUserPromptText } = require('../lib/skill-invocations');
  const prompt = lastUserPromptText(transcript);
  if (!relaysCard(prompt)) return null;

  const turnState = require('../lib/turn-state');
  const id = crypto.createHash('sha1').update(prompt).digest('hex').slice(0, 16);
  if (turnState.get(hook.session_id, STATE_KEY) === id) return null;
  try { turnState.set(hook.session_id, STATE_KEY, id); } catch { return null; } // no state → never hold twice: let it pass
  return { block: reason() };
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook(main, { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main, relaysCard };
