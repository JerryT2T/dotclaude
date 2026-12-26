#!/usr/bin/env node
/**
 * @script burn-sim
 * @version 0.2.0
 * @plugin devops
 * @description Token-free dry runs of whole `/do-run burn` runs. A synthetic
 *   account (weekly budget, rolling 5-hour window, other sessions spending in
 *   parallel, a usage scraper that can go blind) drives the REAL decision code
 *   of scripts/burn-plan.js — derivePlan, gate, the state transitions,
 *   applyResume and the resume-check classification — tick by tick.
 *
 *   Every scenario runs twice:
 *   - `current` — the first burn specification (depth-before-breadth, #335),
 *     assumed to be followed faithfully: per-task landing, fixed 5 % reserve,
 *     no 5-hour guard, acting on whatever usage number is cached, "commit
 *     before returning", a resume that looks at commits only, a burn that
 *     silently keeps burning after a limit stop, filler at full depth — and
 *     a run that is over when its queue is done, whatever is left of the
 *     limits;
 *   - `new`     — this implementation: the limits are the targets. The
 *     5-hour window is filled, the queue is refilled round after round, the
 *     burn ends at the week's keep, its horizon, or when nothing is left.
 *
 *   A scenario without `refill` models a fixed queue (`--refill=off`, a
 *   backlog run); with it, each round takes `roundMin` minutes, costs one
 *   small task and returns tasks from the scenario's supply per generator.
 *
 *   Nothing here is a token forecast. The account model uses the same
 *   planning estimates as burn-plan.js (optionally skewed by `trueCost`),
 *   so the comparison is about decisions — who loses work, who over-spends,
 *   who asks — not about absolute percent.
 *
 * Usage: node burn-plan.js simulate [--scenario=NAME | --all] [--text]
 */

'use strict';

const bp = require('./burn-plan');

const TICK_MIN = 5;
const WINDOW_MIN = 300;
const WEEK_MIN = 7 * 24 * 60;
const BASE_MS = Date.parse('2026-09-21T06:00:00.000Z');
const CHECKPOINT_EVERY_MIN = 10;     // new: wip commit at least this often
const RAMP_FRACTION = 0.15;          // a fresh agent on a wip branch re-reads first
const LEGACY_DEPTH = { standard: 1.0, deep: 1.8, max: 2.6 };
const LEGACY_RESERVE_PCT = 5;
const LEGACY_BASE_PCT_PER_LANE_HOUR = 1.5;

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

const core = (id, size, priority = 'P2', extra = {}) => ({ id, task: `${id} (${size})`, size, priority, source: priority === 'P0' ? 'prompt' : 'issue', ...extra });
const filler = (id, size = 'S') => ({ id, task: `${id} filler`, size, priority: 'P4', source: 'discovery' });

const SCENARIOS = {
  'happy-path': {
    description: 'Enough budget and time, one lane. Everything the user asked for lands; nothing is lost.',
    plan: 'Ultra',
    start: { weeklyUsed: 70, weeklyResetMin: 20 * 60, sessionUsed: 10, sessionResetMin: 200 },
    sessionPerWeekly: 6,
    queue: [core('p0', 'M', 'P0'), core('i1', 'M'), core('i2', 'M'), core('i3', 'L')],
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 24 * 60,
  },
  'five-hour-window': {
    description: 'The 5-hour window runs out long before the weekly budget. Old: a hard stop mid-task, one resume, then stuck in the next window. New: pause at 92 %, resume after each reset.',
    plan: 'Ultra',
    start: { weeklyUsed: 55, weeklyResetMin: 30 * 60, sessionUsed: 40, sessionResetMin: 240 },
    sessionPerWeekly: 12,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'L'), core('i3', 'L'), core('i4', 'M'), core('i5', 'M'), core('i6', 'M'), core('i7', 'M')],
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 30 * 60,
  },
  'weekly-stop-other-session': {
    description: 'Another session spends 17 % of the week in one go while the burn runs; the weekly limit hits mid-task. Later the user nudges after the weekly reset.',
    plan: 'Ultra',
    start: { weeklyUsed: 82, weeklyResetMin: 10 * 60, sessionUsed: 5, sessionResetMin: 280 },
    sessionPerWeekly: 4,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'M'), core('i3', 'M')],
    external: [{ atMin: 25, weeklyPct: 17, sessionPct: 10 }],
    resume: { auto: 'continue', autoArmed: false },
    afterStop: { manualAtMin: 11 * 60, choice: 'continue' },
    maxMin: 16 * 60,
  },
  'usage-blind': {
    description: 'The usage scraper goes blind (logged out, cache served) 30 minutes in. Old: keeps spawning on a frozen number until the limit. New: holds, then drains.',
    plan: 'Ultra',
    start: { weeklyUsed: 78, weeklyResetMin: 40 * 60, sessionUsed: 5, sessionResetMin: 290 },
    sessionPerWeekly: 3,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'L'), core('i3', 'L'), core('i4', 'L'), core('i5', 'L'), core('i6', 'L'), core('i7', 'L'), core('i8', 'L'), core('i9', 'L')],
    usageBlindFromMin: 30,
    resume: { auto: 'continue', autoArmed: false },
    maxMin: 40 * 60,
  },
  'multi-lane-drain': {
    description: 'Lots of budget, little time, four lanes of L tasks — and tasks really cost 30 % more than estimated. Old: fixed 5 % reserve, the lanes still in flight overrun it and the limit hits during the drain. New: the reserve covers every busy lane and the over-burn drops lanes.',
    plan: 'Ultra',
    start: { weeklyUsed: 50, weeklyResetMin: 3.5 * 60, sessionUsed: 0, sessionResetMin: 300 },
    sessionPerWeekly: 1,
    queue: Array.from({ length: 16 }, (_, i) => core(i === 0 ? 'p0' : `i${i}`, 'L', i === 0 ? 'P0' : 'P2')),
    laneCap: 4,
    trueCost: 1.3, // the estimates were 30 % too optimistic
    resume: { auto: 'continue', autoArmed: false },
    maxMin: 6 * 60,
  },
  'manual-resume-after-limit': {
    description: 'Work in another session empties the 5-hour window and stops the burn; no auto-resume was chosen. The user comes back after the reset and types "weiter". Old: the burn silently keeps burning. New: asks; the default switches the burn off.',
    plan: 'Ultra',
    start: { weeklyUsed: 60, weeklyResetMin: 40 * 60, sessionUsed: 55, sessionResetMin: 260 },
    sessionPerWeekly: 12,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'M'), filler('f1'), filler('f2'), filler('f3'), filler('f4'), filler('f5', 'M')],
    // The user works in another session meanwhile; that is what empties the window.
    external: [{ atMin: 55, weeklyPct: 3, sessionPct: 40 }],
    resume: { auto: 'continue', autoArmed: false },
    afterStop: { manualAtMin: 7 * 60, choice: 'off' },
    maxMin: 30 * 60,
  },
  'window-pause-manual': {
    description: 'The 5-hour window fills up and no auto-resume was chosen. Old: a hard stop mid-task. New: a pause before the window runs out; hours later the user types "weiter", is asked, and the default switches the burn off.',
    plan: 'Ultra',
    start: { weeklyUsed: 55, weeklyResetMin: 30 * 60, sessionUsed: 40, sessionResetMin: 240 },
    sessionPerWeekly: 12,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'L'), filler('f1'), filler('f2', 'M')],
    resume: { auto: 'continue', autoArmed: false },
    afterStop: { manualAtMin: 6 * 60, choice: 'off' },
    maxMin: 30 * 60,
  },
  'auto-resume-burn-off': {
    description: 'Auto-resume is armed, but the user answered "Burn abschalten" for it (F7). After the window pause the run continues without burn: filler dropped, standard depth.',
    plan: 'Ultra',
    start: { weeklyUsed: 60, weeklyResetMin: 40 * 60, sessionUsed: 60, sessionResetMin: 200 },
    sessionPerWeekly: 12,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'M'), filler('f1'), filler('f2'), filler('f3', 'M')],
    resume: { auto: 'off', autoArmed: true },
    maxMin: 30 * 60,
  },
  'tight-budget': {
    description: 'Little budget, a big queue: a normal run would spend it anyway. The burn starts all the same — the limit is the job — and stops at the week\'s keep.',
    plan: 'Ultra',
    start: { weeklyUsed: 88, weeklyResetMin: 20 * 60, sessionUsed: 5, sessionResetMin: 280 },
    sessionPerWeekly: 4,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'L'), core('i3', 'L'), core('i4', 'L'), core('i5', 'L'), core('i6', 'L'), core('i7', 'L'), core('i8', 'L')],
    resume: { auto: 'continue', autoArmed: false },
    maxMin: 20 * 60,
  },
  'filler-heavy': {
    description: 'One real task plus eight discovery fillers. Old: fillers run at full depth. New: fillers stay at standard depth, the user\'s task gets the depth.',
    plan: 'Ultra',
    start: { weeklyUsed: 70, weeklyResetMin: 20 * 60, sessionUsed: 5, sessionResetMin: 290 },
    sessionPerWeekly: 4,
    queue: [core('p0', 'L', 'P0'), ...Array.from({ length: 8 }, (_, i) => filler(`f${i + 1}`, i % 3 === 0 ? 'M' : 'S'))],
    resume: { auto: 'continue', autoArmed: false },
    maxMin: 20 * 60,
  },
  'agent-cannot-continue': {
    description: 'Like the weekly stop, but the cut-off agent cannot be continued (new session / SendMessage fails): its salvaged wip branch is picked up by a fresh agent that re-reads first.',
    plan: 'Ultra',
    start: { weeklyUsed: 82, weeklyResetMin: 10 * 60, sessionUsed: 5, sessionResetMin: 280 },
    sessionPerWeekly: 4,
    queue: [core('p0', 'L', 'P0'), core('i1', 'L'), core('i2', 'M')],
    external: [{ atMin: 25, weeklyPct: 17, sessionPct: 10 }],
    agentContinueWorks: false,
    resume: { auto: 'continue', autoArmed: false },
    afterStop: { manualAtMin: 11 * 60, choice: 'off' },
    maxMin: 16 * 60,
  },
  'short-prompt': {
    description: 'The complaint of 2026-12-06: a one-task prompt on a plan with a 5-hour window, the PC stays on. Old: the task lands, the burn is over, a tenth of the window is used. New: round after round refills the queue, every window is filled, the burn comes back after each reset.',
    plan: 'Max 20x',
    start: { weeklyUsed: 30, weeklyResetMin: 60 * 60, sessionUsed: 0, sessionResetMin: 300 },
    sessionPerWeekly: 10,
    queue: [core('p0', 'M', 'P0')],
    refill: { supply: { intent: Infinity, backlog: 6, audit: 6, harden: 4, sessions: 2, polish: 2 }, perRound: 3, roundMin: 10 },
    target: { pc: 'on' },
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 16 * 60,
  },
  'short-prompt-pc-off': {
    description: 'The same prompt as the last thing before bed, the PC goes off afterwards: the windows of the night are filled, the burn ends with the last one that closes within eleven hours.',
    plan: 'Max 20x',
    start: { weeklyUsed: 30, weeklyResetMin: 60 * 60, sessionUsed: 20, sessionResetMin: 200 },
    sessionPerWeekly: 10,
    queue: [core('p0', 'M', 'P0')],
    refill: { supply: { intent: Infinity, backlog: 6, audit: 6, harden: 4, sessions: 2, polish: 2 }, perRound: 3, roundMin: 10 },
    target: { pc: 'off' },
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 16 * 60,
  },
  'no-window': {
    description: 'A plan without a 5-hour window, the week ends tomorrow, the PC goes off: lanes are sized to spend what is burnable within the night; the week\'s keep or the horizon ends it.',
    plan: 'Ultra',
    noWindow: true,
    start: { weeklyUsed: 60, weeklyResetMin: 20 * 60 },
    queue: [core('p0', 'L', 'P0'), core('i1', 'M')],
    refill: { supply: { intent: Infinity, backlog: 8, audit: 8, harden: 6, sessions: 3, polish: 3 }, perRound: 4, roundMin: 10 },
    target: { pc: 'off' },
    resume: { auto: 'continue', autoArmed: false },
    maxMin: 12 * 60,
  },
  'everything': {
    description: '"Alles leer": the user said so, the week ends in a day. The burn goes down to the floor of the week instead of keeping the person\'s pace free.',
    plan: 'Ultra',
    noWindow: true,
    start: { weeklyUsed: 70, weeklyResetMin: 26 * 60 },
    queue: [core('p0', 'M', 'P0')],
    refill: { supply: { intent: Infinity, backlog: 8, audit: 8, harden: 6, sessions: 3, polish: 3 }, perRound: 4, roundMin: 10 },
    target: { pc: 'on', hardness: 'all' },
    resume: { auto: 'continue', autoArmed: false },
    maxMin: 24 * 60,
  },
  'nothing-left': {
    description: 'A small repo: after two rounds no source finds anything worth doing. The burn says so and ends instead of inventing work.',
    plan: 'Max 20x',
    start: { weeklyUsed: 30, weeklyResetMin: 60 * 60, sessionUsed: 0, sessionResetMin: 300 },
    sessionPerWeekly: 10,
    queue: [core('p0', 'S', 'P0')],
    refill: { supply: { intent: 2, backlog: 1 }, perRound: 3, roundMin: 10 },
    target: { pc: 'on' },
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 12 * 60,
  },
  'window-to-limit': {
    description: 'PC off, no working session, the OS resume trigger and the shutdown watcher armed before the limit: the burn fills the 5-hour window to 100 % instead of pausing at 97 %.',
    plan: 'Max 20x',
    start: { weeklyUsed: 30, weeklyResetMin: 60 * 60, sessionUsed: 0, sessionResetMin: 300 },
    sessionPerWeekly: 10,
    queue: [core('p0', 'M', 'P0'), core('p1', 'M', 'P0'), core('p2', 'M', 'P1')],
    refill: { supply: { intent: Infinity }, perRound: 3, roundMin: 10 },
    osResume: true,
    target: { pc: 'off' },
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 8 * 60,
  },
  'window-to-limit-foreign': {
    description: 'The same night with a working session present: the old 97/99 caps apply, the burn holds for the session.',
    plan: 'Max 20x',
    start: { weeklyUsed: 30, weeklyResetMin: 60 * 60, sessionUsed: 0, sessionResetMin: 300 },
    sessionPerWeekly: 10,
    queue: [core('p0', 'M', 'P0'), core('p1', 'M', 'P0'), core('p2', 'M', 'P1')],
    refill: { supply: { intent: Infinity }, perRound: 3, roundMin: 10 },
    osResume: true,
    foreign: [{ fromMin: 30, toMin: 150, weeklyPctPerHour: 1 }],
    target: { pc: 'off' },
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 8 * 60,
  },
  'other-session-first': {
    description: 'A normal session works for two hours while the burn runs. The burn leaves it a share of the window, holds when only that share is left, and goes on when the session is done.',
    plan: 'Max 20x',
    start: { weeklyUsed: 30, weeklyResetMin: 60 * 60, sessionUsed: 0, sessionResetMin: 300 },
    sessionPerWeekly: 10,
    queue: [core('p0', 'M', 'P0')],
    refill: { supply: { intent: Infinity }, perRound: 3, roundMin: 10 },
    foreign: [{ fromMin: 30, toMin: 150, weeklyPctPerHour: 1 }],
    target: { pc: 'on' },
    resume: { auto: 'continue', autoArmed: true },
    maxMin: 5 * 60,
  },
};

// ---------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------

function durationMin(size, cal) {
  return Math.max(TICK_MIN, Math.round((bp.SIZE_WEIGHT[size] * 60 * cal.unitCostPct) / cal.laneHourlyPct));
}

/** Legacy (#335) plan: max profile, lanes from required rate, fixed reserve. */
function legacyPlan(usage, laneCap) {
  const spendable = usage.weeklyRemaining - LEGACY_RESERVE_PCT;
  const hours = usage.weeklyResetMin / 60;
  const profile = spendable < 10 ? 'deep' : 'max';
  const required = spendable / hours;
  const lanes = Math.max(1, Math.min(laneCap, Math.ceil(required / (LEGACY_BASE_PCT_PER_LANE_HOUR * LEGACY_DEPTH[profile]))));
  return { profile, lanes };
}

function simulate(sc, protocol) {
  const isNew = protocol === 'new';
  const cal = bp.calibrationFor(null, sc.plan);
  const trueCost = sc.trueCost || 1;
  const laneCap = sc.laneCap || bp.LANE_CAP;
  const hasWindow = !sc.noWindow;
  const perWeekly = hasWindow ? sc.sessionPerWeekly : 0;
  const acct = {
    weeklyUsed: sc.start.weeklyUsed,
    sessionUsed: hasWindow ? sc.start.sessionUsed : 0,
    sessionEnd: hasWindow ? sc.start.sessionResetMin : Infinity,
    weekEnd: sc.start.weeklyResetMin,
  };
  const timeline = [];
  const log = (t, msg) => timeline.push(`${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}  ${msg}`);
  const metrics = {
    landed: [], lostWorkMin: 0, rampMin: 0, hardStops: 0, stopsDuringDrain: 0, pauses: 0,
    questions: 0, spentPct: 0, fillerSpentPct: 0, minRemainingPct: 100 - acct.weeklyUsed,
    endReason: null, endAtMin: null, burnActiveAtEnd: null, refused: null, resumes: [],
    rounds: 0, holds: 0, windowPeaks: [], maxLanes: 0,
  };

  // Frozen number a blind scraper keeps serving.
  let blindSnapshot = null;
  const usageAt = (t) => {
    const raw = {
      timestamp: new Date(BASE_MS + t * 60000).toISOString(),
      plan: sc.plan,
      weekly: { pct: Math.min(100, Math.round(acct.weeklyUsed)), resetInMinutes: acct.weekEnd - t },
      ...(hasWindow ? { session: { pct: Math.min(100, Math.round(acct.sessionUsed)), resetInMinutes: acct.sessionEnd - t } } : {}),
    };
    if (sc.usageBlindFromMin != null && t >= sc.usageBlindFromMin) {
      if (!blindSnapshot) blindSnapshot = { ...raw, _cached: true, _failureReason: 'scraper profile not logged in' };
      return blindSnapshot;
    }
    return raw;
  };
  // Legacy acts on whatever the file holds — a cached number is a number.
  const legacyRemaining = (t) => 100 - usageAt(t).weekly.pct;

  const nowOf = (t) => BASE_MS + t * 60000;
  const u0 = bp.normalizeUsage(usageAt(0), nowOf(0), 10);

  // --- plan ---
  let state = null;
  let legacy = null;
  if (isNew) {
    const refillOn = !!sc.refill;
    const target = sc.target ? bp.deriveTarget({ usage: u0, nowMs: nowOf(0), pc: sc.target.pc, hardness: sc.target.hardness, horizon: sc.target.horizon }) : null;
    const plan = bp.derivePlan({ usage: u0, queue: sc.queue, plan: sc.plan, laneCap, target, refill: refillOn, nowMs: nowOf(0) });
    if (!plan.ok) {
      metrics.refused = plan.reason;
      metrics.endReason = `refused: ${plan.reason}`;
      log(0, `plan refused (${plan.reason}${plan.uplift != null ? `, uplift ${plan.uplift}×` : ''}) — a normal run is the better tool`);
      return { timeline, metrics };
    }
    state = bp.newState({
      slug: 'sim', integrationBranch: 'burn/sim', plan, queue: sc.queue, usage: u0, nowMs: nowOf(0),
      sessionId: 'S1', resumeAuto: sc.resume.auto, autoArmed: sc.resume.autoArmed, target, refill: refillOn,
    });
    log(0, `plan: profile ${plan.profile}, ${plan.lanes} lane(s), keep ${plan.keepPct} % (${plan.keepWhy})${target && target.horizonAt ? `, ends by ${Math.round((Date.parse(target.horizonAt) - nowOf(0)) / 60000)} min` : ''}${refillOn ? ', refill on' : ''}`);
  } else {
    const lp = legacyPlan(u0, laneCap);
    legacy = { profile: lp.profile, lanes: lp.lanes, queue: sc.queue.map((q) => ({ ...q })), draining: false, cronFiredOnce: false };
    log(0, `plan: profile ${lp.profile}, ${lp.lanes} lane(s), reserve ${LEGACY_RESERVE_PCT} % (fixed)`);
  }

  /** Runtime of in-flight tasks: work on disk vs committed, agent context. */
  const running = new Map();
  const progress = new Map(); // id → committed minutes carried over after a requeue
  let mode = 'run';           // run | stopped | paused | done
  let pauseResumeAt = null;
  let autoResumeAt = sc.resume.autoArmed && hasWindow ? acct.sessionEnd + bp.RESUME_BUFFER_MIN : null;
  /** Refill rounds that are out: { generator, sizeHint, doneAt }. */
  const rounds = [];
  const supply = { ...((sc.refill && sc.refill.supply) || {}) };
  let found = 0;
  const foreignAt = (t) => (sc.foreign || []).filter((f) => t >= f.fromMin && t < f.toMin);

  const depthOf = (profile) => (isNew ? bp.PROFILES[profile].depthFactor : LEGACY_DEPTH[profile]);
  const isFillerTask = (t) => bp.isFiller(t);

  const startTask = (t, task, profile) => {
    const total = durationMin(task.size, cal);
    const carried = progress.get(task.id) || 0;
    const ramp = carried > 0 && !running.has(task.id) ? Math.round(total * RAMP_FRACTION) : 0;
    metrics.rampMin += ramp;
    running.set(task.id, { task, profile, total: total + ramp, done: carried, committed: carried, filler: isFillerTask(task), refill: !!task.generator && task.generator !== 'prompt' });
    metrics.maxLanes = Math.max(metrics.maxLanes, running.size);
    log(t, `spawn ${task.id} (${task.size}, ${profile}${carried ? `, resumes ${carried} min of wip` : ''})`);
  };

  const hardStop = (t) => {
    mode = 'stopped';
    metrics.hardStops++;
    const draining = isNew ? state.drained : legacy.draining;
    if (draining) metrics.stopsDuringDrain++;
    log(t, `HARD STOP — ${acct.weeklyUsed >= 100 ? 'weekly' : '5-hour'} limit hit with ${running.size} task(s) in flight${draining ? ' (during the drain)' : ''}`);
  };

  const resumeNew = (t, trigger, choice) => {
    const usage = bp.normalizeUsage(usageAt(t), nowOf(t), 10);
    const r = bp.applyResume(state, { trigger, choice, usage, nowMs: nowOf(t), sessionId: 'S1' });
    state = r.state;
    metrics.resumes.push({ atMin: t, trigger, requested: r.requested, applied: r.applied, why: r.why });
    log(t, `resume (${trigger}): asked ${r.requested} → ${r.applied}${r.why ? ` (${r.why})` : ''}; burn ${state.burn.active ? `on, ${state.profile} × ${state.lanes}` : 'off'}`);
    // resume-check: the files on disk survived; salvage them as wip.
    for (const [id, rt] of running) {
      const info = { id, dirty: rt.done > rt.committed, commitsAhead: rt.committed > 0 ? 1 : 0, wip: true, agentId: 'A-' + id, sessionId: 'S1' };
      const cls = bp.classifyInFlight(info, { sessionId: sc.agentContinueWorks === false ? 'S2' : 'S1' });
      rt.committed = rt.done; // salvage commit
      if (!state.inFlight.some((x) => x.id === id)) {
        // the burn was switched off and this task (found by a round) dropped with it
        running.delete(id);
      } else if (cls.action === 'continue-agent') {
        log(t, `  ${id}: salvage + continue the agent with its context`);
      } else {
        progress.set(id, rt.committed);
        running.delete(id);
        state = bp.requeueTask(state, id, { branch: `burn/sim-${id}`, note: 'after a hard stop' }, nowOf(t));
        log(t, `  ${id}: salvage + requeue on its wip branch`);
      }
    }
    // rounds that were out when the limit hit do not report back
    rounds.length = 0;
    mode = 'run';
  };

  const resumeLegacy = (t) => {
    // Resume checks commits only; "commit before returning" left none.
    for (const [id, rt] of running) {
      metrics.lostWorkMin += rt.done;
      legacy.queue.unshift({ ...rt.task });
      log(t, `  ${id}: no commits → requeued from scratch (${rt.done} min of work discarded)`);
    }
    running.clear();
    metrics.resumes.push({ atMin: t, trigger: 'silent', requested: 'continue', applied: 'continue' });
    log(t, `resume: burn continues silently (${legacy.profile} × ${legacy.lanes}) — nobody was asked`);
    mode = 'run';
  };

  for (let t = 0; t <= sc.maxMin; t += TICK_MIN) {
    // --- the world ---
    for (const e of sc.external || []) {
      if (e.atMin === t) {
        acct.weeklyUsed = Math.min(100, acct.weeklyUsed + e.weeklyPct);
        acct.sessionUsed = Math.min(100, acct.sessionUsed + (e.sessionPct || 0));
        log(t, `another session spends ${e.weeklyPct} % of the week`);
      }
    }
    for (const f of foreignAt(t)) {
      const pct = (f.weeklyPctPerHour * TICK_MIN) / 60;
      acct.weeklyUsed = Math.min(100, acct.weeklyUsed + pct);
      acct.sessionUsed = Math.min(100, acct.sessionUsed + pct * perWeekly);
    }
    if (t >= acct.sessionEnd) {
      if (mode !== 'done') metrics.windowPeaks.push(Math.round(acct.sessionUsed));
      acct.sessionUsed = 0;
      acct.sessionEnd += WINDOW_MIN;
    }
    if (t >= acct.weekEnd) { acct.weeklyUsed = 0; acct.weekEnd += WEEK_MIN; log(t, 'weekly reset'); }
    const limited = () => acct.weeklyUsed >= 100 || acct.sessionUsed >= 100;
    if (mode === 'run' && limited()) hardStop(t);

    // --- waking up ---
    if (mode === 'stopped' && !limited()) {
      const manual = sc.afterStop && sc.afterStop.manualAtMin != null && t >= sc.afterStop.manualAtMin && !metrics.resumes.some((r) => r.trigger === 'manual');
      const auto = autoResumeAt != null && t >= autoResumeAt;
      if (isNew && (manual || auto)) {
        if (manual) metrics.questions++;
        const trigger = manual ? 'manual' : 'auto';
        const choice = manual ? (sc.afterStop.choice || 'off') : state.resume.auto;
        if (manual) log(t, 'user types "weiter" → prompt.burn.resume asks: Burn abschalten / Burn fortsetzen / Run beenden');
        autoResumeAt = null;
        resumeNew(t, trigger, choice);
      } else if (!isNew && (manual || (auto && !legacy.cronFiredOnce))) {
        if (auto) legacy.cronFiredOnce = true; // one-shot AUTONOMOUS_RESUME cron
        autoResumeAt = null;
        resumeLegacy(t);
      }
    }
    if (mode === 'paused' && t >= pauseResumeAt && !limited()) {
      if (state.resume.autoArmed) {
        metrics.pauses++;
        resumeNew(t, 'auto', state.resume.auto);
      } else if (sc.afterStop && sc.afterStop.manualAtMin != null && t >= sc.afterStop.manualAtMin) {
        // no cron: the run waits for the user; their "weiter" is asked
        metrics.pauses++;
        metrics.questions++;
        log(t, 'user types "weiter" → prompt.burn.resume asks: Burn abschalten / Burn fortsetzen / Run beenden');
        resumeNew(t, 'manual', sc.afterStop.choice || 'off');
      }
    }
    if (mode !== 'run') continue;

    // --- lanes work ---
    let spent = 0;
    for (const [id, rt] of running) {
      rt.done = Math.min(rt.total, rt.done + TICK_MIN);
      if (isNew) rt.committed = Math.floor(rt.done / CHECKPOINT_EVERY_MIN) * CHECKPOINT_EVERY_MIN;
      const pct = (cal.laneHourlyPct * depthOf(rt.profile) * trueCost * TICK_MIN) / 60;
      spent += pct;
      if (rt.filler) metrics.fillerSpentPct += pct;
      if (rt.done >= rt.total) {
        running.delete(id);
        progress.delete(id);
        metrics.landed.push({ id, filler: rt.filler, refill: rt.refill, profile: rt.profile, atMin: t });
        if (isNew) state = bp.landTask(state, id, { sha: `sha-${id}` }, nowOf(t));
        log(t, `land ${id}`);
      }
    }
    // refill rounds that report back: one small task's worth of spend, and what they found
    if (isNew) {
      for (let i = rounds.length - 1; i >= 0; i--) {
        const r = rounds[i];
        if (t < r.doneAt) continue;
        rounds.splice(i, 1);
        spent += cal.unitCostPct * trueCost;
        const left = supply[r.generator] || 0;
        const n = Math.min(sc.refill.perRound, left);
        if (Number.isFinite(left)) supply[r.generator] = left - n;
        const size = r.sizeHint === 'L' ? 'M' : r.sizeHint;
        const tasks = Array.from({ length: n }, () => { found++; return { task: `${r.generator} find ${found}`, size, files: [`f${found}.js`] }; });
        const e = bp.enqueueTasks(state, tasks, { generator: r.generator }, nowOf(t));
        state = e.state;
        log(t, `round ${r.round} (${r.generator}): +${e.added.length} task(s)`);
      }
    }
    acct.weeklyUsed = Math.min(100, acct.weeklyUsed + spent);
    acct.sessionUsed = Math.min(100, acct.sessionUsed + spent * perWeekly);
    metrics.spentPct += spent;
    metrics.minRemainingPct = Math.min(metrics.minRemainingPct, 100 - acct.weeklyUsed);
    if (limited()) { hardStop(t); continue; }

    // --- decisions ---
    if (isNew) {
      for (let guard = 0; guard < laneCap + 3; guard++) {
        const usage = bp.normalizeUsage(usageAt(t), nowOf(t), bp.USAGE_FRESH_MIN);
        const g = bp.gate(state, usage, nowOf(t), null, { claim: true, env: { foreign: foreignAt(t).length, ...(sc.osResume ? { osResume: true } : {}) } });
        state = g.state;
        if (g.adjusted) log(t, `lanes ${g.adjusted.from} → ${g.adjusted.lanes}`);
        if (g.decision === 'refill') {
          metrics.rounds++;
          rounds.push({ generator: g.generator, round: g.round, sizeHint: g.sizeHint, doneAt: t + sc.refill.roundMin });
          log(t, `round ${g.round} asked (${g.generator}, ${g.reason}, size ${g.sizeHint})`);
          continue;
        }
        if (g.decision === 'hold' && g.reason === 'foreign-priority') {
          metrics.holds++;
          if (!metrics._holdLogged) log(t, `hold — a working session goes first (window at ${Math.round(acct.sessionUsed)} %)`);
          metrics._holdLogged = true;
          break;
        }
        metrics._holdLogged = false;
        if (g.rearmResumeCron && state.resume.autoArmed) {
          state.resume.cronFor = g.rearmResumeCron.windowResetAt;
          autoResumeAt = acct.sessionEnd + bp.RESUME_BUFFER_MIN;
        }
        if (g.decision === 'spawn') { startTask(t, g.task, g.taskProfile); if (g.windowOverrun) log(t, '  (window rest: started although its projected run does not fit)'); continue; }
        if (g.decision === 'hold') { log(t, `hold — usage unknown (${g.holds}/${bp.HOLD_LIMIT})`); break; }
        if (g.decision === 'pause') {
          mode = 'paused';
          pauseResumeAt = acct.sessionEnd + bp.RESUME_BUFFER_MIN;
          log(t, `pause — 5-hour window at ${Math.round(acct.sessionUsed)} %, resume after its reset`);
          break;
        }
        if (g.decision === 'finish') {
          mode = 'done';
          metrics.endReason = g.reason;
          metrics.endAtMin = t;
          log(t, `finish (${g.reason})`);
          break;
        }
        if (g.decision === 'wait' && g.reason === 'draining' && guard === 0 && state.drained && !metrics._drainLogged) {
          metrics._drainLogged = true;
          log(t, `drain (${g.drainReason}) — no new spawns, ${running.size} lane(s) finishing`);
        }
        break;
      }
    } else {
      if (!legacy.draining && legacyRemaining(t) <= LEGACY_RESERVE_PCT) {
        legacy.draining = true;
        log(t, `drain (reserve ${LEGACY_RESERVE_PCT} %) — ${running.size} lane(s) finishing`);
      }
      if (!legacy.draining) {
        while (running.size < legacy.lanes && legacy.queue.length) {
          const task = legacy.queue.shift();
          const profile = task.mechanical ? 'standard' : legacy.profile;
          startTask(t, task, profile);
        }
      }
      if (!running.size && (legacy.draining || !legacy.queue.length)) {
        mode = 'done';
        metrics.endReason = legacy.draining ? 'reserve' : 'queue-empty';
        metrics.endAtMin = t;
        log(t, `finish (${metrics.endReason})`);
      }
    }
    if (mode === 'done') break;
  }

  if (!metrics.endReason) {
    metrics.endReason = mode === 'stopped' ? 'stuck after a hard stop' : mode === 'paused' ? 'paused' : 'time-out';
    metrics.endAtMin = sc.maxMin;
    for (const rt of running.values()) if (mode === 'stopped' && !isNew) metrics.lostWorkMin += rt.done;
  }
  metrics.burnActiveAtEnd = isNew ? !!state.burn.active : true;
  metrics.spentPct = Math.round(metrics.spentPct * 10) / 10;
  metrics.fillerSpentPct = Math.round(metrics.fillerSpentPct * 10) / 10;
  metrics.minRemainingPct = Math.round(metrics.minRemainingPct * 10) / 10;
  delete metrics._drainLogged;
  delete metrics._holdLogged;
  metrics.weeklyUsedAtEnd = Math.round(acct.weeklyUsed * 10) / 10;
  metrics.keepPct = isNew && state && state.target ? state.target.keepPct : null;
  return { timeline, metrics, state };
}

function summarize(metrics, sc) {
  const coreIds = sc.queue.filter((q) => !bp.isFiller(q)).map((q) => q.id);
  return {
    landedCore: metrics.landed.filter((l) => !l.filler && !l.refill).length,
    landedRefill: metrics.landed.filter((l) => l.refill).length,
    rounds: metrics.rounds,
    holds: metrics.holds,
    windowPeaks: metrics.windowPeaks,
    maxLanes: metrics.maxLanes,
    weeklyUsedAtEnd: metrics.weeklyUsedAtEnd,
    keepPct: metrics.keepPct,
    coreTasks: coreIds.length,
    landedFiller: metrics.landed.filter((l) => l.filler).length,
    lostWorkMin: metrics.lostWorkMin,
    rampMin: metrics.rampMin,
    hardStops: metrics.hardStops,
    stopsDuringDrain: metrics.stopsDuringDrain,
    pauses: metrics.pauses,
    questions: metrics.questions,
    spentPct: metrics.spentPct,
    fillerSpentPct: metrics.fillerSpentPct,
    minRemainingPct: metrics.minRemainingPct,
    endReason: metrics.endReason,
    burnActiveAtEnd: metrics.burnActiveAtEnd,
    refused: metrics.refused,
    resumes: metrics.resumes,
  };
}

function runScenario(name) {
  const sc = SCENARIOS[name];
  if (!sc) throw new Error(`unknown scenario: ${name} (known: ${Object.keys(SCENARIOS).join(', ')})`);
  const current = simulate(sc, 'current');
  const next = simulate(sc, 'new');
  return {
    name,
    description: sc.description,
    outcome: { current: summarize(current.metrics, sc), new: summarize(next.metrics, sc) },
    timeline: { current: current.timeline, new: next.timeline },
    finalState: next.state || null,
  };
}

function formatResult(r) {
  const row = (label, o) => `  ${label.padEnd(8)} core ${o.landedCore}/${o.coreTasks}${o.landedRefill ? ` · found+landed ${o.landedRefill} in ${o.rounds} round(s)` : ''}${o.windowPeaks.length ? ` · windows ${o.windowPeaks.join('/')} %` : ''} · week at ${o.weeklyUsedAtEnd} % · filler ${o.landedFiller} · lost ${o.lostWorkMin} min · hard stops ${o.hardStops}${o.stopsDuringDrain ? ` (${o.stopsDuringDrain} in drain)` : ''} · questions ${o.questions} · spent ${o.spentPct} % · end: ${o.endReason}`;
  return [
    `■ ${r.name}`,
    `  ${r.description}`,
    row('current', r.outcome.current),
    row('new', r.outcome.new),
    '  new timeline:',
    ...r.timeline.new.map((l) => `    ${l}`),
  ].join('\n');
}

if (require.main === module) {
  const names = process.argv[2] ? [process.argv[2]] : Object.keys(SCENARIOS);
  if (!SCENARIOS[names[0]]) {
    process.stderr.write(`unknown scenario: ${names[0]} (known: ${Object.keys(SCENARIOS).join(', ')})\n`);
    process.exit(2);
  }
  process.stdout.write(names.map((n) => formatResult(runScenario(n))).join('\n\n') + '\n');
}

module.exports = { SCENARIOS, simulate, runScenario, formatResult, durationMin, legacyPlan };
