#!/usr/bin/env node
/**
 * @hook pre.thread.guide
 * @version 0.1.0
 * @event PreToolUse
 * @plugin devops
 * @matcher mcp__hearthbot__post_message|mcp__hearthbot__post_widget|mcp__hearthbot__edit_message
 * @description #1288: holds back a Claude Projects thread reply that hands the
 *   person a web click-through as prose (a 👉 line "In Supabase unter Org →
 *   Billing … prüfen", a numbered dashboard list) and asks for the auto-guide
 *   start, or the one-line blocker when Claude in Chrome is not connected,
 *   in its place. A thread reply is the only thing the person reads, and a
 *   Stop block did not reliably continue a thread turn
 *   (deep-knowledge/project-threads.md § What differs in a thread), so the
 *   check runs before the post, where a denial always continues the turn.
 *   Same detector as stop.guide.handoff (lib/guide-handoff.js), same
 *   once-per-service-per-session state, so a re-post after the denial passes
 *   and the Stop hook stays quiet for that service. Never acts for a
 *   subagent, a machine-driven turn, while a guide runs or after this turn
 *   already started auto-guide. Fail-open.
 */

require('../lib/plugin-guard');

const {
  detectWebHandoff, stripCompletionCard, webGuideInvokedThisTurn,
  readHandledServices, writeHandledServices, threadGuideReason,
} = require('../lib/guide-handoff');
const { threadReplyText, lastUserPromptText } = require('../lib/skill-invocations');

/** Turn opened by a cron / loop / notification — nobody to guide. */
function machineDriven(transcript) {
  const prompt = lastUserPromptText(transcript);
  if (!prompt) return false;
  const { isSilent, isMachineTurn, isScheduledTask } = require('../user-prompt-submit/prompt.flow.silent-turn');
  const { isMachinePrompt } = require('../lib/batch-state');
  return isSilent(prompt) || isMachinePrompt(prompt) || isMachineTurn(prompt) || isScheduledTask(prompt);
}

/**
 * @param {object} hook PreToolUse payload
 * @param {{transcript?: string, guideActive?: boolean}} [seams] test seams
 */
function main(hook, seams = {}) {
  if (!hook || hook.agent_id) return null;
  const text = stripCompletionCard(threadReplyText({ type: 'tool_use', name: hook.tool_name, input: hook.tool_input }));
  if (!text.trim()) return null;
  const detection = detectWebHandoff(text);
  if (!detection) return null;

  const guideActive = seams.guideActive !== undefined
    ? seams.guideActive
    : require('../../scripts/guide-active-state').isGuideActive(hook.cwd);
  if (guideActive) return null;

  let transcript = seams.transcript;
  if (transcript === undefined) {
    const { safeReadTranscript, TRANSCRIPT_TAIL_BYTES } = require('../lib/card-guard');
    transcript = safeReadTranscript(hook.transcript_path, TRANSCRIPT_TAIL_BYTES) || '';
  }
  if (transcript && (machineDriven(transcript) || webGuideInvokedThisTurn(transcript))) return null;

  const handled = readHandledServices(hook.session_id);
  if (handled.includes(detection.service)) return null;
  writeHandledServices(hook.session_id, [...handled, detection.service]);
  return { block: threadGuideReason(detection.service) };
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook(main, { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main };
