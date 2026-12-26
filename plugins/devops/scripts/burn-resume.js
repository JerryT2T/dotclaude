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
 *   Nothing stalled → only the cleanup. A launch that failed is tried again 10 minutes later, three times. Never throws; no model tokens.
 *
 *   Stalled = a registered session that has not finished, whose state file
 *   still exists, whose Claude session is not live, and whose last heartbeat
 *   (must be parseable) is older than STALL_MS (a burn
 *   that is still beating needs no nudge).
 *
 * CLI: burn-resume.js [--dry-run]   (stdout: one JSON object)
 */

'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const ba = require('./burn-activity.js');

const STALL_MS = 10 * 60_000;
const RETRY_MS = 7 * 60_000; // plus the fire buffer of armResumeOs: 10 minutes
const RETRY_MAX = 3;
const PROMPT = 'BURN_RESUME: the usage window has reset, continue the burn';

/** Burn sessions that stopped beating and have unfinished work, one per project. */
function stalledSessions({ file = ba.activityFile(), now = Date.now(), exists = fs.existsSync, alive = ba.liveSessionIds() } = {}) {
  const a = ba.read(file);
  const out = new Map();
  for (const [id, s] of Object.entries((a && a.sessions) || {})) {
    if (!s || s.status === 'finished' || s.endedAt || !s.project || !s.state || !exists(s.state)) continue;
    if (alive && alive.has(id)) continue; // its Claude session is still open: idle, not dead
    const beat = Date.parse(s.heartbeatAt);
    if (!Number.isFinite(beat) || now - beat < STALL_MS) continue; // unknown heartbeat: skip
    if (!out.has(s.project)) out.set(s.project, { id, project: s.project, state: s.state });
  }
  return [...out.values()];
}

/**
 * Start `claude -p PROMPT` in the project, no shell (a multi-word prompt must stay one argument and a
 * detached cmd.exe /c claude exits 1 on Windows: governor/resume.js resolveCommand). Counts only after
 * the child's 'spawn' event; an 'error' (ENOENT, EACCES) is a failed launch.
 * @returns {Promise<boolean>}
 */
function launch(project, { spawnFn = spawn, platform = process.platform, resolve, env } = {}) {
  return new Promise((done) => {
    try {
      const gr = require('./governor/resume.js');
      const bin = (resolve || gr.resolveCommand)('claude', { platform });
      if (!bin) return done(false);
      const child = spawnFn(bin.file, ['-p', PROMPT], { cwd: project, detached: true, stdio: 'ignore', windowsHide: true, shell: bin.shell, env: env || gr.childEnv() });
      if (!child || typeof child.once !== 'function') return done(false);
      child.once('error', () => done(false));
      child.once('spawn', () => { try { if (child.unref) child.unref(); } catch { /* ignore */ } done(true); });
    } catch {
      done(false);
    }
  });
}

const TRIGGER_BEFORE_MS = 2 * 3600_000;
const TRIGGER_AFTER_MS = 10 * 60_000;

/** The armed record is this job's own and its fire time is now-ish (not a stray or stale run). */
function triggerMatches(trigger, name, now) {
  if (!trigger || trigger.name !== name) return false;
  const at = Date.parse(trigger.fireAt);
  return Number.isFinite(at) && at >= now - TRIGGER_BEFORE_MS && at <= now + TRIGGER_AFTER_MS;
}

/**
 * @param {{file?:string, now?:number, exists?:Function, spawnFn?:Function, unregister?:Function, dryRun?:boolean, name?:string}} [o]
 * @returns {Promise<{ok:boolean, stalled:number, launched:string[], cleared:boolean, kept?:boolean, retryAt?:string}>}
 */
async function run({ file = ba.activityFile(), now = Date.now(), exists, spawnFn, platform, unregister, dryRun = false, name: jobName = ba.resumeJobName(), resolve, alive, env, io, command } = {}) {
  const trigger = (ba.read(file) || {}).resumeTrigger;
  const matches = triggerMatches(trigger, jobName, now);
  const stalled = matches ? stalledSessions({ file, now, exists, alive }) : [];
  const launched = [];
  if (!dryRun) for (const s of stalled) if (await launch(s.project, { spawnFn, platform, resolve, env })) launched.push(s.project);
  // The job is a one-shot: a stalled session that could not be relaunched needs a new fire time, at
  // most RETRY_MAX times (relaunched ones are live by then and are skipped).
  if (launched.length < stalled.length) {
    if (dryRun) return { ok: true, stalled: stalled.length, launched, cleared: false, kept: false };
    const retry = (trigger.retry || 0) + 1;
    let armed = null;
    if (retry <= RETRY_MAX) {
      try { armed = ba.armResumeOs({ session: trigger.owner, at: new Date(now + RETRY_MS).toISOString(), now, file, name: jobName, io, command, retry }); } catch { /* not armed */ }
    }
    if (armed && armed.ok) return { ok: true, stalled: stalled.length, launched, cleared: false, kept: true, retryAt: armed.fireAt };
  }
  let cleared = false;
  if (!dryRun) {
    if (matches) { try { cleared = ba.clearResume({ file, now }).cleared; } catch { /* nothing to clear */ } }
    try { (unregister || ((n) => require('./lib/scheduler.js').unregisterJob(n)))(jobName); } catch { /* the job is gone already */ }
  }
  return { ok: true, stalled: stalled.length, launched, cleared };
}

module.exports = { STALL_MS, RETRY_MAX, PROMPT, stalledSessions, launch, run };

if (require.main === module) {
  try {
    run({ dryRun: process.argv.includes('--dry-run') }).then((r) => process.stdout.write(`${JSON.stringify(r)}\n`))
      .catch((err) => process.stdout.write(`${JSON.stringify({ ok: false, error: String((err && err.message) || err) })}\n`));
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: String((err && err.message) || err) })}\n`);
  }
}
