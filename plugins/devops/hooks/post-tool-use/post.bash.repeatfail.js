#!/usr/bin/env node
/**
 * @hook post.bash.repeatfail
 * @version 0.1.0
 * @event PostToolUseFailure
 * @plugin devops
 * @matcher Bash|PowerShell
 * @description The SAME shell command failing a second time in a row gets one
 *   short additionalContext line: stop retrying it unchanged, read the error,
 *   state its cause before the next attempt. At most one note per distinct
 *   command per session; a different command starts the count fresh, and so
 *   does a pass in between (read from the transcript, this event sees only
 *   failures). The audit
 *   counted 360 repeated Bash failures. State: one os.tmpdir() file per session
 *   (lib/session-id.js). Fail open.
 */

require('../lib/plugin-guard');

const fs = require('fs');
const { sessionFile, writeSessionFile } = require('../lib/session-id');

const PREFIX = 'dotclaude-devops-repeatfail';
const EXPIRY_MS = 6 * 60 * 60 * 1000;
const MAX_NOTED = 200;

const NOTE =
  '[repeat-failure] The same command failed twice in a row. Stop retrying it unchanged: read the error ' +
  'and state its cause in one sentence before the next attempt.';

const normalize = (cmd) => String(cmd || '').replace(/\s+/g, ' ').trim();

function readState(file) {
  try {
    const st = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (st && typeof st === 'object' && Date.now() - (st.updatedAt || 0) < EXPIRY_MS) {
      return { last: st.last || null, noted: Array.isArray(st.noted) ? st.noted : [] };
    }
  } catch { /* none */ }
  return { last: null, noted: [] };
}

/** Did the command's latest earlier run in the transcript tail pass? Unreadable → false. */
function passedSince(hook, cmd) {
  const { safeReadTranscript, TRANSCRIPT_TAIL_BYTES } = require('../lib/card-guard');
  const runs = new Set();
  let passed = false;
  for (const line of safeReadTranscript(hook.transcript_path, TRANSCRIPT_TAIL_BYTES).split('\n')) {
    let content;
    try { content = JSON.parse(line).message.content; } catch { continue; }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b) continue;
      if (b.type === 'tool_use' && b.id !== hook.tool_use_id && normalize((b.input || {}).command) === cmd) runs.add(b.id);
      else if (b.type === 'tool_result' && runs.has(b.tool_use_id)) passed = b.is_error !== true;
    }
  }
  return passed;
}

function main(hook, deps = {}) {
  if (hook.tool_name !== 'Bash' && hook.tool_name !== 'PowerShell') return null;
  const cmd = normalize((hook.tool_input || {}).command);
  if (!cmd) return null;
  const file = deps.file || sessionFile(PREFIX, hook.session_id);
  const st = readState(file);
  const repeat = st.last === cmd && !passedSince(hook, cmd);
  const fire = repeat && !st.noted.includes(cmd);
  const noted = fire ? [...st.noted, cmd].slice(-MAX_NOTED) : st.noted;
  try { writeSessionFile(file, JSON.stringify({ last: cmd, noted, updatedAt: Date.now() })); } catch { /* fail open */ }
  return fire ? { context: NOTE } : null;
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PostToolUseFailure' }); } catch { /* fail open */ }
}

module.exports = { main, NOTE, normalize };
