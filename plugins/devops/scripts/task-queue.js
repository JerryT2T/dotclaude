#!/usr/bin/env node
'use strict';
/**
 * @script task-queue
 * @version 0.2.0
 * @plugin devops
 * @description A long run in a claude.ai cloud container: a list of tasks with a fixed end,
 *   where burn-plan.js has no PC, no lanes and no lasting cron to work with. In a Claude Project
 *   the list lies in the project's shared folder, so the next container goes on where this one stopped.
 *
 *     init --max <tasks> --hours <h> [--refill] [--until-week <percent|auto>] "<task>" …
 *                                                 a new list; --max and --hours are required
 *     add "<task>" …                              never raises the limits; the answer to `refill`
 *     add --none                                  the source named by `refill` had nothing
 *     next                                        the task to do now, `refill`, or why the run ends
 *     wake [--refused]                            the ONE wake-up to arm now, or that none is needed
 *     done <id> --result "<text>" [--commit <sha>]
 *     fail <id> --result "<text>"                 twice failed is given up, not tried again
 *     status | end
 *
 *   The answer of `next` decides: `task` → do it, commit, push, `done`, `next` again;
 *   `refill` → find the next round of tasks at the source it names, `add`, `next` again;
 *   `stop` → write the report. Limits: at most 50 tasks and 24 hours, also with refill.
 *
 *   In the cloud every answer carries `usage`, the account's week in percent now and at the start
 *   (scripts/cloud-usage.js, reused for 5 minutes). `--until-week` ends the run at that percent, and
 *   at the weekly reset; `auto` leaves what the person needs until then, by the rule of a burn on
 *   the computer (burn-plan.js deriveKeep). An unknown reading never ends a run and never counts
 *   as 0 %: the number of tasks and the end time hold without it.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { cloudRepo, isCloud } = require('../hooks/lib/environment');
const { findRepoRoot } = require('../hooks/lib/project-root');

const SHARED = '/mnt/project-files';
const MAX_TASKS = 50;
const MAX_HOURS = 24;
const TRIES = 2;
/** Where the next round comes from, in this order: the generators of burn-refill.md. */
const SOURCES = ['intent', 'backlog', 'audit', 'harden', 'sessions', 'polish'];
/** Idle, a container is gone after 10 to 15 minutes; a working one is not disturbed more often than this. */
const WAKE_MIN = 30;
/** The closing figure is at most this old. */
const LAST_READING_MS = 60000;

function fileFor(cwd, { shared = SHARED, home = os.homedir() } = {}) {
  const root = cloudRepo({ cwd }).root || findRepoRoot(cwd) || cwd;
  const dir = fs.existsSync(shared) ? path.join(shared, 'devops', 'queue') : path.join(home, '.claude', 'devops-queue');
  return path.join(dir, `${path.basename(root)}.json`);
}

const read = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function save(file, q) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(q, null, 2));
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
}

const worked = (q) => q.tasks.filter((t) => t.state === 'done' || t.state === 'given-up').length;
/** Why the run is over, or null. */
function stopReason(q, now) {
  if (q.ended) return 'ended';
  if (now >= q.deadline) return 'time is up';
  if (worked(q) >= q.max) return `the limit of ${q.max} task(s) is reached`;
  if (typeof q.untilWeek === 'number') {
    const reset = q.usage && Date.parse(q.usage.weekResetAt || '');
    if (reset && now >= reset) return 'the week has reset: the target was for the week before';
    if (q.usage && q.usage.weekPct >= q.untilWeek) return `the week is at ${q.usage.weekPct}%, the target was ${q.untilWeek}%`;
  }
  if (!hasOpen(q)) return !q.refill ? 'every task is through' : q.refill.over ? 'nothing left worth doing: every source came back empty' : null;
  return null;
}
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
    + (typeof q.untilWeek === 'number' ? `, stops at ${q.untilWeek}%` : '') + (u.reason ? `, last reading from ${u.at}: ${u.reason}` : '');
}

const isOpen = (q, now = Date.now()) => Boolean(q) && !stopReason(q, now);
const report = (q, now) => ({
  open: isOpen(q, now), stop: stopReason(q, now), done: q.tasks.filter((t) => t.state === 'done').length, of: q.tasks.length, max: q.max,
  until: new Date(q.deadline).toISOString(), refills: Boolean(q.refill), usage: usageLine(q), wake: wakeLine(q, now), ...(q.note ? { note: q.note } : {}), tasks: q.tasks,
});

const wakeArmed = (q, now) => Boolean(q.wake) && now < q.wake.due;
function wakeLine(q, now) {
  if (q.wakeRefused) return 'none: a replaced container (after 10 to 15 idle minutes) stops the run until the person writes';
  return wakeArmed(q, now) ? `armed for ${new Date(q.wake.due).toISOString()}` : 'not armed: `wake`';
}

/**
 * @param {{ file: string, now?: number, usage?: (maxAgeMs?: number) => { summary: object, data: object }, refused?: boolean }} o
 *   `usage`: the reader (cloud only, none → not measured); `refused`: send_later was refused in this session
 */
function run(argv, { file, now = Date.now(), usage = null, refused = false }) {
  const [cmd, ...rest] = argv;
  const o = { text: [] };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--(max|hours|result|commit|until-week)$/.exec(rest[i]);
    const flag = /^--(refill|none|refused)$/.exec(rest[i]);
    if (flag) o[flag[1]] = true; else if (m) o[m[1]] = rest[++i]; else o.text.push(rest[i]);
  }
  const q = read(file);
  const task = (text, i) => ({ id: i + 1, text, state: 'open', tries: 0 });

  if (cmd === 'init') {
    if (isOpen(q, now)) return { ok: false, error: 'a list is still open: go on with `next`, or close it with `end`', ...report(q, now) };
    const max = Number(o.max);
    const hours = Number(o.hours);
    if (!(max >= 1 && max <= MAX_TASKS) || !(hours > 0 && hours <= MAX_HOURS)) return { ok: false, error: `--max 1-${MAX_TASKS} and --hours up to ${MAX_HOURS} are required: without an end there is no run` };
    if (!o.text.length && !o.refill) return { ok: false, error: 'no task given' };
    const week = o['until-week'];
    if (week !== undefined && week !== 'auto' && !(Number(week) >= 1 && Number(week) <= 100)) return { ok: false, error: '--until-week: a percent from 1 to 100, or `auto`' };
    const fresh = {
      version: 1, started: now, deadline: now + hours * 3600000, max: Math.floor(max), tasks: o.text.map(task),
      ...(o.refill ? { refill: { round: 0, empty: [] } } : {}),
      ...(week === undefined ? {} : { untilWeek: week === 'auto' ? 'auto' : Number(week) }),
      ...(refused ? { wakeRefused: true } : {}),
    };
    takeUsage(fresh, usage, now);
    save(file, fresh);
    return { ok: true, file, ...report(fresh, now) };
  }
  if (!q) return { ok: false, error: 'no list here: start with `init`' };
  if (cmd === 'status') { takeUsage(q, usage, now); save(file, q); return { ok: true, file, ...report(q, now) }; }
  if (cmd === 'end') { takeUsage(q, usage, now, LAST_READING_MS); q.ended = now; save(file, q); return { ok: true, ...report(q, now) }; }
  if (cmd === 'add') {
    if (!o.text.length && !o.none) return { ok: false, error: 'no task given; a source that had nothing: `add --none`' };
    for (const t of o.text) q.tasks.push(task(t, q.tasks.length));
    if (q.refill && q.refill.asked) {
      const { source, lastCall } = q.refill.asked;
      if (o.text.length) q.refill.empty = []; // something new opens every source again
      else if (lastCall) q.refill.over = true;
      else q.refill.empty.push(source);
      q.refill.asked = null;
    }
    save(file, q);
    return { ok: true, ...report(q, now) };
  }
  if (cmd === 'wake') {
    if (o.refused || refused) { q.wakeRefused = true; q.wake = null; save(file, q); return { ok: true, arm: false, why: wakeLine(q, now) }; }
    const stop = stopReason(q, now);
    if (stop) return { ok: true, arm: false, why: `the run is over: ${stop}` };
    if (q.wakeRefused || wakeArmed(q, now)) return { ok: true, arm: false, why: wakeLine(q, now) };
    const due = Math.min(now + WAKE_MIN * 60000, Math.max(q.deadline, now + 60000)); // one after the end writes the report
    const id = require('../hooks/lib/cloud-wake').newWakeId();
    q.wake = { id, due };
    save(file, q);
    return {
      ok: true, arm: true, tool: 'mcp__claude-code-remote__send_later', at: new Date(due).toISOString(), inMinutes: Math.round((due - now) / 60000),
      prompt: `QUEUE_RESUME: The task list of this run goes on, by modes/burn.md § Cloud of devops:do-run: task-queue.js \`status\`, \`wake\` for the next wake-up, then \`next\`. A turn that is working on the list already just goes on. wakeId=${id}`,
      refused: 'run `wake --refused` and say its `why` in the start line',
    };
  }
  if (cmd === 'next') {
    takeUsage(q, usage, now);
    if (stopReason(q, now)) takeUsage(q, usage, now, LAST_READING_MS); // the report states the end, not the last wave
    save(file, q);
    const stop = stopReason(q, now);
    if (stop) return { ok: true, stop, ...report(q, now) };
    // A running task belongs to a turn that died with its container: it comes first, its pushed commits are kept.
    const t = q.tasks.find((x) => x.state === 'running') || q.tasks.find((x) => x.state === 'open');
    if (!t) {
      if (!q.refill.asked) { q.refill.asked = refillOf(q); q.refill.round += 1; save(file, q); }
      return { ok: true, refill: { round: q.refill.round, ...q.refill.asked }, left: q.max - worked(q), until: new Date(q.deadline).toISOString(), usage: usageLine(q), wake: wakeLine(q, now) };
    }
    const resumed = t.state === 'running';
    if (resumed && t.tries >= TRIES) { t.state = 'given-up'; t.result = t.result || 'broke off twice'; save(file, q); return run(['next'], { file, now, usage, refused }); }
    t.state = 'running'; t.tries += 1;
    save(file, q);
    return { ok: true, task: t, resumed, left: q.max - worked(q), usage: usageLine(q), wake: wakeLine(q, now) };
  }
  if (cmd === 'done' || cmd === 'fail') {
    const t = q.tasks.find((x) => String(x.id) === o.text[0]);
    if (!t) return { ok: false, error: `no task ${o.text[0]}` };
    if (!o.result) return { ok: false, error: '--result: one line on how it ended' };
    t.result = o.result;
    if (o.commit) t.commit = o.commit;
    t.state = cmd === 'done' ? 'done' : t.tries >= TRIES ? 'given-up' : 'open';
    save(file, q);
    return { ok: true, task: t, ...report(q, now) };
  }
  return { ok: false, error: 'usage: task-queue.js init --max <n> --hours <h> [--refill] [--until-week <percent|auto>] "<task>"… | add "<task>"… | add --none | next | wake [--refused] | done <id> --result <text> | fail <id> --result <text> | status | end' };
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

module.exports = { run, fileFor, read, isOpen, stopReason, SOURCES };
