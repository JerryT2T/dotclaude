#!/usr/bin/env node
/**
 * @script burn-guard
 * @version 0.1.0
 * @plugin devops
 * @description The liveness net of burns that keep the PC on (#1440). The OS
 *   job `burn-guard-<pc>` (armed by `burn-plan.js init`, or `burn-guard.js arm`)
 *   runs this every GUARD_EVERY_MIN minutes for as long as a burn is open, and
 *   removes itself once none is. It checks whether a burn LIVES, never how long
 *   it takes: a run that beats is left alone however long it runs.
 *
 *   Dead = the state (BURN-STATE.json) is running or draining, its heartbeat is
 *   older than STALL_MS, and the Claude session it names has no process any
 *   more. Then AUTONOMOUS-STALLED.txt names the last heartbeat, and
 *   `claude -p "BURN_RESUME: …"` is started in its project: at most
 *   RELAUNCH_MAX times without a task landing in between, not before a used-up
 *   5-hour window is back, never beside a session that is open in the project,
 *   and never when the run was started with the resume off or the PC is to go
 *   off. The `prompt.burn.resume` hook turns that
 *   prompt into the resume. A paused run waits for its window and belongs to
 *   burn-resume.js. No model tokens here; nothing throws.
 *
 * CLI: burn-guard.js [arm] [--dry-run]   (stdout: one JSON object)
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const ba = require('./burn-activity.js');
const { readStateFile, isOpenRun } = require('../hooks/lib/burn-state');

/** A lane may work for an hour without a gate call; its session is alive then, which is checked as well. */
const STALL_MS = 45 * 60_000;
const GUARD_EVERY_MIN = 15;
const RELAUNCH_MAX = 2;
/** From here on a start before the window's reset would only hit the limit again. */
const WINDOW_FULL_PCT = 85;
const STALLED_FILE = 'AUTONOMOUS-STALLED.txt';
const MARK_FILE = 'BURN-GUARD.json';

const jobName = () => `burn-guard-${String(os.hostname()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'pc'}`;

/**
 * Who is alive: the ids of the sessions with a process and the folders they are open in. Null when a record of a
 * running process cannot be read: that one may be the burn, and a living burn must never get a second conductor.
 */
function whoLives(dir = path.join(os.homedir(), '.claude', 'sessions')) {
  try {
    const { readRecords, pidAlive } = require('./sessions-active.js');
    for (const n of fs.readdirSync(dir)) {
      if (!/^\d+\.json$/.test(n) || !pidAlive(Number(n.slice(0, -5)))) continue;
      const r = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
      if (!r || typeof r.sessionId !== 'string') return null;
    }
    const records = readRecords(dir, { bootMs: Date.now() - os.uptime() * 1000 });
    return { ids: new Set(records.flatMap((r) => [r.sessionId, r.hostSessionId].filter(Boolean))), cwds: records.map((r) => r.cwd).filter(Boolean) };
  } catch {
    return null;
  }
}

const norm = (p) => path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Is a session open in this project? One in a worktree below it works on something else. */
function openIn(project, cwds) {
  const root = norm(project);
  return (cwds || []).map(norm).some((c) => c === root || (c.startsWith(`${root}/`) && !c.slice(root.length).startsWith('/.claude/worktrees/')));
}

/** The open burns of this PC, one per state file. A state file that is gone or finished is no open burn. */
function openBurns(file) {
  const a = ba.read(file);
  const out = new Map();
  for (const s of [...Object.values((a && a.sessions) || {}), ...((a && a.leftOpen) || [])]) {
    if (!s || !s.state || out.has(s.state)) continue;
    const state = readStateFile(s.state);
    if (state && state.status !== 'finished' && isOpenRun(state)) out.set(s.state, { state, project: s.project || path.dirname(s.state) });
  }
  return [...out.values()];
}

/** Is this burn dead? `alive`: ids of sessions with a process, null when that cannot be told (then never). */
function isDead(state, now, alive) {
  if (!['running', 'draining'].includes(state.status) || !alive) return false;
  const beat = Date.parse(state.heartbeatAt);
  return Number.isFinite(beat) && now - beat >= STALL_MS && !!state.sessionId && !alive.has(state.sessionId);
}

/**
 * What was tried since the last task ended. Not since the last heartbeat: a relaunched run beats once when it takes
 * over, and one that then dies again would be started without end.
 */
function readMark(dir, state) {
  const progress = (state.done || []).length + (state.failed || []).length;
  const plan = state.plan || {};
  const startedAt = plan.firstStartedAt || plan.startedAt || null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(dir, MARK_FILE), 'utf8'));
    if (m && m.startedAt === startedAt && m.progress === progress) return m;
  } catch { /* nothing tried yet */ }
  return { startedAt, progress, tries: 0 };
}

/** The reset of a 5-hour window that is used up (or that already ate a start), ms; null: nothing to wait for. */
function windowBack(state, mark, now) {
  const b = state.budgetAt || {};
  const at = Date.parse(b.sessionResetAt);
  return Number.isFinite(at) && at > now && (Number(b.sessionPct) >= WINDOW_FULL_PCT || mark.tries > 0) ? at : null;
}

function note({ state, now, relaunch }) {
  const when = (v) => new Date(v).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
  return [
    `Der Burn in diesem Ordner lebt nicht mehr: letztes Lebenszeichen ${when(state.heartbeatAt)} (${state.heartbeatAt}), geprüft ${when(now)}.`,
    'Seine Claude-Session läuft nicht mehr, ohne dass der Burn fertig wurde.',
    relaunch,
    'Offene Arbeit und Branches stehen in BURN-STATE.json. "weiter" in einer Session dieses Ordners setzt ihn fort.',
    '',
  ].join('\n');
}

/**
 * One look at every open burn.
 * @param {{file?:string, now?:number, alive?:{ids:Set<string>, cwds:string[]}|null, launch?:Function, unregister?:Function, dryRun?:boolean}} [o]
 * @returns {Promise<{ok:boolean, open:number, dead:string[], launched:string[], removed:boolean}>}
 */
async function run({ file = ba.activityFile(), now = Date.now(), alive = whoLives(), launch, unregister, rearm = arm, dryRun = false, name = jobName() } = {}) {
  const open = openBurns(file);
  const dead = [];
  const launched = [];
  for (const { state, project } of open) {
    if (!isDead(state, now, alive && alive.ids)) continue;
    dead.push(project);
    if (dryRun) continue;
    const mark = readMark(project, state);
    const off = (state.resume && state.resume.auto === 'off') || (state.target && state.target.pc === 'off');
    let relaunch = 'Er wurde nicht neu gestartet: Beim Start war kein automatisches Weitermachen gewünscht.';
    const back = windowBack(state, mark, now);
    if (!off && openIn(project, alive.cwds)) relaunch = 'Er wurde nicht neu gestartet: In diesem Ordner ist eine Claude-Session offen.';
    else if (!off && mark.tries >= RELAUNCH_MAX) relaunch = `${mark.tries} Neustarts haben ihn nicht zurückgebracht; es wird keiner mehr versucht.`;
    else if (!off && back) relaunch = `Er wird neu gestartet, sobald das 5h-Fenster zurück ist (${new Date(back).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' })}).`;
    else if (!off) {
      mark.tries += 1;
      // Written before the start: a guard that dies in between must not start it without end.
      try { fs.writeFileSync(path.join(project, MARK_FILE), JSON.stringify(mark)); } catch { continue; }
      const ok = await (launch || require('./burn-resume.js').launch)(project);
      if (ok) launched.push(project);
      relaunch = ok ? `Neustart ${mark.tries} von ${RELAUNCH_MAX} ist angestoßen.` : `Neustart ${mark.tries} von ${RELAUNCH_MAX} ist fehlgeschlagen (claude nicht startbar).`;
    }
    try { fs.writeFileSync(path.join(project, STALLED_FILE), note({ state, now, relaunch })); } catch { /* folder not writable */ }
  }
  let removed = false;
  if (!open.length && !dryRun) {
    try { removed = (unregister || ((n) => require('./lib/scheduler.js').unregisterJob(n)))(name).ok === true; } catch { /* the next look tries again */ }
    // A burn that started in between found the job there and relies on it.
    if (removed && openBurns(file).length) removed = !(rearm({ now }).armed === true);
  }
  return { ok: true, open: open.length, dead, launched, removed };
}

/** Register the repeating job; one per PC, a second burn finds it there. */
function arm({ now = Date.now(), io = {}, command, name = jobName() } = {}) {
  try {
    const sched = require('./lib/scheduler.js');
    if (sched.isRegistered(name, io) === true) return { armed: true, name, everyMin: GUARD_EVERY_MIN, reused: true };
    const cmd = command || sched.launcherCommand({ name, script: 'scripts/burn-guard.js', home: os.homedir(), pluginRoot: path.join(__dirname, '..') });
    const reg = sched.registerJob({ name, schedule: { kind: 'every', minutes: GUARD_EVERY_MIN, at: now + GUARD_EVERY_MIN * 60_000 }, command: cmd }, io);
    return reg.ok ? { armed: true, name, everyMin: GUARD_EVERY_MIN } : { armed: false, error: reg.reason || reg.detail || 'job not registered' };
  } catch (err) {
    return { armed: false, error: String((err && err.message) || err) };
  }
}

/** A test or a dry run (pinned clock, own activity or usage file) never touches the machine's scheduler. */
const isDryEnv = (env = process.env) => !!(env.VITEST || env.DEVOPS_BURN_NOW || env.DEVOPS_BURN_ACTIVITY || env.DEVOPS_BURN_USAGE_FILE);

module.exports = { WINDOW_FULL_PCT, whoLives, openIn, STALL_MS, GUARD_EVERY_MIN, RELAUNCH_MAX, STALLED_FILE, MARK_FILE, jobName, openBurns, isDead, run, arm, isDryEnv };

if (require.main === module) {
  const print = (r) => process.stdout.write(`${JSON.stringify(r)}\n`);
  const failed = (err) => print({ ok: false, error: String((err && err.message) || err) });
  if (process.argv[2] === 'arm') print(isDryEnv() ? { armed: false, error: 'dry run' } : arm());
  else run({ dryRun: process.argv.includes('--dry-run') }).then(print, failed);
}
