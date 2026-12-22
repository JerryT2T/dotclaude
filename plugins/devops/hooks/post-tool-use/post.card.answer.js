#!/usr/bin/env node
/**
 * @hook post.card.answer
 * @version 0.1.0
 * @event PostToolUse
 * @plugin devops
 * @matcher AskUserQuestion
 * @description The answer to the completion card's own question
 *   (lib/card-question.js) is the user's next prompt: a picked action stands
 *   for the button's prompt, free text for itself. No UserPromptSubmit fires
 *   for an answer, so this hook runs the prompt hooks that act on such a
 *   prompt (ship / promote detection incl. delegation, app start, skill
 *   router, sidebar title) and hands their text to Claude with one line that
 *   says the pick IS the approval, so "Ship" is never asked a second time.
 *   "Jetzt nicht" or an empty answer ends the turn. Any other question: silent.
 */

const path = require('path');
const { spawnSync } = require('child_process');

const PROMPT_HOOKS = ['prompt.ship.detect', 'prompt.flow.appstart', 'prompt.skill.enforce', 'prompt.flow.title-work'];
const HOOK_TIMEOUT_MS = 8000;

/** One prompt hook's text for this prompt; '' when it has nothing to say or fails. */
function promptHookText(name, hook, prompt) {
  const res = spawnSync(process.execPath, [path.join(__dirname, '..', 'user-prompt-submit', `${name}.js`)], {
    input: JSON.stringify({
      session_id: hook.session_id, transcript_path: hook.transcript_path, cwd: hook.cwd,
      permission_mode: hook.permission_mode, hook_event_name: 'UserPromptSubmit', prompt,
    }),
    cwd: hook.cwd || process.cwd(), encoding: 'utf8', timeout: HOOK_TIMEOUT_MS, windowsHide: true,
  });
  const out = res.status === 0 ? String(res.stdout || '').trim() : '';
  if (!out.startsWith('{')) return out;
  try {
    const json = JSON.parse(out);
    const o = json.hookSpecificOutput || {};
    // Only UserPromptSubmit may set the title itself; here Claude gets the call.
    const title = o.sessionTitle ? `Desktop app only, once, with your next tool call: ${require('../lib/ask-title').setCall(o.sessionTitle)}. Failing: skip silently.` : '';
    return [title, o.additionalContext || ''].filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

function main(hook) {
  if (hook.agent_id || hook.tool_name !== 'AskUserQuestion') return null;
  const Q = require('../lib/card-question');
  if (!Q.isCardQuestion(hook.tool_input)) return null;
  const { answers } = require('../lib/run-contract').extractAnswers(hook.tool_response, hook.tool_input);
  const value = answers && Object.values(answers)[0];
  const picked = Q.resolveAnswer(hook.session_id, Array.isArray(value) ? value.join(', ') : value);
  if (!picked) return JSON.stringify({ continue: false, stopReason: '[devops] Card answered: nothing to do.' });
  const head = `[card-answer] The user answered the completion card${picked.label ? ` with its action "${picked.label}"` : ' in their own words'}. ` +
    'That is their own order and their approval for exactly this step, as if they had typed the prompt below: act on it now, ' +
    'do not ask for it again. This is new work: it ends with its own completion card.\n' +
    `Prompt: ${picked.prompt}`;
  return { context: [head, ...PROMPT_HOOKS.map((n) => promptHookText(n, hook, picked.prompt))].filter(Boolean).join('\n\n') };
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    require('../lib/hook-input').runHook(main, { event: 'PostToolUse' });
  } catch { /* fail open */ }
}

module.exports = { main };
