#!/usr/bin/env node
/**
 * @hook stop.concept.armed
 * @version 0.1.0
 * @event Stop
 * @plugin devops
 * @description Blocks the first stop of a session start when an artifact concept page
 *   of this project is open and no read-back check is armed (hooks/lib/concept-armed.js).
 *   A submit on such a page wakes no thread and no local session; the session-scoped
 *   cron is the only pickup and dies with every session, while the mandate to arm it
 *   was text only (2026-12-18: an "implement" submit sat unread for 14 hours).
 *   A turn that armed CronCreate / ScheduleWakeup / send_later settles it for this
 *   session start; otherwise one block, then never again until the next session
 *   start (ss.concept.resume deletes the marker). Silent turns and loop re-entries
 *   (stop_hook_active) are left alone. Fail-open.
 */

require('../lib/plugin-guard');

const { parseHookInput } = require('../lib/hook-input');
const { sessionFile, readSessionFile, writeSessionFile } = require('../lib/session-id');
const { safeReadTranscript, armedWaitsThisTurn } = require('../lib/card-guard');
const { MARKER, ARM_RE, openArtifactConcepts, blockReason } = require('../lib/concept-armed');
const { isCloud } = require('../lib/environment');

function main(inputData, deps = {}) {
  const hook = parseHookInput(inputData);
  if (!hook || hook.stop_hook_active === true) return null;
  const sessionId = hook.session_id;
  if (!sessionId) return null;
  if (readSessionFile(MARKER, sessionId, { exact: true }) !== null) return null;
  if (readSessionFile('dotclaude-devops-silent-turn', sessionId, { exact: true }) !== null) return null;
  const concepts = (deps.open || openArtifactConcepts)(hook.cwd || process.cwd());
  if (!concepts.length) return null;
  const settle = () => { try { writeSessionFile(sessionFile(MARKER, sessionId), new Date().toISOString()); } catch { /* advisory */ } };
  const transcript = safeReadTranscript(hook.transcript_path);
  const armed = (armedWaitsThisTurn(transcript) || []).some((n) => ARM_RE.test(n));
  settle();
  if (armed) return null;
  return { decision: 'block', reason: blockReason(concepts, { cloud: isCloud() }) };
}

if (require.main === module) {
  let inputData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { inputData += d; });
  process.stdin.on('end', () => {
    try {
      const out = main(inputData);
      if (out) process.stdout.write(JSON.stringify(out));
    } catch { /* never surface an internal error */ }
    process.exitCode = 0;
  });
}

module.exports = { main };
