'use strict';
/**
 * @module scripts/lib/scheduler
 * @version 0.2.0
 * @plugin devops
 * @description Register and remove a recurring (`daily`, `weekly`, `every` N minutes) or one-shot (`kind: 'once'`, `at`) OS job that runs a plain node
 *   script — Windows Task Scheduler, crontab on Linux/macOS. Used by the
 *   machine-level opt-ins (home-backup, wip-watch): their runs are pure node,
 *   no `claude` invocation, no Claude Code cron, no cloud routine — zero model
 *   tokens.
 *
 *   Windows: `Register-ScheduledTask` (PowerShell) because only it sets
 *   StartWhenAvailable. That alone does not catch up after the PC was off for
 *   days (#1447), so a daily or weekly job also starts a few minutes after
 *   the user logs on; the launcher ends that start at once when the job already
 *   succeeded since it was last due. The action runs through
 *   `conhost.exe --headless` so no console window flashes. Removal and lookup
 *   use schtasks.exe. Tasks live under the `\devops\` folder.
 *   Linux/macOS: one crontab line per job, tagged `# devops:<name>`, replaced
 *   in place; all other lines stay untouched. A crontab that cannot be read is
 *   never written.
 *
 *   Every spawn is injectable (`io.run`) so the logic is testable without
 *   touching the machine's scheduler. Nothing here throws: results carry
 *   `ok` and `detail`.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { psQuote } = require('./ps-quote');

const DAYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
const PS_DAYS = Object.freeze({ sun: 'Sunday', mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday' });
const TASK_FOLDER = '\\devops\\';
const SPAWN_TIMEOUT = 30_000;
/** Minutes after the logon before a missed job is caught up: the start of the PC stays free. */
const LOGON_DELAY_MIN = 5;

/** Validated `{kind, time, day}`; throws on nonsense so a bad call never registers a broken job. */
function normalizeSchedule(schedule) {
  const kind = schedule && schedule.kind;
  if (kind === 'every') {
    // Minutes that divide an hour, so cron and Task Scheduler mean the same.
    const minutes = Number(schedule.minutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 30 || 60 % minutes) throw new Error(`schedule.minutes must be 5 to 30 and divide 60, got ${schedule.minutes}`);
    return { ...normalizeSchedule({ kind: 'once', at: schedule.at }), kind, minutes };
  }
  if (kind === 'once') {
    const t = new Date(schedule.at);
    if (!Number.isFinite(t.getTime())) throw new Error(`schedule.at must be a date for kind once, got ${schedule.at}`);
    const p2 = (n) => String(n).padStart(2, '0');
    const date = `${t.getFullYear()}-${p2(t.getMonth() + 1)}-${p2(t.getDate())}`;
    const time = `${p2(t.getHours())}:${p2(t.getMinutes())}`;
    return { kind, hour: t.getHours(), minute: t.getMinutes(), time, date, day: null, month: t.getMonth() + 1, dom: t.getDate() };
  }
  if (kind !== 'daily' && kind !== 'weekly') throw new Error(`schedule.kind must be daily, weekly, every or once, got ${kind}`);
  const time = (schedule.time || '12:00').trim();
  const m = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`schedule.time must be HH:MM, got ${time}`);
  const day = kind === 'weekly' ? String(schedule.day || 'sun').toLowerCase().slice(0, 3) : null;
  if (kind === 'weekly' && !DAYS.includes(day)) throw new Error(`schedule.day must be one of ${DAYS.join(', ')}`);
  return { kind, hour: Number(m[1]), minute: Number(m[2]), time: `${m[1].padStart(2, '0')}:${m[2]}`, day };
}

function assertName(name) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(name)) throw new Error(`invalid job name ${name}`);
}

/** Double-quote one argument for a Windows command line (CreateProcess rules). */
function winArg(s) {
  const v = String(s);
  if (v && !/[\s"]/.test(v)) return v;
  return `"${v.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** POSIX single-quote. */
function shQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

/**
 * The PowerShell script that (re)registers the task.
 * @param {string} name job name (task `\devops\<name>`)
 * @param {object} schedule {kind, time, day}
 * @param {string[]} command argv — [nodeExe, script, ...args]
 */
function windowsRegisterScript(name, schedule, command) {
  assertName(name);
  const s = normalizeSchedule(schedule);
  const [exe, ...args] = command;
  const argLine = ['--headless', winArg(exe), ...args.map(winArg)].join(' ');
  const trigger = s.kind === 'once'
    ? `New-ScheduledTaskTrigger -Once -At ([datetime]${psQuote(`${s.date}T${s.time}:00`)})`
    : s.kind === 'every'
    ? `New-ScheduledTaskTrigger -Once -At ([datetime]${psQuote(`${s.date}T${s.time}:00`)}) -RepetitionInterval (New-TimeSpan -Minutes ${s.minutes})`
    : s.kind === 'daily'
    ? `New-ScheduledTaskTrigger -Daily -At ${psQuote(s.time)}`
    : `New-ScheduledTaskTrigger -Weekly -DaysOfWeek ${PS_DAYS[s.day]} -At ${psQuote(s.time)}`;
  const register = (triggers) => `Register-ScheduledTask -TaskPath ${psQuote(TASK_FOLDER)} -TaskName ${psQuote(name)} -Action $action -Trigger ${triggers} -Settings $settings -Description ${psQuote(`devops plugin: ${name} (pure node, no model tokens)`)} -Force | Out-Null`;
  const recurring = s.kind === 'daily' || s.kind === 'weekly';
  return [
    "$ErrorActionPreference = 'Stop'",
    `$action = New-ScheduledTaskAction -Execute ${psQuote('conhost.exe')} -Argument ${psQuote(argLine)}`,
    `$trigger = ${trigger}`,
    '$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 30)',
    ...(recurring ? [
      // Only the user's own logon: a trigger for every user needs admin rights. A policy that forbids it leaves the job at its time.
      'try {',
      '  $logon = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)',
      `  $logon.Delay = 'PT${LOGON_DELAY_MIN}M'`,
      `  ${register('@($trigger, $logon)')}`,
      `} catch { ${register('$trigger')} }`,
    ] : [register('$trigger')]),
  ].join('\n');
}

/** The crontab line for the job, tagged with its marker. */
function cronLine(name, schedule, command) {
  assertName(name);
  const s = normalizeSchedule(schedule);
  if (s.kind === 'once') {
    // cron has no one-shot: the date pins it, the job removes its own line after it ran
    // and the year test keeps a line that outlives its run from firing again next year (% is special in crontab)
    const year = Number(s.date.slice(0, 4));
    return `${s.minute} ${s.hour} ${s.dom} ${s.month} * [ "$(date +\\%Y)" = "${year}" ] && ${command.map(shQuote).join(' ')} >/dev/null 2>&1 # devops:${name}`;
  }
  if (s.kind === 'every') return `*/${s.minutes} * * * * ${command.map(shQuote).join(' ')} >/dev/null 2>&1 # devops:${name}`;
  const dow = s.kind === 'daily' ? '*' : String(DAYS.indexOf(s.day));
  return `${s.minute} ${s.hour} * * ${dow} ${command.map(shQuote).join(' ')} >/dev/null 2>&1 # devops:${name}`;
}

/** `text` (a crontab) with the job's line replaced, added, or — line null — removed. */
function applyCron(text, name, line) {
  const marker = `# devops:${name}`;
  const kept = String(text || '').replace(/\r\n/g, '\n').split('\n')
    .filter((l) => !l.trimEnd().endsWith(marker));
  while (kept.length && kept[kept.length - 1] === '') kept.pop();
  if (line) kept.push(line);
  return kept.length ? kept.join('\n') + '\n' : '';
}

function defaultRun(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8', timeout: SPAWN_TIMEOUT, windowsHide: true, input: opts.input,
    env: opts.env ? { ...process.env, ...opts.env } : process.env,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || (r.error ? String(r.error.message) : '') };
}

/**
 * The current crontab. Only the "no crontab for <user>" answer means empty; a
 * timeout or any other failure must not be mistaken for it.
 * @returns {{ok:true, text:string, none:boolean} | {ok:false, detail:string}}
 */
function readCrontab(run) {
  const r = run('crontab', ['-l'], { env: { LC_ALL: 'C' } });
  if (r.status === 0) return { ok: true, text: r.stdout || '', none: false };
  const why = (r.stderr || r.stdout || '').trim();
  if (r.status !== null && /no crontab for /i.test(why)) return { ok: true, text: '', none: true };
  return { ok: false, detail: `crontab -l failed, crontab left unchanged: ${why || `exit ${r.status}`}` };
}

/**
 * Register (or replace) the job.
 * @param {{name:string, schedule:object, command:string[]}} job
 * @param {{platform?:string, run?:Function}} [io]
 * @returns {{ok:boolean, method:string, detail:string}}
 */
function registerJob(job, io = {}) {
  const platform = io.platform || process.platform;
  const run = io.run || defaultRun;
  if (platform !== 'win32' && platform !== 'linux' && platform !== 'darwin') {
    return { ok: false, method: 'none', reason: `unsupported platform ${platform}`, detail: `unsupported platform ${platform}` };
  }
  try {
    if (platform === 'win32') {
      const script = windowsRegisterScript(job.name, job.schedule, job.command);
      const r = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
      return { ok: r.status === 0, method: 'task-scheduler', detail: r.status === 0 ? `${TASK_FOLDER}${job.name}` : (r.stderr || r.stdout).trim() };
    }
    const line = cronLine(job.name, job.schedule, job.command);
    const cur = readCrontab(run);
    if (!cur.ok) return { ok: false, method: 'crontab', detail: cur.detail };
    const next = applyCron(cur.text, job.name, line);
    const w = run('crontab', ['-'], { input: next });
    return { ok: w.status === 0, method: 'crontab', detail: w.status === 0 ? line : (w.stderr || w.stdout).trim() };
  } catch (e) {
    return { ok: false, method: platform === 'win32' ? 'task-scheduler' : 'crontab', detail: e.message };
  }
}

/**
 * Remove the job; a job that does not exist counts as removed.
 * @returns {{ok:boolean, method:string, detail:string}}
 */
function unregisterJob(name, io = {}) {
  const platform = io.platform || process.platform;
  const run = io.run || defaultRun;
  try {
    assertName(name);
    if (platform === 'win32') {
      const tn = `${TASK_FOLDER}${name}`;
      const q = run('schtasks.exe', ['/Query', '/TN', tn]);
      if (q.status !== 0) return { ok: true, method: 'task-scheduler', detail: 'not registered' };
      const r = run('schtasks.exe', ['/Delete', '/TN', tn, '/F']);
      return { ok: r.status === 0, method: 'task-scheduler', detail: r.status === 0 ? `removed ${tn}` : (r.stderr || r.stdout).trim() };
    }
    const cur = readCrontab(run);
    if (!cur.ok) return { ok: false, method: 'crontab', detail: cur.detail };
    if (cur.none) return { ok: true, method: 'crontab', detail: 'no crontab' };
    if (!cur.text.split('\n').some((l) => l.trimEnd().endsWith(`# devops:${name}`))) {
      return { ok: true, method: 'crontab', detail: 'not registered' };
    }
    const next = applyCron(cur.text, name, null);
    const w = run('crontab', ['-'], { input: next });
    return { ok: w.status === 0, method: 'crontab', detail: w.status === 0 ? 'removed' : (w.stderr || w.stdout).trim() };
  } catch (e) {
    return { ok: false, method: platform === 'win32' ? 'task-scheduler' : 'crontab', detail: e.message };
  }
}

/** Is the job registered? null when that cannot be told. */
function isRegistered(name, io = {}) {
  const platform = io.platform || process.platform;
  const run = io.run || defaultRun;
  try {
    assertName(name);
    if (platform === 'win32') return run('schtasks.exe', ['/Query', '/TN', `${TASK_FOLDER}${name}`]).status === 0;
    const cur = readCrontab(run);
    if (!cur.ok) return null;
    return cur.text.split('\n').some((l) => l.trimEnd().endsWith(`# devops:${name}`));
  } catch {
    return null;
  }
}

/**
 * The launcher a job runs. The plugin's install path changes with every
 * update (`plugins/cache/<marketplace>/devops/<version>/`), so the OS job
 * never points at it: it runs `~/.claude/devops-jobs/<name>.js`, which looks
 * up the newest installed devops plugin in `plugins/installed_plugins.json`
 * at run time and falls back to the path known at registration.
 *
 * With a daily or weekly `schedule` it also keeps `<name>.last.json`
 * (`{startedAt, finishedAt, code, okAt}`) and does nothing when the job already
 * succeeded since it was last due. The file is also the only true result of a
 * run on Windows: the task runs through conhost, which always reports 0.
 */
function launcherSource(script, fallbackRoot, schedule) {
  const s = schedule ? normalizeSchedule(schedule) : null;
  const plan = s && (s.kind === 'daily' || s.kind === 'weekly') ? { hour: s.hour, minute: s.minute, day: s.day ? DAYS.indexOf(s.day) : null } : null;
  return `#!/usr/bin/env node
// Generated by the devops plugin (scripts/lib/scheduler.js) — re-run the feature's enable/setup to rewrite.
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const SCRIPT = ${JSON.stringify(script)};
const FALLBACK = ${JSON.stringify(fallbackRoot)};
const PLAN = ${JSON.stringify(plan)};
const LAST = __filename.replace(/\\.js$/, '.last.json');
function lastDue(now) {
  const d = new Date(now);
  d.setHours(PLAN.hour, PLAN.minute, 0, 0);
  while (d > now || (PLAN.day !== null && d.getDay() !== PLAN.day)) d.setDate(d.getDate() - 1);
  return d;
}
const started = new Date();
let last = {};
try { last = JSON.parse(fs.readFileSync(LAST, 'utf8')) || {}; } catch { /* first run */ }
if (PLAN && Date.parse(last.okAt) >= lastDue(started).getTime()) process.exit(0);
function done(code) {
  if (PLAN) {
    const at = started.toISOString();
    try { fs.writeFileSync(LAST, JSON.stringify({ startedAt: at, finishedAt: new Date().toISOString(), code, okAt: code === 0 ? at : last.okAt })); } catch { /* the next start runs again */ }
  }
  process.exit(code);
}
function roots() {
  const out = [];
  try {
    const file = path.join(__dirname, '..', 'plugins', 'installed_plugins.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = [];
    for (const [id, list] of Object.entries((data && data.plugins) || {})) {
      if (!/^devops@/.test(id) || !Array.isArray(list)) continue;
      for (const e of list) if (e && e.installPath && e.scope === 'user') entries.push(e);
    }
    entries.sort((a, b) => String(b.lastUpdated || '').localeCompare(String(a.lastUpdated || '')));
    for (const e of entries) out.push(e.installPath);
  } catch { /* no registry — fallback only */ }
  out.push(FALLBACK);
  return out;
}
const target = roots().map((r) => path.join(r, SCRIPT)).find((f) => fs.existsSync(f));
if (!target) done(3);
const r = spawnSync(process.execPath, [target, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
done(r.status === null ? 1 : r.status);
`;
}

/**
 * Write the launcher for `name` and return the job command that runs it.
 * @param {{name:string, script:string, args?:string[], home:string, pluginRoot:string, nodePath?:string, schedule?:object}} o
 *   script: path relative to the plugin root, e.g. 'scripts/home-backup.js'
 * @returns {string[]} argv for registerJob
 */
function launcherCommand({ name, script, args = [], home, pluginRoot, nodePath = process.execPath, schedule }) {
  assertName(name);
  const dir = path.join(home, '.claude', 'devops-jobs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.js`);
  fs.writeFileSync(file, launcherSource(script.replace(/\\/g, '/'), path.resolve(pluginRoot), schedule));
  return [nodePath, file, ...args];
}

module.exports = {
  launcherCommand, launcherSource,
  DAYS, TASK_FOLDER,
  normalizeSchedule, windowsRegisterScript, cronLine, applyCron,
  registerJob, unregisterJob, isRegistered,
};
