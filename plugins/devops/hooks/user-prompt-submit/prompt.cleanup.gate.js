#!/usr/bin/env node
/**
 * @hook prompt.cleanup.gate
 * @version 0.4.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Claude Projects thread form of the /auto-cleanup Dry-Run
 *   confirm (lib/cleanup-gate.js): when the gate is armed and a Dry-Run
 *   list was posted to the thread, the person's own next thread message (a
 *   wake whose trigger message is from="human" trust="principal") answers it —
 *   "Ja"/"Yes" first approves exactly that post, anything else drops it.
 *   A Dry-Run question on a decision card is answered by a tap on exactly
 *   that card.
 *   Outside an armed session, or without a pending question, it does nothing.
 *
 *   Reads `prompt_raw`: the dispatcher unwraps a wake into its words
 *   (lib/project-thread.js, PROMPT INTAKE CONTRACT) and keeps the envelope
 *   there, and only the envelope says who spoke. Reading `prompt` saw no wake
 *   and never recorded a yes (2026-11-24, v0.407.0).
 */

function main(hook) {
  if (!hook.session_id) return null;
  const gate = require('../lib/cleanup-gate');
  const state = gate.readState(hook.session_id);
  if (!state || !(state.threadPending || state.cardPending)) return null;
  gate.confirmThreadPrompt(state, typeof hook.prompt_raw === 'string' ? hook.prompt_raw : hook.prompt);
  gate.writeState(hook.session_id, state);
  return null;
}

/** True when this prompt is none of this hook's business: no reply, nothing written (dispatch/idle.js). */
function idle(hook) {
  if (!hook.session_id) return true;
  const state = require('../lib/cleanup-gate').readState(hook.session_id);
  return !state || !(state.threadPending || state.cardPending);
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    require('../lib/hook-input').runHook(main, { event: 'UserPromptSubmit' });
  } catch {
    // fail open
  }
}

module.exports = { idle, main };
