#!/usr/bin/env node
/**
 * @hook post.agent.savings
 * @version 0.1.0
 * @event PostToolUse
 * @plugin devops
 * @matcher Agent|Task
 * @description Savings log for delegation (#1393): one line per finished agent
 *   spawn in ~/.claude/devops-savings.jsonl (lib/savings-log.js) with the
 *   subagent's model and the tokens it used, so the plugin audit can price
 *   what running on sonnet/haiku instead of opus saved.
 *
 *   Which payload carries the usage: PostToolUse's `tool_response` of the
 *   Agent tool holds `totalTokens` (and `usage`) of the whole subagent run;
 *   SubagentStop carries no usage, only the transcript path. The model is
 *   the spawn's `tool_input.model`, else the agent file's frontmatter model;
 *   unknown stays `unknown` (priced as opus = no saving claimed).
 *
 *   Logged: `tokens` is measured (estimate:false); `estTokens` is the
 *   opus-equivalent saving derived from it with the audit's price ratio.
 *   A spawn without usage is still logged (tokens 0) so spawn counts hold.
 *
 *   Append-only, capped by savings-log, never blocks: every failure exits 0.
 */

require('../lib/plugin-guard');

const RATIO = { opus: 1, sonnet: 0.6, haiku: 0.2 };

function family(model) {
  const m = String(model || '').toLowerCase();
  return m.includes('opus') ? 'opus' : m.includes('sonnet') ? 'sonnet' : m.includes('haiku') ? 'haiku' : 'unknown';
}

function responseText(r) {
  if (typeof r === 'string') return r;
  if (Array.isArray(r)) return r.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n');
  if (r && typeof r.content === 'string') return r.content;
  return '';
}

/** Total subagent tokens from the tool response (object field, usage sum, or result text). */
function tokensOf(r) {
  if (r && typeof r === 'object' && !Array.isArray(r)) {
    const n = Number(r.totalTokens || r.total_tokens);
    if (n > 0) return n;
    const u = r.usage;
    if (u && typeof u === 'object') {
      const sum = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      if (sum > 0) return sum;
    }
  }
  const m = /(?:subagent_tokens|total_?tokens|totalTokens)\D{0,6}(\d+)/i.exec(responseText(r));
  return m ? Number(m[1]) : 0;
}

let announceCache = null;
/** pre.agent.announce is heavy: load it once per process, only when a spawn names no model. */
function announceMod() { return (announceCache ??= require('../pre-tool-use/pre.agent.announce')); }

function modelOf(hook) {
  const input = hook.tool_input || {};
  const direct = family(input.model || (hook.tool_response && hook.tool_response.model));
  if (direct !== 'unknown') return direct;
  try {
    const announce = announceMod();
    const file = announce.findAgentFile(input.subagent_type || 'general-purpose', hook.cwd || process.cwd());
    const fm = (file && announce.readFrontmatter(file)) || {};
    return family(fm.model);
  } catch { return 'unknown'; }
}

function main(hook) {
  if (!hook || (hook.tool_name !== 'Agent' && hook.tool_name !== 'Task')) return null;
  const tokens = tokensOf(hook.tool_response);
  const model = modelOf(hook);
  const saved = Math.round(tokens * (1 - (RATIO[model] ?? 1) / RATIO.opus));
  require('../lib/savings-log').record('delegation', 'spawned', saved, {
    estimate: false, model, tokens,
    agentType: String((hook.tool_input && hook.tool_input.subagent_type) || 'general-purpose'),
    ...(hook.cwd ? { cwd: String(hook.cwd) } : {}),
    ...(hook.transcript_path ? { transcript: String(hook.transcript_path) } : {}),
  });
  return null;
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, tokensOf, family };
