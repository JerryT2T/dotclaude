#!/usr/bin/env node
/**
 * @hook stop.guide.handoff
 * @version 0.6.0
 * @event Stop
 * @plugin devops
 * @description Offer the auto-guide skill when Claude's own answer hands the user a manual click-through on an external website.
 *   auto-guide was invoked 0 times in 1 128 sessions although Claude
 *   repeatedly wrote out such click-throughs (Upstash setup, Discord bot
 *   authorization, Supabase MCP login, …). The signal is in Claude's OWN
 *   last answer, so a UserPromptSubmit hook cannot see it.
 *
 *   Detection (hooks/lib/guide-handoff.js, unit-tested): the assistant text
 *   of the WHOLE current turn — every assistant entry back to the turn's
 *   opening prompt, each with its completion-card region stripped; Claude
 *   Code writes each content block as its own entry, so the last entry may
 *   hold only the card — names an external service/URL (loopback and
 *   github.com report links excluded) AND carries a numbered list with a UI
 *   verb, ≥2 `→` arrows plus a named service, or one prose sentence naming
 *   the service plus a credential noun plus a creation verb
 *   (guide-handoff.hasHandoffSentence).
 *
 *   Two outcomes, once per session PER DISTINCT SERVICE:
 *     - the last message contains the completion card (✨✨✨ marker) →
 *       never block (a block would force a second card and break
 *       stop.flow.guard's "card last" contract). A pending hand-off is
 *       recorded instead; prompt.skill.enforce injects ONE non-mandatory
 *       hint on the next real user prompt and clears it.
 *     - no card in the last message → block with the guide offer
 *       (stop.flow.guard blocks the same stop for the missing card, so the
 *       continuation carries both).
 *   #1288: in a Claude Projects thread the person reads only what the
 *   hearthbot tools post, so the scanned turn text also holds the `text` of
 *   every post_message / post_widget / edit_message call of the turn
 *   (skill-invocations.turnAssistantTexts `threadReplies`), and a 👉 action
 *   line naming a known service with one `→` or a check verb counts
 *   (guide-handoff.hasActionLineHandoff). In a thread the stop is always
 *   blocked (a thread may post after its card; a hint on the next prompt
 *   would be the extra round-trip the issue reports), and the reason asks
 *   for the auto-guide start or, when Claude in Chrome is unreachable, the
 *   one-line blocker in the same reply.
 *   Never acts when: stop_hook_active (loop guard), the turn is silent /
 *   machine-driven (session flag OR the turn's opening prompt in the
 *   transcript — the flag alone races stop.flow.guard deleting it), the
 *   turn already invoked auto-guide (or web-guide), a guide is already
 *   running (guide-active-state.isGuideActive(hook.cwd) — a turn that
 *   resumes an in-flight guide never re-invokes the skill, so the marker is
 *   the only signal a guide is still live), or input is malformed.
 */

require('../lib/plugin-guard');

const { readSessionFile } = require('../lib/session-id');
const { parseHookInput } = require('../lib/hook-input');
const { safeReadTranscript, deliveredCardText, TRANSCRIPT_TAIL_BYTES } = require('../lib/card-guard');
const {
  detectWebHandoff, webGuideInvokedThisTurn, containsCompletionCard, writePendingHandoff, stripCompletionCard,
  readHandledServices, writeHandledServices, threadGuideReason,
} = require('../lib/guide-handoff');
const { lastUserPromptText, turnAssistantTexts } = require('../lib/skill-invocations');
const { isMachinePrompt } = require('../lib/batch-state');
const { isSilent, isMachineTurn, isScheduledTask } = require('../user-prompt-submit/prompt.flow.silent-turn');
const { isGuideActive } = require('../../scripts/guide-active-state');

/** Turn opened by a cron / loop / scheduled task / notification — nobody to guide. */
function isMachineDrivenTurn(transcript) {
  const prompt = lastUserPromptText(transcript);
  if (!prompt) return false;
  return isSilent(prompt) || isMachinePrompt(prompt) || isMachineTurn(prompt) || isScheduledTask(prompt);
}

function buildReason(service, thread = false) {
  if (thread) return threadGuideReason(service);
  return [
    '[stop.guide.handoff] Manual web hand-off detected — this reads like a text',
    `click-through for ${service} instead of a live-guided step.`,
    '',
    'Offer the devops `auto-guide` skill: Claude does the steps itself in the',
    "user's browser tab and calls them only for a login, a code, a payment or a",
    'secret, instead of a text list they have to execute by hand.',
    '',
    'If a live-guided walkthrough does not apply (the user asked for a written list,',
    'or no browser session is available), say so briefly and continue — this fires',
    'once per service per session. End with the completion card as usual.',
  ].join('\n');
}

function main(inputData) {
  const hook = parseHookInput(inputData);
  if (!hook) return;

  if (hook.stop_hook_active === true) return;

  const sessionId = hook.session_id;

  if (readSessionFile('dotclaude-devops-silent-turn', sessionId, { exact: true }) !== null) return;

  // A guide already running (or just resumed) never re-invokes the skill in
  // the resuming turn — webGuideInvokedThisTurn below would miss it. The
  // marker is the only signal left that a guide is still live.
  if (isGuideActive(hook.cwd)) return;

  const transcript = safeReadTranscript(hook.transcript_path, TRANSCRIPT_TAIL_BYTES);
  if (!transcript) return;
  if (isMachineDrivenTurn(transcript)) return;

  const assistantTexts = turnAssistantTexts(transcript);
  const withReplies = turnAssistantTexts(transcript, { threadReplies: true });
  const thread = withReplies.length > assistantTexts.length;
  const turnText = withReplies.map(stripCompletionCard).join('\n');
  if (!turnText.trim()) return;

  const detection = detectWebHandoff(turnText);
  if (!detection) return;
  const lastText = deliveredCardText(transcript);

  if (webGuideInvokedThisTurn(transcript)) return;

  const handled = readHandledServices(sessionId);
  if (handled.includes(detection.service)) return;
  writeHandledServices(sessionId, [...handled, detection.service]);

  if (!thread && containsCompletionCard(lastText)) {
    writePendingHandoff(sessionId, detection.service);
    return;
  }

  process.stdout.write(JSON.stringify({
    decision: 'block',
    reason: buildReason(detection.service, thread),
  }));
}

let inputData = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { inputData += d; });
process.stdin.on('end', () => {
  try { main(inputData); } catch { /* never surface an internal error */ }
  // No process.exit(): stdout to a pipe may still be flushing.
  process.exitCode = 0;
});
