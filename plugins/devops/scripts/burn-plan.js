#!/usr/bin/env node
/**
 * @script burn-plan
 * @version 0.3.0
 * @plugin devops
 * @description The deterministic core of `/do-run burn`. Everything the burn
 *   mode used to ask the model to compute or remember lives here, as code
 *   with tests.
 *
 *   A burn exists to USE the limits: every 5-hour window filled by its reset
 *   (when the plan has one) and the week spent down to what the person still
 *   needs — through landed, verified work. The limits are targets, not caps:
 *   lanes are re-sized at every gate call to reach the window's end, an empty
 *   queue asks for the next round of tasks (`refill`) instead of ending the
 *   run, and the burn stops only for a stated reason (week target, week
 *   reset, horizon, the user, nothing left to do, usage unreadable).
 *
 *   - `offer`         — should Q4 show "Budget verbrennen"? (projected unused budget)
 *   - `brief`         — before the one question: join the machine's burn
 *                       activity, say whether the PC question is still open,
 *                       the keep/horizon the run would take, the autostart cron
 *   - `plan`          — depth profile, first lanes, the week's keep and the horizon
 *   - `init`          — derive the plan and write BURN-STATE.json (v2)
 *   - `gate`          — the per-spawn decision: spawn · refill · wait · hold ·
 *                       pause · finish · stop (week keep, 5-hour window as a
 *                       target, non-burn sessions first, other burn sessions,
 *                       unknown usage, week reset, horizon, size fit, file conflicts)
 *   - `state <op>`    — every conveyor transition, written atomically
 *   - `report`        — what the burn landed, by where the task came from
 *   - `resumed`       — continue / switch off / end a burn after a limit stop
 *   - `resume-check`  — what to do with each in-flight task after a hard
 *                       stop (salvage a dirty worktree, continue the agent,
 *                       merge, requeue on its branch, requeue)
 *   - `prune-check`   — may this worktree go? (no unmerged commits AND clean)
 *   - `simulate`      — token-free dry runs of whole burns (scripts/burn-sim.js)
 *
 *   Spend figures are weekly-budget percent. Planning estimates (lane spend
 *   per hour, task cost per size) start as defaults scaled by plan and are
 *   replaced by measured medians from `~/.claude/burn-calibration.json` once a
 *   few runs have recorded samples. Usage is account-wide: other sessions'
 *   spend lands in the same numbers, which only ever makes the estimates
 *   more conservative.
 *
 * CLI (stdout: one JSON object; exit 0 unless noted):
 *   burn-plan.js offer                       [--no-refresh] [--thread] [--session=ID]
 *                       (in a Claude Project thread, by --thread or the session's
 *                        thread marker, the answer is always offer: false)
 *   burn-plan.js brief  [--thread] [--discuss] + the plan flags below, so the
 *                       question shows what the run will do (joins the burn activity;
 *                       --discuss: the autostart cron 10 minutes out instead of one)
 *   burn-plan.js plan   --queue=<json|@file> [--lane-cap=N] [--reserve=N]
 *                       [--pc=off|on] [--hardness=expiring|all] [--horizon=<hours>|reset]
 *                       [--refill=on|off] [--week-target=N]  (the person's own goal, % of
 *                       the week used; wins over the derived keep and --reserve)
 *                       [--week-hard]  (with --week-target: an upper limit, the person's own
 *                       tasks are left over at it instead of built after the burn)
 *   burn-plan.js init   --queue=<json|@file> --slug=S --integration-branch=B
 *                       [--session=ID] [--resume-auto=continue|off]
 *                       [--auto-armed=yes|no] [--force] + the plan flags above
 *                       (--pc and --hardness default to the burn activity's decision,
 *                        then to on / expiring; --refill defaults to on; an empty
 *                        queue is a valid start with refill on)
 *   burn-plan.js gate   [--peek]
 *   burn-plan.js state  start|agent|checkpoint|land|requeue|fail|drain|pause|
 *                       finish|burn-off|resume-policy|resume-cron|integration|
 *                       enqueue|qa <id?> [--k=v]
 *                       (enqueue --queue=<json|@file> --generator=<id>: the tasks a
 *                        refill round found — may be empty; qa --result=green|red)
 *   burn-plan.js report [--text]
 *   (init and state integration refuse main, master, trunk and every remote's default
 *    branch under any spelling (Main, heads/main, refs/heads/main), the parent of a
 *    sub-branch session, and any branch outside a git repo — unless the session
 *    itself works on that branch)
 *   burn-plan.js resumed --trigger=manual|auto|router --choice=continue|off|end
 *   burn-plan.js resume-check [--apply] [--session=ID]
 *   burn-plan.js prune-check --branch=B [--worktree=W] [--integration=I]   (exit 1 = keep;
 *                       unknown — no branch, unreadable status, a worktree HEAD
 *                       not in I — is keep)
 *   gate, state, resumed, resume-check and init hold <state>.lock while they
 *   read-modify-write the state; --lane-cap (1–16), --reserve (0–50) and
 *   --resume-auto (continue|on|off) are validated — a bad value is an error.
 *   burn-plan.js status
 *   burn-plan.js simulate [--scenario=NAME | --all] [--text]
 *   Common: --state=<path> (default <project root>/BURN-STATE.json),
 *           --no-refresh (never start the headless usage scraper),
 *           --session=ID (default $CLAUDE_CODE_SESSION_ID — the id hooks see).
 *   Env: DEVOPS_BURN_USAGE_FILE, DEVOPS_BURN_CALIBRATION, DEVOPS_BURN_LEDGER,
 *        DEVOPS_BURN_ACTIVITY, DEVOPS_BURN_NO_REFRESH=1, DEVOPS_BURN_SOLO=1 (no
 *        activity file, no look at other sessions — tests and dry runs),
 *        DEVOPS_BURN_NOW (ISO or epoch ms — fixed clock for dry runs).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');
const { PLANS, PLAN_IDS, CALIBRATION_KEYS, planId, fiveHourWindow } = require('../hooks/lib/plan');
const {
  STATE_FILE, PREV_STATE_FILE, readStateFile, isOpenRun, tally, weekOverLine,
} = require('../hooks/lib/burn-state');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const STATE_VERSION = 2;
const RESERVE_PCT = 5;            // weekly % a run never spends when no keep was derived (burn off, older states)
const LANE_CAP = 4;               // override via --lane-cap (skill extension knob)
const MACHINE_LANE_CAP = 6;       // lanes of every burn session on this PC together
const SESSION_RESERVE_PCT = 8;    // BLIND mode only: stop spawning at 92 % of the 5-hour window
const WINDOW_TARGET_PCT = 99;     // a task starts while its whole projected run stays at or below this
const WINDOW_SMALL_PCT = 95;      // below this a small task still starts when no projected run fits
const WINDOW_LIMIT_PCT = 100;     // to the limit: only with every post-limit step owned by a non-LLM mechanism (see toLimitOk)
const WINDOW_STOP_PCT = 97;       // from here the window counts as full: pause until its reset
const LANE_HEADROOM = 1.25;       // plan the window's end 25 % faster than the estimate says
const WEEK_FLOOR_PCT = 1;         // "everything": the reading's own resolution stays
const MIN_KEEP_PCT = 5;           // the least a burn leaves when the week goes on after it
const KEEP_PACE_FACTOR = 1;       // keep what the person's own pace needs — no margin on top: MIN_KEEP_PCT is the buffer
const EXPIRES_EPSILON_H = 0.25;   // a week that resets within 15 min after the horizon counts as reset at it
const NIGHT_HOURS = 8;            // how long "tonight" is when nothing says otherwise
const HORIZON_MAX_MIN = 660;      // PC off: the last 5-hour window that ends within this
const FOREIGN_LANE_HOURS = 1.5;   // what one working non-burn session is kept free: a standard lane this long
const FOREIGN_WINDOW_CAP_PCT = 40; // …but never more of the 5-hour window than this
const FOREIGN_HOLD_MIN = 5;       // hold this long, then look again
const FOREIGN_MAX_COUNTED = 3;    // …and never more than this many sessions' worth
const REFILL_STALE_MIN = 60;      // a refill round that never reported back is given up after this long
const REFILL_STALE_LIMIT = 2;     // …and from this many in a row a lost round counts as an empty one
const QA_EVERY = 4;               // landed tasks between two full QA runs
const BENCH_MIN_TASKS = 3;        // a generator is judged once this many of its tasks ended
const WEEK_RATE_MIN_LANE_HOURS = 1.5; // lane-hours behind a measured weekly lane rate
const SKEW_MAX = 3;               // estimates are corrected upward by at most this factor
const SKEW_MIN_EST_PCT = 2;       // …and only once this much estimated spend is behind the run
const AUTOSTART_MIN_SEC = 60;     // the unanswered question starts the burn after 60–119 s
const DISCUSS_MIN = 10;           // "erst gemeinsam klären": the autostart moves this far out
const MIN_SPENDABLE_PCT = 10;     // below this, depth is capped at `deep`
const MIN_OFFER_PCT = 10;         // Q4 shows the option when ≥ this much would expire unused
const UPLIFT_FLOOR = 1.5;         // reported only: budget ÷ the core queue's cost at standard
const USAGE_FRESH_MIN = 2;        // the gate needs a reading at most this old
const PLAN_USAGE_MAX_AGE_MIN = 10;
const HOLD_LIMIT = 3;             // consecutive unreadable usage checks → drain
const WEEK_HOURS = 168;
const MIN_ELAPSED_FOR_PACE_H = 12;
const TIME_MARGIN = 0.8;          // plan to finish within 80 % of the time left
const RECAL_MIN_HOURS = 0.5;
const RESUME_BUFFER_MIN = 15;     // fire resume crons this long after a window reset
const RESUME_RETRY_MIN = 45;      // …and once more this much later, in case the first one still hit the limit
const SESSION_PER_WEEKLY_DEFAULT = 10; // 5-hour-window % per weekly % until measured
const FRESH_WINDOW_PCT = 10;      // a window this empty takes any task
const BLIND_FRACTION = 0.5;       // blind mode spends at most half of what was spendable
const BLIND_SAFETY = 1.5;         // and counts every estimate 1.5×
const MAX_EVENTS = 200;
const MAX_READINGS = 50;
const CALIBRATION_KEEP = 10;
const CALIBRATION_MIN_SAMPLES = 3;

/** Relative weekly capacity per plan, from plan.js (claude.com/pricing). Keyed by display label. */
const PLAN_CAPACITY = Object.fromEntries(PLAN_IDS.filter((id) => PLANS[id].capacity).map((id) => [PLANS[id].label, PLANS[id].capacity]));
/** Calibration samples stay under the key they were first measured with (stored files keep working). */
const calibrationKey = (plan) => { const id = planId(plan); return CALIBRATION_KEYS[id] || plan; };
/** Planning defaults measured on the largest plan (Ultra), standard depth. Scaled for other plans. */
const DEFAULTS_AT_MAX20 = { laneHourlyPct: 1.5, unitCostPct: 0.2 };
const SIZE_WEIGHT = { S: 1, M: 2.5, L: 5 };
const PRIORITY_ORDER = ['P0', 'P1', 'P2', 'P3', 'P4', 'P5'];
const FILLER_PRIORITIES = new Set(['P3', 'P4', 'P5']);

/**
 * Where the next tasks come from once the queue runs short — one generator
 * per refill round, in this order, round after round. `intent` (the user's
 * own prompt plus what the rounds landed so far) comes back after every
 * other source: the burn keeps building on what the user wanted, in every
 * direction, before it looks for unrelated work. What each generator does:
 * skills/auto-agents/deep-knowledge/burn-refill.md.
 */
const REFILL_LADDER = ['intent', 'backlog', 'intent', 'audit', 'harden', 'intent', 'sessions', 'polish'];
const REFILL_GENERATORS = [...new Set(REFILL_LADDER)];
/** Tasks a generator may also be credited with, outside the ladder. */
const EXTRA_GENERATORS = ['qa'];
/** Report groups: the user's own goal vs. upkeep the burn found for itself. */
const CORE_GENERATORS = new Set(['prompt', 'intent', 'backlog']);

/**
 * Depth profiles. The frontmatter effort stays, so what actually changes is
 * the model, the tool-call ceiling and the extra passes. The second QA and the per-task PO review of the first version are
 * gone: QA was redundant, and a PO weighs trade-offs nobody decides while
 * the user is away.
 */
const PROFILES = {
  standard: { depthFactor: 1.0, opusRoles: [], passes: [], toolCalls: '15–30' },
  deep: {
    depthFactor: 1.5,
    opusRoles: ['builder', 'core', 'frontend', 'aix', 'ai', 'designer'], // core/frontend/aix/ai: pre-merge plans
    passes: ['redteam'],
    toolCalls: '30–45',
  },
  max: {
    depthFactor: 2.0,
    opusRoles: ['builder', 'core', 'frontend', 'aix', 'ai', 'designer', 'qax', 'qa'], // core/frontend/aix/ai/qa: pre-merge plans
    passes: ['redteam'],
    toolCalls: '45–60',
  },
};
const PROFILE_ORDER = ['standard', 'deep', 'max'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
const iso = (ms) => new Date(ms).toISOString();
const clone = (o) => JSON.parse(JSON.stringify(o));
const isPos = (n) => typeof n === 'number' && Number.isFinite(n) && n > 0;

function median(values) {
  const v = values.filter(isPos).sort((a, b) => a - b);
  if (!v.length) return null;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2;
}

function toCronExpression(fireAtMs) {
  const d = new Date(fireAtMs);
  return `${d.getMinutes()} ${d.getHours()} ${d.getDate()} ${d.getMonth() + 1} *`;
}

function localStamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/**
 * Normalize a usage-live.json snapshot. `resetInMinutes` is relative to the
 * snapshot's timestamp, so it is age-corrected here. A cache-served snapshot
 * (`_cached`) is never a reading: acting on it is how a blind gate spends
 * past the reserve.
 * @returns {{ok:true, weeklyUsed, weeklyRemaining, weeklyResetMin, sessionUsed, sessionResetMin, plan, ageMin} | {ok:false, reason}}
 */
function normalizeUsage(raw, nowMs, maxAgeMin = USAGE_FRESH_MIN) {
  if (!raw || typeof raw !== 'object' || !raw.weekly) return { ok: false, reason: 'no-data' };
  if (raw._cached) return { ok: false, reason: `cached${raw._failureReason ? `: ${raw._failureReason}` : ''}` };
  const ts = Date.parse(raw.timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: 'no-timestamp' };
  const ageMin = (nowMs - ts) / 60000;
  if (ageMin < -1) return { ok: false, reason: 'future-dated' };
  if (ageMin > maxAgeMin) return { ok: false, reason: `stale (${Math.round(ageMin)} min)` };
  const wPct = Number(raw.weekly.pct);
  // No session window (Ultra has no 5 h limit; a weekly-only snapshot): the window counts as unused.
  const sPct = raw.session ? Number(raw.session.pct) : 0;
  if (!Number.isFinite(wPct) || !Number.isFinite(sPct)) return { ok: false, reason: 'no-percent' };
  const age = Math.max(0, ageMin);
  // `null` = reset unknown (an idle 5-hour window, #1009) — Number(null) would
  // read it as "resets now".
  const minutesOf = (v) => (v == null ? NaN : Number(v));
  const wReset = minutesOf(raw.weekly.resetInMinutes);
  const sReset = raw.session ? minutesOf(raw.session.resetInMinutes) : NaN;
  // Does this account have a 5-hour window at all? The data decides, never the
  // plan name (hooks/lib/plan.js): a delivered window, or none now on an
  // account that has shown one before (`fiveHourSeen`) — an idle window.
  const hasWindow = fiveHourWindow(null, raw.session, raw.fiveHourSeen === true).applies;
  return {
    ok: true,
    ageMin: round1(age),
    plan: typeof raw.plan === 'string' ? raw.plan : null,
    weeklyUsed: wPct,
    weeklyRemaining: Math.max(0, 100 - wPct),
    weeklyResetMin: Number.isFinite(wReset) ? Math.max(0, wReset - age) : null,
    hasWindow,
    sessionUsed: hasWindow ? sPct : 0,
    sessionResetMin: hasWindow && Number.isFinite(sReset) ? Math.max(0, sReset - age) : null,
  };
}

// ---------------------------------------------------------------------------
// Targets — how much of the week stays, and how long the burn runs
// ---------------------------------------------------------------------------

/**
 * When does the burn stop by itself? Only when the PC goes off afterwards:
 * somebody who lets the PC shut down wants it to end at a sensible moment,
 * not to run until the week is empty days later.
 *
 * - PC stays on → no horizon (the week target, the week reset or the user end it).
 * - PC off, plan with a 5-hour window → the last window reset within
 *   HORIZON_MAX_MIN: the windows of the night are filled, the next one —
 *   the person's own morning — is not started.
 * - PC off, no window → NIGHT_HOURS from now (`usage-unknown` when nothing
 *   was read: then nobody knows whether there is a window).
 * - `horizon`: a number of hours, or `reset` (the weekly reset), overrides.
 * Never later than the weekly reset: the budget being burned ends there.
 * @returns {{ horizonAt: string|null, why: string }}
 */
function deriveHorizon({ usage, nowMs, pc = 'on', horizon } = {}) {
  const weekEnd = usage && usage.ok && usage.weeklyResetMin != null ? nowMs + usage.weeklyResetMin * 60000 : null;
  const cap = (ms, why) => ({ horizonAt: iso(weekEnd != null ? Math.min(ms, weekEnd) : ms), why: weekEnd != null && weekEnd <= ms ? 'week-reset' : why });
  if (horizon === 'reset') return weekEnd != null ? { horizonAt: iso(weekEnd), why: 'week-reset' } : { horizonAt: null, why: 'no-reset-time' };
  if (isPos(Number(horizon))) return cap(nowMs + Number(horizon) * 3600000, 'asked');
  if (pc !== 'off') return { horizonAt: null, why: 'pc-on' };
  if (usage && usage.ok && usage.hasWindow !== false) {
    // An idle window starts with the first task: its reset is five hours out.
    const first = usage.sessionResetMin != null ? usage.sessionResetMin : 300;
    const more = Math.max(0, Math.floor((HORIZON_MAX_MIN - first) / 300));
    return cap(nowMs + (first + more * 300) * 60000, 'windows');
  }
  return cap(nowMs + NIGHT_HOURS * 3600000, usage && usage.ok ? 'night' : 'usage-unknown');
}

/**
 * How much of the week the burn leaves untouched (`keepPct`).
 *
 * A burn spends what would otherwise expire. What expires is what the person
 * does not need for the rest of the week, AFTER the burn:
 *
 * - `hardness: 'all'` (the user said so) → nothing but the floor.
 * - The week resets before the burn ends → nothing but the floor.
 * - Else: the person's own pace this week (burn spend of earlier nights taken
 *   out — `burnSpentPct`), over the hours that follow the burn — no margin
 *   on top: a week that ends short of its limit is the failure a burn exists
 *   to prevent. On a plan WITHOUT a 5-hour window nothing else brakes a burn, so
 *   early in the week — when a pace says little — an even share of the week
 *   counts as needed, fading out as the week's own numbers come in.
 * @returns {{ keepPct: number, why: string, hoursAfter: number, paceNeedPct: number, priorPct: number }}
 */
function deriveKeep({ usage, nowMs, horizonAt = null, horizonWhy = null, hardness = 'expiring', burnSpentPct = 0 } = {}) {
  const none = (why) => ({ keepPct: WEEK_FLOOR_PCT, why, hoursAfter: 0, paceNeedPct: 0, priorPct: 0 });
  if (hardness === 'all') return none('all');
  if (!usage || !usage.ok || usage.weeklyResetMin == null) return { keepPct: MIN_KEEP_PCT, why: 'unknown', hoursAfter: 0, paceNeedPct: 0, priorPct: 0 };
  const hoursLeft = usage.weeklyResetMin / 60;
  const endMs = horizonAt ? Date.parse(horizonAt) : nowMs + NIGHT_HOURS * 3600000;
  const hoursAfter = Math.max(0, hoursLeft - Math.max(0, (endMs - nowMs) / 3600000));
  // The horizon is clipped just before the reset, so a sliver of week "after" it is no week: it expires.
  if (hoursAfter <= EXPIRES_EPSILON_H || horizonWhy === 'week-reset') return none('expires');
  const elapsed = Math.max(MIN_ELAPSED_FOR_PACE_H, WEEK_HOURS - hoursLeft);
  const own = Math.max(0, usage.weeklyUsed - Math.max(0, burnSpentPct || 0));
  const paceNeed = KEEP_PACE_FACTOR * (own / elapsed) * hoursAfter;
  const weekShare = clamp((WEEK_HOURS - hoursLeft) / WEEK_HOURS, 0, 1);
  const prior = usage.hasWindow !== false ? 0 : (1 - weekShare) * (hoursAfter / WEEK_HOURS) * 100;
  const keep = Math.max(MIN_KEEP_PCT, paceNeed, prior);
  return {
    keepPct: round1(Math.min(100, keep)),
    // What stays when a burn runs to the limit (#1401): the pace need alone, no fixed MIN_KEEP_PCT on top.
    keepToLimitPct: round1(Math.min(100, Math.max(WEEK_FLOOR_PCT, paceNeed, prior))),
    why: keep === prior && prior > paceNeed ? 'even-share' : keep === paceNeed && paceNeed > MIN_KEEP_PCT ? 'pace' : 'minimum',
    hoursAfter: round1(hoursAfter),
    paceNeedPct: round1(paceNeed),
    priorPct: round1(prior),
  };
}

/** Both targets of a run in one object — what `init` stores as `state.target`. */
function deriveTarget({ usage, nowMs, pc = 'on', hardness = 'expiring', horizon, weekTarget, weekHard = false, burnSpentPct = 0 } = {}) {
  const h = deriveHorizon({ usage, nowMs, pc, horizon });
  let k = deriveKeep({ usage, nowMs, horizonAt: h.horizonAt, horizonWhy: h.why, hardness, burnSpentPct });
  // The person's own goal is exact: higher or lower than the derived keep, and no run to the limit past it.
  const asked = weekTarget !== undefined && weekTarget !== null;
  if (asked) {
    const keep = round1(Math.max(WEEK_FLOOR_PCT, 100 - weekTarget));
    k = { keepPct: keep, keepToLimitPct: keep, why: 'target' };
  }
  return {
    pc: pc === 'off' ? 'off' : 'on',
    hardness: hardness === 'all' ? 'all' : 'expiring',
    keepPct: k.keepPct,
    keepToLimitPct: k.keepToLimitPct !== undefined ? k.keepToLimitPct : k.keepPct,
    keepWhy: k.why,
    horizonAt: h.horizonAt,
    horizonWhy: h.why,
    ...(horizon !== undefined && horizon !== null ? { horizonAsked: horizon } : {}),
    ...(asked ? { weekTargetPct: weekTarget, ...(weekHard ? { weekHard: true } : {}) } : {}),
  };
}

/**
 * A fixed --reserve raises the keep to at least that much — also the keep of a
 * run to the limit (`keepToLimitPct`): the start line named it. A week target
 * of the person wins over it.
 */
function applyReserve(target, reservePct) {
  if (reservePct === undefined || target.keepWhy === 'target') return target;
  target.reserveAskedPct = reservePct;
  target.keepToLimitPct = Math.max(target.keepToLimitPct, reservePct);
  if (target.keepPct < reservePct) {
    target.keepPct = reservePct;
    target.keepWhy = 'reserve';
  }
  return target;
}

/**
 * The PC decision of the evening changed after this run started — another
 * burn session asked the question, or the answer came after a default was
 * taken. The run follows it: the horizon, and the keep that depends on it,
 * are derived again from the current usage. What the user set for this run
 * (hardness, an explicit horizon, a fixed reserve) stays.
 * @returns {object|null} the new state, or null when nothing changes
 */
function retarget(state, { pc, usage, nowMs }) {
  const t = state && state.target;
  if (!t || (pc !== 'off' && pc !== 'on') || t.pc === pc) return null;
  // A --pc given to this run is the user's word for this run: the evening's answer does not move it.
  if (t.pcFixed || state.status === 'finished') return null;
  const s = clone(state);
  if (!(state.burn && state.burn.active) || state.drained) {
    // Nothing is burned any more, so there is no horizon to move — but the
    // PC decision still decides what the watchdog and the shutdown watcher do.
    s.target = { ...t, pc };
    pushEvent(s, nowMs, 'retarget', { pc, horizonAt: t.horizonAt || null, keepPct: t.keepPct });
    return s;
  }
  // Without a reading there is no horizon to derive: the next gate call decides.
  if (!usage || !usage.ok) return null;
  s.target = rederiveTarget(state, { pc, usage, nowMs });
  pushEvent(s, nowMs, 'retarget', { pc, horizonAt: s.target.horizonAt, keepPct: s.target.keepPct });
  return s;
}

/**
 * The run's targets derived again from the current usage: same hardness,
 * same explicit horizon, same fixed reserve. A target from before a weekly
 * reset (`stale`) starts from scratch — last week's burns are not this
 * week's spend.
 */
function rederiveTarget(state, { pc, usage, nowMs }) {
  const t = state.target;
  const first = state.plan && typeof state.plan.remainingAtFirstStart === 'number' ? state.plan.remainingAtFirstStart
    : (state.plan && state.plan.remainingAtStart);
  const own = !t.stale && typeof first === 'number' ? Math.max(0, first - usage.weeklyRemaining) : 0;
  const prior = t.stale ? 0 : (t.priorBurnPct || 0);
  // Hours the person asked for run from the start: a target derived again keeps their end.
  const endMs = Date.parse(t.horizonAt);
  const keepEnd = !t.stale && t.horizonWhy === 'asked' && endMs > nowMs;
  // Last week's goal says nothing about a new week.
  const next = deriveTarget({ usage, nowMs, pc: pc || t.pc, hardness: t.hardness, horizon: keepEnd ? (endMs - nowMs) / 3600000 : t.horizonAsked, weekTarget: t.stale ? undefined : t.weekTargetPct, weekHard: t.weekHard, burnSpentPct: prior + own });
  // A state from before `reserveAskedPct` knows its reserve only where it raised the keep.
  applyReserve(next, t.reserveAskedPct !== undefined ? t.reserveAskedPct : (t.keepWhy === 'reserve' ? t.keepPct : undefined));
  if (keepEnd) next.horizonAsked = t.horizonAsked;
  next.priorBurnPct = prior;
  if (t.pcFixed) next.pcFixed = true;
  return next;
}

// ---------------------------------------------------------------------------
// Estimates and calibration
// ---------------------------------------------------------------------------

function planScale(plan) {
  const cap = PLANS[planId(plan)]?.capacity || PLANS.max.capacity;
  return PLANS.ultra.capacity / cap;
}

/**
 * Planning estimates for a plan: measured medians when at least
 * CALIBRATION_MIN_SAMPLES runs recorded them, else defaults scaled by plan.
 */
function calibrationFor(calibration, plan) {
  const scale = planScale(plan);
  const entry = (calibration && plan && calibration[calibrationKey(plan)]) || {};
  const lane = Array.isArray(entry.laneHourlyPct) ? entry.laneHourlyPct.filter(isPos).slice(-CALIBRATION_KEEP) : [];
  const unit = Array.isArray(entry.unitCostPct) ? entry.unitCostPct.filter(isPos).slice(-CALIBRATION_KEEP) : [];
  const laneMeasured = lane.length >= CALIBRATION_MIN_SAMPLES;
  const unitMeasured = unit.length >= CALIBRATION_MIN_SAMPLES;
  return {
    plan: plan || null,
    laneHourlyPct: laneMeasured ? median(lane) : DEFAULTS_AT_MAX20.laneHourlyPct * scale,
    unitCostPct: unitMeasured ? median(unit) : DEFAULTS_AT_MAX20.unitCostPct * scale,
    source: {
      laneHourly: laneMeasured ? `measured (${lane.length})` : 'default',
      unitCost: unitMeasured ? `measured (${unit.length})` : 'default',
    },
  };
}

/** A task a refill round found (`state enqueue`) — as opposed to the queue the run started with. */
function isRefill(task) {
  return task.source === 'refill';
}

/** Low-priority padding of the start queue (P3–P5, old `discovery` items). A refill task is not filler. */
function isFiller(task) {
  if (isRefill(task)) return false;
  return FILLER_PRIORITIES.has(task.priority) || task.source === 'discovery';
}

/**
 * Mechanical and filler tasks never run deeper than standard — opus on a
 * lint fix is spend without quality. A refill task takes the run's profile:
 * it is the burn's actual work once the first queue is done.
 */
function taskProfile(task, runProfile) {
  return task.mechanical || isFiller(task) ? 'standard' : runProfile;
}

function taskCost(size, profile, cal) {
  return cal.unitCostPct * (SIZE_WEIGHT[size] || SIZE_WEIGHT.M) * PROFILES[profile].depthFactor;
}

function queueCost(tasks, runProfile, cal) {
  return tasks.reduce((sum, t) => sum + taskCost(t.size, taskProfile(t, runProfile), cal), 0);
}

function laneHourly(profile, cal) {
  return cal.laneHourlyPct * PROFILES[profile].depthFactor;
}

/** What the tasks in flight still cost in full — the gate counts each one, at its own size and depth. */
function inFlightCost(state, runProfile, cal) {
  return (state.inFlight || []).reduce((n, t) => n + taskCost(t.size, t.profile || taskProfile(t, runProfile), cal), 0);
}

function modelOverrides(profile) {
  const out = {};
  for (const role of PROFILES[profile].opusRoles) out[role] = 'opus';
  return out;
}

function sortQueue(queue) {
  const rank = (p) => {
    const i = PRIORITY_ORDER.indexOf(p);
    return i === -1 ? PRIORITY_ORDER.length : i;
  };
  return queue
    .map((t, i) => ({ t, i }))
    .sort((a, b) => rank(a.t.priority) - rank(b.t.priority) || a.i - b.i)
    .map(({ t }) => t);
}

function normalizeTask(t, i) {
  if (!t || typeof t !== 'object') throw new Error(`queue item ${i} is not an object`);
  const size = ['S', 'M', 'L'].includes(t.size) ? t.size : 'M';
  const priority = PRIORITY_ORDER.includes(t.priority) ? t.priority : 'P2';
  return {
    id: String(t.id || `t${i + 1}`),
    task: String(t.task || t.title || ''),
    size,
    priority,
    mechanical: !!t.mechanical,
    source: t.source || (priority === 'P0' ? 'prompt' : 'issue'),
    files: Array.isArray(t.files) ? t.files.map(String) : [],
    ...(t.branch ? { branch: String(t.branch) } : {}),
    ...(t.generator ? { generator: String(t.generator) } : {}),
    ...(Number.isFinite(t.round) ? { round: t.round } : {}),
    ...(t.exclusive ? { exclusive: true } : {}),
    ...(t.benefit ? { benefit: String(t.benefit) } : {}),
    ...(t.why ? { why: String(t.why).slice(0, 300) } : {}),
  };
}

/** Two task texts that say the same thing: case, punctuation and spacing aside. */
function taskKey(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

// ---------------------------------------------------------------------------
// offer — should Q4 show "Budget verbrennen"?
// ---------------------------------------------------------------------------

/**
 * The option is worth showing when, at the user's own pace this week, a
 * meaningful slice of the budget would expire unused. The first version
 * showed it only above 80 % used — exactly where little is left and a normal
 * run uses it anyway.
 */
function offer(usage, { thread = false } = {}) {
  // A Claude Project thread is never asked about the budget (#1261): the
  // option is not shown there, whatever the usage. Only the person's own
  // literal `/do-run burn` starts a burn in a thread.
  if (thread) return { offer: false, reason: 'project-thread' };
  if (!usage || !usage.ok) return { offer: false, reason: 'usage-unknown' };
  if (usage.weeklyResetMin == null) return { offer: false, reason: 'no-reset-time' };
  const hoursLeft = usage.weeklyResetMin / 60;
  if (hoursLeft < 1) return { offer: false, reason: 'reset-imminent', hoursUntilReset: round1(hoursLeft) };
  const elapsed = Math.max(MIN_ELAPSED_FOR_PACE_H, WEEK_HOURS - hoursLeft);
  const pace = usage.weeklyUsed / elapsed;
  const projectedSpend = pace * hoursLeft;
  const projectedUnused = Math.max(0, usage.weeklyRemaining - projectedSpend);
  const burnable = projectedUnused - RESERVE_PCT;
  const ok = burnable >= MIN_OFFER_PCT;
  return {
    offer: ok,
    reason: ok ? 'unused-budget' : 'on-pace',
    remainingPct: round1(usage.weeklyRemaining),
    hoursUntilReset: round1(hoursLeft),
    pacePctPerHour: round2(pace),
    projectedUnusedPct: round1(projectedUnused),
    burnablePct: round1(Math.max(0, burnable)),
  };
}

// ---------------------------------------------------------------------------
// plan — depth first, lanes to reach the targets
// ---------------------------------------------------------------------------

/**
 * What working sessions that are NOT burns are kept free: they always go
 * first. Each one reserves a standard lane for FOREIGN_LANE_HOURS — of the
 * 5-hour window (capped) and of the week. The burn keeps going up to that
 * line and only holds when the line is reached.
 */
function foreignReserve(env, cal) {
  const count = Math.max(0, Math.floor((env && env.foreign) || 0));
  // Many open sessions rarely all work a full lane: three sessions' worth is the most that is kept.
  const share = Math.min(count, FOREIGN_MAX_COUNTED);
  return {
    count,
    windowPct: Math.min(FOREIGN_WINDOW_CAP_PCT, share * cal.laneHourlyPct * SESSION_PER_WEEKLY_DEFAULT * FOREIGN_LANE_HOURS),
    weekPct: share * cal.laneHourlyPct * FOREIGN_LANE_HOURS,
  };
}

/**
 * How many lanes it takes to reach the target in the time there is.
 *
 * - Plan with a 5-hour window: fill what is left of the window by its reset
 *   (the week's keep still stops the burn, but the window sets the pace).
 * - No window: spend what is burnable of the week by the horizon — tonight
 *   when nothing says otherwise — and never later than the weekly reset.
 *
 * Every burn session on this PC plans for its share of the account
 * (`env.burnSessions`), and together they never run more than
 * MACHINE_LANE_CAP lanes.
 */
function laneTarget({ usage, keepPct, horizonAt, nowMs, profile, cal, laneCap = LANE_CAP, windowRate, weekRate, skew = 1, env = {} }) {
  const share = Math.max(1, Math.floor(env.burnSessions || 1));
  const cap = Math.max(1, Math.min(laneCap, Math.floor(MACHINE_LANE_CAP / share)));
  const foreign = foreignReserve(env, cal);
  let need;
  if (usage.hasWindow !== false) {
    const hours = Math.max(0.25, (usage.sessionResetMin != null ? usage.sessionResetMin : 300) / 60);
    const room = Math.max(0, (toLimitOk(true, foreign, env) ? WINDOW_LIMIT_PCT : WINDOW_TARGET_PCT) - usage.sessionUsed - foreign.windowPct);
    const rate = isPos(windowRate) ? windowRate : laneHourly(profile, cal) * SESSION_PER_WEEKLY_DEFAULT;
    need = (room * LANE_HEADROOM) / (rate * hours) / share;
  } else {
    const hoursWeek = (usage.weeklyResetMin != null ? usage.weeklyResetMin / 60 : WEEK_HOURS) * TIME_MARGIN;
    const hoursHorizon = horizonAt ? (Date.parse(horizonAt) - nowMs) / 3600000 : NIGHT_HOURS;
    const hours = Math.max(0.25, Math.min(hoursWeek, hoursHorizon));
    const room = Math.max(0, usage.weeklyRemaining - keepPct - foreign.weekPct);
    // A measured weekly rate per lane replaces the estimate in BOTH
    // directions: an estimate four times too high kept a whole night on one
    // lane and stopped 5 points short of the target (2026-12-13).
    const perLane = isPos(weekRate) ? weekRate : laneHourly(profile, cal) * Math.max(1, skew);
    need = room / (perLane * hours) / share;
  }
  return clamp(Math.ceil(need) || 1, 1, cap);
}

/**
 * Derive the burn plan.
 *
 * 1. Keep: how much of the week stays (`target.keepPct`; without a target the
 *    fixed base reserve). Nothing burnable above it → `no-budget`.
 * 2. Profile: `max`, capped at `deep` when little is spendable, and lowered to
 *    `deep` when the core queue fits the budget at deep but not at max —
 *    finishing the user's tasks beats half of them at maximum depth.
 * 3. Lanes: what it takes to reach the targets (`laneTarget`). The gate
 *    re-sizes them at every call; this is the first value.
 *
 * A burn never refuses for being "not worth it" and — with refill on — never
 * for an empty queue: the limits are the job, the queue is only its start.
 * `uplift` (budget ÷ the core queue's cost at standard depth) is reported so
 * the plan can say how far beyond the queue the burn will go.
 */
function derivePlan({ usage, queue, calibration, plan, laneCap = LANE_CAP, reservePct = RESERVE_PCT, target = null, refill = false, nowMs = Date.now(), env = {} }) {
  if (!usage || !usage.ok) return { ok: false, reason: 'usage-unknown', detail: usage && usage.reason };
  if (usage.weeklyResetMin == null) return { ok: false, reason: 'no-reset-time' };
  const tasks = (queue || []).map(normalizeTask);
  if (!tasks.length && !refill) return { ok: false, reason: 'empty-queue' };
  const hours = usage.weeklyResetMin / 60;
  if (hours < 0.5) return { ok: false, reason: 'reset-imminent', hoursUntilReset: round1(hours) };

  const cal = calibrationFor(calibration, plan || usage.plan);
  const remaining = usage.weeklyRemaining;
  const keep = target && Number.isFinite(target.keepPct) ? target.keepPct : reservePct;
  const spendable = remaining - keep;
  if (spendable <= 0) {
    return { ok: false, reason: 'no-budget', remainingPct: round1(remaining), reservePct: round1(keep), keepPct: round1(keep), keepWhy: target ? target.keepWhy : 'reserve' };
  }

  const core = tasks.filter((t) => !isFiller(t));
  const costStandardCore = queueCost(core, 'standard', cal);
  let profile = spendable < MIN_SPENDABLE_PCT ? 'deep' : 'max';
  if (profile === 'max' && queueCost(core, 'max', cal) > spendable && queueCost(core, 'deep', cal) <= spendable) {
    profile = 'deep';
  }

  const horizonAt = target ? target.horizonAt : null;
  const lanes = laneTarget({ usage, keepPct: keep, horizonAt, nowMs, profile, cal, laneCap, env });
  const hoursToHorizon = horizonAt ? Math.max(0.25, (Date.parse(horizonAt) - nowMs) / 3600000) : Infinity;
  const hoursAvail = Math.max(0.25, Math.min(hours * TIME_MARGIN, hoursToHorizon));
  const costProfile = queueCost(tasks, profile, cal);
  // With refill on, the whole burnable budget is the job — not only the queue.
  const affordable = refill ? spendable : Math.max(0, Math.min(costProfile, spendable));
  const uplift = costStandardCore > 0 ? spendable / costStandardCore : Infinity;
  const capacityPct = lanes * laneHourly(profile, cal) * hoursAvail;
  return {
    ok: true,
    profile,
    lanes,
    laneCap,
    reservePct: round1(keep),
    keepPct: round1(keep),
    keepWhy: target ? target.keepWhy : 'reserve',
    horizonAt: horizonAt || null,
    pc: target ? target.pc : null,
    hardness: target ? target.hardness : null,
    hasWindow: usage.hasWindow !== false,
    refill: !!refill,
    baseReservePct: reservePct,
    remainingPct: round1(remaining),
    spendablePct: round1(spendable),
    hoursUntilReset: round1(hours),
    requiredPerHour: round2(affordable / hoursAvail),
    uplift: Number.isFinite(uplift) ? round2(uplift) : null,
    costStandardCorePct: round2(costStandardCore),
    costProfilePct: round2(costProfile),
    affordablePct: round2(affordable),
    gapPct: round1(Math.max(0, affordable - capacityPct)),
    leftoverPct: round1(refill ? 0 : Math.max(0, spendable - costProfile)),
    planName: cal.plan,
    estimates: {
      laneHourlyPct: round2(cal.laneHourlyPct),
      unitCostPct: round2(cal.unitCostPct),
      source: cal.source,
    },
    tasks: tasks.length,
    coreTasks: core.length,
  };
}

// ---------------------------------------------------------------------------
// State — pure transitions (each returns a new state)
// ---------------------------------------------------------------------------

function pushEvent(s, nowMs, type, data = {}) {
  s.events = Array.isArray(s.events) ? s.events : [];
  s.events.push({ at: iso(nowMs), type, ...data });
  if (s.events.length > MAX_EVENTS) s.events = s.events.slice(-MAX_EVENTS);
  s.heartbeatAt = iso(nowMs);
}

function newRefill(enabled) {
  return { enabled: !!enabled, round: 0, emptyStreak: 0, emptySince: [], pending: null, landedSinceQa: 0, lastQa: null, history: [] };
}

function newState({ slug, integrationBranch, plan, queue, usage, nowMs, sessionId, resumeAuto = 'continue', autoArmed = false, target = null, refill = false }) {
  if (!plan || !plan.ok) throw new Error(`plan not ok: ${plan && plan.reason}`);
  if (!slug || !integrationBranch) throw new Error('slug and integrationBranch are required');
  const s = {
    version: STATE_VERSION,
    slug,
    integrationBranch,
    status: 'running',
    burn: { active: true },
    profile: plan.profile,
    lanes: plan.lanes,
    laneCap: plan.laneCap,
    reservePct: plan.baseReservePct,
    // What the burn aims at: how much of the week stays, when it ends by itself.
    target: target || null,
    // Where the next tasks come from once the queue runs short.
    refill: newRefill(refill),
    plan: {
      requiredPerHour: plan.requiredPerHour,
      uplift: plan.uplift,
      reservePct: plan.reservePct,
      remainingAtStart: usage.weeklyRemaining,
      remainingAtFirstStart: usage.weeklyRemaining,
      startedAt: iso(nowMs),
      firstStartedAt: iso(nowMs),
      planName: plan.planName,
      estimates: plan.estimates,
    },
    weekResetAt: usage.weeklyResetMin != null ? iso(nowMs + usage.weeklyResetMin * 60000) : null,
    sessionId: sessionId || null,
    resume: { auto: parseResumeAuto(resumeAuto), autoArmed: !!autoArmed, cronFor: null },
    budgetAt: {
      remainingPct: usage.weeklyRemaining,
      sessionPct: usage.sessionUsed,
      checkedAt: iso(nowMs),
      ...(usage.hasWindow === false ? { hasWindow: false } : {}),
      ...(usage.sessionResetMin != null ? { sessionResetAt: iso(nowMs + usage.sessionResetMin * 60000) } : {}),
    },
    readings: [],
    holds: 0,
    queue: sortQueue((queue || []).map(normalizeTask)),
    inFlight: [],
    done: [],
    failed: [],
    skipped: [],
    drained: false,
    drainReason: null,
    lastResume: null,
    events: [],
  };
  pushEvent(s, nowMs, 'init', { profile: s.profile, lanes: s.lanes, keepPct: plan.reservePct, horizonAt: (target && target.horizonAt) || null, refill: !!refill });
  return s;
}

function findIndex(list, id) {
  return list.findIndex((t) => t.id === id);
}

function enterDrain(s, reason, nowMs) {
  if (s.drained) return s;
  s.drained = true;
  s.drainReason = reason;
  if (s.status === 'running' || s.status === 'paused') s.status = 'draining';
  pushEvent(s, nowMs, 'drain', { reason });
  return s;
}

/** Claim a queue item for a lane: it moves to inFlight before the spawn. */
function claimTask(state, id, nowMs, info = {}) {
  const s = clone(state);
  const i = findIndex(s.queue, id);
  if (i === -1) throw new Error(`task ${id} is not queued`);
  const [task] = s.queue.splice(i, 1);
  s.inFlight.push({
    ...task,
    profile: info.profile || taskProfile(task, s.burn && s.burn.active ? s.profile : 'standard'),
    claimedAt: iso(nowMs),
    startRemainingPct: s.budgetAt ? s.budgetAt.remainingPct : null,
    agent: info.agent || null,
    agentId: info.agentId || null,
    sessionId: info.sessionId || s.sessionId || null,
    branch: info.branch || task.branch || null,
    worktree: info.worktree || null,
    checkpoints: 0,
  });
  pushEvent(s, nowMs, 'claim', { id });
  return s;
}

function updateInFlight(state, id, patch, nowMs, eventType) {
  const s = clone(state);
  const i = findIndex(s.inFlight, id);
  if (i === -1) throw new Error(`task ${id} is not in flight`);
  s.inFlight[i] = { ...s.inFlight[i], ...patch };
  pushEvent(s, nowMs, eventType, { id, ...patch });
  return s;
}

function landTask(state, id, { sha, pushed = true }, nowMs) {
  const s = clone(state);
  const i = findIndex(s.inFlight, id);
  if (i === -1) throw new Error(`task ${id} is not in flight`);
  const [task] = s.inFlight.splice(i, 1);
  s.done.push({ ...task, sha: sha || null, pushed: pushed !== false, landedAt: iso(nowMs) });
  if (s.refill) s.refill.landedSinceQa = (s.refill.landedSinceQa || 0) + 1;
  pushEvent(s, nowMs, 'land', { id, sha: sha || null });
  return s;
}

function requeueTask(state, id, { branch, note, salvage, excluded } = {}, nowMs) {
  const s = clone(state);
  const i = findIndex(s.inFlight, id);
  if (i === -1) throw new Error(`task ${id} is not in flight`);
  const [task] = s.inFlight.splice(i, 1);
  const back = {
    id: task.id, task: task.task, size: task.size, priority: task.priority,
    mechanical: task.mechanical, source: task.source, files: task.files || [],
    ...(task.generator ? { generator: task.generator } : {}),
    ...(Number.isFinite(task.round) ? { round: task.round } : {}),
    ...(task.exclusive ? { exclusive: true } : {}),
    ...(task.benefit ? { benefit: task.benefit } : {}),
    ...(branch || task.branch ? { branch: branch || task.branch } : {}),
    ...(note ? { note } : {}),
    ...(salvage ? { salvage } : {}),
    // Paths the salvage refused as secret-shaped: the requeued task starts
    // without them, so it needs to know rather than find out silently.
    ...(excluded && excluded.length ? { excluded } : {}),
    requeues: (task.requeues || 0) + 1,
  };
  s.queue.unshift(back);
  s.queue = sortQueue(s.queue);
  pushEvent(s, nowMs, 'requeue', { id, branch: back.branch || null, salvage: salvage || null, excluded: back.excluded || null });
  return s;
}

function failTask(state, id, { reason } = {}, nowMs) {
  const s = clone(state);
  const i = findIndex(s.inFlight, id);
  if (i === -1) throw new Error(`task ${id} is not in flight`);
  const [task] = s.inFlight.splice(i, 1);
  s.failed.push({ ...task, reason: reason || null, failedAt: iso(nowMs) });
  pushEvent(s, nowMs, 'fail', { id, reason: reason || null });
  return s;
}

function pauseState(state, { reason, resumeAtMs }, nowMs) {
  const s = clone(state);
  s.status = 'paused';
  s.pause = { reason: reason || 'window', since: iso(nowMs), resumeAt: resumeAtMs ? iso(resumeAtMs) : null };
  pushEvent(s, nowMs, 'pause', s.pause);
  return s;
}

/**
 * Switch the burn off and keep the run: the open core tasks finish at
 * standard depth on one lane. Filler (P3–P5, discovery) and everything a
 * refill round found is dropped, and no further round is asked for — all of
 * it only existed to spend budget.
 */
function burnOff(state, reason, nowMs) {
  const s = clone(state);
  s.burn = { active: false, offReason: reason || 'user', offAt: iso(nowMs) };
  s.profile = 'standard';
  s.lanes = 1;
  const drop = (t) => isFiller(t) || isRefill(t);
  const keep = [];
  for (const t of s.queue) (drop(t) ? s.skipped : keep).push(drop(t) ? { ...t, skippedReason: 'burn-off' } : t);
  s.queue = keep;
  if (s.refill) s.refill = { ...s.refill, enabled: false, wasEnabled: !!(s.refill.enabled || s.refill.wasEnabled), pending: null };
  pushEvent(s, nowMs, 'burn-off', { reason: reason || 'user', skipped: s.skipped.length });
  return s;
}

function finishState(state, status, nowMs) {
  const s = clone(state);
  s.status = 'finished';
  s.result = status || 'COMPLETED';
  s.finishedAt = iso(nowMs);
  pushEvent(s, nowMs, 'finish', { result: s.result });
  return s;
}

/**
 * The resume policy. `continue` / `on` → continue, `off` → off, absent → the
 * default `continue`; anything else is an error — a typo must not silently
 * arm an automatic burn the user switched off.
 */
function parseResumeAuto(value) {
  if (value === undefined || value === null) return 'continue';
  const v = String(value).trim().toLowerCase();
  if (v === 'continue' || v === 'on') return 'continue';
  if (v === 'off') return 'off';
  throw new Error(`resume policy must be continue|on|off, got "${value}"`);
}

function parseYesNo(name, value) {
  if (value === undefined) return undefined;
  const v = String(value).trim().toLowerCase();
  if (v === 'yes') return true;
  if (v === 'no') return false;
  throw new Error(`--${name} must be yes|no, got "${value}"`);
}

/** One of a fixed set of words: absent → fallback, anything else is an error. */
function parseChoice(name, value, choices, fallback) {
  if (value === undefined || value === null || value === true) return fallback;
  const v = String(value).trim().toLowerCase();
  if (choices.includes(v)) return v;
  throw new Error(`--${name} must be ${choices.join('|')}, got "${value}"`);
}

/** A numeric CLI knob: absent → fallback; present → a number in range, else an error. */
function parseNumberOpt(name, value, fallback, { min, max, integer = false }) {
  if (value === undefined) return fallback;
  const n = value === true ? NaN : Number(String(value).trim() === '' ? NaN : value);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new Error(`--${name} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}, got "${value}"`);
  }
  return n;
}

function setResumePolicy(state, { auto, autoArmed }, nowMs) {
  const s = clone(state);
  s.resume = { ...(s.resume || {}) };
  if (auto !== undefined) s.resume.auto = parseResumeAuto(auto);
  if (autoArmed !== undefined) s.resume.autoArmed = !!autoArmed;
  pushEvent(s, nowMs, 'resume-policy', { auto: s.resume.auto, autoArmed: s.resume.autoArmed });
  return s;
}

// ---------------------------------------------------------------------------
// Refill — the next round of tasks
// ---------------------------------------------------------------------------

/** Which generator a task is credited to. */
function generatorOf(task) {
  if (task.generator) return task.generator;
  return isRefill(task) ? 'intent' : 'prompt';
}

/** Landed / failed per generator. */
function generatorStats(state) {
  const stats = {};
  const bump = (t, k) => {
    const g = generatorOf(t);
    stats[g] = stats[g] || { landed: 0, failed: 0 };
    stats[g][k]++;
  };
  for (const t of state.done || []) bump(t, 'landed');
  for (const t of state.failed || []) bump(t, 'failed');
  return stats;
}

/** Generators whose tasks mostly fail: no more rounds for them in this run. */
function benchedGenerators(state) {
  const out = new Set();
  for (const [g, n] of Object.entries(generatorStats(state))) {
    if (REFILL_GENERATORS.includes(g) && n.landed + n.failed >= BENCH_MIN_TASKS && n.failed > n.landed) out.add(g);
  }
  return out;
}

/**
 * The ladder this run still walks, and the generator whose turn it is. A
 * source that came back empty since the last round that found something
 * (`refill.emptySince`) is skipped: asking it again before anything changed
 * buys nothing. When every source is dry the burn does not give up yet: one
 * **last call** goes to the source closest to the user's goal, with the wide
 * brief (`lastCall` — burn-refill.md). Only when that comes back empty too,
 * or every source is benched, is there no next round — `null`, the burn has
 * nothing left to do.
 */
function nextGenerator(state) {
  const benched = benchedGenerators(state);
  const dry = new Set((state.refill && state.refill.emptySince) || []);
  const ladder = REFILL_LADDER.filter((g) => !benched.has(g));
  const round = (state.refill && state.refill.round) || 0;
  for (let i = 0; i < ladder.length; i++) {
    const generator = ladder[(round + i) % ladder.length];
    if (!dry.has(generator)) return { generator, ladder, benched: [...benched], dry: [...dry] };
  }
  if (ladder.length && !(state.refill && state.refill.lastCall)) {
    return { generator: ladder[0], ladder, benched: [...benched], dry: [...dry], lastCall: true };
  }
  return null;
}

/** How many open proposals a run keeps for its report. */
const PROPOSAL_CAP = 30;

/**
 * Add the tasks a refill round found. A task the run already knows (same id,
 * or the same text as anything queued, in flight, landed, failed or skipped)
 * is dropped. A task that names no files runs alone (`exclusive`): nobody
 * knows what it touches. The user's own prompt stays first — a found task is
 * never P0. An item marked `proposal: true` is a decision that belongs to the
 * user (a new dependency, a changed interface, a removed feature): it is
 * written down for the report and never queued.
 * @returns {{ state, added: object[], proposed: object[], dropped: Array<{ id: string, why: string }> }}
 */
function enqueueTasks(state, tasks, { generator, askedRound } = {}, nowMs) {
  const s = clone(state);
  s.refill = { ...newRefill(false), ...(s.refill || {}) };
  const pending = s.refill.pending;
  const gen = String(generator || (pending && pending.generator) || '');
  if (![...REFILL_GENERATORS, ...EXTRA_GENERATORS].includes(gen)) {
    throw new Error(`--generator must be one of ${[...REFILL_GENERATORS, ...EXTRA_GENERATORS].join('|')}, got "${gen}"`);
  }
  // The round number the gate named (1-based). A late report of a round that
  // was given up must not close the round asked after it — its tasks still count.
  const asked = /^\d+$/.test(String(askedRound)) ? Number(askedRound) : null;
  const answers = !!(pending && pending.generator === gen && (asked === null || asked === pending.round + 1));
  const round = answers ? pending.round : Math.max(0, (s.refill.round || 0) - 1);
  const knownText = new Set();
  const knownIds = new Set();
  for (const list of [s.queue, s.inFlight, s.done, s.failed, s.skipped]) {
    for (const t of list || []) { knownText.add(taskKey(t.task)); knownIds.add(t.id); }
  }
  const added = [];
  const dropped = [];
  const proposed = [];
  const knownProposals = new Set((s.proposals || []).map((p) => taskKey(p.text)));
  (Array.isArray(tasks) ? tasks : []).forEach((raw, i) => {
    if (raw && typeof raw === 'object' && raw.proposal) {
      const text = String(raw.task || raw.title || '').trim();
      const key = taskKey(text);
      if (!key) { dropped.push({ id: `#${i + 1}`, why: 'no-text' }); return; }
      if (knownProposals.has(key)) { dropped.push({ id: `#${i + 1}`, why: 'duplicate' }); return; }
      knownProposals.add(key);
      proposed.push({
        text: text.slice(0, 400),
        ...(raw.why ? { why: String(raw.why).slice(0, 300) } : {}),
        ...(Array.isArray(raw.options) && raw.options.length ? { options: raw.options.slice(0, 4).map((o) => String(o).slice(0, 200)) } : {}),
        generator: gen,
        at: iso(nowMs),
      });
      return;
    }
    let t;
    try { t = normalizeTask(raw, i); } catch { dropped.push({ id: `#${i + 1}`, why: 'not-a-task' }); return; }
    const key = taskKey(t.task);
    if (!key) { dropped.push({ id: t.id, why: 'no-text' }); return; }
    if (knownText.has(key)) { dropped.push({ id: t.id, why: 'duplicate' }); return; }
    const base = raw && raw.id ? String(raw.id) : `${gen}-r${round + 1}-${i + 1}`;
    let id = base;
    for (let n = 2; knownIds.has(id); n++) id = `${base}-${n}`;
    knownIds.add(id);
    knownText.add(key);
    added.push({
      ...t,
      id,
      priority: t.priority === 'P0' ? 'P1' : t.priority,
      source: 'refill',
      generator: gen,
      round,
      ...(t.files.length ? {} : { exclusive: true }),
    });
  });
  s.queue = sortQueue([...s.queue, ...added]);
  if (proposed.length) s.proposals = [...(s.proposals || []), ...proposed].slice(-PROPOSAL_CAP);
  if (answers) {
    s.refill.history = [...(s.refill.history || []), { round, generator: gen, at: iso(nowMs), added: added.length, ...(pending.lastCall ? { lastCall: true } : {}) }].slice(-40);
    s.refill.emptyStreak = added.length ? 0 : (s.refill.emptyStreak || 0) + 1;
    s.refill.staleStreak = 0;
    if (!added.length) s.refill.emptySince = [...new Set([...(s.refill.emptySince || []), gen])];
    // The last call came back empty: now there is honestly nothing left.
    if (pending.lastCall) s.refill.lastCall = added.length ? null : 'empty';
    s.refill.pending = null;
  }
  // New work changes what every source can find: all of them are asked again,
  // and a later dry spell gets its own last call.
  if (added.length) { s.refill.emptySince = []; s.refill.lastCall = null; }
  // A run that was winding down because nothing was left has work again.
  if (added.length && s.drained && s.drainReason === 'nothing-left' && s.status !== 'finished') {
    s.drained = false;
    s.drainReason = null;
    if (s.status === 'draining') s.status = 'running';
  }
  pushEvent(s, nowMs, 'enqueue', { generator: gen, round, added: added.length, dropped: dropped.length, ...(proposed.length ? { proposed: proposed.length } : {}) });
  return { state: s, added, proposed, dropped };
}

/** A full QA run happened: the count of tasks landed since starts again. */
function recordQa(state, result, nowMs) {
  const s = clone(state);
  s.refill = { ...newRefill(false), ...(s.refill || {}) };
  s.refill.landedSinceQa = 0;
  s.refill.lastQa = { at: iso(nowMs), result: result === 'red' ? 'red' : 'green' };
  pushEvent(s, nowMs, 'qa', { result: s.refill.lastQa.result });
  return s;
}

// ---------------------------------------------------------------------------
// gate — the decision before every spawn
// ---------------------------------------------------------------------------

/** Hours one task occupies a lane, from the same estimates as its cost. */
function taskHours(size, profile, cal) {
  return taskCost(size, profile, cal) / laneHourly(profile, cal);
}

/**
 * 5-hour-window percent one busy lane adds per hour. Measured from the
 * readings of the current window (a drop in `sessionUsed` marks a reset),
 * divided by the lanes that were busy — this session's and every other burn
 * session's on this PC (`lanesBusy` of a reading counts both); before there
 * is a measurement, the weekly lane rate times SESSION_PER_WEEKLY_DEFAULT.
 * Account-wide like every usage number, so a non-burn session's spend makes
 * it more careful, never less.
 */
function sessionRatePerLane(s, profile, cal) {
  const rs = s.readings || [];
  let start = 0;
  for (let i = rs.length - 1; i > 0; i--) {
    if (rs[i].sessionUsed < rs[i - 1].sessionUsed) { start = i; break; }
  }
  const win = rs.slice(start);
  if (win.length >= 2) {
    const a = win[0];
    const b = win[win.length - 1];
    const hours = (Date.parse(b.at) - Date.parse(a.at)) / 3600000;
    const busy = win.slice(0, -1).reduce((n, r) => n + (r.lanesBusy || 0), 0) / Math.max(1, win.length - 1);
    if (hours >= 0.25 && b.sessionUsed > a.sessionUsed && busy > 0) {
      return { rate: (b.sessionUsed - a.sessionUsed) / hours / busy, source: 'measured' };
    }
  }
  return { rate: laneHourly(profile, cal) * SESSION_PER_WEEKLY_DEFAULT, source: 'default' };
}

/**
 * Weekly percent one busy lane really takes per hour in this run: what the
 * week lost since the plan started, over the lane-hours this run's tasks
 * were in flight (landed ones from claim to land, running ones until now).
 * Null until WEEK_RATE_MIN_LANE_HOURS lane-hours and one whole percent lie
 * behind it — the usage reading has whole-percent steps. Account-wide spend,
 * so another session's work makes the rate higher and the burn more careful.
 */
function weekRatePerLane(s, usage, nowMs) {
  if (!s.plan || typeof s.plan.remainingAtStart !== 'number' || !usage || !Number.isFinite(usage.weeklyRemaining)) return null;
  const startMs = Date.parse(s.plan.startedAt);
  if (!Number.isFinite(startMs)) return null;
  let laneMs = 0;
  const span = (t, endMs) => {
    const from = Math.max(startMs, Date.parse(t.claimedAt));
    if (Number.isFinite(from) && Number.isFinite(endMs) && endMs > from) laneMs += endMs - from;
  };
  for (const t of s.done || []) if (t.landedAt) span(t, Date.parse(t.landedAt));
  for (const t of s.inFlight || []) span(t, nowMs);
  const laneHours = laneMs / 3600000;
  const observed = s.plan.remainingAtStart - usage.weeklyRemaining;
  if (laneHours < WEEK_RATE_MIN_LANE_HOURS || !(observed >= 1)) return null;
  return observed / laneHours;
}

/**
 * How far the estimates are off, from this run's own numbers: what the week
 * really lost since the plan started, over what the landed tasks (and half
 * of each task in flight) were estimated to cost. Never below 1 — an
 * estimate is only ever corrected upward — and other sessions' spend lands
 * in it too, which makes the burn more careful while they work.
 */
function costSkew(s, usage, cal) {
  if (!s.plan || typeof s.plan.remainingAtStart !== 'number') return 1;
  const startMs = Date.parse(s.plan.startedAt);
  let est = 0;
  for (const t of s.done || []) {
    if (t.landedAt && Date.parse(t.landedAt) >= startMs) est += taskCost(t.size, t.profile || 'standard', cal);
  }
  for (const t of s.inFlight || []) est += 0.5 * taskCost(t.size, t.profile || 'standard', cal);
  const observed = s.plan.remainingAtStart - usage.weeklyRemaining;
  if (!(est >= SKEW_MIN_EST_PCT) || !(observed > 0)) return 1;
  return clamp(observed / est, 1, SKEW_MAX);
}

/**
 * @param {object} [o.env] what the machine looks like right now (the CLI fills it):
 *   `foreign` — working sessions that are NOT burns (they go first);
 *   `burnSessions` — burn sessions running on this PC, this one included;
 *   `peerBusyLanes` — busy lanes of the OTHER burn sessions.
 * @returns {{decision:'spawn'|'refill'|'wait'|'hold'|'pause'|'finish'|'stop', reason?, state, ...}}
 *   `state` is the new state to persist (holds, readings, lanes, drain,
 *   pause, claim, the refill round asked for).
 *
 * Order of checks: finished / paused / drained → horizon → usage (hold, then
 * blind mode) → week reset → the week's keep → lanes re-sized to the target
 * → a refill round when the queue runs short → lanes full → the next queue
 * item that fits the weekly budget, the 5-hour window (projected over its
 * whole run, with every busy lane) and no busy file. No projected run fits
 * the window → a small task still starts below WINDOW_SMALL_PCT (a refill
 * round for small tasks when none is queued); above it the burn waits for
 * the busy lanes, holds for non-burn sessions, or pauses until the reset.
 */
function toLimitOk(burnActive, foreign, env) {
  return !!burnActive && foreign.count === 0 && !!(env && env.osResume === true);
}

function gate(state, usage, nowMs, calibration, { claim = true, env = {} } = {}) {
  const s = clone(state);
  // A burn that was switched on again while the usage could not be read
  // still has the targets and the depth of the time it was off: the first
  // reading derives them.
  if (s.replan && usage && usage.ok && s.burn && s.burn.active && s.status === 'running' && !s.drained) {
    renewTarget(s, usage, nowMs);
    const p = replanFor(s, usage, nowMs, calibration);
    if (p.ok) { s.profile = p.profile; s.lanes = p.lanes; }
    delete s.replan;
    pushEvent(s, nowMs, 'replan', { profile: s.profile, lanes: s.lanes, keepPct: s.target ? s.target.keepPct : null });
  }
  const cal = calibrationFor(calibration, (s.plan && s.plan.planName) || (usage && usage.plan));
  const burnActive = !!(s.burn && s.burn.active);
  // A run with the burn off burns no budget that a weekly reset could end: it goes on in the new week.
  if (!burnActive && s.weekResetAt && nowMs >= Date.parse(s.weekResetAt)) {
    s.weekResetAt = null;
    if (s.target) s.target = { ...s.target, stale: true };
  }
  if (!s.weekResetAt && usage && usage.ok && usage.weeklyResetMin > 0) s.weekResetAt = iso(nowMs + usage.weeklyResetMin * 60000);
  const runProfile = burnActive ? s.profile : 'standard';
  const refill = burnActive && s.refill && s.refill.enabled ? s.refill : null;
  // A run with the burn switched off is a normal session: it yields to nobody.
  const foreign = foreignReserve(burnActive ? env : {}, cal);
  // #1401: the burn may run to the limit when nothing after it needs the model — an OS-level resume
  // trigger armed before the limit (the shutdown watcher already owns PC-off) — and no working
  // session of the person is in the way. Foreign sessions keep the 97/99 caps and the full keep.
  const toLimit = toLimitOk(burnActive, foreign, env);
  const keepBase = burnActive && s.target && Number.isFinite(s.target.keepPct)
    ? (toLimit && Number.isFinite(s.target.keepToLimitPct) ? s.target.keepToLimitPct : s.target.keepPct)
    : s.reservePct;
  // With nothing in flight nothing comes back by itself: a wait for a round
  // that may never report, or a hold on an unreadable usage, names the
  // one-shot cron that calls the gate again.
  const netCron = (decision, extra) => {
    if (extra.retryCron || s.inFlight.length) return {};
    if (decision === 'hold' && extra.reason === 'usage-unknown') return { retryCron: toCronExpression(nowMs + 2 * 60000) };
    const askedAt = decision === 'wait' && extra.reason === 'refill-pending' && s.refill && s.refill.pending ? Date.parse(s.refill.pending.at) : NaN;
    if (Number.isFinite(askedAt)) return { retryCron: toCronExpression(Math.max(nowMs + 2 * 60000, askedAt + (REFILL_STALE_MIN + 1) * 60000)) };
    return {};
  };
  const out = (decision, extra = {}) => ({
    decision,
    lanes: s.lanes,
    profile: s.profile,
    burnActive,
    inFlight: s.inFlight.length,
    queue: s.queue.length,
    ...extra,
    ...netCron(decision, extra),
    ...(weekLine(s) ? { weekLine: weekLine(s) } : {}),
    // Whoever calls the gate first after the reset has this for the user too (#1439).
    ...((extra.drainReason || extra.reason) === 'week-reset' ? { userLine: weekOverLine(s) } : {}),
    state: s,
  });
  // A drain ends the search for new work, not the user's order (#1441): what is still queued is named, split by who asked for it.
  const finishOut = (reason) => {
    const ids = (core) => s.queue.filter((t) => CORE_GENERATORS.has(generatorOf(t)) === core).map((t) => t.id);
    // "At most 90 %" holds for the user's own tasks too (#1491): named, not built.
    const held = weekHeld(s, reason);
    return out('finish', { reason, ...(s.queue.length ? { leftover: { order: held ? [] : ids(true), ...(held ? { held: ids(true) } : {}), proposals: ids(false) } } : {}) });
  };
  const drainOut = (reason) => {
    enterDrain(s, reason, nowMs);
    return s.inFlight.length ? out('wait', { reason: 'draining', drainReason: reason }) : finishOut(reason);
  };
  // A pause that would outlast the end the person was told is no pause: the run
  // is over. A week reset is different — queued work goes on after it, without the burn.
  const endsBeforeResume = (resumeAtMs) => burnActive && s.target && !!s.target.horizonAt
    && s.target.horizonWhy !== 'week-reset' && resumeAtMs >= Date.parse(s.target.horizonAt);
  const busyFiles = new Set(s.inFlight.flatMap((t) => t.files || []));
  const exclusiveBusy = s.inFlight.some((t) => t.exclusive);
  const conflicts = (t) => exclusiveBusy || (t.exclusive && s.inFlight.length > 0) || (t.files || []).some((f) => busyFiles.has(f));
  const spawnOut = (pick, profile, extra) => {
    if (claim) Object.assign(s, claimTask(s, pick.id, nowMs, { profile }));
    return out('spawn', {
      task: {
        id: pick.id, task: pick.task, size: pick.size, priority: pick.priority, branch: pick.branch || null,
        note: pick.note || null, salvage: pick.salvage || null, excluded: pick.excluded || null,
        generator: generatorOf(pick), files: pick.files || [],
      },
      taskProfile: profile,
      models: modelOverrides(profile),
      passes: PROFILES[profile].passes,
      toolCalls: PROFILES[profile].toolCalls,
      foreground: s.lanes === 1,
      ...extra,
    });
  };

  if (s.status === 'finished') return out('stop', { reason: 'finished' });
  // A paused run waits for its window — it is not over. Whoever comes by (a
  // round or a QA run that reported after the pause) ends its turn; the
  // resume crons bring the run back. Never a reason to `finish`.
  if (s.status === 'paused') {
    const resumeAt = (s.pause && s.pause.resumeAt) || null;
    return out('wait', { reason: 'paused', resumeAt, resumeAtLocal: resumeAt ? localStamp(Date.parse(resumeAt)) : null });
  }
  if (s.drained) return s.inFlight.length ? out('wait', { reason: 'draining', drainReason: s.drainReason }) : finishOut(s.drainReason);

  // The horizon needs no reading: the time the burn was given is over.
  if (burnActive && s.target && s.target.horizonAt && nowMs >= Date.parse(s.target.horizonAt)) return drainOut('horizon');

  // --- refill bookkeeping: needs no reading ---
  let exhausted = false;
  if (refill) {
    if (refill.pending && (nowMs - Date.parse(refill.pending.at)) / 60000 > REFILL_STALE_MIN) {
      // The round never reported back (its agent died with a limit). That is
      // no evidence the source is empty: it is simply asked again — a night
      // of limit stops must not talk the burn into "nothing left".
      // But rounds that keep getting lost are no way to spend a night either:
      // from the second one in a row a lost round counts like an empty one,
      // so the ladder runs out and the run can end.
      refill.staleStreak = (refill.staleStreak || 0) + 1;
      const givenUp = refill.staleStreak >= REFILL_STALE_LIMIT;
      refill.history = [...(refill.history || []), { round: refill.pending.round, generator: refill.pending.generator, at: iso(nowMs), added: 0, stale: true }].slice(-40);
      pushEvent(s, nowMs, 'refill-stale', { generator: refill.pending.generator, round: refill.pending.round, ...(givenUp ? { countsEmpty: true } : {}) });
      if (refill.pending.lastCall) refill.lastCall = givenUp ? 'empty' : null;
      else if (givenUp) refill.emptySince = [...new Set([...(refill.emptySince || []), refill.pending.generator])];
      refill.pending = null;
    }
    // Every source is benched or came back empty since the last find.
    exhausted = !nextGenerator(s);
  }
  /** Ask for the next round of tasks: the generator whose turn it is, and the size that still fits. */
  const askRound = (why, sizeHint, extra = {}) => {
    const next = nextGenerator(s);
    const round = refill.round || 0;
    const qaFirst = (refill.landedSinceQa || 0) >= QA_EVERY;
    if (claim) {
      refill.pending = { generator: next.generator, round, at: iso(nowMs), sizeHint, ...(next.lastCall ? { lastCall: true } : {}) };
      refill.round = round + 1;
      if (next.lastCall) refill.lastCall = 'asked';
      pushEvent(s, nowMs, 'refill', { generator: next.generator, round, sizeHint, why, ...(next.lastCall ? { lastCall: true } : {}) });
    }
    return out('refill', {
      reason: why, generator: next.generator, round: round + 1, sizeHint, qaFirst,
      ...(next.lastCall ? { lastCall: true } : {}),
      benched: next.benched, landed: s.done.length, ...extra,
    });
  };

  // --- usage unknown: hold, then a capped blind mode, then drain ---
  if (!usage || !usage.ok) {
    // The week reset needs no reading: the budget being burned is gone.
    if (s.weekResetAt && nowMs >= Date.parse(s.weekResetAt)) return drainOut('week-reset');
    s.holds = (s.holds || 0) + 1;
    pushEvent(s, nowMs, 'hold', { reason: usage && usage.reason, holds: s.holds });
    if (s.holds < HOLD_LIMIT) return out('hold', { reason: 'usage-unknown', detail: usage && usage.reason, holds: s.holds, retryMin: 1 });
    const known = s.budgetAt && typeof s.budgetAt.remainingPct === 'number' ? s.budgetAt.remainingPct : null;
    if (known === null) return drainOut('usage-unknown');
    if (!s.blind) {
      s.blind = { since: iso(nowMs), lastKnownRemainingPct: known, estSpentPct: round2(inFlightCost(s, runProfile, cal) * 0.5) };
      pushEvent(s, nowMs, 'blind', { lastKnownRemainingPct: known });
    }
    // Blind: one lane, half of what was spendable at the last reading, every
    // estimate counted 1.5×, the 5-hour window capped well below its end, and
    // refill rounds only for small tasks inside that allowance. The run keeps
    // landing work without betting the limit on a number nobody can see.
    const allowance = BLIND_FRACTION * (known - Math.max(keepBase, RESERVE_PCT));
    if (s.inFlight.length >= 1) return out('wait', { reason: 'blind-lane-busy', blind: true });
    const left = allowance - BLIND_SAFETY * s.blind.estSpentPct;
    const fitsBlindBudget = (t) => BLIND_SAFETY * taskCost(t.size, taskProfile(t, runProfile), cal) <= left;
    // The 5-hour window from the last reading: until its known reset the
    // window is the same one, and a task that would overrun it waits for
    // the reset exactly like a sighted gate would.
    const blindWindow = !(s.budgetAt && s.budgetAt.hasWindow === false);
    const lastWin = s.budgetAt && typeof s.budgetAt.sessionPct === 'number' ? s.budgetAt.sessionPct : null;
    const checkedMs = s.budgetAt && s.budgetAt.checkedAt ? Date.parse(s.budgetAt.checkedAt) : NaN;
    const winResetMs = s.budgetAt && s.budgetAt.sessionResetAt
      ? Date.parse(s.budgetAt.sessionResetAt)
      : (Number.isFinite(checkedMs) ? checkedMs + 5 * 3600000 : NaN);
    const sameWindow = lastWin !== null && !(nowMs >= winResetMs);
    // Running total of every blind task's projected window spend since the
    // last good reading (or since the window itself rolled over while still
    // blind): without it, several blind tasks each fit alone but together
    // overrun the 5-hour cap. The reset happens exactly once per window
    // (tracked by windowResetAt, keyed on winResetMs) — winResetMs itself
    // stays fixed for as long as the run is blind (budgetAt does not move
    // until a sighted reading lands), so re-deriving "is this a new window"
    // from sameWindow alone would otherwise zero the total on every call
    // after the reset instead of accumulating within it.
    if (!sameWindow) {
      if (s.blind.windowResetAt !== winResetMs) {
        s.blind.windowSpentPct = 0;
        s.blind.windowResetAt = winResetMs;
      } else {
        s.blind.windowSpentPct = s.blind.windowSpentPct || 0;
      }
    } else {
      s.blind.windowSpentPct = s.blind.windowSpentPct || 0;
    }
    const { rate: blindRate } = sessionRatePerLane(s, s.profile, cal);
    // Same-window baseline is the last known session %; past a reset the
    // window is unread (blind), so it starts from 0 and windowSpentPct alone
    // tracks what has been spent in it since.
    const winBase = sameWindow ? lastWin : 0;
    const fitsBlindWindow = (t) => !blindWindow || winBase + s.blind.windowSpentPct < FRESH_WINDOW_PCT
      || winBase + s.blind.windowSpentPct + BLIND_SAFETY * blindRate * taskHours(t.size, taskProfile(t, runProfile), cal) <= 100 - SESSION_RESERVE_PCT;
    const pick = s.queue.find((t) => !conflicts(t) && fitsBlindBudget(t) && fitsBlindWindow(t));
    if (!pick) {
      const blindPause = () => {
        const resumeAtMs = winResetMs + RESUME_BUFFER_MIN * 60000;
        if (endsBeforeResume(resumeAtMs)) return drainOut('horizon');
        const armed = !!(s.resume && s.resume.autoArmed);
        Object.assign(s, pauseState(s, { reason: 'window', resumeAtMs }, nowMs));
        return out('pause', {
          reason: 'window', blind: true, windowUsedPct: lastWin,
          resumeAt: iso(resumeAtMs), resumeAtLocal: localStamp(resumeAtMs),
          resumeCron: armed ? toCronExpression(resumeAtMs) : null,
          resumeCronRetry: armed ? toCronExpression(resumeAtMs + RESUME_RETRY_MIN * 60000) : null,
        });
      };
      const canPause = blindWindow && sameWindow && Number.isFinite(winResetMs);
      if (canPause && s.queue.some(fitsBlindBudget)) return blindPause();
      // Between two rounds the queue is empty by design: wait for the round
      // that is out, or ask the next one — small tasks, inside the blind allowance.
      if (refill && !s.queue.length) {
        if (refill.pending) return out('wait', { reason: 'refill-pending', blind: true });
        const roundCost = taskCost('S', 'standard', cal);
        const probe = { size: 'S', source: 'refill', priority: 'P2' };
        if (!exhausted && BLIND_SAFETY * (roundCost + taskCost('S', runProfile, cal)) <= left) {
          if (fitsBlindWindow(probe)) {
            s.blind.estSpentPct = round2(s.blind.estSpentPct + roundCost);
            return askRound('queue-short', 'S', { blind: true, blindLeftPct: round1(left) });
          }
          // The window of the last reading is full, the budget is not: its
          // reset is waited out like a sighted gate would — not the run's end.
          if (canPause) return blindPause();
        }
      }
      return drainOut('usage-unknown');
    }
    const profile = taskProfile(pick, runProfile);
    s.blind.estSpentPct = round2(s.blind.estSpentPct + taskCost(pick.size, profile, cal));
    s.blind.windowSpentPct = round2(s.blind.windowSpentPct + BLIND_SAFETY * blindRate * taskHours(pick.size, profile, cal));
    return spawnOut(pick, profile, { blind: true, blindLeftPct: round1(left) });
  }
  s.holds = 0;
  if (s.blind) {
    pushEvent(s, nowMs, 'blind-end', { estSpentPct: s.blind.estSpentPct });
    delete s.blind;
  }
  s.budgetAt = {
    remainingPct: usage.weeklyRemaining,
    sessionPct: usage.sessionUsed,
    checkedAt: iso(nowMs),
    ...(usage.hasWindow === false ? { hasWindow: false } : {}),
    ...(usage.sessionResetMin != null ? { sessionResetAt: iso(nowMs + usage.sessionResetMin * 60000) } : {}),
  };
  s.readings = [...(s.readings || []), {
    at: iso(nowMs), weeklyRemaining: usage.weeklyRemaining, sessionUsed: usage.sessionUsed,
    lanesBusy: s.inFlight.length + Math.max(0, Math.floor(env.peerBusyLanes || 0)),
  }].slice(-MAX_READINGS);

  if (s.weekResetAt && nowMs >= Date.parse(s.weekResetAt)) return drainOut('week-reset');

  // --- the week: what stays, what the lanes in flight still take ---
  if (usage.weeklyRemaining <= keepBase) return drainOut(burnActive ? 'week-target' : 'reserve');
  const skew = burnActive ? costSkew(s, usage, cal) : 1;
  const flying = skew * inFlightCost(s, runProfile, cal);
  const budgetLeft = usage.weeklyRemaining - keepBase - foreign.weekPct - flying;
  const minCost = skew * taskCost('S', 'standard', cal);

  // --- lanes: re-sized to reach the target, every call ---
  const { rate, source: rateSource } = sessionRatePerLane(s, s.profile, cal);
  const weekRate = burnActive && usage.hasWindow === false ? weekRatePerLane(s, usage, nowMs) : null;
  let adjusted = null;
  if (burnActive) {
    const want = laneTarget({
      usage, keepPct: keepBase, horizonAt: s.target && s.target.horizonAt, nowMs, profile: s.profile, cal,
      laneCap: s.laneCap || LANE_CAP, windowRate: rate, weekRate, skew, env,
    });
    if (want !== s.lanes) {
      adjusted = { lanes: want, from: s.lanes };
      pushEvent(s, nowMs, 'lanes', { from: s.lanes, to: want, burnSessions: Math.max(1, Math.floor(env.burnSessions || 1)), foreign: foreign.count });
      s.lanes = want;
    }
  }

  // A new 5-hour window started since the last resume cron: re-arm, so a
  // hard stop in THIS window is also picked up after its reset.
  let rearm = null;
  if (s.resume && s.resume.autoArmed && usage.hasWindow !== false && usage.sessionResetMin != null) {
    const windowResetMs = nowMs + usage.sessionResetMin * 60000;
    const cronFor = s.resume.cronFor ? Date.parse(s.resume.cronFor) : 0;
    if (Math.abs(windowResetMs - cronFor) > 20 * 60000) {
      const fireMs = windowResetMs + RESUME_BUFFER_MIN * 60000;
      rearm = {
        cron: toCronExpression(fireMs), fireAtLocal: localStamp(fireMs), windowResetAt: iso(windowResetMs),
        retryCron: toCronExpression(fireMs + RESUME_RETRY_MIN * 60000),
      };
    }
  }
  const common = {
    adjusted, rearmResumeCron: rearm,
    ...(foreign.count ? { foreign: foreign.count } : {}),
    ...(env.pcBusy ? { pcBusy: env.pcBusy } : {}),
    ...(burnActive ? { keepPct: round1(keepBase), budgetLeftPct: round1(budgetLeft) } : {}),
  };

  // --- fit ---
  const hasWindow = usage.hasWindow !== false;
  const windowTarget = toLimit ? WINDOW_LIMIT_PCT : WINDOW_TARGET_PCT;
  const windowSmall = toLimit ? WINDOW_LIMIT_PCT : WINDOW_SMALL_PCT;
  const windowLimit = windowTarget - foreign.windowPct;
  const lanesAfter = s.inFlight.length + 1;
  const projectWindow = (t) => usage.sessionUsed + rate * lanesAfter * taskHours(t.size, taskProfile(t, runProfile), cal);
  const fitsBudget = (t) => skew * taskCost(t.size, taskProfile(t, runProfile), cal) <= budgetLeft;
  // A task bigger than a whole window may start only on a fresh window —
  // otherwise it would wait forever; its hard stop is what salvage is for.
  const fitsWindow = (t) => !hasWindow || projectWindow(t) <= windowLimit || usage.sessionUsed < FRESH_WINDOW_PCT;
  // From here on nothing new starts in this window.
  const windowFull = hasWindow && usage.sessionUsed >= windowSmall - foreign.windowPct;

  // --- refill: the next round of tasks, asked for before the lanes run dry ---
  // A round costs about one small task, and it has to leave room for at least one result.
  const canRefill = !!refill && !refill.pending && !exhausted && budgetLeft >= 2 * minCost && !windowFull;
  const refillOut = (why, sizeHint) => {
    const hint = sizeHint || ['L', 'M', 'S'].find((size) => {
      const probe = { size, source: 'refill', priority: 'P2' };
      return fitsBudget(probe) && fitsWindow(probe);
    }) || 'S';
    return askRound(why, hint, common);
  };
  // A free lane takes a queued task first — the round is asked for while it runs.
  // A foreign app holding priority (a game) or RAM over the load governor's
  // budget: one lane at most. The governor only caps jobs already running;
  // every extra lane still starts an agent and its builds (2026-12-13).
  const laneLimit = env.pcBusy ? Math.min(s.lanes, 1) : s.lanes;
  const lanesFull = s.inFlight.length >= laneLimit;
  const pick = lanesFull ? null : s.queue.find((t) => !conflicts(t) && fitsBudget(t) && fitsWindow(t));
  if (!pick && canRefill && s.queue.length < laneLimit) return refillOut('queue-short');

  if (lanesFull) return out('wait', { reason: laneLimit < s.lanes && s.inFlight.length < s.lanes ? 'pc-busy' : 'lanes-full', ...common });

  if (pick) {
    const profile = taskProfile(pick, runProfile);
    return spawnOut(pick, profile, {
      reservePct: round1(keepBase),
      budgetLeftPct: round1(budgetLeft),
      windowProjectedPct: hasWindow ? round1(projectWindow(pick)) : null,
      windowRate: { pctPerLaneHour: round1(rate), source: rateSource },
      ...common,
    });
  }

  // --- nothing may start right now: say why ---
  // The window is the limit: wait for the lanes, hold for non-burn sessions, or pause until the reset.
  const windowEnd = () => {
    if (s.inFlight.length) return out('wait', { reason: 'window', windowUsedPct: usage.sessionUsed, ...common });
    if (foreign.count > 0 && usage.sessionUsed < WINDOW_STOP_PCT) {
      pushEvent(s, nowMs, 'hold', { reason: 'foreign-priority', foreign: foreign.count });
      return out('hold', { reason: 'foreign-priority', windowUsedPct: usage.sessionUsed, retryMin: FOREIGN_HOLD_MIN, retryCron: toCronExpression(nowMs + (FOREIGN_HOLD_MIN + 1) * 60000), ...common });
    }
    const resumeAtMs = nowMs + ((usage.sessionResetMin != null ? usage.sessionResetMin : 300) + RESUME_BUFFER_MIN) * 60000;
    if (endsBeforeResume(resumeAtMs)) return drainOut('horizon');
    const armed = !!(s.resume && s.resume.autoArmed);
    Object.assign(s, pauseState(s, { reason: 'window', resumeAtMs }, nowMs));
    return out('pause', {
      reason: 'window',
      windowUsedPct: usage.sessionUsed,
      resumeAt: iso(resumeAtMs),
      resumeAtLocal: localStamp(resumeAtMs),
      resumeCron: armed ? toCronExpression(resumeAtMs) : null,
      resumeCronRetry: armed ? toCronExpression(resumeAtMs + RESUME_RETRY_MIN * 60000) : null,
    });
  };

  const budgetOnly = s.queue.filter(fitsBudget);
  if (budgetOnly.length) {
    if (budgetOnly.some(fitsWindow)) return out('wait', { reason: 'file-conflict', ...common });
    // No projected run fits the window. Below the small-task line the rest
    // of the window is still filled: a small task first, a refill round for
    // small tasks when none is queued, the smallest task there is when no
    // round can be asked for. Its possible hard stop is what checkpoint
    // commits, salvage and the resume cron are for.
    if (!windowFull) {
      const free = budgetOnly.filter((t) => !conflicts(t));
      const small = free.find((t) => t.size === 'S');
      if (small) return spawnOut(small, taskProfile(small, runProfile), { windowOverrun: true, windowProjectedPct: round1(projectWindow(small)), ...common });
      if (canRefill) return refillOut('window-rest', 'S');
      const refillOpen = !!refill && !!refill.pending;
      const smallest = !refillOpen && burnActive && [...free].sort((a, b) => SIZE_WEIGHT[a.size] - SIZE_WEIGHT[b.size])[0];
      if (smallest) return spawnOut(smallest, taskProfile(smallest, runProfile), { windowOverrun: true, windowProjectedPct: round1(projectWindow(smallest)), ...common });
      if (free.length < budgetOnly.length || refillOpen) return out('wait', { reason: refillOpen ? 'refill-pending' : 'file-conflict', ...common });
    }
    return windowEnd();
  }

  // The queue is empty, or nothing queued fits the week any more.
  if (!s.queue.length && !refill) {
    return s.inFlight.length ? out('wait', { reason: 'queue-empty', ...common }) : out('finish', { reason: 'queue-empty' });
  }
  // …the same when what is queued no longer fits the week but a round of
  // small tasks would: that is a wait for the window, not the week's target.
  const smallRoundLater = !!refill && !refill.pending && !exhausted && !s.queue.some((t) => t.size === 'S');
  if (windowFull && budgetLeft >= 2 * minCost && (!s.queue.length || smallRoundLater)) return windowEnd();
  if (s.inFlight.length) {
    return out('wait', { reason: s.queue.length ? 'no-fit' : (refill && refill.pending ? 'refill-pending' : 'queue-empty'), ...common });
  }
  if (refill && refill.pending) return out('wait', { reason: 'refill-pending', ...common });
  // Small tasks may still fit where the queued ones do not.
  if (canRefill && s.queue.length && !s.queue.some((t) => t.size === 'S')) return refillOut('week-rest', 'S');
  // Only the share kept for non-burn sessions stands in the way: wait for them.
  if (foreign.weekPct > 0 && budgetLeft + foreign.weekPct >= minCost && (s.queue.length || !exhausted)) {
    pushEvent(s, nowMs, 'hold', { reason: 'foreign-priority', foreign: foreign.count });
    return out('hold', { reason: 'foreign-priority', retryMin: FOREIGN_HOLD_MIN, retryCron: toCronExpression(nowMs + (FOREIGN_HOLD_MIN + 1) * 60000), ...common });
  }
  if (!s.queue.length && exhausted && budgetLeft >= 2 * minCost) return drainOut('nothing-left');
  return drainOut(burnActive ? 'week-target' : 'no-fit');
}

// ---------------------------------------------------------------------------
// resumed — continue, switch off or end after a limit stop
// ---------------------------------------------------------------------------

/**
 * Apply the resume choice. `continue` re-derives profile and lanes from the
 * CURRENT usage (the old window's numbers are stale) against the run's own
 * targets; when nothing burnable is left above the keep, or the week has
 * reset (the budget being burned is gone), it falls back to `off`. An empty
 * queue is no reason to switch a burn with refill off — the next round fills
 * it. `end` drains.
 *
 * Three things a resume never does: bring a finished run back (a leftover
 * cron fires into it — `applied: 'none'`), switch a burn back on by itself
 * that somebody switched off (`why: 'burn-off'` — only the user's own
 * "Burn fortsetzen" does that), and switch a burn off because one usage
 * reading failed (`why: 'usage-unknown'`, applied `continue`: the burn stays
 * as it was and the gate's hold / blind mode takes it from there). And a
 * run that is winding down (the user ended it, its time or its week is up)
 * is not brought back by a cron either: `applied: 'end'`, `why: 'drained'`.
 */
const RESUME_AS_IS = new Set(['usage-unknown', 'no-reset-time', 'reset-imminent']);

/** The run's targets from the current usage, in place; a target from before a weekly reset starts the week's count again. */
function renewTarget(s, usage, nowMs) {
  if (!s.target) return;
  const renewed = !!s.target.stale;
  s.target = rederiveTarget(s, { usage, nowMs });
  if (renewed && s.plan) s.plan = { ...s.plan, remainingAtFirstStart: usage.weeklyRemaining };
}

/** Depth and lanes for what is queued and in flight, against the run's own targets. */
function replanFor(s, usage, nowMs, calibration) {
  return derivePlan({
    usage, queue: [...s.queue, ...s.inFlight], calibration,
    plan: (s.plan && s.plan.planName) || (usage && usage.plan),
    laneCap: s.laneCap || LANE_CAP, reservePct: s.reservePct || RESERVE_PCT,
    target: s.target || null, refill: !!(s.refill && (s.refill.enabled || s.refill.wasEnabled)), nowMs,
  });
}

function applyResume(state, { trigger, choice, usage, nowMs, calibration, sessionId }) {
  const requested = ['continue', 'off', 'end'].includes(choice) ? choice : 'off';
  if (state && state.status === 'finished') {
    return { state: clone(state), applied: 'none', requested, why: 'finished', plan: null };
  }
  let s = clone(state);
  let applied = requested;
  let why = null;
  const wasOff = !!(s.burn && s.burn.active === false);

  if (sessionId) s.sessionId = sessionId;
  if (s.status === 'paused' || s.status === 'draining') s.status = s.drained ? 'draining' : 'running';
  delete s.pause;
  s.holds = 0;

  const weekRolled = s.weekResetAt && nowMs >= Date.parse(s.weekResetAt);
  if (s.drained && trigger === 'auto') { applied = 'end'; why = 'drained'; }
  else if (requested === 'continue' && weekRolled) { applied = 'off'; why = 'week-reset'; }
  else if (requested === 'continue' && wasOff && trigger === 'auto') { applied = 'off'; why = 'burn-off'; }

  let plan = null;
  let asIs = false;
  if (applied === 'continue') {
    // A burn that was off (or whose week rolled) has targets from another time.
    const fromAnotherTime = wasOff || !!(s.target && s.target.stale);
    if (fromAnotherTime && usage && usage.ok) renewTarget(s, usage, nowMs);
    plan = replanFor(s, usage, nowMs, calibration);
    // No reading right now: the gate derives targets and depth at the first one.
    if (!plan.ok && RESUME_AS_IS.has(plan.reason) && fromAnotherTime) s.replan = true;
    if (!plan.ok) {
      why = plan.reason;
      if (RESUME_AS_IS.has(plan.reason)) asIs = true;
      else applied = 'off';
    }
  }

  if (applied === 'end') {
    // enterDrain keeps the reason of a run that is draining already.
    enterDrain(s, 'user-ended', nowMs);
  } else if (applied === 'off') {
    if (s.burn && s.burn.active) s = burnOff(s, why ? `resume-${why}` : `resume-${trigger || 'manual'}`, nowMs);
    s.drained = false;
    s.drainReason = null;
    s.status = 'running';
    if (weekRolled) {
      // Last week's keep and horizon mean nothing in the new week.
      if (s.target) s.target = { ...s.target, stale: true };
      if (usage && usage.ok && usage.weeklyResetMin != null) s.weekResetAt = iso(nowMs + usage.weeklyResetMin * 60000);
    }
  } else {
    s.burn = { active: true };
    if (!asIs) {
      s.profile = plan.profile;
      s.lanes = plan.lanes;
    }
    s.drained = false;
    s.drainReason = null;
    s.status = 'running';
    // A round that was out when the limit hit will not report back; a burn
    // that is switched on again asks for rounds again.
    if (s.refill) {
      if (s.refill.pending && s.refill.pending.lastCall) s.refill.lastCall = null;
      s.refill.pending = null;
      s.refill.staleStreak = 0;
      // What the sources said while the burn was off is no answer for the burn that is on again.
      if (wasOff) { s.refill.emptySince = []; s.refill.lastCall = null; }
      if (s.refill.wasEnabled) { s.refill.enabled = true; delete s.refill.wasEnabled; }
    }
    if (!asIs) {
      s.plan = {
        ...s.plan,
        requiredPerHour: plan.requiredPerHour,
        uplift: plan.uplift,
        reservePct: plan.reservePct,
        remainingAtStart: usage.weeklyRemaining,
        startedAt: iso(nowMs),
      };
    }
  }

  s.lastResume = { at: iso(nowMs), trigger: trigger || 'manual', requested, applied, why };
  pushEvent(s, nowMs, 'resumed', s.lastResume);
  return { state: s, applied, requested, why, plan };
}

// ---------------------------------------------------------------------------
// report — what the burn did, by where the work came from
// ---------------------------------------------------------------------------

/**
 * The morning summary: landed and failed tasks grouped by generator (the
 * user's own goal first, upkeep after), what the week and the run's windows
 * looked like, and why it ended.
 */
function buildReport(state, usage, nowMs) {
  const stats = generatorStats(state);
  const group = (g) => (CORE_GENERATORS.has(g) ? 'core' : 'upkeep');
  const rows = [...new Set([...(state.done || []), ...(state.failed || [])].map(generatorOf))]
    .sort((a, b) => (group(a) === group(b) ? a.localeCompare(b) : group(a) === 'core' ? -1 : 1))
    .map((g) => ({
      generator: g,
      group: group(g),
      landed: (state.done || []).filter((t) => generatorOf(t) === g).map((t) => ({ id: t.id, task: t.task, sha: t.sha || null, size: t.size, profile: t.profile || null })),
      failed: (state.failed || []).filter((t) => generatorOf(t) === g).map((t) => ({ id: t.id, task: t.task, reason: t.reason || null })),
    }));
  const first = state.plan && typeof state.plan.remainingAtFirstStart === 'number' ? state.plan.remainingAtFirstStart
    : (state.plan && state.plan.remainingAtStart);
  const nowRemaining = usage && usage.ok ? usage.weeklyRemaining : (state.budgetAt ? state.budgetAt.remainingPct : null);
  const windowPeak = Math.max(0, ...(state.readings || []).map((r) => r.sessionUsed || 0));
  const pauses = (state.events || []).filter((e) => e.type === 'pause').length;
  return {
    ok: true,
    status: state.status || null,
    result: state.result || null,
    endReason: state.drainReason || (state.status === 'paused' ? 'paused' : null),
    burnActive: !!(state.burn && state.burn.active),
    startedAt: (state.plan && (state.plan.firstStartedAt || state.plan.startedAt)) || null,
    finishedAt: state.finishedAt || null,
    hours: state.plan ? round1(((state.finishedAt ? Date.parse(state.finishedAt) : nowMs) - Date.parse(state.plan.firstStartedAt || state.plan.startedAt)) / 3600000) : null,
    week: {
      remainingAtStartPct: typeof first === 'number' ? round1(first) : null,
      remainingNowPct: typeof nowRemaining === 'number' ? round1(nowRemaining) : null,
      spentPct: typeof first === 'number' && typeof nowRemaining === 'number' ? round1(Math.max(0, first - nowRemaining)) : null,
      keepPct: state.target ? state.target.keepPct : state.reservePct,
      keepWhy: state.target ? state.target.keepWhy : 'reserve',
    },
    window: { peakPct: windowPeak, pauses },
    target: state.target || null,
    rounds: ((state.refill && state.refill.history) || []).map((h) => ({ round: h.round + 1, generator: h.generator, added: h.added, ...(h.stale ? { stale: true } : {}) })),
    stats,
    groups: rows,
    proposals: (state.proposals || []).map((p) => ({ text: p.text, why: p.why || null, options: p.options || null, generator: p.generator || null })),
    held: weekHeld(state, state.drainReason) ? (state.queue || []).filter((t) => CORE_GENERATORS.has(generatorOf(t))).map((t) => t.task) : [],
    open: { queue: (state.queue || []).length, inFlight: (state.inFlight || []).length, skipped: (state.skipped || []).length },
  };
}

/** Did the run end at a week target the person set as an upper limit? */
function weekHeld(state, reason) {
  return reason === 'week-target' && Boolean(state.target && state.target.weekHard);
}

/** The week now and at the start, for the start line, every progress line and the report; null without a reading. */
function weekLine(state) {
  const now = state.budgetAt && state.budgetAt.remainingPct;
  const first = state.plan && (typeof state.plan.remainingAtFirstStart === 'number' ? state.plan.remainingAtFirstStart : state.plan.remainingAtStart);
  if (typeof now !== 'number') return null;
  const used = (r) => `${round1(100 - r)} %`;
  return `Woche ${used(now)}${typeof first === 'number' ? ` (Start ${used(first)})` : ''}${state.target && state.target.weekTargetPct ? `, ${state.target.weekHard ? 'Obergrenze' : 'Ziel'} ${state.target.weekTargetPct} %` : ''}`;
}

const END_REASON_TEXT = {
  'week-target': 'Wochenziel erreicht: der Rest ist für die Woche vorgesehen',
  'week-reset': 'Woche wurde zurückgesetzt',
  horizon: 'Zeitfenster des Burns ist um',
  'nothing-left': 'alle Quellen und ein letzter, breiter Durchgang haben nichts Sinnvolles mehr gefunden',
  'queue-empty': 'Queue abgearbeitet',
  'usage-unknown': 'Nutzung war nicht mehr lesbar',
  'user-ended': 'vom Nutzer beendet',
  reserve: 'Reserve erreicht',
  'no-fit': 'kein Task passt mehr ins Budget',
  paused: 'pausiert bis zum Fenster-Reset',
};

function formatReport(r) {
  const lines = [];
  let end = r.endReason ? (END_REASON_TEXT[r.endReason] || r.endReason) : (r.status === 'finished' ? 'von Hand beendet' : 'läuft noch');
  if (r.endReason === 'horizon' && r.target && r.target.horizonWhy === 'night') end += ` (feste ${NIGHT_HOURS} Stunden, weil der Plan kein 5h-Fenster hat)`;
  lines.push(`Burn: ${r.result || r.status || '?'} · ${end}${r.hours != null ? ` · ${r.hours} h` : ''}`);
  if (r.week.spentPct != null) {
    const why = KEEP_WHY_TEXT[r.week.keepWhy] || r.week.keepWhy;
    const keepNote = r.target && r.target.hardness !== 'all' && r.week.keepPct > WEEK_FLOOR_PCT
      ? (r.week.keepWhy === 'target' ? ` — ${why}` : ` — ${why}; „alles leer“ im Burn-Prompt nimmt auch die`) : '';
    lines.push(`Woche: ${round1(100 - r.week.remainingAtStartPct)} % → ${round1(100 - r.week.remainingNowPct)} % verbraucht (+${r.week.spentPct} %), stehen bleiben ${r.week.keepPct} %${keepNote}`);
  }
  if (r.window.peakPct > 0) lines.push(`5h-Fenster: Spitze ${r.window.peakPct} %, ${r.window.pauses} Pause(n) bis zum Reset`);
  for (const key of ['core', 'upkeep']) {
    const rows = r.groups.filter((g) => g.group === key);
    if (!rows.length) continue;
    lines.push(key === 'core' ? 'Dein Auftrag und was daraus folgte:' : 'Pflege, die der Burn selbst gefunden hat:');
    for (const g of rows) {
      lines.push(`  ${g.generator}: ${g.landed.length} gelandet${g.failed.length ? `, ${g.failed.length} gescheitert` : ''}`);
      for (const t of g.landed) lines.push(`    ✓ ${t.task}${t.sha ? ` (${String(t.sha).slice(0, 7)})` : ''}`);
      for (const t of g.failed) lines.push(`    ✗ ${t.task}${t.reason ? ` — ${t.reason}` : ''}`);
    }
  }
  if (r.proposals && r.proposals.length) {
    lines.push('Vorschläge — deine Entscheidung, nichts davon ist gebaut:');
    for (const p of r.proposals) lines.push(`  • ${p.text}${p.options ? ` (${p.options.join(' | ')})` : ''}`);
  }
  if (r.held && r.held.length) {
    lines.push(`Aus deinem Auftrag liegen geblieben, weil ${r.target.weekTargetPct} % deine Obergrenze war:`);
    for (const t of r.held) lines.push(`  • ${t}`);
  }
  if (r.open.queue || r.open.inFlight) lines.push(`Offen: ${r.open.queue} in der Queue, ${r.open.inFlight} unterwegs`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Calibration samples (recorded on finish)
// ---------------------------------------------------------------------------

/**
 * One lane-hour sample and one unit-cost sample per run, normalized to
 * standard depth. Needs ≥ 30 min and ≥ 2 % observed spend, else the integer
 * percent resolution makes the sample noise.
 */
function calibrationSamples(state, finalRemaining, nowMs) {
  if (!state || !state.plan || typeof finalRemaining !== 'number' || !Number.isFinite(finalRemaining)) return null;
  // `startedAt` and `remainingAtStart` move with every resume: work before it is not in `spent`.
  const startedAt = Date.parse(state.plan.startedAt);
  const hours = (nowMs - startedAt) / 3600000;
  const spent = state.plan.remainingAtStart - finalRemaining;
  if (!(hours >= RECAL_MIN_HOURS) || !(spent >= 2)) return null;
  const done = (state.done || []).filter((t) => t.claimedAt && Date.parse(t.landedAt) >= startedAt);
  if (!done.length) return null;
  let laneHours = 0;
  let weight = 0;
  let depthWeightedHours = 0;
  for (const t of done) {
    const h = (Date.parse(t.landedAt) - Math.max(startedAt, Date.parse(t.claimedAt))) / 3600000;
    const f = (PROFILES[t.profile] || PROFILES.standard).depthFactor;
    if (h > 0) { laneHours += h; depthWeightedHours += h * f; }
    weight += (SIZE_WEIGHT[t.size] || SIZE_WEIGHT.M) * f;
  }
  if (!(laneHours > 0) || !(weight > 0)) return null;
  return {
    laneHourlyPct: round2(spent / depthWeightedHours),
    unitCostPct: round2(spent / weight),
  };
}

function recordCalibration(calibration, plan, sample) {
  const out = clone(calibration || {});
  if (!plan || !sample) return out;
  const key = calibrationKey(plan);
  const entry = out[key] || {};
  entry.laneHourlyPct = [...(entry.laneHourlyPct || []), sample.laneHourlyPct].slice(-CALIBRATION_KEEP);
  entry.unitCostPct = [...(entry.unitCostPct || []), sample.unitCostPct].slice(-CALIBRATION_KEEP);
  out[key] = entry;
  return out;
}

// ---------------------------------------------------------------------------
// Git checks — resume-check and prune-check
// ---------------------------------------------------------------------------

/**
 * Every git call is bounded: a hung credential helper, a locked index or a
 * slow hook must not freeze the conveyor, and a big diff must not die with
 * ENOBUFS at Node's 1 MiB default buffer.
 */
const GIT_TIMEOUT_MS = 30_000;
const GIT_COMMIT_TIMEOUT_MS = 120_000; // commit runs the repo's hooks
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

function git(cwd, args, { timeout = GIT_TIMEOUT_MS } = {}) {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout, maxBuffer: GIT_MAX_BUFFER, windowsHide: true,
  }).trim();
}

function tryGit(cwd, args, opts) {
  try { return git(cwd, args, opts); } catch { return null; }
}

/**
 * A branch name as the user or a state file wrote it, reduced to its short
 * form: `refs/heads/main`, `heads/main` and `main` are one branch.
 */
function shortBranch(branch) {
  return String(branch || '').trim().replace(/^refs\/heads\//, '').replace(/^heads\//, '');
}

/**
 * Do two branch names name the same ref? On Windows (and any repo with
 * core.ignorecase) loose refs live on a case-insensitive filesystem, so
 * "Main" resolves to — and writes — main.
 */
function sameBranch(repo, a, b) {
  const x = shortBranch(a);
  const y = shortBranch(b);
  if (x === y) return true;
  const icase = process.platform === 'win32'
    || (repo && tryGit(repo, ['config', '--get', 'core.ignorecase']) === 'true');
  return icase && x.toLowerCase() === y.toLowerCase();
}

/**
 * `main`, `master`, `trunk`, the configured init default and every remote's
 * default branch (read offline from `refs/remotes/<remote>/HEAD`). While the
 * session works on a feature / worktree branch they are reached only through
 * /do-ship — never by a checkpoint, a salvage or the conveyor's merge + push.
 * When the session itself works on one of them (no feature branch, by
 * necessity), that branch IS the session branch and may be written (`mayWrite`).
 */
function protectedBranches(repo) {
  const names = new Set(['main', 'master', 'trunk']);
  if (!repo) return names;
  const init = tryGit(repo, ['config', '--get', 'init.defaultBranch']);
  if (init) names.add(shortBranch(init));
  const heads = tryGit(repo, ['for-each-ref', '--format=%(refname) %(symref)', 'refs/remotes']);
  for (const line of (heads || '').split(/\r?\n/)) {
    const [ref, target] = line.trim().split(' ');
    const m = ref && target && ref.match(/^refs\/remotes\/([^/]+)\/HEAD$/);
    if (m && target.startsWith(`refs/remotes/${m[1]}/`)) names.add(target.slice(`refs/remotes/${m[1]}/`.length));
  }
  return names;
}

/** Protected under any spelling: case variants and ref prefixes included. */
function isProtectedBranch(repo, branch) {
  if (!branch) return false;
  const b = shortBranch(branch).toLowerCase();
  return [...protectedBranches(repo)].some((p) => p.toLowerCase() === b);
}

/** The branch the session's own worktree is on; null outside git or detached. */
function sessionBranch(dir) {
  const b = dir ? tryGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']) : null;
  return b && b !== 'HEAD' ? b : null;
}

/**
 * May the burn write to `branch`? Never outside a git repo (no repo, no
 * commits) and never above the session branch: not a protected branch the
 * session does not itself work on, and not the parent of a sub-branch
 * session (`<parent>-<role>` or `<parent>/<role>` → `<parent>`). Any other
 * branch may be written.
 */
function mayWrite(sessionDir, branch) {
  if (!branch || !shortBranch(branch)) return false;
  if (!sessionDir || tryGit(sessionDir, ['rev-parse', '--git-dir']) === null) return false;
  const session = sessionBranch(sessionDir);
  if (session && sameBranch(sessionDir, session, branch)) return true;
  if (isProtectedBranch(sessionDir, branch)) return false;
  if (session) {
    const s = shortBranch(session).toLowerCase();
    const b = shortBranch(branch).toLowerCase();
    if (s.startsWith(`${b}-`) || s.startsWith(`${b}/`)) return false;
  }
  return true;
}

function branchExists(repo, branch) {
  return !!branch && tryGit(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`]) !== null;
}

function commitsAhead(repo, base, branch) {
  if (!branchExists(repo, branch) || !branchExists(repo, base)) return null;
  const n = tryGit(repo, ['rev-list', '--count', `${base}..${branch}`]);
  return n === null ? null : Number(n);
}

function isDirty(worktree) {
  if (!worktree || !fs.existsSync(worktree)) return null;
  const out = tryGit(worktree, ['status', '--porcelain']);
  return out === null ? null : out.length > 0;
}

/** What is actually on disk for one in-flight task. */
function inspectInFlight(entry, { repo, integrationBranch }) {
  const branch = entry.branch || null;
  const ahead = branch ? commitsAhead(repo, integrationBranch, branch) : null;
  const lastSubject = branch && branchExists(repo, branch) ? tryGit(repo, ['log', '-1', '--format=%s', branch]) : null;
  return {
    id: entry.id,
    branch,
    worktree: entry.worktree || null,
    worktreeExists: !!(entry.worktree && fs.existsSync(entry.worktree)),
    commitsAhead: ahead,
    dirty: isDirty(entry.worktree),
    lastSubject,
    wip: !!(lastSubject && /^wip[:(]/i.test(lastSubject)),
    agentId: entry.agentId || null,
    sessionId: entry.sessionId || null,
  };
}

/**
 * Resume action for one in-flight task. Precedence:
 *   dirty worktree → salvage first (commit the uncommitted diff as wip —
 *   the first version's resume looked at commits only and requeued from
 *   scratch, and its prune guard called such a worktree safe to delete);
 *   same session + known agent → continue the agent with its context;
 *   finished commits → merge; wip commits → requeue on the branch;
 *   nothing → requeue.
 */
function classifyInFlight(info, { sessionId } = {}) {
  const salvage = info.dirty === true;
  const ahead = (info.commitsAhead || 0) + (salvage ? 1 : 0);
  const wip = salvage || info.wip;
  let action;
  if (info.agentId && sessionId && info.sessionId === sessionId) action = 'continue-agent';
  else if (ahead > 0 && !wip) action = 'merge';
  else if (ahead > 0) action = 'requeue-with-branch';
  else action = 'requeue';
  return { ...info, salvage, action };
}

/**
 * Secret-shaped paths a salvage never stages. Nobody knows which files a
 * cut-off agent meant, so the salvage takes everything git does not ignore —
 * except these, which stay uncommitted in the worktree
 * (commit-conventions.md § Rules).
 */
const SALVAGE_EXCLUDES = [
  '.env', '.env.*', '*.env', '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.ppk',
  '*.tfvars', '*.tfvars.json', 'id_rsa*', 'id_dsa*', 'id_ecdsa*', 'id_ed25519*',
  'credentials', 'credentials.json', '*.credentials', '*service-account*.json', 'secrets.*',
  '*service_account*.json', 'client_secret*.json',
  '.git-credentials', '.netrc', '_netrc', '.npmrc', '.pypirc', 'token.txt', '*.token',
];

/** Basename glob (`*` only) → case-insensitive RegExp. */
const SALVAGE_EXCLUDE_RES = SALVAGE_EXCLUDES.map((p) => new RegExp(
  `^${p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i',
));

/** Would the salvage refuse to commit this repo-relative path? */
function isSalvageSecret(rel) {
  const base = String(rel).split(/[\\/]/).pop();
  return SALVAGE_EXCLUDE_RES.some((re) => re.test(base));
}

const firstLine = (err) => String((err && (err.stderr || err.message)) || err).trim().split('\n')[0];

function stagedPaths(worktree) {
  const out = git(worktree, ['diff', '--cached', '--name-only', '--no-renames', '-z']);
  return out.split('\0').filter(Boolean);
}

/** Every changed path in the worktree (tracked + untracked), git-ignored ones aside. */
function dirtyPaths(worktree) {
  const tracked = tryGit(worktree, ['diff', '--name-only', '--no-renames', '-z', 'HEAD']);
  const untracked = tryGit(worktree, ['ls-files', '--others', '--exclude-standard', '-z']);
  const all = [tracked, untracked].filter((s) => s != null).join('\0');
  return [...new Set(all.split('\0').filter(Boolean))];
}

/**
 * Commit a dirty worktree's diff as wip on its own branch. Hooks stay on
 * (no --no-verify): when a pre-commit hook refuses the wip commit, the diff
 * is saved as a patch next to the state file instead.
 *
 * Secret-shaped paths are kept out three ways: the `add` excludes them
 * (case-insensitive — Windows writes `.ENV` and `.env` to one file), a
 * `reset` unstages whatever the cut-off agent had ALREADY staged, and the
 * final staged list is checked again before anything is committed.
 */
function salvageWorktree(info, { stateDir }) {
  const msg = `wip(burn): salvage ${info.id} after a hard stop`;
  const wt = info.worktree;
  const current = tryGit(wt, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!current || current === 'HEAD') return { ok: false, error: 'detached HEAD — not salvaged' };
  if (!mayWrite(stateDir, current)) return { ok: false, error: `on ${current} — never salvaged onto a protected branch above the session branch` };
  // Taken before `add`: the excludes keep secret-shaped paths out of the
  // index entirely, so diffing the final staged set against everything that
  // was dirty is the only way to know what got left behind — including
  // false positives like a real `secrets.ts` or a committed `.npmrc`.
  const before = dirtyPaths(wt);
  const excludes = SALVAGE_EXCLUDES.map((p) => `:(exclude,glob,icase)**/${p}`);
  try {
    git(wt, ['add', '-A', '--', '.', ...excludes]);
  } catch (err) {
    // Nothing is staged reliably after a failed add (a stale index.lock, a
    // timeout): a patch now would be empty or partial. Say so, keep the
    // worktree as it is — it is the only copy.
    return { ok: false, error: `git add failed — nothing salvaged, worktree left as is: ${firstLine(err)}`, excluded: [] };
  }
  let staged;
  try {
    const secrets = stagedPaths(wt).filter(isSalvageSecret);
    if (secrets.length) git(wt, ['reset', '-q', '--', ...secrets.map((f) => `:(literal)${f}`)]);
    staged = stagedPaths(wt);
    const left = staged.filter(isSalvageSecret);
    if (left.length) throw new Error(`secret-shaped path(s) still staged: ${left.join(', ')}`);
  } catch (err) {
    tryGit(wt, ['reset', '-q']);
    return { ok: false, error: `could not unstage secret-shaped files — nothing salvaged: ${firstLine(err)}`, excluded: before };
  }
  const stagedSet = new Set(staged);
  const excluded = before.filter((f) => !stagedSet.has(f));
  if (!staged.length) return { ok: false, error: 'nothing but excluded files to salvage', excluded };
  try {
    git(wt, ['commit', '-q', '-m', msg], { timeout: GIT_COMMIT_TIMEOUT_MS });
    return { ok: true, method: 'commit', sha: git(wt, ['rev-parse', '--short', 'HEAD']), excluded };
  } catch (err) {
    const file = path.join(stateDir, `BURN-SALVAGE-${info.id}.patch`);
    try {
      // --output streams to the file: no pipe buffer for a big diff.
      git(wt, ['diff', '--cached', '--binary', `--output=${file}`, 'HEAD']);
      const bytes = fs.existsSync(file) ? fs.statSync(file).size : 0;
      if (!bytes) {
        try { fs.unlinkSync(file); } catch { /* never written */ }
        return { ok: false, error: `commit failed and the patch came out empty — nothing salvaged: ${firstLine(err)}`, excluded };
      }
      return { ok: true, method: 'patch', file, bytes, error: firstLine(err), excluded };
    } catch (err2) {
      return { ok: false, error: firstLine(err2), excluded };
    }
  }
}

/**
 * May a burn worktree be removed? Only when its branch has nothing the
 * integration branch lacks AND the worktree holds no uncommitted change.
 * `git merge-base --is-ancestor` alone answered "safe" for a branch without
 * commits whose worktree still held the only copy of an agent's work.
 */
function pruneCheck({ repo, branch, worktree, integrationBranch }) {
  const ahead = branch && integrationBranch ? commitsAhead(repo, integrationBranch, branch) : null;
  const worktreeExists = !!(worktree && fs.existsSync(worktree));
  const dirty = isDirty(worktree);
  const reasons = [];
  if (ahead === null && branch && branchExists(repo, branch)) reasons.push('integration branch unknown — cannot prove merged');
  if (ahead > 0) reasons.push(`${ahead} commit(s) not in ${integrationBranch}`);
  if (dirty === true) reasons.push('uncommitted changes in the worktree');
  // Unknown is never safe: an unreadable status, a worktree HEAD (detached,
  // or on another branch than the recorded one) that the integration branch
  // does not contain, or nothing named at all.
  let headMerged = null;
  if (worktreeExists) {
    if (dirty === null) reasons.push('worktree status unreadable — cannot prove clean');
    const head = tryGit(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    headMerged = !!(head && integrationBranch && branchExists(repo, integrationBranch)
      && tryGit(repo, ['merge-base', '--is-ancestor', head, `refs/heads/${integrationBranch}`]) !== null);
    if (!headMerged) reasons.push(`worktree HEAD ${head ? head.slice(0, 7) : '(unreadable)'} not proven in ${integrationBranch || 'the integration branch'}`);
  } else if (!branch) {
    reasons.push('no --branch and no worktree — nothing to prove merged');
  }
  return { safe: reasons.length === 0, commitsAhead: ahead, dirty, headMerged, reasons };
}

// ---------------------------------------------------------------------------
// I/O
// ---------------------------------------------------------------------------

const USAGE_FILE = () => process.env.DEVOPS_BURN_USAGE_FILE || path.join(os.homedir(), '.claude', 'usage-live.json');
const CALIBRATION_FILE = () => process.env.DEVOPS_BURN_CALIBRATION || path.join(os.homedir(), '.claude', 'burn-calibration.json');

/** A dry run on a synthetic usage file keeps its ledger beside that file — never the real one. */
const LEDGER_FILE = () => process.env.DEVOPS_BURN_LEDGER
  || (process.env.DEVOPS_BURN_USAGE_FILE
    ? path.join(path.dirname(process.env.DEVOPS_BURN_USAGE_FILE), 'burn-ledger.json')
    : path.join(os.homedir(), '.claude', 'burn-ledger.json'));
const LEDGER_KEEP = 60;
const SAME_WEEK_MS = 3 * 3600000;

/**
 * What earlier burns spent in the week that ends at `weekResetAtMs`. The
 * person's own pace is the week's usage WITHOUT it — a burn last night must
 * not look like a heavy week and make tonight's burn keep more back.
 */
function ledgerSpent(ledger, weekResetAtMs) {
  if (!ledger || !Array.isArray(ledger.runs) || !Number.isFinite(weekResetAtMs)) return 0;
  const week = ledger.runs.filter((r) => Math.abs(Date.parse(r.weekResetAt) - weekResetAtMs) <= SAME_WEEK_MS && isPos(r.spentPct));
  // Every run records the stretch of the week it saw go by (`fromPct` →
  // `toPct` remaining), other sessions' spend included. Two burns of the same
  // night saw the same stretch: the union counts it once. Entries without the
  // stretch (older ledgers) count as they are.
  const spans = week.filter((r) => Number.isFinite(r.fromPct) && Number.isFinite(r.toPct) && r.fromPct > r.toPct)
    .map((r) => [r.toPct, r.fromPct]).sort((a, b) => a[0] - b[0]);
  let total = week.filter((r) => !(Number.isFinite(r.fromPct) && Number.isFinite(r.toPct) && r.fromPct > r.toPct)).reduce((n, r) => n + r.spentPct, 0);
  let end = -Infinity;
  for (const [lo, hi] of spans) {
    if (hi <= end) continue;
    total += hi - Math.max(lo, end);
    end = hi;
  }
  return round1(total);
}

function ledgerAdd(ledger, entry) {
  const runs = ledger && Array.isArray(ledger.runs) ? ledger.runs : [];
  return { version: 1, runs: [...runs, entry].slice(-LEDGER_KEEP) };
}

/** A dry run on a synthetic usage file never registers on the real machine. */
function soloMode() {
  if (process.env.DEVOPS_BURN_SOLO === '1') return true;
  return !!process.env.DEVOPS_BURN_USAGE_FILE && !process.env.DEVOPS_BURN_ACTIVITY;
}

function activity() {
  return soloMode() ? null : require('./burn-activity');
}

/**
 * Heartbeat into the machine's burn activity and read what the gate needs to
 * know about the PC: other burn sessions and working non-burn sessions.
 * Coordination is an optimisation — any failure leaves the burn alone on the
 * account, which is how it ran before.
 */
function machineEnv(session, file, s, now) {
  const ba = activity();
  if (!ba || !session) return {};
  try {
    const b = ba.beat({ session, state: file, status: s.status === 'draining' ? 'draining' : 'running', lanes: s.lanes, lanesBusy: s.inFlight.length, queue: s.queue.length, now });
    const f = ba.foreignSessions({ session, now });
    const pcBusy = governorBusy(now);
    return { burnSessions: b.running, peerBusyLanes: b.peerBusyLanes || 0, foreign: f.count, foreignNames: f.names, pc: b.pc ? b.pc.choice : null, osResume: ba.resumeArmed({ now }), ...(pcBusy ? { pcBusy } : {}) };
  } catch {
    return {};
  }
}

/** What the load governor says about the PC (hooks/lib/governor-busy.js); `file` for tests. */
function governorBusy(now, file) {
  return require('../hooks/lib/governor-busy').busyReason({ now, file });
}

/** Tell the activity what the gate decided: paused until when, still running, done. */
function publishGate(session, file, result, now) {
  const ba = activity();
  if (!ba || !session) return;
  try {
    const s = result.state;
    const armed = !!(s.resume && s.resume.autoArmed);
    // A running burn names its window's resume too: a hard limit stop leaves
    // the session idle, and the shutdown watcher must still wait for it.
    const winReset = s.budgetAt && s.budgetAt.sessionResetAt ? Date.parse(s.budgetAt.sessionResetAt) + RESUME_BUFFER_MIN * 60000 : null;
    const resumeAt = s.status === 'paused' ? (s.pause && s.pause.resumeAt) || null
      : (result.decision === 'finish' || result.decision === 'stop' || s.drained) ? null
        : (armed && winReset ? iso(winReset) : null);
    ba.beat({
      session, state: file, now,
      status: s.status === 'paused' ? 'paused' : s.status === 'finished' ? 'finished' : s.drained ? 'draining' : 'running',
      lanes: s.lanes, lanesBusy: s.inFlight.length, queue: s.queue.length, resumeAt,
    });
  } catch { /* the burn runs without the activity file */ }
}

function nowMs() {
  const fixed = process.env.DEVOPS_BURN_NOW;
  if (fixed) {
    const n = /^\d+$/.test(fixed) ? Number(fixed) : Date.parse(fixed);
    if (Number.isFinite(n)) return n;
  }
  return Date.now();
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  // On Windows a rename onto a file another process has open for reading
  // (every unlocked reader: gate's pre-lock read, peek, status) fails with
  // EPERM/EACCES/EBUSY instead of waiting. Readers hold it for microseconds,
  // so a bounded retry lets the write land instead of crashing the call
  // mid-claim.
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); return; } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
      if (!transient || attempt >= 200) {
        try { fs.unlinkSync(tmp); } catch { /* already gone */ }
        throw err;
      }
      sleepMs(5 + Math.floor(Math.random() * 20));
    }
  }
}

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 60_000;     // a holder dead this long (crash, kill) is taken over

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** True if `pid` names a live process (or one we can't signal but that still exists). */
function isPidAlive(pid) {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

/**
 * Move a stale lock aside and delete it — but only if what we moved is the
 * file we inspected (`seen`, a statSync result). A waiter that stalled between
 * its read and its rename may otherwise rename away a LIVE lock a faster
 * waiter created in between; that file is put back (best-effort, never
 * overwriting a newer lock). Returns true when the stale lock was removed.
 */
function removeStaleLock(lock, seen, seenText) {
  const graveyard = `${lock}.stale-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.renameSync(lock, graveyard);
  } catch { return false; /* taken over by another waiter, released, or rename failed */ }
  let moved = null;
  try { moved = fs.statSync(graveyard); } catch { return false; }
  let movedText = null;
  try { movedText = fs.readFileSync(graveyard, 'utf8'); } catch { /* unreadable — not provably the same */ }
  // Content carries the holder's unique owner token, so it is the identity
  // check that still works where ino is 0 (FAT, network shares, 2 s mtime).
  const same = moved.mtimeMs === seen.mtimeMs && moved.size === seen.size &&
    (!seen.ino || !moved.ino || moved.ino === seen.ino) &&
    (typeof seenText !== 'string' || movedText === seenText);
  if (!same) {
    try {
      fs.linkSync(graveyard, lock);
    } catch {
      // A newer lock took the name. The moved file may be a LIVE lock, so it
      // is left in place rather than deleted on an unproven guess.
      return false;
    }
  }
  try { fs.unlinkSync(graveyard); } catch { /* best-effort cleanup */ }
  return same;
}

/**
 * Run `fn` under an exclusive lock on the state file: read → decide/claim →
 * write is one step. Two parallel `gate` calls (two free lanes, batched tool
 * calls) otherwise read the same queue and claim the same task. The lock is
 * a sibling `<state>.lock` created with 'wx', holding the holder's PID and
 * timestamp. It is taken over once its PID is confirmed dead, or once its
 * PID cannot be read at all (mid-write / corrupt) and it is older than
 * LOCK_STALE_MS — by renaming it aside first (rename is atomic; only one
 * concurrent waiter can win a given name), so two waiters can never both
 * believe they cleared it and both end up holding a lock at once. A LIVE
 * holder is never taken over just for being old — age alone is not a crash
 * signal (a long-running burn is normal) — a waiter behind a live holder
 * instead rides out waitMs and fails loudly.
 */
function withStateLock(file, fn, { waitMs = Math.max(LOCK_WAIT_MS, LOCK_STALE_MS), staleMs = LOCK_STALE_MS } = {}) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + waitMs;
  const giveUpOrRetry = () => {
    if (Date.now() > deadline) throw new Error(`burn state is locked (${lock}) — another burn-plan call is running`);
    sleepMs(25 + Math.floor(Math.random() * 50));
  };
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lock, 'wx');
    } catch (err) {
      // Windows: a lock being deleted right now answers EPERM/EBUSY/EACCES, not EEXIST. Only one that stays is an error.
      if (['EPERM', 'EBUSY', 'EACCES'].includes(err.code) && Date.now() <= deadline) { sleepMs(25); continue; }
      if (err.code !== 'EEXIST') throw err;
      let stat = null;
      try { stat = fs.statSync(lock); } catch { continue; /* released meanwhile */ }
      const age = Date.now() - stat.mtimeMs;
      let holderPid = NaN;
      let holderText = null;
      try {
        holderText = fs.readFileSync(lock, 'utf8');
        holderPid = parseInt(holderText.trim().split(/\s+/)[0], 10);
      } catch { /* mid-write, or gone */ }
      const pidKnown = Number.isFinite(holderPid);
      // A live PID is never taken over by age alone; only a dead PID, or an
      // unreadable/unknown one that has also sat past staleMs (a holder that
      // crashed before it could even write its PID).
      const staleByDeadPid = pidKnown && !isPidAlive(holderPid);
      const staleByUnknownPid = !pidKnown && age > staleMs;
      if (staleByDeadPid || staleByUnknownPid) {
        // Rename-first takeover: only the waiter whose rename succeeds
        // proceeds; the rest loop back and retry 'wx' against a lock that no
        // longer exists (or a fresh one the winner just created). A rename
        // that keeps failing (e.g. antivirus/indexer holding the file on
        // Windows) must still respect the deadline and back off between
        // attempts instead of spinning at full CPU.
        // A won takeover retries 'wx' at once; only a lost or failed rename
        // backs off.
        if (!removeStaleLock(lock, stat, holderText)) giveUpOrRetry();
        continue;
      }
      giveUpOrRetry();
    }
  }
  const owner = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    fs.writeSync(fd, `${process.pid} ${new Date().toISOString()} ${owner}\n`);
    fs.closeSync(fd);
    fd = -1;
    return fn();
  } finally {
    if (fd > 0) try { fs.closeSync(fd); } catch { /* closed */ }
    // Only unlink the lock if it still holds our token: a run that took
    // longer than staleMs may have already been taken over by another
    // waiter, whose lock we must not delete out from under them.
    try {
      const held = fs.readFileSync(lock, 'utf8');
      if (held.trim().endsWith(owner)) fs.unlinkSync(lock);
    } catch { /* already gone */ }
  }
}

/** Best-effort headless refresh — never opens a login window, bounded. */
function refreshUsage() {
  try {
    spawnSync(process.execPath, [path.join(__dirname, 'refresh-usage-headless.js'), '--no-login', '--quiet'], { windowsHide: true,
      cwd: os.tmpdir(), timeout: 90_000, stdio: 'ignore',
    });
  } catch { /* usage stays as last read; the gate copes with stale data */ }
}

function readUsage(opts, maxAgeMin) {
  const noRefresh = opts['no-refresh'] || process.env.DEVOPS_BURN_NO_REFRESH === '1';
  let usage = normalizeUsage(readJson(USAGE_FILE()), nowMs(), maxAgeMin);
  if (!usage.ok && !noRefresh) {
    refreshUsage();
    usage = normalizeUsage(readJson(USAGE_FILE()), nowMs(), maxAgeMin);
  }
  return usage;
}

function resolveStatePath(opts) {
  if (opts.state) return path.resolve(opts.state);
  const { projectRoot } = require('../hooks/lib/project-root');
  return path.join(projectRoot(opts.cwd || process.cwd()), STATE_FILE);
}

/**
 * Keep BURN-* files out of git from the moment the state is written — before
 * autonomous Step 3c registers the same pattern. Best effort, idempotent.
 */
function ensureGitExcluded(dir) {
  try {
    const { gitCommonDir } = require('../hooks/lib/project-root');
    const gcd = gitCommonDir(dir);
    if (!gcd) return;
    const file = path.join(gcd, 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!text.split(/\r?\n/).includes('/BURN-*')) {
      fs.appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}/BURN-*\n`);
    }
  } catch { /* no writable .git: the BURN-* files just stay visible */ }
}

function parseQueueArg(value, { optional = false } = {}) {
  if (!value || value === true) {
    if (optional) return [];
    throw new Error('--queue is required (JSON array or @file)');
  }
  const text = value.startsWith('@') ? fs.readFileSync(value.slice(1), 'utf8') : value;
  const parsed = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('--queue must be a JSON array');
  return parsed;
}

function parseArgs(argv) {
  const opts = {};
  const pos = [];
  for (const a of argv) {
    const m = a.match(/^--([^=]+)(?:=(.*))?$/);
    if (m) opts[m[1]] = m[2] === undefined ? true : m[2];
    else pos.push(a);
  }
  return { opts, pos };
}

/** This session's id: --session, else the one Claude Code exports to tools. */
function sessionOf(opts) {
  return opts.session || process.env.CLAUDE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || null;
}

/**
 * Does this call run in a Claude Project thread? `--thread` says so outright
 * (the router passes it there); else the session's sticky thread marker, which
 * the first wake or the first thread tool call leaves.
 */
function inThread(opts = {}) {
  if (opts.thread) return true;
  try {
    return require('../hooks/lib/project-thread').isMarked(sessionOf(opts));
  } catch {
    return false;
  }
}

function print(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function withoutState(result) {
  const { state: _state, ...rest } = result;
  return rest;
}

function requireState(file) {
  const s = readStateFile(file);
  if (!s) throw new Error(fs.existsSync(file) ? `the burn state at ${file} is damaged: ask before starting a new run (\`init\` keeps this file as ${PREV_STATE_FILE})` : `no burn state at ${file}`);
  if (!Array.isArray(s.queue) || !Array.isArray(s.inFlight)) throw new Error(`${file} holds no task lists: it is damaged or from another version`);
  return s;
}

/** A state the gate and a resume can work with: the first version had no profile and no skip list. */
function requireRunnable(file) {
  const s = requireState(file);
  if (!PROFILES[s.profile] || !Array.isArray(s.skipped)) {
    throw new Error(`${file} is from another version (${s.version || '?'}) and cannot go on: close it with \`state finish\`, then \`init\` a new run with its open tasks`);
  }
  return s;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function cli(argv) {
  const [cmd, ...rest] = argv;
  const { opts, pos } = parseArgs(rest);
  const now = nowMs();

  switch (cmd) {
    case 'offer': {
      // Decided before the usage is read: a thread needs no usage lookup to be told no.
      if (inThread(opts)) {
        print(offer(null, { thread: true }));
        return 0;
      }
      print(offer(readUsage(opts, PLAN_USAGE_MAX_AGE_MIN)));
      return 0;
    }
    case 'brief': {
      const knobs = planKnobs(opts);
      const thread = inThread(opts);
      const session = sessionOf(opts);
      const usage = readUsage(opts, PLAN_USAGE_MAX_AGE_MIN);
      const ba = activity();
      let joined = null;
      if (ba && session) {
        try { joined = ba.join({ session, state: resolveStatePath(opts), project: path.dirname(resolveStatePath(opts)), now }); } catch { joined = null; }
      }
      print(buildBrief({
        usage, joined, thread, now, discuss: !!opts.discuss,
        hardness: knobs.hardness, horizon: knobs.horizon, weekTarget: knobs.weekTarget,
        reservePct: opts.reserve === undefined ? undefined : knobs.reservePct,
      }));
      return 0;
    }
    case 'plan': {
      const knobs = planKnobs(opts);
      const queue = parseQueueArg(opts.queue, { optional: knobs.refill });
      const usage = readUsage(opts, PLAN_USAGE_MAX_AGE_MIN);
      const target = targetFor(opts, usage, now, knobs);
      print({ ...derivePlan({ usage, queue, calibration: readJson(CALIBRATION_FILE()), laneCap: knobs.laneCap, reservePct: knobs.reservePct, target, refill: knobs.refill, nowMs: now }), target });
      return 0;
    }
    case 'init': {
      const file = resolveStatePath(opts);
      // Validate every argument before anything is read or written.
      const knobs = planKnobs(opts);
      const resumeAuto = parseResumeAuto(opts['resume-auto']);
      const autoArmedOpt = parseYesNo('auto-armed', opts['auto-armed']);
      const queue = parseQueueArg(opts.queue, { optional: knobs.refill });
      if (!mayWrite(path.dirname(file), opts['integration-branch'])) {
        print({ ok: false, reason: 'integration-branch-protected', branch: opts['integration-branch'] || null });
        return 1;
      }
      const usage = readUsage(opts, PLAN_USAGE_MAX_AGE_MIN);
      const target = targetFor(opts, usage, now, knobs);
      const plan = derivePlan({ usage, queue, calibration: readJson(CALIBRATION_FILE()), laneCap: knobs.laneCap, reservePct: knobs.reservePct, target, refill: knobs.refill, nowMs: now });
      if (!plan.ok) { print({ ok: false, plan, target }); return 1; }
      // A burn comes back by itself unless told otherwise: after a window reset by its crons, and with or without
      // a 5-hour window when its session died (the burn guard, #1440).
      const autoArmed = autoArmedOpt === undefined ? (usage.ok && resumeAuto === 'continue') : autoArmedOpt;
      return withStateLock(file, () => {
        const existing = readStateFile(file);
        if (existing && isOpenRun(existing) && !opts.force) {
          print({ ok: false, reason: 'open-run-exists', state: file, ...tally(existing) });
          return 1;
        }
        // Also a file nobody can read: it is the only trace of the run before.
        if (fs.existsSync(file)) fs.copyFileSync(file, path.join(path.dirname(file), PREV_STATE_FILE));
        const s = newState({
          slug: opts.slug, integrationBranch: opts['integration-branch'], plan, queue, usage, nowMs: now,
          sessionId: sessionOf(opts), resumeAuto, autoArmed, target, refill: knobs.refill,
        });
        writeJsonAtomic(file, s);
        ensureGitExcluded(path.dirname(file));
        const ba = activity();
        if (ba && sessionOf(opts)) {
          try { ba.join({ session: sessionOf(opts), state: file, project: path.dirname(file), now }); } catch { /* alone on the account */ }
        }
        const guard = armGuard(target);
        print({ ok: true, state: file, plan, target, autoArmed, ...(guard ? { guard } : {}), watchdog: watchdogFor(target, now, guard), startLine: startLine(plan, target, usage) });
        return 0;
      });
    }
    case 'gate': {
      const file = resolveStatePath(opts);
      requireRunnable(file);
      // Usage may take a headless refresh — read it before the lock.
      const usage = readUsage(opts, USAGE_FRESH_MIN);
      const calibration = readJson(CALIBRATION_FILE());
      const run = () => {
        const s0 = requireRunnable(file);
        const session = sessionOf(opts) || s0.sessionId;
        const env = opts.peek ? {} : machineEnv(session, file, s0, now);
        // The PC answer belongs to the evening, not to one session: a run started before it follows it.
        const moved = env.pc ? retarget(s0, { pc: env.pc, usage, nowMs: now }) : null;
        const result = gate(moved || s0, usage, now, calibration, { claim: !opts.peek, env });
        if (!opts.peek) {
          writeJsonAtomic(file, result.state);
          publishGate(session, file, result, now);
        }
        print({
          ...withoutState(result),
          ...(env.burnSessions > 1 ? { burnSessions: env.burnSessions } : {}),
          ...(env.foreign ? { foreignNames: env.foreignNames } : {}),
          ...(moved ? { retarget: { target: moved.target, watchdog: watchdogFor(moved.target, now, armGuard(moved.target)), startLine: startLine(result.state.plan, moved.target, usage) } } : {}),
        });
        return 0;
      };
      return opts.peek ? run() : withStateLock(file, run);
    }
    case 'state': {
      const [op, id] = pos;
      const file = resolveStatePath(opts);
      requireState(file);
      const finishUsage = op === 'finish' ? readUsage(opts, PLAN_USAGE_MAX_AGE_MIN) : null;
      // Parsed before the lock: a broken queue file is an error, never a held lock.
      if (op === 'enqueue') opts.__tasks = parseQueueArg(opts.queue, { optional: true });
      return withStateLock(file, () => stateOp(op, id, file, opts, now, finishUsage));
    }
    case 'resumed': {
      const file = resolveStatePath(opts);
      requireRunnable(file);
      const usage = readUsage(opts, PLAN_USAGE_MAX_AGE_MIN);
      const calibration = readJson(CALIBRATION_FILE());
      return withStateLock(file, () => {
        const r = applyResume(requireRunnable(file), {
          trigger: opts.trigger, choice: opts.choice, usage, nowMs: now, calibration, sessionId: sessionOf(opts),
        });
        if (r.applied === 'none') {
          print({ ok: false, reason: r.why, requested: r.requested, applied: r.applied, hint: 'the run is finished — nothing to resume; delete leftover BURN_ crons', deleteCrons: 'BURN_', ...tally(r.state) });
          return 0;
        }
        writeJsonAtomic(file, r.state);
        print({
          ok: true, requested: r.requested, applied: r.applied, why: r.why,
          burnActive: !!(r.state.burn && r.state.burn.active), profile: r.state.profile, lanes: r.state.lanes,
          skipped: r.state.skipped.length, plan: r.plan, ...tally(r.state),
        });
        return 0;
      });
    }
    case 'resume-check': {
      const file = resolveStatePath(opts);
      const s0 = requireState(file);
      const repo = opts.repo || path.dirname(file);
      const actions = s0.inFlight.map((e) => classifyInFlight(inspectInFlight(e, { repo, integrationBranch: s0.integrationBranch }), { sessionId: sessionOf(opts) }));
      if (!opts.apply) {
        print({ ok: true, applied: false, actions, ...tally(s0) });
        return 0;
      }
      for (const a of actions) {
        // Never salvage in the run's own worktree: that is the integration
        // branch, and a wip commit there would land half a task.
        const own = a.worktree && path.resolve(a.worktree).toLowerCase() === path.dirname(file).toLowerCase();
        if (a.salvage && a.worktreeExists && !own) a.salvaged = salvageWorktree(a, { stateDir: path.dirname(file) });
        else if (a.salvage && own) a.salvaged = { ok: false, error: 'integration worktree — not salvaged' };
      }
      // Salvage runs git (hooks, commits) — outside the lock; the requeues
      // are one short read-modify-write against the state as it is now.
      return withStateLock(file, () => {
        let s = requireState(file);
        for (const a of actions) {
          if ((a.action === 'requeue' || a.action === 'requeue-with-branch') && s.inFlight.some((t) => t.id === a.id)) {
            s = requeueTask(s, a.id, {
              branch: a.action === 'requeue-with-branch' ? a.branch : undefined,
              salvage: a.salvaged && a.salvaged.method === 'patch' ? a.salvaged.file : undefined,
              excluded: a.salvaged && a.salvaged.excluded,
              note: 'after a hard stop',
            }, now);
            a.applied = true;
          }
        }
        writeJsonAtomic(file, s);
        print({ ok: true, applied: true, actions, ...tally(s) });
        return 0;
      });
    }
    case 'prune-check': {
      const file = opts.state ? path.resolve(opts.state) : null;
      const s = file ? readStateFile(file) : null;
      const repo = opts.repo || (file ? path.dirname(file) : process.cwd());
      const r = pruneCheck({
        repo, branch: typeof opts.branch === 'string' ? opts.branch : null,
        worktree: typeof opts.worktree === 'string' ? opts.worktree : null,
        integrationBranch: opts.integration || (s && s.integrationBranch),
      });
      print(r);
      return r.safe ? 0 : 1;
    }
    case 'status': {
      const file = resolveStatePath(opts);
      const s = readStateFile(file);
      if (!s) { print({ exists: false }); return 0; }
      print({
        exists: true, open: isOpenRun(s), status: s.status || null, burnActive: !!(s.burn ? s.burn.active : true),
        profile: s.profile, lanes: s.lanes, resume: s.resume || null, pause: s.pause || null,
        drainReason: s.drainReason || null, lastResume: s.lastResume || null, heartbeatAt: s.heartbeatAt || null,
        target: s.target || null,
        refill: s.refill ? { enabled: !!s.refill.enabled, round: s.refill.round || 0, pending: s.refill.pending || null, emptyStreak: s.refill.emptyStreak || 0 } : null,
        ...tally(s),
      });
      return 0;
    }
    case 'report': {
      const file = resolveStatePath(opts);
      const s = requireState(file);
      const r = buildReport(s, readUsage({ ...opts, 'no-refresh': true }, PLAN_USAGE_MAX_AGE_MIN), now);
      if (opts.text) process.stdout.write(formatReport(r) + '\n');
      else print(r);
      return 0;
    }
    case 'simulate': {
      const sim = require('./burn-sim');
      const names = opts.all || !opts.scenario ? Object.keys(sim.SCENARIOS) : [opts.scenario];
      const results = names.map((n) => sim.runScenario(n));
      if (opts.text) process.stdout.write(results.map(sim.formatResult).join('\n\n') + '\n');
      else print(results.map((r) => ({ name: r.name, outcome: r.outcome })));
      return 0;
    }
    default:
      process.stderr.write('usage: burn-plan.js offer|brief|plan|init|gate|state|resumed|resume-check|prune-check|status|report|simulate …\n');
      return 2;
  }
}

/** --week-hard: the week target is an upper limit. Without a target there is nothing to limit. */
function parseWeekHard(opts) {
  if (opts['week-hard'] === undefined) return false;
  if (opts['week-target'] === undefined || opts['week-hard'] !== true) throw new Error('--week-hard takes no value and needs --week-target=N');
  return true;
}

/** --lane-cap (1–16 lanes) and --reserve (0–50 % of the week), validated. */
function planKnobs(opts) {
  const horizon = opts.horizon === undefined || opts.horizon === true ? undefined
    : (String(opts.horizon).trim().toLowerCase() === 'reset' ? 'reset' : parseNumberOpt('horizon', opts.horizon, undefined, { min: 0.5, max: 168 }));
  return {
    laneCap: parseNumberOpt('lane-cap', opts['lane-cap'], LANE_CAP, { min: 1, max: 16, integer: true }),
    reservePct: parseNumberOpt('reserve', opts.reserve, RESERVE_PCT, { min: 0, max: 50 }),
    pc: parseChoice('pc', opts.pc, ['off', 'on'], undefined),
    hardness: parseChoice('hardness', opts.hardness, ['expiring', 'all'], undefined),
    refill: parseChoice('refill', opts.refill, ['on', 'off'], 'on') === 'on',
    horizon,
    weekTarget: opts['week-target'] === undefined ? undefined : parseNumberOpt('week-target', opts['week-target'], undefined, { min: 1, max: 100 }),
    weekHard: parseWeekHard(opts),
  };
}

/**
 * The run's targets: the flags win, then what the burn activity of this PC
 * already decided (the PC answer is given once per evening), then the
 * defaults — PC stays on, burn what would expire. An explicit --reserve
 * raises the keep to at least that much; --week-target sets it exactly.
 */
function targetFor(opts, usage, now, knobs) {
  let pc = knobs.pc;
  let hardness = knobs.hardness;
  const ba = activity();
  if (ba && (!pc || !hardness)) {
    try {
      const a = ba.status({ now });
      if (a && a.live) {
        if (!pc && a.pc) pc = a.pc.choice;
        if (!hardness && a.hardness) hardness = a.hardness.choice;
      }
    } catch { /* defaults */ }
  }
  const weekEnd = usage && usage.ok && usage.weeklyResetMin != null ? now + usage.weeklyResetMin * 60000 : NaN;
  const burnSpentPct = ledgerSpent(readJson(LEDGER_FILE()), weekEnd);
  const target = applyReserve(
    deriveTarget({ usage, nowMs: now, pc: pc || 'on', hardness: hardness || 'expiring', horizon: knobs.horizon, weekTarget: knobs.weekTarget, weekHard: knobs.weekHard, burnSpentPct }),
    opts.reserve === undefined ? undefined : knobs.reservePct,
  );
  target.priorBurnPct = round1(burnSpentPct);
  if (knobs.pc) target.pcFixed = true;
  return target;
}

/**
 * The external watchdog of a burn: with the PC going off it is the last net
 * (the session wedged, the shutdown watcher died) and fires a while after the
 * horizon. With the PC staying on nothing measures the length of the run: the
 * burn guard (scripts/burn-guard.js) checks that it lives (`action: "guard"`,
 * #1440); only where it could not be armed the watchdog leaves a note.
 */
function watchdogFor(target, now, guard = null) {
  if (guard && guard.armed && !(target && target.pc === 'off')) return { action: 'guard', hours: null, shutdownCapMin: null, everyMin: guard.everyMin };
  if (!target || !target.horizonAt) return { action: 'notify', hours: 12, shutdownCapMin: null };
  const toHorizon = (Date.parse(target.horizonAt) - now) / 3600000;
  const off = target.pc === 'off';
  // How long the shutdown watcher (bedtime-shutdown.js) keeps waiting for the burn to be done.
  const shutdownCapMin = off ? Math.ceil(toHorizon * 60 + 120) : null;
  return {
    action: off ? 'shutdown' : 'notify',
    // The forced shutdown comes after the watcher's cap: lanes that drain
    // past the horizon are the watcher's to wait for, not the watchdog's to kill.
    hours: Math.max(2, round1(off ? shutdownCapMin / 60 + 0.5 : toHorizon + 1.5)),
    shutdownCapMin,
  };
}

/** Arm the burn guard for a run that keeps the PC on; null when the PC goes off or this is a dry run. */
function armGuard(target) {
  try {
    const bg = require('./burn-guard.js');
    return (target && target.pc === 'off') || bg.isDryEnv() ? null : bg.arm();
  } catch {
    return null;
  }
}

const KEEP_WHY_TEXT = {
  all: 'du hast „alles“ gesagt',
  expires: 'die Woche wird vor dem Ende des Burns zurückgesetzt',
  pace: 'so viel brauchst du bei deinem Tempo bis zum Reset selbst',
  'even-share': 'früh in der Woche zählt ein gleichmäßiger Anteil als dein Bedarf',
  minimum: 'Mindestrest',
  reserve: 'feste Reserve',
  target: 'dein Wochenziel',
  unknown: 'Reset-Zeit unbekannt',
};

/** Why the burn ends at its horizon — a clock time never stands alone (#1429). */
const HORIZON_WHY_TEXT = {
  windows: 'letzter 5h-Reset dieser Nacht',
  night: `feste ${NIGHT_HOURS} Stunden ab jetzt, weil der Plan kein 5h-Fenster hat und der PC ausgehen soll – auch wenn das Wochenziel dann noch nicht erreicht ist`,
  'week-reset': 'dann wird die Woche zurückgesetzt',
  asked: 'so lange, wie du gesagt hast',
  'usage-unknown': `feste ${NIGHT_HOURS} Stunden ab jetzt, weil die Nutzung gerade nicht lesbar ist`,
};

/** The one line the burn says when it starts — every decision it took for the user, in words. */
function startLine(plan, target, usage) {
  const parts = [];
  parts.push(usage.hasWindow !== false ? 'füllt jedes 5h-Fenster bis zum Reset' : 'kein 5h-Fenster auf diesem Plan');
  // #1401: whether the run may go to the limit is only known at the gate, so both numbers are named.
  const limit = target.keepToLimitPct < target.keepPct
    ? `; ohne andere Session und mit Neustart über das Betriebssystem bis ${round1(100 - target.keepToLimitPct)} %` : '';
  parts.push(`Woche: ${round1(usage.weeklyUsed)} % verbraucht, der Burn geht bis ${round1(100 - target.keepPct)} % (${KEEP_WHY_TEXT[target.keepWhy] || target.keepWhy}${limit})`);
  // #1491: whoever names a percent reads it as a limit unless told otherwise.
  if (target.keepWhy === 'target') parts.push(target.weekHard ? 'das ist die Obergrenze: dort endet auch dein Auftrag nach den laufenden Aufgaben, der Rest wird aufgelistet' : 'am Ziel endet das Auffüllen, deine eigenen Aufgaben werden noch fertig');
  if (target.hardness !== 'all' && target.keepWhy !== 'target' && target.keepPct > WEEK_FLOOR_PCT) parts.push('„alles leer“ im Prompt hebt das auf');
  const why = HORIZON_WHY_TEXT[target.horizonWhy];
  parts.push(target.horizonAt ? `Ende spätestens ${localStamp(Date.parse(target.horizonAt))}${why ? ` (${why})` : ''}` : 'läuft, bis das Wochenziel erreicht ist oder die Woche zurückgesetzt wird');
  parts.push(target.pc === 'off' ? 'danach fährt der PC herunter' : 'der PC bleibt an');
  return `Burn: ${parts.join(' · ')}.`;
}

/**
 * What the burn mode needs before its one question: is the PC question still
 * open on this machine, what would the run do, and the one-shot cron that
 * starts it when nobody answers.
 */
function buildBrief({ usage, joined, thread, now, discuss, hardness, horizon, reservePct, weekTarget }) {
  const pc = joined && joined.pc ? joined.pc.choice : null;
  // The cron fires on the minute: 60–119 s from now (10 minutes when the user wants to talk first).
  const fireMs = (Math.floor(now / 60000) + (discuss ? DISCUSS_MIN : Math.ceil(AUTOSTART_MIN_SEC / 60) + 1)) * 60000;
  const preview = (choice) => {
    const weekEnd = usage && usage.ok && usage.weeklyResetMin != null ? now + usage.weeklyResetMin * 60000 : NaN;
    const t = applyReserve(deriveTarget({ usage, nowMs: now, pc: choice, hardness: hardness || (joined && joined.hardness && joined.hardness.choice) || 'expiring', horizon, weekTarget, burnSpentPct: ledgerSpent(readJson(LEDGER_FILE()), weekEnd) }), reservePct);
    return { keepPct: t.keepPct, keepToLimitPct: t.keepToLimitPct, keepWhy: t.keepWhy, burnablePct: usage && usage.ok ? round1(Math.max(0, usage.weeklyRemaining - t.keepPct)) : null, horizonAt: t.horizonAt, horizonLocal: t.horizonAt ? localStamp(Date.parse(t.horizonAt)) : null, horizonWhy: t.horizonWhy, horizonHours: t.horizonAt ? round1((Date.parse(t.horizonAt) - now) / 3600000) : null };
  };
  return {
    ok: true,
    thread,
    // In a thread nobody sees a question dialog; a decision of this evening is never asked twice.
    askPc: !thread && !!(joined ? joined.askPc : true),
    pc,
    pcSource: joined && joined.pc ? joined.pc.source : null,
    // Another burn session is asking the PC question this minute: do not ask,
    // start with the PC on, and follow the answer when it lands (`retarget`).
    pcPending: !pc && !!(joined && joined.askedBy),
    askedBy: joined ? joined.askedBy : null,
    peers: joined ? joined.peers : 0,
    activity: joined ? joined.id : null,
    usage: usage && usage.ok
      ? { weeklyUsedPct: round1(usage.weeklyUsed), hoursUntilReset: usage.weeklyResetMin != null ? round1(usage.weeklyResetMin / 60) : null, hasWindow: usage.hasWindow !== false, windowUsedPct: usage.hasWindow !== false ? usage.sessionUsed : null }
      : { unknown: true, reason: usage && usage.reason },
    ifPcOff: preview('off'),
    ifPcOn: preview('on'),
    autostart: { cron: toCronExpression(fireMs), fireAtLocal: localStamp(fireMs), prompt: 'BURN_AUTOSTART: no answer — start the burn with the defaults (modes/burn.md Step 0.3).' },
  };
}

/** One `state <op>` transition; runs under the state lock. */
function stateOp(op, id, file, opts, now, finishUsage) {
      let s = requireState(file);
      switch (op) {
        case 'start':
        case 'agent': {
          const patch = {};
          for (const k of ['agent', 'branch', 'worktree']) if (opts[k]) patch[k] = opts[k];
          if (opts['agent-id']) patch.agentId = opts['agent-id'];
          const sid = sessionOf(opts);
          if (sid) patch.sessionId = sid;
          if (s.queue.some((t) => t.id === id)) s = claimTask(s, id, now, patch);
          else s = updateInFlight(s, id, patch, now, 'agent');
          break;
        }
        case 'checkpoint': {
          const cur = s.inFlight.find((t) => t.id === id);
          s = updateInFlight(s, id, { checkpoints: ((cur && cur.checkpoints) || 0) + 1, lastCheckpointAt: iso(now), ...(opts.sha ? { lastCheckpointSha: opts.sha } : {}) }, now, 'checkpoint');
          break;
        }
        case 'land': s = landTask(s, id, { sha: opts.sha, pushed: opts.pushed !== 'false' }, now); break;
        case 'requeue': s = requeueTask(s, id, { branch: opts.branch, note: opts.note, salvage: opts.salvage }, now); break;
        case 'fail': s = failTask(s, id, { reason: opts.reason }, now); break;
        case 'drain': s = clone(s); enterDrain(s, opts.reason || 'manual', now); break;
        case 'pause': s = pauseState(s, { reason: opts.reason, resumeAtMs: opts['resume-at'] ? Date.parse(opts['resume-at']) : null }, now); break;
        case 'burn-off': s = burnOff(s, opts.reason || 'user', now); break;
        case 'resume-policy': s = setResumePolicy(s, { auto: opts.auto, autoArmed: parseYesNo('auto-armed', opts['auto-armed']) }, now); break;
        case 'integration': {
          if (!opts.branch) throw new Error('state integration needs --branch=<branch>');
          if (!mayWrite(path.dirname(file), opts.branch)) {
            print({ ok: false, reason: 'integration-branch-protected', branch: opts.branch });
            return 1;
          }
          s = clone(s);
          s.integrationBranch = opts.branch;
          pushEvent(s, now, 'integration', { branch: opts.branch });
          break;
        }
        case 'enqueue': {
          if (s.status === 'finished') {
            print({ ok: false, op, reason: 'finished', hint: 'this run is closed — its report is written; found tasks belong to the next run' });
            return 0;
          }
          const r = enqueueTasks(s, opts.__tasks || [], { generator: typeof opts.generator === 'string' ? opts.generator : undefined, askedRound: opts.round }, now);
          writeJsonAtomic(file, r.state);
          print({ ok: true, op, generator: r.state.events[r.state.events.length - 1].generator, added: r.added.map((t) => ({ id: t.id, size: t.size, priority: t.priority, exclusive: !!t.exclusive })), proposed: r.proposed.length, dropped: r.dropped, emptyStreak: r.state.refill.emptyStreak, ...tally(r.state) });
          return 0;
        }
        case 'qa': {
          s = recordQa(s, parseChoice('result', opts.result, ['green', 'red'], 'green'), now);
          break;
        }
        case 'resume-cron': {
          s = clone(s);
          s.resume = { ...(s.resume || {}), cronFor: opts.for || null, cronJob: opts.job || null };
          pushEvent(s, now, 'resume-cron', { for: s.resume.cronFor });
          break;
        }
        case 'finish': {
          // A paused run waits for its window: closing it here would end the
          // night hours early, and its resume crons would fire into nothing.
          if (s.status === 'paused' && !opts.force) {
            print({ ok: false, op, reason: 'paused', resumeAt: (s.pause && s.pause.resumeAt) || null, hint: 'the run waits for its window — end the turn; "Run beenden" is `resumed --choice=end`', ...tally(s) });
            return 1;
          }
          const usage = finishUsage || { ok: false };
          const sample = usage.ok ? calibrationSamples(s, usage.weeklyRemaining, now) : null;
          if (sample) {
            const planName = (s.plan && s.plan.planName) || usage.plan;
            writeJsonAtomic(CALIBRATION_FILE(), recordCalibration(readJson(CALIBRATION_FILE()), planName, sample));
          }
          // What this burn took from the week, for the next burn's pace.
          const first = s.plan && typeof s.plan.remainingAtFirstStart === 'number' ? s.plan.remainingAtFirstStart : null;
          const weekRolled = s.weekResetAt && now >= Date.parse(s.weekResetAt);
          const oldWeek = weekRolled || !!(s.target && s.target.stale); // `first` was read before the reset
          if (usage.ok && first !== null && !oldWeek && first - usage.weeklyRemaining > 0 && s.weekResetAt) {
            try {
              writeJsonAtomic(LEDGER_FILE(), ledgerAdd(readJson(LEDGER_FILE()), {
                weekResetAt: s.weekResetAt, spentPct: round1(first - usage.weeklyRemaining),
                fromPct: round1(first), toPct: round1(usage.weeklyRemaining), at: iso(now), slug: s.slug || null,
              }));
            } catch { /* the ledger only sharpens the next burn's keep */ }
          }
          s = finishState(s, opts.status, now);
          writeJsonAtomic(file, s);
          const ba = activity();
          const sid = sessionOf(opts) || s.sessionId;
          if (ba && sid) { try { ba.leave({ session: sid, now }); } catch { /* not registered */ } }
          print({ ok: true, op, result: s.result, calibration: sample, report: formatReport(buildReport(s, usage, now)), deleteCrons: 'BURN_', ...tally(s) });
          return 0;
        }
        default:
          throw new Error(`unknown state op: ${op}`);
      }
      writeJsonAtomic(file, s);
      print({ ok: true, op, id: id || null, status: s.status, burnActive: !!(s.burn && s.burn.active), profile: s.profile, lanes: s.lanes, ...tally(s) });
      return 0;
}


module.exports = {
  removeStaleLock, retarget, rederiveTarget, governorBusy,
  STATE_VERSION, RESERVE_PCT, LANE_CAP, SESSION_RESERVE_PCT, MIN_SPENDABLE_PCT, MIN_OFFER_PCT,
  UPLIFT_FLOOR, USAGE_FRESH_MIN, HOLD_LIMIT, SESSION_PER_WEEKLY_DEFAULT, BLIND_FRACTION, BLIND_SAFETY, PROFILES, PROFILE_ORDER, SIZE_WEIGHT, PLAN_CAPACITY,
  MACHINE_LANE_CAP, KEEP_PACE_FACTOR, WINDOW_TARGET_PCT, WINDOW_SMALL_PCT, WINDOW_STOP_PCT, WINDOW_LIMIT_PCT, toLimitOk, WEEK_FLOOR_PCT, MIN_KEEP_PCT, NIGHT_HOURS, HORIZON_MAX_MIN,
  AUTOSTART_MIN_SEC, DISCUSS_MIN, FOREIGN_WINDOW_CAP_PCT, FOREIGN_HOLD_MIN, REFILL_LADDER, REFILL_GENERATORS, REFILL_STALE_MIN, QA_EVERY, BENCH_MIN_TASKS, RESUME_RETRY_MIN,
  DEFAULTS_AT_MAX20, RESUME_BUFFER_MIN,
  normalizeUsage, calibrationFor, isFiller, taskProfile, taskCost, queueCost, laneHourly,
  inFlightCost, modelOverrides, taskHours, sessionRatePerLane, sortQueue, normalizeTask, offer, derivePlan,
  newState, claimTask, updateInFlight, landTask, requeueTask, failTask, pauseState, burnOff,
  finishState, setResumePolicy, enterDrain, gate, applyResume,
  deriveHorizon, deriveKeep, deriveTarget, laneTarget, foreignReserve, costSkew, weekRatePerLane,
  newRefill, enqueueTasks, recordQa, generatorOf, generatorStats, benchedGenerators, nextGenerator, isRefill, taskKey,
  buildReport, formatReport, parseChoice,
  calibrationSamples, recordCalibration,
  inspectInFlight, classifyInFlight, salvageWorktree, pruneCheck, SALVAGE_EXCLUDES, isSalvageSecret,
  protectedBranches, isProtectedBranch, sessionBranch, mayWrite, shortBranch, sameBranch,
  ledgerSpent, ledgerAdd, soloMode, targetFor, watchdogFor, startLine, buildBrief,
  parseResumeAuto, parseNumberOpt, withStateLock, writeJsonAtomic, GIT_TIMEOUT_MS, GIT_MAX_BUFFER,
  toCronExpression, cli, inThread,
};

if (require.main === module) {
  let code;
  try {
    code = cli(process.argv.slice(2));
  } catch (err) {
    print({ ok: false, error: String(err && err.message ? err.message : err) });
    code = 1;
  }
  process.exitCode = code;
}
