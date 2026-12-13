#!/usr/bin/env node
/**
 * @hook post.api.cache
 * @version 0.1.0
 * @event PostToolUse
 * @plugin devops
 * @matcher Edit|Write
 * @description Once per context, when an edit writes code that calls the
 *   Claude API (`messages.create`, `messages.stream`, `/v1/messages`,
 *   `cache_control`), puts the prompt-cache rules in context
 *   (deep-knowledge/prompt-cache.md): byte-identical prefix, one conversation
 *   per request kind, static tool schemas, a two-turn cache-read test (#1350).
 *   Silent on every other edit, fail open.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const { sessionFile } = require('../lib/session-id');
const { deepKnowledgePath } = require('../lib/plugin-root');

// Code that builds a Claude API request. Docs and changelogs are skipped by
// extension so prose that merely names the API does not fire it.
const API_RE = /\bmessages\.(?:create|stream)\s*\(|\/v1\/messages\b|\bcache_control\b|\bcache_read_input_tokens\b/;
const PROSE_EXT = /\.(?:md|mdx|txt|rst|html?)$/i;

function writtenText(input) {
  if (!input) return '';
  if (typeof input.content === 'string') return input.content;
  if (typeof input.new_string === 'string') return input.new_string;
  return '';
}

/** True when this Edit/Write touches Claude API request code (exported for tests). */
function touchesApi(hook) {
  const name = hook.tool_name || '';
  if (name !== 'Edit' && name !== 'Write') return false;
  const input = hook.tool_input || {};
  const file = String(input.file_path || '');
  if (!file || PROSE_EXT.test(file) || /\.test\.[cm]?[jt]sx?$/.test(file)) return false;
  return API_RE.test(writtenText(input));
}

function reminder(docPath) {
  return [
    `[prompt-cache] This edit calls the Claude API — keep the prompt cache intact (${docPath}):`,
    '1 tools → system → earlier messages stay byte-identical across turns; per-turn data (time, memories, nonces) goes into the new user message.',
    '2 Requests of different kinds (with / without tools, other system prompt) never share one conversation; key sessions by (model, prompt kind).',
    '3 Tool schemas are static: no timestamps, fixed order.',
    '4 A request-shape change ships with a two-turn test asserting cache_read_input_tokens > 0 on turn 2.',
  ].join('\n');
}

function main(hook) {
  if (!touchesApi(hook)) return null;
  // Once per context (main thread and each subagent on its own); the
  // exclusive create is the claim, a marker that cannot be written sends nothing.
  const contextKey = hook.agent_id ? `${hook.session_id || 'unknown'}-agent-${hook.agent_id}` : hook.session_id;
  try {
    fs.writeFileSync(sessionFile('dotclaude-devops-prompt-cache-reminded', contextKey), '1', { flag: 'wx' });
  } catch {
    return null;
  }
  return { context: reminder(deepKnowledgePath('prompt-cache.md')) };
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, touchesApi };
