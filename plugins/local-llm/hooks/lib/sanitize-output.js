/**
 * @module sanitize-output
 * @plugin local-llm
 * @description Cleans a local model's raw answer, for the MCP server and the
 *   benchmark alike: models ignore "no markdown" and "no thinking".
 */
'use strict';

// Reasoning models (qwen3, deepseek-r1, …) inline <think>…</think> or
// <thinking>…</thinking> in `content`; all closed blocks go.
const THINK_BLOCK_RE = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
// One left open at the start of a line never ended: the token limit cut the
// model off while it was still reasoning. A tag named inside code stays.
const OPEN_THINK_RE = /^[ \t]*<think(?:ing)?>/im;
// Chat templates that open the block themselves (deepseek-r1, qwen3) send only its end:
// everything up to a closing tag alone on its line is reasoning.
const ORPHAN_CLOSE_RE = /^[\s\S]*^[ \t]*<\/think(?:ing)?>[ \t]*$/im;
// One outer ```lang … ``` pair.
const OUTER_FENCE_RE = /^```[a-zA-Z0-9_+\-.#]*\n([\s\S]*?)\n```$/;

/** Unwraps a single outer fence; with a fence inside (several blocks) the text stays as is. */
function stripOuterFence(text) {
  const match = text.match(OUTER_FENCE_RE);
  return match && !/^[ \t]*```/m.test(match[1]) ? match[1] : text;
}

/**
 * @param {string} raw model output
 * @returns {{code: string} | {error: string}} `error` when there is no usable answer
 */
function sanitizeOutput(raw) {
  const answer = (typeof raw === 'string' ? raw : '').replace(THINK_BLOCK_RE, '').replace(ORPHAN_CLOSE_RE, '').trim();
  if (OPEN_THINK_RE.test(answer)) return { error: 'unclosed <think> block: the answer was cut off (token limit)' };
  const code = stripOuterFence(answer);
  return code.trim() ? { code } : { error: 'empty answer' };
}

module.exports = { sanitizeOutput };
