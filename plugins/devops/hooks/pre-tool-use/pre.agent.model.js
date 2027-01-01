#!/usr/bin/env node
/**
 * @hook pre.agent.model
 * @version 0.3.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Agent
 * @description Fills in `model: sonnet` when an Agent spawn would silently
 *   inherit the session model — no `model` passed and the agent has none of
 *   its own (Explore, general-purpose, other plugins' agents, `model: inherit`).
 *   On a Fable session it refuses such a spawn until a model is named.
 *   An Explore spawn that passes gets a one-line hint toward devops:scout.
 *   Decision and reason: lib/agent-model-gate.js. Silent inside a subagent
 *   and for a spawn pre.strict.agent-gate refuses anyway. Fail-open.
 */

require('../lib/plugin-guard');

const gate = require('../lib/agent-model-gate');

// Agents renamed so claude.ai accepts them (3df34d31). A stale name is refused with the new one.
// core / frontend / aix (and the older ai) merged into devops:builder.
const RENAMED = {
  'devops:ai': 'devops:builder', 'devops:aix': 'devops:builder', 'devops:core': 'devops:builder', 'devops:frontend': 'devops:builder',
  'devops:po': 'devops:pox', 'devops:qa': 'devops:qax',
};

function renameHint(input) {
  const to = RENAMED[String((input && input.subagent_type) || '').trim()];
  return to ? `Agent "${input.subagent_type}" was renamed to "${to}". Repeat the spawn with subagent_type "${to}".` : null;
}

function main(hook) {
  if (hook.tool_name && hook.tool_name !== 'Agent') return null;
  const input = hook.tool_input || {};
  const rename = renameHint(input);
  if (rename) return { block: rename };
  if (hook.agent_id) return null;
  const cwd = hook.cwd || process.cwd();
  const announce = require('./pre.agent.announce');
  if (announce.strictWillBlock(cwd, typeof input.prompt === 'string' ? input.prompt : '')) return null;
  const file = announce.findAgentFile(input.subagent_type || 'general-purpose', cwd);
  const fm = (file && announce.readFrontmatter(file)) || {};
  const text = require('../lib/agent-card-relay').readTail(hook.transcript_path);
  if (gate.wouldRefuse(input, fm.model || null, text, hook.model)) return { block: gate.refusalText(input) };
  const hint = gate.locateHint(input);
  const model = gate.filledModel(input, fm.model || null);
  if (!model) return hint ? { context: hint } : null;
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      updatedInput: { ...input, model },
      additionalContext: [gate.filledText(input), hint].filter(Boolean).join('\n'),
    },
  });
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook(main, { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main, renameHint };
