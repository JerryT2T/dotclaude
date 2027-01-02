#!/usr/bin/env node
'use strict';
/**
 * @script task-queue
 * @version 0.3.0
 * @plugin devops
 * @description A long run in a claude.ai cloud container: a list of tasks with a fixed end,
 *   where burn-plan.js has no PC, no lanes and no lasting cron to work with. In a Claude Project
 *   the list lies in the project's shared folder, so the next container goes on where this one stopped.
 *
 *     init --max <tasks> --hours <h> [--refill] [--until-week <percent|auto> [--hard]] "<task>" …
 *                                                 a new list; --max and --hours are required
 *     add "<task>" …                              never raises the limits; the answer to `refill`
 *     add --none                                  the source named by `refill` had nothing
 *     next [--again]                              the task to do now, `refill`, or why the run ends
 *     wake [--refused]                            the ONE wake-up to arm now, or that none is needed
 *     done <id> --result "<text>" [--commit <sha>]
 *     fail <id> --result "<text>"                 twice failed is given up, not tried again
 *     status
 *     end [--force]                               another thread's live run only with --force
 *   Every command takes `--session <id>`; default: see sessionId().
 *
 *   The answer of `next` decides: `task` → do it, commit, push, `done`, `next` again;
 *   `refill` → find the next round of tasks at the source it names, `add`, `next` again;
 *   `stop` → write the report. Limits: at most 50 tasks and 24 hours, also with refill.
 *   `wait` → what is left runs in another session: no report, no `end`, come back at the wake-up.
 *   `running` → the own task is not done yet: check the agent on it; `--again` restarts it.
 *
 *   Several sessions can share one list. A running task and an asked refill belong to their
 *   session until it has been silent for STALE_MIN; wake-ups are armed per session. Every
 *   read-modify-write holds `<list>.lock`.
 *
 *   In the cloud every answer carries `usage`, the account's week in percent now and at the start
 *   (scripts/cloud-usage.js, reused for 5 minutes). `--until-week` ends the filling up at that percent:
 *   no new round, no task of a round, the person's own tasks are still done. With `--hard` it is an
 *   upper limit: the run stops after the running task and `leftOver` names the rest (#1491). Both end
 *   at the weekly reset; `auto` leaves what the person needs until then, by the rule of a burn on
 *   the computer (burn-plan.js deriveKeep). An unknown reading never ends a run and never counts
 *   as 0 %: the number of tasks and the end time hold without it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { cloudRepo, isCloud } = require('../hooks/lib/environment');
const { findRepoRoot } = require('../hooks/lib/project-root');

const SHARED = process.env.DEVOPS_PROJECT_FILES || '/mnt/project-files';
const MAX_TASKS = 50;
const MAX_HOURS = 24;
const TRIES = 2;
/** Where the next round comes from, in this order: the generators of burn-refill.md. */
const SOURCES = ['intent', 'backlog', 'audit', 'harden', 'sessions', 'polish'];
/** Idle, a container is gone after 10 to 15 minutes; a working one is not disturbed more often than this. */
const WAKE_MIN = 30;
/** The closing figure is at most this old. */
const LAST_READING_MS = 60000;
/**
 * A session without any call for this long has lost its task. A live one calls at least at every
 * wake-up, so this is four missed ones: long enough for one big task without a wake-up, short
 * enough for a run of hours. A replaced container keeps its session and need not wait.
 */
const STALE_MIN = 4 * WAKE_MIN;
/**
 * An own running task counts as broken off only after this long without any call of its session.
 * An agent at work is met by a wake-up every WAKE_MIN, so this forgives one missed wake-up; it
 * stays below STALE_MIN, so the session notices before another one may take the task.
 */
const QUIET_MIN = 75;
/** The lock is held for milliseconds. Unchanged for `staleMs` of waiting → its holder is gone. */
const LOCK = { staleMs: 10000, waitMs: 30000 };

/** The platform's session outlives a replaced container; the hostname does not, so it comes last. */
const sessionId = (env = process.env) =>
  env.CLAUDE_CODE_REMOTE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CLAUDE_SESSION_ID || os.hostname();

function fileFor(cwd, { shared = SHARED, home = os.homedir() } = {}) {
  const root = cloudRepo({ cwd }).root || findRepoRoot(cwd) || cwd;
  const dir = fs.existsSync(shared) ? path.join(shared, 'devops', 'queue') : path.join(home, '.claude', 'devops-queue');
  return path.join(dir, `${path.basename(root)}.json`);
}

/** The list, or null: none there, or none that can be worked on (cut off, by hand). */
const read = (file) => {
  try {
    const q = JSON.parse(fs.readFileSync(file, 'utf8'));
    return q && Array.isArray(q.tasks) && q.tasks.every((t) => t && t.id !== undefined) ? q : null;
  } catch { return null; }
};
function save(file, q) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${os.hostname()}.${process.pid}.tmp`; // containers share the folder, pids repeat
  fs.writeFileSync(tmp, JSON.stringify(q, null, 2));
  fs.renameSync(tmp, file);
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const DELETE_PENDING = new Set(['EPERM', 'EBUSY', 'EACCES']);
const content = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

/**
 * `fn` while `<file>.lock` is ours (O_EXCL). Staleness is watched, not read from the mtime: the
 * clock of a network mount may differ. null: still taken after `waitMs`.
 */
function locked(file, fn, { staleMs, waitMs } = LOCK) {
  const lock = `${file}.lock`;
  const token = `${os.hostname()} ${process.pid} ${Date.now()} ${Math.random()}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const until = Date.now() + waitMs;
  let seen = null;
  let since = 0;
  for (;;) {
    try { fs.writeFileSync(lock, token, { flag: 'wx' }); break; } catch (e) {
      // Windows: a lock being deleted right now answers EPERM/EBUSY/EACCES, not EEXIST. Only one that stays is an error.
      if (e.code !== 'EEXIST' && (!DELETE_PENDING.has(e.code) || Date.now() >= until)) throw e;
    }
    if (Date.now() >= until) return null; // first: no failing takeover may loop past it
    const holder = content(lock);
    if (holder !== seen) { seen = holder; since = Date.now(); }
    if (holder !== null && Date.now() - since >= staleMs && content(lock) === holder) {
      // Renamed aside first: of two waiters only one gets the dead lock.
      try { fs.renameSync(lock, `${lock}.dead`); fs.unlinkSync(`${lock}.dead`); } catch { /* the other one did */ }
      continue;
    }
    sleep(5 + Math.random() * 20);
  }
  try { return fn(); } finally { if (content(lock) === token) try { fs.unlinkSync(lock); } catch { /* gone */ } }
}

const worked = (q) => q.tasks.filter((t) => t.state === 'done' || t.state === 'given-up').length;
/** Is the week at the run's percent? A reading that is missing never says so. */
const atTarget = (q) => typeof q.untilWeek === 'number' && Boolean(q.usage) && q.usage.weekPct >= q.untilWeek;
/** What may still start: at a soft target only what the person asked for, never a task of a round. */
const startable = (q) => (t) => t.state === 'open' && !(t.refill && atTarget(q));

/** Why the run is over, or null. */
function stopReason(q, now) {
  if (q.ended) return 'ended';
  if (now >= q.deadline) return 'time is up';
  if (worked(q) >= q.max) return `the limit of ${q.max} task(s) is reached`;
  if (typeof q.untilWeek === 'number') {
    const reset = q.usage && Date.parse(q.usage.weekResetAt || '');
    if (reset && now >= reset) return 'the week has reset: the target was for the week before';
    if (atTarget(q) && (q.hard || !q.tasks.some((t) => t.state === 'running' || startable(q)(t)))) return `the week is at ${q.usage.weekPct}%, the ${q.hard ? 'limit' : 'target'} was ${q.untilWeek}%`;
  }
  if (!hasOpen(q)) return !q.refill ? 'every task is through' : q.refill.over ? 'nothing left worth doing: every source came back empty' : null;
  return null;
}
/** Has `id` given a sign of life, or started at `since`, within STALE_MIN? */
const live = (q, id, since, now) => Boolean(id) && now - Math.max((q.seen || {})[id] || 0, since || 0) < STALE_MIN * 60000;
/** A running task of another session that is still at work. */
const foreign = (q, t, me, now) => t.state === 'running' && t.session !== me && live(q, t.session, t.started, now);
/** Who else is at work on this list: its starter, the holders of running tasks, an asked refill. */
function others(q, me, now) {
  const asked = q.refill && q.refill.asked;
  const all = [[q.owner, q.started], ...q.tasks.filter((t) => t.state === 'running').map((t) => [t.session, t.started]), ...(asked ? [[asked.session, asked.at]] : [])];
  return [...new Set(all.filter(([id, since]) => id !== me && live(q, id, since, now)).map(([id]) => id))];
}
// Lists written before breaks and fails were counted apart: `tries` held both.
const breaks = (t) => t.breaks ?? (t.state === 'running' ? Math.max(t.tries - 1, 0) : 0);
const fails = (t) => t.fails ?? (t.state === 'open' ? t.tries : 0);

const hasOpen = (q) => q.tasks.some((t) => t.state === 'open' || t.state === 'running');

/** The source of the next round. All empty → `intent` once more, wider; empty again → the end (`over`). */
function refillOf(q) {
  const source = SOURCES.find((s) => !q.refill.empty.includes(s));
  return source ? { source, lastCall: false } : { source: 'intent', lastCall: true };
}

/** What `auto` means at this reading: the percent at which only the person's own need for the week is left. */
function autoTarget(data, deadline, now) {
  const B = require('./burn-plan');
  const usage = B.normalizeUsage(data, now, 60);
  if (!usage.ok) return null;
  return Math.floor(100 - B.deriveKeep({ usage, nowMs: now, horizonAt: new Date(deadline).toISOString() }).keepPct);
}

/**
 * Take a reading into the list. The last known percent stays when a reading fails, but as an old one
 * (`reason` says why). The first one is the start; `auto` becomes a number at the first reading. A
 * week already past that number: the given tasks are done, nothing is added for the budget's sake.
 */
function takeUsage(q, usage, now, maxAgeMs) {
  if (!usage) return;
  const r = usage(maxAgeMs);
  const s = r.summary;
  if (s.weekPct == null) { q.usage = { ...q.usage, reason: s.reason }; return; }
  q.usage = { ...s, startPct: q.usage && q.usage.startPct != null ? q.usage.startPct : s.weekPct,
    weekResetAt: (q.usage && q.usage.weekResetAt) || s.weekResetAt }; // the week the run began in
  if (q.untilWeek !== 'auto') return;
  const target = autoTarget(r.data, q.deadline, now);
  if (target === null) return;
  if (s.weekPct >= target) { q.untilWeek = null; q.refill = null; q.note = `the week is at ${s.weekPct}%, and from ${target}% on it belongs to the person: only the given tasks, no refill`; } else q.untilWeek = target;
}

/** One line for the start, a wave and the report; the figures cover the whole account. */
function usageLine(q) {
  const u = q.usage;
  if (!u) return 'usage not measured';
  if (u.weekPct == null) return `week unknown (${u.reason})`;
  const moved = Math.round((u.weekPct - u.startPct) * 10) / 10;
  return `week ${u.weekPct}% (start ${u.startPct}%, ${moved >= 0 ? '+' : ''}${moved} points, all sessions of the account)`
    + (typeof q.untilWeek !== 'number' ? '' : q.hard ? `, upper limit ${q.untilWeek}%: stops there after the running task, own tasks included` : `, target ${q.untilWeek}%: nothing is added from there on, the own tasks are still finished`) + (u.reason ? `, last reading from ${u.at}: ${u.reason}` : '');
}

const isOpen = (q, now = Date.now()) => Boolean(q) && !stopReason(q, now);
const report = (q, now, me) => ({
  open: isOpen(q, now), stop: stopReason(q, now), ...(stopReason(q, now) && hasOpen(q) ? { leftOver: q.tasks.filter((t) => t.state === 'open' || t.state === 'running').map((t) => t.text) } : {}), done: q.tasks.filter((t) => t.state === 'done').length, of: q.tasks.length, max: q.max,
  until: new Date(q.deadline).toISOString(), refills: Boolean(q.refill), usage: usageLine(q), wake: wakeLine(q, me, now), ...(q.note ? { note: q.note } : {}), tasks: q.tasks,
});

// A wake-up reaches only the session that armed it. `q.wake` / `q.wakeRefused`: older lists.
const wakeOf = (q, me) => (q.wakes ? q.wakes[me] : q.wakeRefused ? { refused: true } : q.wake) || null;
function setWake(q, me, wake) { q.wakes = { ...q.wakes, [me]: wake }; delete q.wake; delete q.wakeRefused; }
const wakeArmed = (w, now) => Boolean(w) && now < w.due;
function wakeLine(q, me, now) {
  const w = wakeOf(q, me);
  if (w && w.refused) return 'none: a replaced container (after 10 to 15 idle minutes) stops the run until the person writes';
  return wakeArmed(w, now) ? `armed for ${new Date(w.due).toISOString()}` : 'not armed: `wake`';
}

/**
 * @param {{ file: string, now?: number, usage?: (maxAgeMs?: number) => { summary: object, data: object }, refused?: boolean, session?: string, lock?: { staleMs: number, waitMs: number } }} o
 *   `usage`: the reader (cloud only, none → not measured); `refused`: send_later was refused in this session
 */
function run(argv, { file, now = Date.now(), usage = null, refused = false, session = sessionId(), lock = LOCK }) {
  const [cmd, ...rest] = argv;
  const o = { text: [] };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--(max|hours|result|commit|until-week|session)$/.exec(rest[i]);
    const flag = /^--(refill|none|refused|force|again|hard)$/.exec(rest[i]);
    if (flag) o[flag[1]] = true; else if (m) o[m[1]] = rest[++i]; else o.text.push(rest[i]);
  }
  const me = o.session || session;
  // A reading can take seconds: taken before the lock, never while holding it.
  const reading = (maxAgeMs) => {
    if (!usage || !['init', 'status', 'end', 'next'].includes(cmd)) return null;
    const got = usage(maxAgeMs);
    return () => got;
  };
  const step = (got) => locked(file, () => apply(cmd, o, { file, now, usage: got, refused, me }), lock)
    || { ok: false, error: 'the list is busy (another session is writing): call again' };
  const r = step(reading(cmd === 'end' ? LAST_READING_MS : undefined));
  // The report states the end, not the last wave.
  return cmd === 'next' && r.stop && usage ? step(reading(LAST_READING_MS)) : r;
}

/** One command on the list, under its lock. */
function apply(cmd, o, { file, now, usage, refused, me }) {
  // Locked, or the shared mount hiccups: `init` would replace the list others work on.
  try { fs.readFileSync(file); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, error: `the list ${file} cannot be read right now (${e.code}): call again` }; }
  const q = read(file);
  const task = (text, id) => ({ id, text, state: 'open', tries: 0 });
  const topId = q ? Math.max(0, ...q.tasks.map((t) => t.id)) : 0;
  if (q) {
    // Noted before this call counts: the wake-up runs `status` first, which would hide the silence.
    for (const t of q.tasks) {
      if (t.state === 'running' && t.session === me && now - Math.max((q.seen || {})[me] || 0, t.started || 0) >= QUIET_MIN * 60000) t.lost = true;
    }
    q.seen = { ...q.seen, [me]: now };
  }

  if (cmd === 'init') {
    if (isOpen(q, now)) return { ok: false, error: others(q, me, now).length ? 'a list of another session is open: join it with `next` only when the person asks; `end --force` stops its run' : 'a list is still open: go on with `next`, or close it with `end`', ...report(q, now, me) };
    const max = Number(o.max);
    const hours = Number(o.hours);
    if (!(max >= 1 && max <= MAX_TASKS) || !(hours > 0 && hours <= MAX_HOURS)) return { ok: false, error: `--max 1-${MAX_TASKS} and --hours up to ${MAX_HOURS} are required: without an end there is no run` };
    if (!o.text.length && !o.refill) return { ok: false, error: 'no task given' };
    const week = o['until-week'];
    // A task of the old list may still be at work: its ids stay taken, a late `done` hits nothing.
    const base = q && q.tasks.some((t) => t.state === 'running') ? topId : 0;
    if (week !== undefined && week !== 'auto' && !(Number(week) >= 1 && Number(week) <= 100)) return { ok: false, error: '--until-week: a percent from 1 to 100, or `auto`' };
    if (o.hard && week === undefined) return { ok: false, error: '--hard belongs to --until-week' };
    const fresh = {
      version: 1, started: now, deadline: now + hours * 3600000, max: Math.floor(max), tasks: o.text.map((t, i) => task(t, base + i + 1)),
      base, owner: me, seen: { [me]: now },
      ...(o.refill ? { refill: { round: 0, empty: [] } } : {}),
      ...(week === undefined ? {} : { untilWeek: week === 'auto' ? 'auto' : Number(week), ...(o.hard ? { hard: true } : {}) }),
      wakes: refused ? { [me]: { refused: true } } : {},
    };
    takeUsage(fresh, usage, now);
    save(file, fresh);
    return { ok: true, file, ...report(fresh, now, me) };
  }
  if (!q) return { ok: false, error: 'no list here: start with `init`' };
  if (cmd === 'status') { takeUsage(q, usage, now); save(file, q); return { ok: true, file, ...report(q, now, me) }; }
  if (cmd === 'end') {
    if (!o.force && q.owner !== me && !stopReason(q, now) && others(q, me, now).length) {
      return { ok: false, error: 'this run belongs to another session that is at work: `end --force` only when the person asks to stop it' };
    }
    takeUsage(q, usage, now); q.ended = now; save(file, q); return { ok: true, ...report(q, now, me) };
  }
  if (cmd === 'add') {
    if (!o.text.length && !o.none) return { ok: false, error: 'no task given; a source that had nothing: `add --none`' };
    const next = Math.max(q.base || 0, topId) + 1;
    const asked = q.refill && q.refill.asked;
    // Answer to a round: found by the run. Anything else is the person's own task.
    const found = Boolean(asked) && (!asked.session || asked.session === me);
    o.text.forEach((t, i) => q.tasks.push({ ...task(t, next + i), ...(found ? { refill: true } : {}) }));
    if (q.refill && o.text.length) q.refill.empty = []; // something new opens every source again
    if (found) { // only who was asked answers
      if (!o.text.length && asked.lastCall) q.refill.over = true;
      else if (!o.text.length) q.refill.empty.push(asked.source);
      q.refill.asked = null;
    }
    save(file, q);
    return { ok: true, ...report(q, now, me) };
  }
  if (cmd === 'wake') {
    if (o.refused || refused) { setWake(q, me, { refused: true }); save(file, q); return { ok: true, arm: false, why: wakeLine(q, me, now) }; }
    const stop = stopReason(q, now);
    const armed = wakeOf(q, me);
    if (stop || (armed && armed.refused) || wakeArmed(armed, now)) {
      save(file, q); // the call is a sign of life
      return { ok: true, arm: false, why: stop ? `the run is over: ${stop}` : wakeLine(q, me, now) };
    }
    const due = Math.min(now + WAKE_MIN * 60000, Math.max(q.deadline, now + 60000)); // one after the end writes the report
    const id = require('../hooks/lib/cloud-wake').newWakeId();
    setWake(q, me, { id, due });
    save(file, q);
    return {
      ok: true, arm: true, tool: 'mcp__claude-code-remote__send_later', at: new Date(due).toISOString(), inMinutes: Math.round((due - now) / 60000),
      prompt: `QUEUE_RESUME: The task list of this run goes on, by modes/burn.md § Cloud of devops:do-run: task-queue.js \`status\`, \`wake\` for the next wake-up, then \`next\`. It answers \`running\` while your task is open: check the agent on it, \`next --again\` only when it is gone. A turn that is working on the list already runs \`status\` and goes on. wakeId=${id}`,
      refused: 'run `wake --refused` and say its `why` in the start line',
    };
  }
  if (cmd === 'next') {
    takeUsage(q, usage, now);
    const stop = stopReason(q, now);
    if (stop) { save(file, q); return { ok: true, stop, ...report(q, now, me) }; }
    const rest = () => ({ left: q.max - worked(q), usage: usageLine(q), wake: wakeLine(q, me, now) });
    const wait = (why) => {
      save(file, q);
      return { ok: true, wait: `${why}: nothing for this thread now, the run is not over`, until: new Date(q.deadline).toISOString(), ...rest() };
    };
    const own = q.tasks.find((x) => x.state === 'running' && x.session === me);
    if (own && !own.lost && !o.again) { // most likely its background agent is still at work
      save(file, q);
      return { ok: true, running: `task ${own.id} still running since ${new Date(own.started).toISOString()}: check your agent; \`done ${own.id}\` or \`fail ${own.id}\` it, or \`next --again\` to restart it`, task: own, ...rest() };
    }
    // A running task whose turn died comes first, its pushed commits are kept: the own one, then one of a silent session.
    let t;
    for (;;) {
      const running = q.tasks.filter((x) => x.state === 'running' && !foreign(q, x, me, now));
      t = running.find((x) => x.session === me) || running[0];
      if (!t || breaks(t) < TRIES - 1) break;
      t.state = 'given-up'; t.result = t.result || 'broke off twice';
    }
    const resumed = Boolean(t);
    if (!t) {
      const busy = q.tasks.filter((x) => x.state === 'running').length; // all foreign here
      const after = stopReason(q, now);
      if (after) { save(file, q); return { ok: true, stop: after, ...report(q, now, me) }; }
      if (worked(q) + busy >= q.max) return wait(`the last ${busy} task(s) of the limit run in another session`);
      t = q.tasks.find(startable(q));
      if (!t && (!q.refill || atTarget(q))) return wait(`${busy} task(s) still run in another session`);
    }
    if (!t) {
      const asked = q.refill.asked;
      if (asked && asked.session !== me && live(q, asked.session, asked.at, now)) return wait('another session is looking for the next round');
      if (!asked) q.refill.round += 1;
      const { source, lastCall } = asked || refillOf(q);
      q.refill.asked = { source, lastCall, session: me, at: now };
      save(file, q);
      return { ok: true, refill: { round: q.refill.round, source, lastCall }, until: new Date(q.deadline).toISOString(), ...rest() };
    }
    Object.assign(t, { breaks: breaks(t) + (resumed ? 1 : 0), fails: fails(t), state: 'running', tries: t.tries + 1, session: me, started: now, lost: false });
    save(file, q);
    return { ok: true, task: t, resumed, ...rest() };
  }
  if (cmd === 'done' || cmd === 'fail') {
    const t = q.tasks.find((x) => String(x.id) === o.text[0]);
    if (!t) return { ok: false, error: `no task ${o.text[0]}` };
    if (!o.result) return { ok: false, error: '--result: one line on how it ended' };
    if (cmd === 'fail' && t.state === 'done') return { ok: false, error: `task ${t.id} is done already` };
    if (cmd === 'fail' && foreign(q, t, me, now)) return { ok: false, error: `task ${t.id} is being worked on by another session` };
    t.result = o.result;
    if (o.commit) t.commit = o.commit;
    if (cmd === 'fail') t.fails = fails(t) + 1;
    t.state = cmd === 'done' ? 'done' : t.fails >= TRIES ? 'given-up' : 'open';
    save(file, q);
    return { ok: true, task: t, ...report(q, now, me) };
  }
  return { ok: false, error: 'usage: task-queue.js init --max <n> --hours <h> [--refill] [--until-week <percent|auto> [--hard]] "<task>"… | add "<task>"… | add --none | next [--again] | wake [--refused] | done <id> --result <text> | fail <id> --result <text> | status | end [--force]' };
}

if (require.main === module) {
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  let usage = null;
  if (isCloud()) {
    const U = require('./cloud-usage');
    usage = (maxAgeMs) => { const got = U.refresh({ ...(maxAgeMs === undefined ? {} : { maxAgeMs }) }); return { summary: U.summary(got), data: got.data }; };
  }
  const refused = isCloud() && Boolean(session) && require('../hooks/lib/cloud-wake').sendLaterRefused(session);
  const r = run(process.argv.slice(2), { file: fileFor(process.cwd()), usage, refused });
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 1;
}

module.exports = { run, fileFor, read, isOpen, stopReason, sessionId, SOURCES };
