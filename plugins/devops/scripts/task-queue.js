#!/usr/bin/env node
'use strict';
/**
 * @script task-queue
 * @version 0.1.0
 * @plugin devops
 * @description A long run where no usage figures exist (claude.ai cloud): a fixed list of tasks
 *   with a fixed end, instead of a burn that steers by percent. In a Claude Project the list
 *   lies in the project's shared folder, so the next container goes on where this one stopped.
 *
 *     init --max <tasks> --hours <h> "<task>" …   a new list; both limits are required
 *     add "<task>" …                              never raises the limits
 *     next                                        the task to do now, or why the run ends
 *     done <id> --result "<text>" [--commit <sha>]
 *     fail <id> --result "<text>"                 twice failed is given up, not tried again
 *     status | end
 *
 *   The answer of `next` decides: `task` → do it, commit, push, `done`, `next` again;
 *   `stop` → write the report. Limits: at most 50 tasks and 24 hours.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { cloudRepo } = require('../hooks/lib/environment');
const { findRepoRoot } = require('../hooks/lib/project-root');

const SHARED = '/mnt/project-files';
const MAX_TASKS = 50;
const MAX_HOURS = 24;
const TRIES = 2;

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
  if (!q.tasks.some((t) => t.state === 'open' || t.state === 'running')) return 'every task is through';
  return null;
}

const isOpen = (q, now = Date.now()) => Boolean(q) && !stopReason(q, now);
const report = (q, now) => ({
  open: isOpen(q, now), stop: stopReason(q, now), done: q.tasks.filter((t) => t.state === 'done').length, of: q.tasks.length, max: q.max,
  until: new Date(q.deadline).toISOString(), tasks: q.tasks,
});

function run(argv, { file, now = Date.now() }) {
  const [cmd, ...rest] = argv;
  const o = { text: [] };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--(max|hours|result|commit)$/.exec(rest[i]);
    if (m) o[m[1]] = rest[++i]; else o.text.push(rest[i]);
  }
  const q = read(file);
  const task = (text, i) => ({ id: i + 1, text, state: 'open', tries: 0 });

  if (cmd === 'init') {
    if (isOpen(q, now)) return { ok: false, error: 'a list is still open: go on with `next`, or close it with `end`', ...report(q, now) };
    const max = Number(o.max);
    const hours = Number(o.hours);
    if (!(max >= 1 && max <= MAX_TASKS) || !(hours > 0 && hours <= MAX_HOURS)) return { ok: false, error: `--max 1-${MAX_TASKS} and --hours up to ${MAX_HOURS} are required: without an end there is no run` };
    if (!o.text.length) return { ok: false, error: 'no task given' };
    const fresh = { version: 1, started: now, deadline: now + hours * 3600000, max: Math.floor(max), tasks: o.text.map(task) };
    save(file, fresh);
    return { ok: true, file, ...report(fresh, now) };
  }
  if (!q) return { ok: false, error: 'no list here: start with `init`' };
  if (cmd === 'status') return { ok: true, file, ...report(q, now) };
  if (cmd === 'end') { q.ended = now; save(file, q); return { ok: true, ...report(q, now) }; }
  if (cmd === 'add') { for (const t of o.text) q.tasks.push(task(t, q.tasks.length)); save(file, q); return { ok: true, ...report(q, now) }; }
  if (cmd === 'next') {
    const stop = stopReason(q, now);
    if (stop) return { ok: true, stop, ...report(q, now) };
    // A running task belongs to a turn that died with its container: it comes first, its pushed commits are kept.
    const t = q.tasks.find((x) => x.state === 'running') || q.tasks.find((x) => x.state === 'open');
    const resumed = t.state === 'running';
    if (resumed && t.tries >= TRIES) { t.state = 'given-up'; t.result = t.result || 'broke off twice'; save(file, q); return run(['next'], { file, now }); }
    t.state = 'running'; t.tries += 1;
    save(file, q);
    return { ok: true, task: t, resumed, left: q.max - worked(q) };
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
  return { ok: false, error: 'usage: task-queue.js init --max <n> --hours <h> "<task>"… | add | next | done <id> --result <text> | fail <id> --result <text> | status | end' };
}

if (require.main === module) {
  const r = run(process.argv.slice(2), { file: fileFor(process.cwd()) });
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : 1;
}

module.exports = { run, fileFor, read, isOpen, stopReason };
