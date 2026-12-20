#!/usr/bin/env node
/**
 * @script burn-resume
 * @version 0.1.0
 * @plugin devops
 * @description The non-LLM resume of a burn that ran to the 5-hour limit
 *   (#1401). The OS job `burn-resume-<pc>` (armed by `burn-activity.js
 *   arm-resume-os`) runs this once, just after the window reset. It
 *   relaunches `claude -p "BURN_RESUME: …"` in the project of every burn
 *   session that stalled — the same relaunch the autonomous watchdog's
 *   `resume` action does; the `prompt.burn.resume` hook turns the prompt into
 *   the resume. Then it drops the trigger record and removes its own job.
 *   Nothing stalled → only the cleanup. Never throws; no model tokens.
 *
 *   Stalled = a registered session that has not finished, whose state file
 *   still exists, and whose last heartbeat is older than STALL_MS (a burn
 *   that is still beating needs no nudge).
 *
 * CLI: burn-resume.js [--dry-run]   (stdout: one JSON object)
 */

'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const ba = require('./burn-activity.js');

const STALL_MS = 10 * 60_000;
const PROMPT = 'BURN_RESUME: the usage window has reset, continue the burn';

/** Burn sessions that stopped beating and have unfinished work, one per project. */
function stalledSessions({ file = ba.activityFile(), now = Date.now(), exists = fs.existsSync } = {}) {
  const a = ba.read(file);
  const out = new Map();
  for (const [id, s] of Object.entries((a && a.sessions) || {})) {
    if (!s || s.status === 'finished' || s.endedAt || !s.project || !s.state || !exists(s.state)) continue;
    const beat = Date.parse(s.heartbeatAt);
    if (Number.isFinite(beat) && now - beat < STALL_MS) continue;
    if (!out.has(s.project)) out.set(s.project, { id, project: s.project, state: s.state });
  }
  return [...out.values()];
}

function launch(project, { spawnFn = spawn, platform = process.platform } = {}) {
  try {
    const child = spawnFn('claude', ['-p', PROMPT], { cwd: project, detached: true, stdio: 'ignore', windowsHide: true, shell: platform === 'win32' });
    if (child && child.unref) child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {{file?:string, now?:number, exists?:Function, spawnFn?:Function, unregister?:Function, dryRun?:boolean}} [o]
 * @returns {{ok:boolean, stalled:number, launched:string[], cleared:boolean}}
 */
function run({ file = ba.activityFile(), now = Date.now(), exists, spawnFn, platform, unregister, dryRun = false } = {}) {
  const trigger = (ba.read(file) || {}).resumeTrigger;
  const stalled = stalledSessions({ file, now, exists });
  const launched = [];
  if (!dryRun) for (const s of stalled) if (launch(s.project, { spawnFn, platform })) launched.push(s.project);
  let cleared = false;
  if (!dryRun) {
    try { cleared = ba.clearResume({ file, now }).cleared; } catch { /* nothing to clear */ }
    const name = (trigger && trigger.name) || ba.resumeJobName();
    try { (unregister || ((n) => require('./lib/scheduler.js').unregisterJob(n)))(name); } catch { /* the job is gone already */ }
  }
  return { ok: true, stalled: stalled.length, launched, cleared };
}

module.exports = { STALL_MS, PROMPT, stalledSessions, launch, run };

if (require.main === module) {
  try {
    process.stdout.write(`${JSON.stringify(run({ dryRun: process.argv.includes('--dry-run') }))}\n`);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: String((err && err.message) || err) })}\n`);
  }
}
