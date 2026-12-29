#!/usr/bin/env node
/**
 * @script burn-activity
 * @version 0.1.0
 * @plugin devops
 * @description One burn ACTIVITY per machine: every `/do-run burn` session that
 *   runs on this PC at the same time registers here, so the sessions can
 *   coordinate without talking to each other:
 *
 *   - **The PC question is asked once.** The first burn session asks "PC
 *     danach" and records the answer (or the default after the one-minute
 *     autostart); every later session of the same activity reads it and asks
 *     nothing. An explicit answer replaces a default, never the other way.
 *   - **Fair share.** `burn-plan.js gate` heartbeats here and reads how many
 *     burn sessions are live, so the lanes that fill a 5-hour window are split
 *     between them instead of every session planning for the whole account.
 *   - **Burn vs. everything else.** The gate needs to know which working
 *     sessions are NOT burns (they get priority): `foreignSessions()` is
 *     `sessions-active.js` minus the sessions registered here.
 *   - **No shutdown between two windows.** A burn that paused for a 5-hour
 *     window (or was stopped by the limit with its resume cron pending) is
 *     idle to `sessions-active.js`; `pendingBurns()` reports it as work that
 *     comes back, so the shutdown watcher waits for it.
 *
 *   State: `~/.claude/burn-activity.json` (env DEVOPS_BURN_ACTIVITY), written
 *   atomically under `<file>.lock` (the burn state's own lock implementation).
 *
 *   An activity is LIVE while at least one registered session is live, or for
 *   GRACE_MS after the last one ended (a second burn started right after the
 *   first one finished still belongs to the same evening). A session is live
 *   when it has not finished, its Claude process still exists and it either
 *   beat recently or waits for a resume that is not overdue.
 *
 * CLI (stdout: one JSON object):
 *   burn-activity.js join    --session=ID [--state=<BURN-STATE.json>] [--project=<dir>]
 *       → { ok, id, fresh, pc, hardness, peers, askPc }   askPc: this session asks the PC question
 *   burn-activity.js pc      [--set=off|on --source=answer|default|preset] [--quote="<the user's words>"] [--session=ID]
 *       `--set=on --source=answer` needs --quote with the user's own words naming
 *       the PC ("PC anlassen", "bleibt an", option 2 of the question). Without
 *       one it is recorded as `preset` (`downgraded` in the output) and stops
 *       no shutdown watcher; while a watcher is armed a non-answer "on" is kept off.
 *   burn-activity.js hardness [--set=expiring|all --source=answer|default|preset] [--session=ID]
 *   burn-activity.js leave   --session=ID
 *   burn-activity.js arm-resume --session=ID --task=<scheduled job> --fire-at=ISO
 *       records the OS-level resume trigger (one owner per PC); counts only while the job is registered.
 *       The gate lets the burn run to 100 % of the window only while it is armed and no working session is present.
 *   burn-activity.js arm-resume-os --session=ID [--at=<window reset ISO>]
 *       (--at defaults to the reset in usage-live.json) registers the one-shot OS job `burn-resume-<pc>` (scripts/burn-resume.js) a few minutes after --at,
 *       then records it; a live trigger is reused (one owner per PC). Records nothing when the job cannot be registered.
 *   burn-activity.js resume-armed
 *   burn-activity.js status
 *   Env: DEVOPS_BURN_ACTIVITY, DEVOPS_BURN_NOW (fixed clock for dry runs).
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSION = 1;
/** A running session that did not beat for this long is gone (the gate beats at every spawn decision). */
const BEAT_FRESH_MS = 2 * 3_600_000;
/** …and this long while its process exists and it had lanes busy at its last beat: one long task calls no gate for hours. */
const BEAT_BUSY_MS = 6 * 3_600_000;
/** Only a session that is really working counts as non-burn work the burn yields to. */
const FOREIGN_WHY = new Set(['working', 'tasks']);
/** A resume this far past its time has fired or never will (the app was closed). */
const RESUME_OVERDUE_MS = 45 * 60_000;
const RESUME_JOB_PREFIX = 'burn-resume';   // the only job names a resume trigger may name (#1401)
const RESUME_MAX_AHEAD_MS = 6 * 3600_000;  // a 5-hour window never resets later than this
/** After the last session ended the activity still counts as the same one this long. */
const GRACE_MS = 30 * 60_000;
/** Somebody is asking the PC question right now: nobody else asks for this long. */
const ASK_CLAIM_MS = 4 * 60_000;
const PC_CHOICES = new Set(['off', 'on']);
const HARDNESS_CHOICES = new Set(['expiring', 'all']);
const SOURCES = new Set(['answer', 'default', 'preset', 'watcher']);
/**
 * A stronger source replaces a weaker one. `answer` is the user's explicit
 * word about the PC (a reply to the question, "PC anlassen" in a prompt);
 * `preset` is read out of a prompt ("gute Nacht", "bin gleich wieder da").
 * Of two words of the same kind the later one counts; a default or a
 * watcher never replaces its like.
 */
const USER_SOURCES = new Set(['answer', 'preset']);
const SOURCE_RANK = { default: 0, watcher: 1, preset: 2, answer: 3 };
/**
 * The user's words that really say "keep the PC on" — or pick option 2 of the
 * PC question. A burn session once read "mach die 100 % voll" as "PC
 * anlassen", recorded it as an answer and so stopped the bedtime watcher the
 * user had armed minutes before (2026-12-12): an answer now has to show them.
 */
const KEEP_ON_RE = /an\s?lassen|lass\s+(ihn|es|den\s+(pc|rechner|computer))\s+an\b|anbleiben|bleibt\s+an|nicht\s+aus(machen|schalten)\b|nicht\s+(herunter|runter)\s?fahren|keep\s+(it|the\s+(pc|computer|machine))\s+on|leave\s+(it|the\s+(pc|computer|machine))\s+on|don'?t\s+shut|no\s+shutdown|^\s*(2|option\s*2|🟢.*)\s*[.!]?\s*$/i;
// "PC nicht anlassen" contains "anlassen": negated keep-on phrases are cut out before the match.
const NEGATED_KEEP_ON_RE = /\b(nicht|nie(mals)?)\s+(mehr\s+)?(an\s?lassen|anbleiben|an\s+bleiben)|\b(don'?t|do\s+not|never)\s+(keep|leave)\s+(it|the\s+(pc|computer|machine))\s+on/gi;
const quotesKeepOn = (quote) => typeof quote === 'string' && KEEP_ON_RE.test(quote.replace(NEGATED_KEEP_ON_RE, ' '));

const activityFile = (env = process.env) => env.DEVOPS_BURN_ACTIVITY || path.join(os.homedir(), '.claude', 'burn-activity.json');

function clockMs(env = process.env) {
  const fixed = env.DEVOPS_BURN_NOW;
  if (fixed) {
    const n = /^\d+$/.test(fixed) ? Number(fixed) : Date.parse(fixed);
    if (Number.isFinite(n)) return n;
  }
  return Date.now();
}

const iso = (ms) => new Date(ms).toISOString();
const ms = (v) => { const n = Date.parse(v); return Number.isFinite(n) ? n : NaN; };

function read(file = activityFile()) {
  try {
    const a = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return a && typeof a === 'object' && !Array.isArray(a) && a.sessions && typeof a.sessions === 'object' ? a : null;
  } catch {
    return null;
  }
}

/** The ids of every Claude session whose process exists (`~/.claude/sessions/<pid>.json`), or null when unknown. */
function liveSessionIds(home = path.join(os.homedir(), '.claude')) {
  try {
    const dir = path.join(home, 'sessions');
    if (!fs.existsSync(dir)) return null;
    const { readRecords } = require('./sessions-active.js');
    const ids = new Set();
    for (const r of readRecords(dir, { bootMs: Date.now() - os.uptime() * 1000 })) {
      ids.add(r.sessionId);
      if (r.hostSessionId) ids.add(r.hostSessionId);
    }
    return ids;
  } catch {
    return null;
  }
}

/**
 * Is this registered session still part of the burn? Pure.
 * @param {object} e the session entry
 * @param {number} now
 * @param {Set<string>|null} alive ids of sessions whose process exists; null = unknown (time rules only)
 * @param {string} [id] the entry's session id
 */
function sessionLive(e, now, alive, id) {
  if (!e || e.status === 'finished') return false;
  if (alive && id && !alive.has(id)) return false;
  const resumeAt = ms(e.resumeAt);
  if (Number.isFinite(resumeAt) && now <= resumeAt + RESUME_OVERDUE_MS) return true;
  const beat = ms(e.heartbeatAt);
  // A session that is known to exist and was working at its last beat is
  // still working: its peers must keep counting its lanes.
  const working = !!(alive && id && alive.has(id)) && e.status !== 'paused' && Number.isFinite(e.lanesBusy) && e.lanesBusy > 0;
  return Number.isFinite(beat) && now - beat <= (working ? BEAT_BUSY_MS : BEAT_FRESH_MS);
}

function liveSessions(a, now, alive) {
  if (!a) return [];
  return Object.entries(a.sessions).filter(([id, e]) => sessionLive(e, now, alive, id)).map(([id, e]) => ({ id, ...e }));
}

/** Is the activity itself still the current one? Pure. */
function activityLive(a, now, alive) {
  if (!a) return false;
  if (liveSessions(a, now, alive).length) return true;
  const last = Math.max(0, ...Object.values(a.sessions).map((e) => Math.max(ms(e.heartbeatAt) || 0, ms(e.endedAt) || 0)), ms(a.updatedAt) || 0);
  return last > 0 && now - last <= GRACE_MS;
}

function fresh(now) {
  return { version: VERSION, id: `ba-${iso(now).replace(/[:.]/g, '').slice(0, 15)}`, startedAt: iso(now), updatedAt: iso(now), pc: null, ask: null, hardness: null, sessions: {} };
}

/** A new activity that still names the runs the old one left open: the burn guard looks after them (#1440). */
function follow(a, now) {
  const { readStateFile, isOpenRun } = require('../hooks/lib/burn-state');
  const leftOpen = new Map();
  for (const s of a ? [...Object.values(a.sessions), ...(Array.isArray(a.leftOpen) ? a.leftOpen : [])] : []) {
    if (!s || !s.state || leftOpen.has(s.state)) continue;
    const state = readStateFile(s.state);
    if (state && state.status !== 'finished' && isOpenRun(state)) leftOpen.set(s.state, { state: s.state, project: s.project || null });
  }
  return { ...fresh(now), ...(leftOpen.size ? { leftOpen: [...leftOpen.values()] } : {}) };
}

/**
 * A decision (`pc`, `hardness`): the stronger source wins. At the same
 * strength the user's own later word replaces the earlier one ("doch
 * anlassen"); a default or a watcher keeps what is there. Pure.
 */
function decide(current, next) {
  if (!current) return { value: next, changed: true };
  const a = SOURCE_RANK[next.source] ?? 0;
  const b = SOURCE_RANK[current.source] ?? 0;
  const wins = a > b || (a === b && USER_SOURCES.has(next.source));
  return wins ? { value: next, changed: current.choice !== next.choice } : { value: current, changed: false };
}

/** Is the standing "PC aus" watcher armed? Then that decision was taken already tonight. */
function watcherArmed() {
  try {
    const s = require('./bedtime-shutdown.js').status();
    return !!(s && s.armed);
  } catch {
    return false;
  }
}

function locked(file, fn) {
  const { withStateLock, writeJsonAtomic } = require('./burn-plan.js');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withStateLock(file, () => fn((a) => writeJsonAtomic(file, a)));
}

/**
 * Register a burn session. A stale activity is replaced by a new one (new id,
 * no PC answer) — that is what "once per burn activity" means.
 */
function join({ session, state, project, now = clockMs(), file = activityFile(), alive = liveSessionIds(), watcher = watcherArmed } = {}) {
  if (!session) throw new Error('join needs --session');
  return locked(file, (write) => {
    let a = read(file);
    const isFresh = !activityLive(a, now, alive);
    if (isFresh) a = follow(a, now);
    const prev = a.sessions[session] || {};
    a.sessions[session] = {
      ...prev,
      state: state || prev.state || null,
      project: project || prev.project || null,
      joinedAt: prev.joinedAt || iso(now),
      heartbeatAt: iso(now),
      status: 'running',
      endedAt: null,
    };
    // An armed shutdown watcher is a standing "PC aus" of this evening.
    if (!a.pc && watcher()) a.pc = { choice: 'off', by: 'bedtime-shutdown', at: iso(now), source: 'watcher' };
    const claim = a.ask && now - ms(a.ask.at) <= ASK_CLAIM_MS && a.ask.by !== session ? a.ask : null;
    const askPc = !a.pc && !claim;
    if (askPc) a.ask = { by: session, at: iso(now) };
    a.updatedAt = iso(now);
    write(a);
    const peers = liveSessions(a, now, alive).filter((s) => s.id !== session).length;
    return { ok: true, id: a.id, fresh: isFresh, pc: a.pc, hardness: a.hardness, peers, askPc, askedBy: claim ? claim.by : null };
  });
}

function setDecision(key, choices, { set, source = 'answer', quote, session, now = clockMs(), file = activityFile(), alive = liveSessionIds(), stopWatcher, watcher } = {}) {
  // Only the machine's own activity file may stop the machine's watcher — never a dry run or a test on another file.
  const own = !process.env.DEVOPS_BURN_ACTIVITY && file === activityFile();
  const stop = stopWatcher || (own ? cancelWatcher : () => false);
  const armed = watcher || (own ? watcherArmed : () => false);
  if (set === undefined) {
    const a = read(file);
    return { ok: true, [key]: a ? a[key] : null };
  }
  if (!choices.has(set)) throw new Error(`--set must be ${[...choices].join('|')}, got "${set}"`);
  if (!SOURCES.has(source)) throw new Error(`--source must be ${[...SOURCES].join('|')}, got "${source}"`);
  // "PC an" as an answer needs the user's words: an inference from a prompt
  // is a preset, whatever the caller called it.
  const downgraded = key === 'pc' && set === 'on' && source === 'answer' && !quotesKeepOn(quote);
  if (downgraded) source = 'preset';
  return locked(file, (write) => {
    // Yesterday's activity decides nothing today: a decision recorded before
    // the first `join` of the evening starts the new activity itself.
    let a = read(file);
    if (!activityLive(a, now, alive)) a = fresh(now);
    // An armed shutdown watcher is somebody's "PC aus" of tonight: only the
    // user's explicit word turns it into "on".
    if (key === 'pc' && set === 'on' && source !== 'answer' && armed()) {
      // Record the watcher's standing "off" when nothing is recorded yet, so a
      // later join reads it instead of asking the PC question again.
      if (!a.pc) {
        a.pc = { choice: 'off', by: 'bedtime-shutdown', at: iso(now), source: 'watcher' };
        a.ask = null;
        a.updatedAt = iso(now);
        write(a);
      }
      return { ok: true, pc: a.pc, changed: false, kept: true, watcherKept: true, ...(downgraded ? { downgraded: { from: 'answer', reason: 'no-explicit-quote' } } : {}) };
    }
    const r = decide(a[key], { choice: set, by: session || null, at: iso(now), source });
    a[key] = r.value;
    if (key === 'pc') a.ask = null;
    a.updatedAt = iso(now);
    write(a);
    const out = { ok: true, [key]: a[key], changed: r.changed, kept: a[key].choice !== set, ...(downgraded ? { downgraded: { from: 'answer', reason: 'no-explicit-quote' } } : {}) };
    // "PC anlassen" from the user while a shutdown watcher waits (a default
    // taken a minute earlier, another session's start): the watcher goes —
    // in code, so no session has to remember it. Only on the explicit word:
    // a phrase read out of a prompt never stops a shutdown somebody ordered.
    if (key === 'pc' && a.pc.choice === 'on' && source === 'answer') {
      try { out.watcherCancelled = !!stop(); } catch { out.watcherCancelled = false; }
    }
    return out;
  });
}

/** Stop the standing "PC aus" watcher, if one is armed. @returns {boolean} whether one was stopped */
function cancelWatcher() {
  const bs = require('./bedtime-shutdown.js');
  const s = bs.status();
  if (!s || !s.armed) return false;
  return !!bs.cancel().cancelled;
}

const pc = (o) => setDecision('pc', PC_CHOICES, o);
const hardness = (o) => setDecision('hardness', HARDNESS_CHOICES, o);

/**
 * Heartbeat from the gate: what this session is doing, and how many burn
 * sessions share the account right now. Never throws — coordination is an
 * optimisation, the burn runs without it.
 * @returns {{ sessions: number, running: number, peerBusyLanes: number, pc: object|null, hardness: object|null }}
 */
function beat({ session, status, lanes, lanesBusy, queue, resumeAt, state, now = clockMs(), file = activityFile(), alive = liveSessionIds() } = {}) {
  const alone = { sessions: 1, running: 1, peerBusyLanes: 0, pc: null, hardness: null };
  if (!session) return alone;
  try {
    return locked(file, (write) => {
      let a = read(file);
      if (!activityLive(a, now, alive)) a = follow(a, now);
      const prev = a.sessions[session] || { joinedAt: iso(now) };
      const done = status === 'finished';
      a.sessions[session] = {
        ...prev,
        ...(state ? { state } : {}),
        heartbeatAt: iso(now),
        status: status || prev.status || 'running',
        lanes: Number.isFinite(lanes) ? lanes : prev.lanes ?? null,
        lanesBusy: Number.isFinite(lanesBusy) ? lanesBusy : prev.lanesBusy ?? null,
        queue: Number.isFinite(queue) ? queue : prev.queue ?? null,
        resumeAt: resumeAt === undefined ? prev.resumeAt ?? null : resumeAt,
        endedAt: done ? iso(now) : null,
      };
      a.updatedAt = iso(now);
      write(a);
      const live = liveSessions(a, now, alive);
      const spending = live.filter((s) => s.status === 'running' || s.status === 'draining');
      return {
        sessions: Math.max(1, live.length),
        // A paused session spends nothing: the running ones share the window.
        running: Math.max(1, spending.length),
        // What the OTHER burn sessions have in flight — the measured window rate is per busy lane of all of them.
        peerBusyLanes: spending.filter((s) => s.id !== session).reduce((n, s) => n + (Number.isFinite(s.lanesBusy) ? s.lanesBusy : 0), 0),
        pc: a.pc,
        hardness: a.hardness,
      };
    });
  } catch {
    return alone;
  }
}

function leave({ session, now = clockMs(), file = activityFile() } = {}) {
  if (!session) throw new Error('leave needs --session');
  return locked(file, (write) => {
    const a = read(file);
    if (!a || !a.sessions[session]) return { ok: true, left: false };
    a.sessions[session] = { ...a.sessions[session], status: 'finished', resumeAt: null, endedAt: iso(now), heartbeatAt: iso(now) };
    a.updatedAt = iso(now);
    write(a);
    return { ok: true, left: true, remaining: liveSessions(a, now, null).length };
  });
}

/** Ids of every session registered in the live activity (finished ones included — they are not foreign either). */
function burnSessionIds({ now = clockMs(), file = activityFile(), alive = null } = {}) {
  const a = read(file);
  return activityLive(a, now, alive) ? new Set(Object.keys(a.sessions)) : new Set();
}

/**
 * Burns that are idle now and come back by themselves: paused for a window,
 * or stopped by the limit with a resume pending (a running burn names its
 * window's resume time at every gate call, so a hard stop is covered too).
 * The shutdown watcher treats them as active sessions.
 * @returns {Array<{ id: string, name: string, why: string, detail: string }>}
 */
function pendingBurns({ now = clockMs(), file = activityFile(), alive = liveSessionIds() } = {}) {
  const a = read(file);
  if (!a) return [];
  const out = [];
  for (const s of liveSessions(a, now, alive)) {
    const resumeAt = ms(s.resumeAt);
    if (!Number.isFinite(resumeAt) || now > resumeAt + RESUME_OVERDUE_MS) continue;
    const d = new Date(resumeAt);
    const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const project = s.project ? require('./sessions-active.js').projectOf(String(s.project)) : '';
    out.push({ id: s.id, hostId: '', name: project || 'Burn', project, why: 'burn-pause', detail: hhmm });
  }
  return out;
}

/** Ids of live sessions that are not a person's own session (a headless `claude -p` child, an SDK run). */
function headlessIds(home = path.join(os.homedir(), '.claude')) {
  const ids = new Set();
  try {
    const { readRecords } = require('./sessions-active.js');
    for (const r of readRecords(path.join(home, 'sessions'), { bootMs: Date.now() - os.uptime() * 1000 })) {
      if (typeof r.kind === 'string' && r.kind && r.kind !== 'interactive') { ids.add(r.sessionId); if (r.hostSessionId) ids.add(r.hostSessionId); }
    }
  } catch { /* unknown: nothing is taken out */ }
  return ids;
}

/**
 * Working sessions that are not burns — they have priority over every burn.
 * Counted: a person's session that is working right now or has background
 * work open. Not counted: registered burn sessions, a session that only waits
 * (a question, a wake-up), and headless children — the evals and `claude -p`
 * runs a burn starts itself must not make it yield to its own work.
 * @returns {{ count: number, names: string[] }}
 */
function foreignSessions({ session, now = clockMs(), file = activityFile(), check, headless = headlessIds } = {}) {
  try {
    const run = check || ((o) => require('./sessions-active.js').check(o));
    const burns = burnSessionIds({ now, file });
    const skip = headless();
    const active = run({ selfIds: [session].filter(Boolean) }).active
      .filter((s) => FOREIGN_WHY.has(s.why) && !burns.has(s.id) && !(s.hostId && burns.has(s.hostId)) && !skip.has(s.id));
    return { count: active.length, names: active.slice(0, 6).map((s) => s.name) };
  } catch {
    return { count: 0, names: [] };
  }
}

function status({ now = clockMs(), file = activityFile(), alive = liveSessionIds() } = {}) {
  const a = read(file);
  if (!a) return { ok: true, exists: false, live: false };
  const live = liveSessions(a, now, alive);
  return {
    ok: true, exists: true, live: activityLive(a, now, alive), id: a.id, startedAt: a.startedAt,
    pc: a.pc, hardness: a.hardness,
    sessions: live.map((s) => ({ id: s.id, project: s.project, status: s.status, lanes: s.lanes, lanesBusy: s.lanesBusy, resumeAt: s.resumeAt, heartbeatAt: s.heartbeatAt })),
    pending: pendingBurns({ now, file, alive }),
  };
}

const resumeNameOk = (n) => typeof n === 'string' && n.startsWith(RESUME_JOB_PREFIX);
/** A one-shot trigger is spent once its fire time has passed, and never lies more than 6 h ahead. */
const triggerLive = (t, now) => ms(t.fireAt) > now && ms(t.fireAt) <= now + RESUME_MAX_AHEAD_MS;

/**
 * The OS-level resume trigger of this activity (#1401): a scheduled job that
 * no model owns, armed BEFORE the 5-hour limit, so a burn may run to 100 %.
 * One owner per PC: the first session that arms it owns it, every later
 * `arm` while the trigger is live only reports the owner (idempotent).
 * The record counts only while the named job really exists in the OS
 * scheduler (`registered(name)` true) and its fire time has not passed (a fired one-shot is spent).
 */
function armResume({ session, name, fireAt, now = clockMs(), file = activityFile(), registered } = {}) {
  if (!session || !name || !Number.isFinite(ms(fireAt))) throw new Error('arm-resume needs --session, --task and --fire-at');
  if (!resumeNameOk(name)) return { ok: false, armed: false, error: `resume job name must start with ${RESUME_JOB_PREFIX}` };
  if (ms(fireAt) > now + RESUME_MAX_AHEAD_MS) return { ok: false, armed: false, error: 'fire-at is more than 6 h ahead' };
  const isReg = registered || ((n) => require('./lib/scheduler.js').isRegistered(n));
  return locked(file, (write) => {
    const a = read(file) || fresh(now);
    const cur = a.resumeTrigger;
    const liveCur = cur && triggerLive(cur, now) && isReg(cur.name) === true;
    if (liveCur) return { ok: true, armed: true, owner: cur.owner === session, ownerSession: cur.owner, name: cur.name, fireAt: cur.fireAt };
    if (isReg(name) !== true) return { ok: false, armed: false, error: `scheduled job ${name} is not registered` };
    a.resumeTrigger = { owner: session, name, fireAt: iso(ms(fireAt)), armedAt: iso(now) };
    a.updatedAt = iso(now);
    write(a);
    return { ok: true, armed: true, owner: true, ownerSession: session, name, fireAt: a.resumeTrigger.fireAt };
  });
}

/** Is a live OS resume trigger armed for this activity? Never throws. */
function resumeArmed({ now = clockMs(), file = activityFile(), registered } = {}) {
  try {
    const a = read(file);
    const t = a && a.resumeTrigger;
    // A relaunch retry fires minutes from now, not after the next limit.
    if (!t || t.retry || !triggerLive(t, now) || !resumeNameOk(t.name)) return false;
    const isReg = registered || ((n) => require('./lib/scheduler.js').isRegistered(n));
    return isReg(t.name) === true;
  } catch {
    return false;
  }
}

/** Drop the trigger record (the one-shot fired or is gone). */
function clearResume({ now = clockMs(), file = activityFile() } = {}) {
  return locked(file, (write) => {
    const a = read(file);
    if (!a || !a.resumeTrigger) return { ok: true, cleared: false };
    delete a.resumeTrigger;
    a.updatedAt = iso(now);
    write(a);
    return { ok: true, cleared: true };
  });
}

const RESUME_FIRE_BUFFER_MS = 3 * 60_000; // past the reset boundary, budget is truly back
const resumeJobName = () => `${RESUME_JOB_PREFIX}-${String(os.hostname()).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'pc'}`;

/**
 * Register the one-shot OS resume job at the window reset and record it (#1401).
 * A live trigger is reused (one owner per PC). Registration failure or an
 * unsupported platform records nothing, so the gate keeps its 97/99 caps.
 * @param {{session:string, at:string, command?:string[], io?:object}} o  io: {platform, run} for the scheduler
 */
function armResumeOs({ session, at, now = clockMs(), file = activityFile(), command, io = {}, name = resumeJobName(), retry = 0 } = {}) {
  if (!session || !Number.isFinite(ms(at))) throw new Error('arm-resume-os needs --session and --at');
  const sched = require('./lib/scheduler.js');
  const registered = (n) => sched.isRegistered(n, io);
  const fireAt = ms(at) + RESUME_FIRE_BUFFER_MS;
  const bad = fireAt <= now ? 'the window reset is already past' : fireAt > now + RESUME_MAX_AHEAD_MS ? 'fire-at is more than 6 h ahead' : null;
  return locked(file, (write) => {
    const a = read(file) || fresh(now);
    const cur = a.resumeTrigger;
    if (cur && triggerLive(cur, now) && resumeNameOk(cur.name) && registered(cur.name) === true) {
      return { ok: true, armed: true, owner: cur.owner === session, ownerSession: cur.owner, name: cur.name, fireAt: cur.fireAt, reused: true };
    }
    if (bad) return { ok: false, armed: false, error: bad };
    const cmd = command || sched.launcherCommand({ name, script: 'scripts/burn-resume.js', home: os.homedir(), pluginRoot: path.join(__dirname, '..') });
    const reg = sched.registerJob({ name, schedule: { kind: 'once', at: fireAt }, command: cmd }, io);
    if (!reg.ok) return { ok: false, armed: false, error: reg.reason || reg.detail || 'job not registered' };
    a.resumeTrigger = { owner: session, name, fireAt: iso(fireAt), armedAt: iso(now), ...(retry ? { retry } : {}) };
    a.updatedAt = iso(now);
    try {
      write(a);
    } catch (err) {
      sched.unregisterJob(name, io); // only the job this call just created
      throw err;
    }
    return { ok: true, armed: true, owner: true, ownerSession: session, name, fireAt: a.resumeTrigger.fireAt };
  });
}

/** The running window's reset from the usage snapshot (`usage-live.json`), age-corrected; null when unknown. */
function windowResetIso(now = clockMs(), file = path.join(os.homedir(), '.claude', 'usage-live.json')) {
  try {
    const u = JSON.parse(fs.readFileSync(file, 'utf8'));
    const min = u && u.session && u.session.resetInMinutes;
    const ts = ms(u && u.timestamp);
    if (!Number.isFinite(min) || !Number.isFinite(ts) || ts > now) return null;
    const at = ts + min * 60_000;
    return at > now ? iso(at) : null;
  } catch {
    return null;
  }
}

function parseArgs(argv) {
  const opts = {};
  for (const a of argv) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) opts[m[1]] = m[2] === undefined ? true : m[2];
  }
  return opts;
}

function cli(argv) {
  const [cmd, ...rest] = argv;
  const o = parseArgs(rest);
  const session = typeof o.session === 'string' ? o.session : (process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || null);
  const str = (v) => (typeof v === 'string' ? v : undefined);
  switch (cmd) {
    case 'join': return join({ session, state: str(o.state), project: str(o.project) || process.cwd() });
    case 'pc': return pc({ set: str(o.set), source: str(o.source), quote: str(o.quote), session });
    case 'hardness': return hardness({ set: str(o.set), source: str(o.source), session });
    case 'leave': return leave({ session });
    case 'arm-resume': return armResume({ session, name: str(o.task), fireAt: str(o['fire-at']) });
    case 'arm-resume-os': {
      const at = str(o.at) || windowResetIso();
      if (!at) return { ok: false, armed: false, error: 'window reset unknown: pass --at=<ISO>' };
      return armResumeOs({ session, at });
    }
    case 'resume-armed': return { ok: true, armed: resumeArmed() };
    case 'status': return status();
    default: {
      process.stderr.write('usage: burn-activity.js join|pc|hardness|leave|status [--session=ID] …\n');
      return null;
    }
  }
}

module.exports = {
  VERSION, BEAT_FRESH_MS, BEAT_BUSY_MS, RESUME_OVERDUE_MS, GRACE_MS, ASK_CLAIM_MS,
  KEEP_ON_RE, quotesKeepOn, activityFile, read, sessionLive, liveSessions, activityLive, decide,
  liveSessionIds, join, pc, hardness, armResume, armResumeOs, clearResume, windowResetIso, resumeJobName, resumeArmed, beat, leave, burnSessionIds, pendingBurns, foreignSessions, status, cli,
};

if (require.main === module) {
  let code = 0;
  try {
    const res = cli(process.argv.slice(2));
    if (res) process.stdout.write(`${JSON.stringify(res)}\n`);
    else code = 2;
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: String((err && err.message) || err) })}\n`);
    code = 1;
  }
  process.exitCode = code;
}
