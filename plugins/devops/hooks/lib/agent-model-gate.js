/**
 * @module agent-model-gate
 * @version 0.2.0
 * @description Which model does an Agent spawn run on when it names none?
 *
 *   Transcripts of 2026-09-24..27: 55 of 253 spawns (Explore, general-purpose,
 *   claude-code-guide) ran without a `model` and silently inherited the Opus
 *   session. The rule: every spawn names its model. A spawn that would inherit
 *   it (no frontmatter model, or `model: inherit`) and passes no `model` gets
 *   DEFAULT_MODEL filled in by pre.agent.model (`updatedInput`; the Agent tool
 *   takes it, measured on Claude Code 2.1.332, 2026-12-31). Until 0.1.0 such a
 *   spawn was refused once, which cost a round trip for what is always the
 *   same answer. The session model on purpose = name it.
 *   On a Fable session the spawn is still refused until a model is named: an
 *   inherited one would run at twice the Opus price and draw the capped Fable
 *   share, so there the choice is not left to a rewrite.
 *
 *   Stateless on purpose: pre.agent.announce runs in parallel with the gate
 *   and must know the model for its card. Both ask `filledModel`.
 */

'use strict';

const MARKER = '[agent-model]';
const DEFAULT_MODEL = 'sonnet';

/** Is this transcript entry the user's prompt (not a tool result, not meta)? */
function isPromptEntry(entry) {
  if (!entry || entry.type !== 'user' || entry.isMeta === true) return false;
  const content = entry.message && entry.message.content;
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  return content.some(b => b && b.type !== 'tool_result');
}

function resultText(block) {
  const c = block && block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(x => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  return '';
}

/** The session's model id: the hook payload's `model` (Claude Code 2.1.345+), else the last `"model"` in the transcript tail, or null. */
function sessionModelOf(transcriptText, hookModel) {
  if (typeof hookModel === 'string' && /^claude-/.test(hookModel)) return hookModel;
  const hits = String(transcriptText || '').match(/"model":"(claude-[^"]+)"/g);
  return hits ? hits[hits.length - 1].slice('"model":"'.length, -1) : null;
}

/** Does this session run on a Fable model (an inheriting spawn would too)? */
function fableSession(transcriptText, hookModel) {
  return /^claude-fable-/.test(sessionModelOf(transcriptText, hookModel) || '');
}

/** Would this spawn inherit the session model? A fork does so by design (a `model` on it is ignored). */
function inherits(input, frontmatterModel) {
  if (typeof input.model === 'string' && input.model) return false;
  if (String(input.subagent_type || '').trim() === 'fork') return false;
  return (frontmatterModel || 'inherit') === 'inherit';
}

/** The model to fill into a spawn that would inherit the session's, else null. */
function filledModel(input, frontmatterModel) {
  return inherits(input, frontmatterModel) ? DEFAULT_MODEL : null;
}

/**
 * @param {object} input Agent tool input
 * @param {string|null} frontmatterModel the agent file's `model`, null when none
 * @param {string} transcriptText
 * @param {string} [hookModel] the hook payload's `model`, read before the transcript
 * @returns {boolean} true → refuse this spawn (a Fable session, no model named)
 */
function wouldRefuse(input, frontmatterModel, transcriptText, hookModel) {
  return inherits(input, frontmatterModel) && fableSession(transcriptText, hookModel);
}

function refusalText(input) {
  return (
    `${MARKER} Spawn refused: \`${input.subagent_type || 'general-purpose'}\` has no model of its own and this session runs on Fable — an inherited ` +
    'spawn would cost twice the Opus price and draw the capped Fable share. Repeat the Agent call with ' +
    '`model: "sonnet"` (`"opus"` for design-heavy work, `"haiku"` only for scout); name `"fable"` only if this agent really needs it.'
  );
}

/** One line for the spawn whose model was filled in. */
function filledText(input) {
  return `${MARKER} \`${input.subagent_type || 'general-purpose'}\` named no model: it runs on ${DEFAULT_MODEL}. Name \`model\` for another one.`;
}

/**
 * Explore that names its model passes the gate, yet `devops:scout` is the
 * cheaper locator (haiku · medium since 2026-10; sonnet · low measured ~1 min median vs ~5 for Explore in the
 * 2026-09 transcripts). A hint, never a block — Explore stays legitimate.
 */
function locateHint(input) {
  if ((input && input.subagent_type) !== 'Explore') return null;
  return '[agent-model] Explore spawned — for locating and sweeps `devops:scout` (haiku · medium) is the cheaper ' +
    'default (delegation policy). Keep Explore when you need its thoroughness levels.';
}

module.exports = { MARKER, DEFAULT_MODEL, isPromptEntry, resultText, sessionModelOf, fableSession, filledModel, filledText, wouldRefuse, refusalText, locateHint };
