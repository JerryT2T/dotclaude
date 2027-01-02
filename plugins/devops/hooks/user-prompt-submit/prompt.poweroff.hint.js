#!/usr/bin/env node
/**
 * @hook prompt.poweroff.hint
 * @version 0.2.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description The person writes in the session whose autonomous run armed a power-off: they are back,
 *   and the timer may still switch the PC off. Names each armed power-off (the fail-safe `shutdown /t`
 *   timer, the watchdog task) with the command that cancels it, once per arming. Cancels nothing itself.
 *   Machine prompts, crons and relays are no sign of the person. The PC side writes these files on
 *   Windows only, so elsewhere there is nothing to name.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const FLAG = 'dotclaude-devops-poweroff-hint';
const script = (name) => `node "${path.resolve(__dirname, '..', '..', 'scripts', name).replace(/\\/g, '/')}"`;

/** A watchdog past its time waits while the run works (#1487): its script is there until it ends, and it dies with the boot. */
function stillWaiting(data, at, now, graceHours) {
  return now < at + graceHours * 3600_000 && now - os.uptime() * 1000 < at
    && typeof data.scriptPath === 'string' && fs.existsSync(data.scriptPath);
}

/** The power-offs `sessionId` armed that are still ahead or waiting: [{ key, what, at, cancel }]. */
function armedBy(sessionId, now) {
  const out = [];
  const timer = require('../../scripts/autonomous-shutdown-timer').readMarker();
  if (timer && timer.sessionId === sessionId && timer.fireAt > now) {
    out.push({ key: `timer:${timer.fireAt}`, what: 'the fail-safe shutdown timer', at: timer.fireAt, cancel: `${script('autonomous-shutdown-timer.js')} cancel` });
  }
  const W = require('../../scripts/autonomous-watchdog');
  for (const { data } of W.listSentinels()) {
    const at = Date.parse(data.fireAt);
    if (data.sessionId !== sessionId || data.action !== 'shutdown' || !W.isValidWatchdogTaskName(data.taskName)) continue;
    const ahead = at > now;
    if (!ahead && !stillWaiting(data, at, now, W.GRACE_HOURS)) continue;
    out.push({ key: ahead ? data.taskName : `${data.taskName}:waiting`, at,
      what: ahead ? 'the watchdog task (powers off unless the run finished)' : 'the watchdog task, overdue: it waits while the run still works and powers off once the work stops, due since', cancel: `${script('autonomous-watchdog.js')} unregister ${data.taskName}` });
  }
  return out;
}

function clock(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function main(hook, { now = Date.now() } = {}) {
  const T = require('../lib/project-thread');
  const id = hook && hook.session_id;
  if (!id || !T.speaksForPerson(T.promptFields(hook).prompt_origin)) return null;
  const armed = armedBy(id, now);
  if (!armed.length) return null;
  const S = require('../lib/session-id');
  let told = [];
  try { told = JSON.parse(S.readSessionFile(FLAG, id, { exact: true }).content); } catch { /* nothing told yet */ }
  const fresh = armed.filter((a) => !told.includes(a.key));
  if (!fresh.length) return null;
  S.writeSessionFile(S.sessionFile(FLAG, id), JSON.stringify([...told, ...fresh.map((a) => a.key)]));
  return { context: '[power-off] The person writes while a power-off armed by this session\'s run is still pending: '
    + fresh.map((a) => `${a.what}, ${clock(a.at)} → \`${a.cancel}\``).join('; ')
    + '. Tell them in ONE line, in their language, what is armed, when it fires and that you can cancel it. Run the command only when they ask for it; the run and its other work go on.' };
}

/** True when this prompt is none of this hook's business: no reply, nothing written (dispatch/idle.js). */
function idle(hook, { now = Date.now() } = {}) {
  return !hook.session_id || !armedBy(hook.session_id, now).length;
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    require('../lib/hook-input').runHook((h) => main(h), { event: 'UserPromptSubmit' });
  } catch { /* never block a prompt */ }
}

module.exports = { idle, main, armedBy };
