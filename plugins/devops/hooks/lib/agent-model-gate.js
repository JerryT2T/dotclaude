/**
 * @module agent-model-gate
 * @version 0.1.0
 * @description Should this Agent spawn be refused once for an unchosen model?
 *
 *   Transcripts of 2026-09-24..27: 55 of 253 spawns (Explore, general-purpose,
 *   claude-code-guide) ran without a `model` and silently inherited the Opus
 *   session — Explore only locates, and the policy asks for sonnet there.
 *   The rule: every spawn names its model, even when it equals the session's.
 *   A spawn whose model would be inherited (no frontmatter model, or
 *   `model: inherit`) and that passes no `model` is refused once with the
 *   reason; repeating the identical spawn goes through — the deliberate
 *   exception. A cheap locator with a fixed effort is `devops:scout`.
 *   On a Fable session there is no such exception: an inherited spawn would
 *   run at twice the Opus price and draw the capped Fable share, so it is
 *   refused until a model is named (`fable` too, when it is really meant).
 *
 *   Stateless on purpose: pre.agent.announce runs in parallel with the gate
 *   and must know whether the spawn goes through (a refused spawn gets no
 *   card). Both read the same transcript — "was an identical spawn of this
 *   turn already refused?" — so no session file can race.
 */

'use strict';

const MARKER = '[agent-model]';

/** Is this transcript entry the user's prompt (not a tool result, not meta)? */
function isPromptEntry(entry) {
  if (!entry || entry.type !== 'user' || entry.isMeta === true) return false;
  const content = entry.message && entry.message.content;
  if (typeof content === 'string') return true;
  if (!Array.isArray(content)) return false;
  return content.some(b => b && b.type !== 'tool_result');
}

function sameSpawn(a, b) {
  return (a.subagent_type || 'general-purpose') === (b.subagent_type || 'general-purpose') &&
    String(a.description || '') === String(b.description || '');
}

function resultText(block) {
  const c = block && block.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(x => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  return '';
}

/** Was an identical spawn refused by this gate earlier in the current turn? */
function refusedBefore(transcriptText, input, toolUseId) {
  const spawns = new Map(); // tool_use id → input
  const refused = new Set();
  for (const line of String(transcriptText || '').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.isSidechain) continue;
    if (isPromptEntry(e)) { spawns.clear(); refused.clear(); continue; }
    const content = e.message && e.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b) continue;
      if (e.type === 'assistant' && b.type === 'tool_use' && b.name === 'Agent' && b.id !== toolUseId) spawns.set(b.id, b.input || {});
      if (e.type === 'user' && b.type === 'tool_result' && resultText(b).includes(MARKER)) refused.add(b.tool_use_id);
    }
  }
  for (const id of refused) {
    const prev = spawns.get(id);
    if (prev && sameSpawn(prev, input)) return true;
  }
  return false;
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

/**
 * @param {object} input Agent tool input
 * @param {string|null} frontmatterModel the agent file's `model`, null when none
 * @param {string} transcriptText
 * @param {string} [toolUseId]
 * @param {string} [hookModel] the hook payload's `model`, read before the transcript
 * @returns {boolean} true → refuse this spawn once
 */
function wouldRefuse(input, frontmatterModel, transcriptText, toolUseId, hookModel) {
  if (typeof input.model === 'string' && input.model) return false;
  // A fork keeps the session model; a `model` on it is ignored — nothing to name.
  if (String(input.subagent_type || '').trim() === 'fork') return false;
  const base = frontmatterModel || 'inherit';
  if (base !== 'inherit') return false;
  // No transcript → the retry could never be recognised: fail open.
  if (!String(transcriptText || '').trim()) return false;
  if (fableSession(transcriptText, hookModel)) return true;
  return !refusedBefore(transcriptText, input, toolUseId);
}

function refusalText(input, transcriptText, hookModel) {
  const type = input.subagent_type || 'general-purpose';
  if (fableSession(transcriptText, hookModel)) {
    return (
      `${MARKER} Spawn refused: \`${type}\` has no model of its own and this session runs on Fable — an inherited ` +
      'spawn would cost twice the Opus price and draw the capped Fable share. Repeat the Agent call with ' +
      '`model: "sonnet"` (`"opus"` for design-heavy work, `"haiku"` only for scout); name `"fable"` only if this agent really needs it.'
    );
  }
  const locate = /^(Explore|general-purpose)$/.test(type)
    ? ' Locating or a sweep → `devops:scout` (haiku · medium) instead of Explore.'
    : '';
  return (
    `${MARKER} Spawn refused once: \`${type}\` has no model of its own. Repeat the SAME Agent call now ` +
    `with \`model: "sonnet"\` added (\`"opus"\` only for design-heavy work, \`"haiku"\` only for scout) — ` +
    `every spawn names its model, even when it equals the session's.${locate} ` +
    'To keep the session model on purpose, repeat the exact spawn unchanged; it goes through.'
  );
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

module.exports = { MARKER, isPromptEntry, resultText, refusedBefore, sessionModelOf, fableSession, wouldRefuse, refusalText, locateHint };
