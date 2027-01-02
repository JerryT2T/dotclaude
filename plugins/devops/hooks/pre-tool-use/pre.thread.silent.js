#!/usr/bin/env node
/**
 * @hook pre.thread.silent
 * @version 0.1.0
 * @event PreToolUse
 * @plugin devops
 * @matcher mcp__hearthbot__no_reply_needed
 * @description Holds a thread's silent end back once when the person would take the thread for idle (#1502): it was told
 *   to carry on, posted nothing in this turn, and either work of its own still runs in the background or its last
 *   question to the person is unanswered. The thread list shows turns, not background work, and a checklist entry
 *   notifies no one. Passes: a turn that posted, a turn a machine started (a finished task, a wake-up), the second try.
 *   Before the call, because a Stop block did not reliably continue a thread turn. Thread feature `on` only. Fail-open.
 */

require('../lib/plugin-guard');

const crypto = require('crypto');

const POSTS = /^mcp__hearthbot__(?:post_message|post_widget|request_decision|edit_message)$/;
const STATE_KEY = 'threadSilentHeld';

/** Does the last paragraph ask something? */
const asks = (text) => /\?["'“”»)\]*_\s]*$/.test(String(text || '').trim().split(/\n\s*\n/).pop() || '');

/** What the turn posted, and whether the question before it is still open. */
function readTurn(transcript) {
  const T = require('../lib/project-thread');
  const { isPromptEntry } = require('../lib/skill-invocations');
  const lines = transcript.split('\n');
  let inTurn = true;
  const out = { posted: false, question: false };
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; } // a partial first line of a tail
    if (!e || e.isSidechain === true) continue;
    if (e.type === 'user' && isPromptEntry(e)) {
      const origin = T.turnOrigin(lines[i]);
      if (origin !== 'machine' && !T.isColleagueOrigin(origin)) return out; // the person wrote after any older question
      inTurn = false;
      continue;
    }
    if (e.type !== 'assistant' || !Array.isArray(e.message && e.message.content)) continue;
    for (const b of [...e.message.content].reverse()) {
      if (!b || b.type !== 'tool_use') continue;
      if (inTurn) { if (POSTS.test(b.name)) return { posted: true, question: false }; continue; }
      if (b.name === 'mcp__hearthbot__close_decision') return out;
      if (b.name === 'mcp__hearthbot__request_decision') return { ...out, question: true };
      if (b.name === 'mcp__hearthbot__post_message') return { ...out, question: asks(b.input && b.input.text) };
    }
  }
  return out;
}

function main(hook, seams = {}) {
  if (!hook || hook.agent_id || hook.tool_name !== 'mcp__hearthbot__no_reply_needed') return null;
  const T = require('../lib/project-thread');
  const mode = seams.threadMode !== undefined ? seams.threadMode : T.threadMode(hook);
  if (mode !== 'on') return null;
  const { safeReadTranscript, TRANSCRIPT_TAIL_BYTES } = require('../lib/card-guard');
  const transcript = seams.transcript !== undefined ? seams.transcript : safeReadTranscript(hook.transcript_path, TRANSCRIPT_TAIL_BYTES) || '';
  const prompt = T.turnPrompt(transcript);
  if (!transcript || prompt.prompt_origin === 'machine') return null;
  const turn = readTurn(transcript);
  if (turn.posted) return null;

  const P = require('../lib/pending-tasks');
  const open = seams.transcript !== undefined ? P.scanOpenTasks(transcript) : P.scanOpenTasksInFile(hook.transcript_path);
  if (!open.length && !turn.question) return null;

  const turnState = require('../lib/turn-state');
  const id = crypto.createHash('sha1').update(String(prompt.prompt_raw || prompt.prompt)).digest('hex').slice(0, 16);
  if (turnState.get(hook.session_id, STATE_KEY) === id) return null;
  try { turnState.set(hook.session_id, STATE_KEY, id); } catch { return null; } // no state → it would be held again
  const why = open.length
    ? `work of yours still runs (${P.openTaskNames(open).slice(0, 3).join(', ')})`
    : 'your last question to the person is still unanswered';
  return {
    block: `[thread-silent] This turn posted nothing and ${why}. In the thread list that looks idle. Post ONE line first (mcp__hearthbot__post_message, in the person's language): `
      + 'what runs or what you wait for, roughly how long, what happens next by itself, and what the person must do, if anything. Then end the turn; the same call passes now. Silent again until that changes.',
  };
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PreToolUse' }); } catch { /* fail open */ }
}

module.exports = { main };
