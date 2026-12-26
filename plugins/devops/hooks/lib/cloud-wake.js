'use strict';
/**
 * @module cloud-wake
 * @version 0.1.0
 * @plugin devops
 * @description What can wake a cloud session later, and who already woke it.
 *
 *   Measured in a cloud thread on 2026-12-26: a `CronCreate` job due after about a minute of
 *   idling fired on time; one due 45 minutes later was gone, because the container was replaced
 *   within 15 idle minutes and took the process with it. `send_later` is kept by the platform
 *   and survives that, but is refused with `persistent_session_binding_mismatch` when the
 *   thread is linked to the person's computer. No third way wakes the same session.
 *
 *   `wakeId=<id>` in a wake-up prompt makes it count once per session: two armed ways, or one
 *   delivered twice, start one run.
 */

const fs = require('fs');
const crypto = require('crypto');
const { sessionFile, readSessionFile, writeSessionFile } = require('./session-id');

/** The longest wait a process-bound timer is trusted with, in minutes. */
const MAX_PROCESS_WAIT_MIN = 10;
/** Prompts devops skills schedule: work the person was told will go on by itself. */
const DEVOPS_WAKE = /^\s*[A-Z][A-Z_]*_(?:AUTOSTART|RESUME|TICK):/;
const WAKE_ID = /\bwakeId=([a-z0-9]{6,32})\b/;
const REFUSED_FLAG = 'dotclaude-devops-send-later-refused';
const CLAIM_PREFIX = 'dotclaude-devops-wake-claim';

function fieldMatches(field, value, min) {
  return field.split(',').some((part) => {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!m) return false;
    const step = m[3] ? Number(m[3]) : 1;
    if (step < 1) return false;
    if (m[1] === '*') return (value - min) % step === 0;
    const from = Number(m[1]);
    const to = m[2] !== undefined ? Number(m[2]) : (m[3] ? Infinity : from);
    return value >= from && value <= to && (value - from) % step === 0;
  });
}

/**
 * Minutes from `now` to the next match of a 5-field cron expression in local time;
 * Infinity beyond `horizon` minutes or for an expression this reader does not know.
 */
function minutesUntil(cron, now = new Date(), horizon = 120) {
  const f = String(cron || '').trim().split(/\s+/);
  if (f.length !== 5) return Infinity;
  const t = new Date(now.getTime());
  t.setSeconds(0, 0);
  for (let i = 1; i <= horizon; i++) {
    t.setMinutes(t.getMinutes() + 1);
    const dow = t.getDay();
    if (fieldMatches(f[0], t.getMinutes(), 0) && fieldMatches(f[1], t.getHours(), 0) && fieldMatches(f[2], t.getDate(), 1)
      && fieldMatches(f[3], t.getMonth() + 1, 1) && (fieldMatches(f[4], dow, 0) || (dow === 0 && fieldMatches(f[4], 7, 0)))) return i;
  }
  return Infinity;
}

/** How long a CronCreate / ScheduleWakeup call relies on this process, in minutes. */
function processWait(tool, input = {}, now = new Date()) {
  if (tool === 'ScheduleWakeup') return input.stop === true ? 0 : Number(input.delaySeconds) / 60 || 0;
  if (input.recurring !== false) return Infinity; // recurring is the tool's default
  return minutesUntil(input.cron, now);
}

const newWakeId = () => crypto.randomBytes(5).toString('hex');

function sendLaterRefused(sessionId) {
  return readSessionFile(REFUSED_FLAG, sessionId, { exact: true }) !== null;
}

function markSendLaterRefused(sessionId) {
  if (sessionId) writeSessionFile(sessionFile(REFUSED_FLAG, sessionId), '1');
}

/** What a thread says when nothing can wake it. */
const NO_WAKE =
  'Nothing can wake this session later: do not announce that the work goes on by itself, not in a reply, a card or a checklist. ' +
  'Say in one line that it stops here, what is left, and that a message in this thread starts it again. ' +
  'Push the branch before the turn ends.';

/**
 * The verdict on a timer in a cloud container.
 * @returns {{ block?: string, context?: string }|null} null: nothing to say
 */
function judge({ tool, input = {}, sessionId, now = new Date(), wakeId = newWakeId() }) {
  const wait = processWait(tool, input, now);
  if (wait <= MAX_PROCESS_WAIT_MIN) return null;
  const devops = DEVOPS_WAKE.test(String(input.prompt || ''));
  const why = `This timer lives in the process of a cloud container, which is gone after roughly 10 to 15 idle minutes (measured 2026-12-26), and the timer with it.`;
  const way = sendLaterRefused(sessionId)
    ? `send_later was already refused in this session (the thread is linked to the person's computer). ${NO_WAKE}`
    : 'Use the platform\'s own timer instead: `mcp__claude-code-remote__send_later` (deferred → ToolSearch "select:mcp__claude-code-remote__send_later") ' +
      `with the same prompt plus " wakeId=${wakeId}" at its end. Refused, or no such tool: ${NO_WAKE}`;
  if (devops) return { block: `[cloud-wake] BLOCKED: ${why} ${way}` };
  return { context: `[cloud-wake] ${why} It works only while this session stays busy. ${way}` };
}

/** The wake id of a prompt nobody typed; '' for the person's own words. */
function wakeIdOf(raw, origin) {
  if (origin === 'person' || origin === 'typed') return '';
  const m = WAKE_ID.exec(String(raw || ''));
  return m ? m[1] : '';
}

/** True for the first prompt that carries `id` in this session, false for every further one. */
function claimWake(sessionId, id) {
  try {
    fs.writeFileSync(sessionFile(`${CLAIM_PREFIX}-${id}`, sessionId), new Date().toISOString(), { flag: 'wx' });
    return true;
  } catch (e) {
    return !(e && e.code === 'EEXIST'); // an unwritable temp folder must not swallow a run
  }
}

module.exports = {
  MAX_PROCESS_WAIT_MIN, NO_WAKE, newWakeId, minutesUntil, processWait, judge, wakeIdOf, claimWake,
  sendLaterRefused, markSendLaterRefused,
};
