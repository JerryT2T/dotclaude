#!/usr/bin/env node
'use strict';
/**
 * @script routine-check
 * @version 0.1.0
 * @plugin devops
 * @description Finds scheduled work that silently stopped (#1445): routines of
 *   the desktop app, the plugin's own OS jobs, scheduled GitHub workflows of
 *   one repo. Pure node, no model tokens. Started detached by the SessionStart
 *   hook ss.routines.check at most once a day; the hook shows the cached result.
 *
 *   A routine counts as run only by a session it started: the app moves
 *   `lastRunAt` forward on a skipped start too. A missed run counts only when
 *   the computer was in use on two days since, so a holiday reports nothing.
 *   A source that cannot be read is `unchecked`, never healthy.
 *
 *   Runbook: deep-knowledge/routine-check.md.
 *
 * Usage: routine-check.js [--machine] [--repo <root>]   writes ~/.claude/devops-routine-check/<key>.json
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DAY = 86_400_000;
/** A run may still be on its way this long after it was due. */
const GRACE_MS = 2 * 3_600_000;
const USED_DAYS = 2;
/** Task Scheduler results that are no error: ready, running, disabled, has not run yet. */
const BENIGN_RESULTS = new Set([0, 267008, 267009, 267010, 267011]);
const RED = new Set(['failure', 'timed_out', 'startup_failure']);
const SCRATCH = /[\\/](?:scratch-workspaces|local-agent-mode-sessions)[\\/]/i;

/* ------------------------------------------------------------------- cache */

const cacheDir = (home) => path.join(home, '.claude', 'devops-routine-check');
const cacheFile = (home, key) => path.join(cacheDir(home), `${key}.json`);

/** One key per repo: a linked worktree belongs to its main checkout. */
function repoKey(root) {
  let main = path.resolve(root);
  try {
    const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/]/m.exec(fs.readFileSync(path.join(main, '.git'), 'utf8'));
    if (m) main = path.resolve(main, m[1]);
  } catch { /* a main checkout: .git is a folder */ }
  return `repo-${crypto.createHash('sha256').update(main.replace(/\\/g, '/').toLowerCase()).digest('hex').slice(0, 12)}`;
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/* -------------------------------------------------------------------- cron */

function cronField(field, min, max) {
  const out = new Set();
  for (const part of field.split(',')) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const from = m[1] === '*' ? min : Number(m[1]);
    const to = m[2] ? Number(m[2]) : m[1] === '*' || m[3] ? max : from;
    const step = Number(m[3] || 1);
    if (!step || from < min || to > max) return null;
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return out;
}

/**
 * The last `count` days on which the expression was due before `now`, newest
 * first, each as the first due time of that day (local). null = not readable.
 */
function dueDays(expression, now, count = 2) {
  const f = String(expression || '').trim().split(/\s+/);
  if (f.length !== 5) return null;
  const [minute, hour, dom, month, dow] = [[f[0], 0, 59], [f[1], 0, 23], [f[2], 1, 31], [f[3], 1, 12], [f[4], 0, 7]].map((a) => cronField(...a));
  if (!minute || !hour || !dom || !month || !dow) return null;
  if (dow.has(7)) dow.add(0);
  const days = [];
  const d = new Date(now);
  for (let i = 0; i < 1100 && days.length < count; i++) {
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate() - i, Math.min(...hour), Math.min(...minute));
    const inDom = dom.has(at.getDate());
    const inDow = dow.has(at.getDay());
    // cron: with both fields restricted, one of them is enough
    const dayOk = f[2] !== '*' && f[4] !== '*' ? inDom || inDow : inDom && inDow;
    if (dayOk && month.has(at.getMonth() + 1) && at.getTime() <= now) days.push(at.getTime());
  }
  return days;
}

/** Was the computer in use on two different days since `since`? Unknown use counts as yes. */
function usedSince(sessions, since) {
  if (!sessions) return true;
  return new Set(sessions.filter((s) => s.at >= since).map((s) => new Date(s.at).toDateString())).size >= USED_DAYS;
}

/* --------------------------------------------------------- desktop routines */

const time = (v) => {
  const t = typeof v === 'number' ? v : Date.parse(v || '');
  return Number.isFinite(t) ? t : 0;
};

/**
 * @param {{ tasks: object[], sessions: {task?:string, at:number}[]|null, now: number, exists?: Function }} o
 *   sessions null: they could not be read, so nothing is said about missed runs
 */
function desktopFindings({ tasks, sessions, now, exists = fs.existsSync }) {
  const out = [];
  for (const t of tasks) {
    const recurring = Boolean(t.cronExpression);
    if (!t.enabled || (!recurring && !(time(t.fireAt) > now))) continue;
    const name = t.displayName || t.id;
    if (t.cwd && !exists(t.cwd)) { out.push({ kind: 'folder', name, path: t.cwd }); continue; }
    const due = recurring ? dueDays(t.cronExpression, now) : [];
    if (sessions && due && due.length === 2 && now - due[0] > GRACE_MS) {
      const ran = Math.max(0, ...sessions.filter((s) => s.task === t.id).map((s) => s.at));
      const since = Math.max(ran, time(t.createdAt));
      if (since < due[1] && usedSince(sessions, due[1])) { out.push({ kind: 'stale', name, last: ran || null }); continue; }
    }
    if (t.cwd && SCRATCH.test(`${t.cwd}/`)) out.push({ kind: 'scratch', name });
  }
  return out;
}

/** The app's folder for this account, or null when there is no desktop app here. */
function desktopDir(env) {
  const { CLAUDE_CODE_ACCOUNT_UUID: account, CLAUDE_CODE_ORGANIZATION_UUID: org } = env;
  if (![account, org].every((v) => /^[0-9a-f-]{36}$/.test(v || ''))) return null;
  return require('./web-guide').appDataRoots(env).map((r) => path.join(r, 'claude-code-sessions', account, org)).find((d) => fs.existsSync(d)) || null;
}

/** Sessions created since `since`; a file last written before that cannot be one. */
function readSessions(dir, since) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    if (!/^local_.*\.json$/.test(f)) continue;
    const file = path.join(dir, f);
    try {
      if (fs.statSync(file).mtimeMs < since) continue;
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const at = time(s.createdAt);
      if (at) out.push({ at, ...(s.scheduledTaskId ? { task: s.scheduledTaskId } : {}) });
    } catch { /* being written, or gone */ }
  }
  return out;
}

function checkDesktop({ env, now }) {
  const res = { findings: [], unchecked: [], sessions: null };
  const dir = desktopDir(env);
  if (!dir) return res;
  let tasks = [];
  try {
    const file = path.join(dir, 'scheduled-tasks.json');
    if (fs.existsSync(file)) tasks = JSON.parse(fs.readFileSync(file, 'utf8')).scheduledTasks;
    if (!Array.isArray(tasks)) throw new Error('no task list');
  } catch { res.unchecked.push('desktop'); tasks = []; }
  // As far back as the second to last due day of any task, and two weeks for the OS jobs.
  const since = Math.min(now - 3 * 7 * DAY, ...tasks.filter((t) => t.enabled && t.cronExpression).map((t) => (dueDays(t.cronExpression, now) || [])[1] || now));
  try { res.sessions = readSessions(dir, since); } catch { if (tasks.length && !res.unchecked.length) res.unchecked.push('desktop'); }
  if (tasks.some((t) => t.enabled && t.cronExpression && !dueDays(t.cronExpression, now))) res.unchecked.push('desktop');
  res.findings = desktopFindings({ tasks, sessions: res.sessions, now });
  return res;
}

/* ----------------------------------------------------------------- OS jobs */

function osFindings({ jobs, sessions, now }) {
  const out = [];
  for (const j of jobs) {
    const period = j.kind === 'daily' ? DAY : 7 * DAY;
    const own = j.record || {};
    // On Windows the task always reports conhost's 0; the launcher's own record is the result.
    const code = Number.isInteger(own.code) ? own.code : BENIGN_RESULTS.has(j.result) ? 0 : j.result;
    if (code) { out.push({ kind: 'job-error', name: j.name, code }); continue; }
    const last = Math.max(time(own.startedAt), j.last || 0);
    if (last && now - last > 2 * period && usedSince(sessions, last + period)) out.push({ kind: 'job-stale', name: j.name, last });
  }
  return out;
}

const PS_JOBS = `$ErrorActionPreference = 'Stop'
$rows = @(Get-ScheduledTask | Where-Object { $_.TaskPath -eq '\\devops\\' -and $_.State -ne 'Disabled' } | ForEach-Object {
  $i = $_ | Get-ScheduledTaskInfo
  @{ name = $_.TaskName; triggers = @($_.Triggers | ForEach-Object { $_.CimClass.CimClassName }); result = $i.LastTaskResult; last = $(if ($i.LastRunTime) { $i.LastRunTime.ToUniversalTime().ToString('o') } else { '' }) }
})
ConvertTo-Json -InputObject $rows -Depth 4 -Compress`;

/** The daily and weekly devops jobs, or null when the scheduler cannot be read. */
function readJobs({ home, platform, run }) {
  const record = (name) => readJson(path.join(home, '.claude', 'devops-jobs', `${name}.last.json`));
  if (platform === 'win32') {
    const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS_JOBS]);
    if (r.status !== 0) return null;
    let rows;
    try { rows = JSON.parse(r.stdout.trim() || '[]'); } catch { return null; }
    return [].concat(rows).map((t) => ({ t, kind: /Daily/.test(t.triggers) ? 'daily' : /Weekly/.test(t.triggers) ? 'weekly' : null }))
      // A task that never ran reports a date in 1999.
      .filter((x) => x.kind).map(({ t, kind }) => ({ name: t.name, kind, result: t.result, last: time(t.last) > Date.UTC(2001, 0) ? time(t.last) : 0, record: record(t.name) }));
  }
  const r = run('crontab', ['-l'], { LC_ALL: 'C' });
  if (r.status !== 0) return /no crontab for /i.test(r.stderr) ? [] : null;
  const jobs = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^(\S+) (\S+) \* \* (\S+) .*# devops:([a-z0-9-]+)\s*$/.exec(line);
    if (m && !m[1].includes('/')) jobs.push({ name: m[4], kind: m[3] === '*' ? 'daily' : 'weekly', result: 0, last: 0, record: record(m[4]) });
  }
  return jobs;
}

/* ------------------------------------------------------------ GitHub (repo) */

function workflowFindings(runs, active) {
  const seen = new Set();
  const out = [];
  for (const r of [...runs].sort((a, b) => time(b.created_at) - time(a.created_at))) {
    if (r.status !== 'completed' || seen.has(r.workflow_id)) continue;
    seen.add(r.workflow_id);
    if (active.has(r.workflow_id) && RED.has(r.conclusion)) out.push({ kind: 'workflow', name: r.name || r.path, last: time(r.created_at) });
  }
  return out;
}

/** Does a workflow file of the checkout run on a schedule? */
function hasSchedule(root) {
  const dir = path.join(root, '.github', 'workflows');
  try {
    return fs.readdirSync(dir).some((f) => /\.ya?ml$/.test(f) && /^\s*(?:-\s*)?["']?schedule["']?\s*:/m.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  } catch { return false; }
}

function checkRepo(root, { run }) {
  const res = { findings: [], unchecked: [] };
  if (!hasSchedule(root)) return res;
  const remote = run('git', ['-C', root, 'remote', 'get-url', 'origin']);
  if (remote.status !== 0 || !/github\.com[:/]/i.test(remote.stdout)) return res;
  const api = (p) => {
    const r = run('gh', ['api', `repos/{owner}/{repo}/actions/${p}`], {}, root);
    if (r.status !== 0) throw new Error('gh');
    return JSON.parse(r.stdout);
  };
  try {
    const active = new Set(api('workflows?per_page=100').workflows.filter((w) => w.state === 'active').map((w) => w.id));
    res.findings = workflowFindings(api('runs?event=schedule&per_page=100').workflow_runs, active);
  } catch { res.unchecked.push('github'); }
  return res;
}

/* --------------------------------------------------------------------- run */

function defaultRun(cmd, args, env = {}, cwd) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, env: { ...process.env, ...env }, cwd, maxBuffer: 16 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

function save(home, key, result, now) {
  fs.mkdirSync(cacheDir(home), { recursive: true });
  require('../hooks/lib/atomic-write').writeFileAtomic(cacheFile(home, key), JSON.stringify({ at: now, findings: result.findings, unchecked: result.unchecked }));
}

function checkMachine({ home = os.homedir(), env = process.env, platform = process.platform, run = defaultRun, now = Date.now() } = {}) {
  const desktop = checkDesktop({ env, now });
  const jobs = readJobs({ home, platform, run });
  return {
    findings: [...desktop.findings, ...(jobs ? osFindings({ jobs, sessions: desktop.sessions, now }) : [])],
    unchecked: [...new Set([...desktop.unchecked, ...(jobs ? [] : ['jobs'])])],
  };
}

function main(argv = process.argv.slice(2)) {
  const home = os.homedir();
  const i = argv.indexOf('--repo');
  if (argv.includes('--machine')) {
    require('./lib/devops-jobs').refreshJobs({ home });
    save(home, 'machine', checkMachine({ home }), Date.now());
  }
  if (i !== -1 && argv[i + 1]) save(home, repoKey(argv[i + 1]), checkRepo(argv[i + 1], { run: defaultRun }), Date.now());
}

if (require.main === module) main();

module.exports = {
  cacheDir, cacheFile, repoKey, dueDays, desktopFindings, checkDesktop, osFindings, readJobs, workflowFindings, checkRepo, checkMachine,
};
