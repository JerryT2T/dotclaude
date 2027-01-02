#!/usr/bin/env node
/**
 * autonomous-watchdog.js — External safety net for do-run autonomous mode.
 *
 * Registers a Windows Scheduled Task that fires after N hours. The task checks
 * for a "done-flag" file; if it's missing, the task takes a recovery action
 * depending on the mode it was registered with:
 *   - "shutdown" (shutdown=yes runs): power the PC down, 60 s after a visible notice
 *                that `shutdown /a` cancels.
 *   - "notify"   (shutdown=no runs):  write a visible AUTONOMOUS-STALLED.txt
 *                next to the flag path so a silent hang becomes a visible signal
 *                the user sees on return. Never powers the machine off.
 *   - "resume"   (shutdown=no runs):  notify (as above) AND attempt a guarded,
 *                one-shot external relaunch of `claude` with a resume prompt, so
 *                a wedged run is actively revived instead of merely flagged. The
 *                relaunch is gated by a one-per-run AUTONOMOUS-RECOVERY.flag and
 *                degrades cleanly to notify-only when `claude` is not on PATH.
 *                Never powers the machine off. Requires a resume prompt.
 *
 * A run that is only slow is no hang (#1487): while autonomous-progress.js finds a fresh mark of work in
 * the run's folder (commit, changed file, state file), the task waits and looks again, up to GRACE_HOURS
 * past the window. Only then, or once the marks stop, it acts.
 *
 * Why this is needed: when Claude is AFK and hits an Anthropic API rate-limit,
 * a crashed subagent, or a wakelock-style hang, the in-session Step 8 is never
 * reached. The scheduled task fires *independently* of Claude — so a shutdown
 * still happens (shutdown mode), a stalled run stops being invisible (notify
 * mode), or a fresh session is spawned to continue the work (resume mode).
 * Without this, a "report-only" run that wedges would hang forever with zero
 * external signal, and a shutdown=no run had no active recovery at all.
 *
 * Subcommands (stdout: JSON):
 *   register <flag-path> <hours> [action] [resume-prompt]
 *                                  Create one-shot task firing in N hours.
 *                                  action = "shutdown" (default) | "notify" | "resume".
 *                                  resume-prompt is REQUIRED for action "resume":
 *                                  the initial prompt handed to the relaunched
 *                                  `claude` (e.g. a RUN_BACKLOG_AUTOSTART: line).
 *                                  Stores a PER-REGISTRATION sentinel under TEMP
 *                                  (parallel autonomous sessions coexist; only a
 *                                  previous registration for the SAME flag path
 *                                  is replaced).
 *                                  → { ok, taskName, flagPath, fireAt, action }
 *
 *   flag [flag-path]               Write the completion flag (signals success).
 *                                  If omitted, resolves the session's own
 *                                  sentinel: single sentinel → that one;
 *                                  multiple (parallel sessions) → the one whose
 *                                  flagPath directory contains the current cwd.
 *                                  Ambiguous → hard fail (never writes into
 *                                  another session's project). A written flag
 *                                  leaves the watchdog nothing to do, so the
 *                                  task(s) registered for that flag path are
 *                                  removed with their script and sentinel.
 *                                  → { ok, flagPath, unregistered }
 *
 *   unregister [task-name]         Delete the scheduled task + helper script.
 *                                  Resolves sentinel like `flag` if omitted.
 *                                  → { ok, taskName, deleted }
 *
 *   status [task-name]             Check if the task still exists.
 *                                  → { ok, taskName, active }
 *
 *   reap [--apply] [--cooldown-hours=N]
 *                                  List (dry run) or delete expired watchdog
 *                                  tasks: our exact name, root folder, not
 *                                  running, no future run. --apply also removes
 *                                  their leftover helper script and sentinel.
 *                                  With a cooldown, at most one sweep per N h.
 *                                  → { ok, apply, remove, removed, keep }
 *
 * Platform: Windows-only. Registration uses the PowerShell ScheduledTasks module
 * (Register-ScheduledTask); query/delete use schtasks.exe. No-op on other platforms.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { psEscape } = require('./lib/ps-quote');

const TASK_PREFIX = 'ClaudeAutonomousWatchdog';
// Legacy single-file sentinel (pre parallel-session fix). Still read so a run
// armed by an older plugin version can complete its flag/unregister.
const LEGACY_SENTINEL_FILE = path.join(os.tmpdir(), 'claude-autonomous-watchdog.json');
const SENTINEL_PREFIX = 'claude-autonomous-watchdog-';
const SENTINEL_SUFFIX = '.json';
// A sentinel whose fire time is this long past is dead weight — the one-shot
// task fired and its recovery script self-deleted. Prune it so it can never
// shadow a live registration in the pick logic.
const SENTINEL_EXPIRY_MS = 48 * 3600_000;
// The longest watchdog window a registration accepts.
const MAX_HOURS = 24;
// How long a run that still makes progress may go past its window, and how often the task looks.
const GRACE_HOURS = 8;
const PROGRESS_POLL_SEC = 600;
// The last minute before a power-off is visible and can be cancelled.
const SHUTDOWN_DELAY_SEC = 60;
// Every child process is bounded — a hung schtasks/PowerShell must never
// wedge the autonomous run it is meant to guard.
const SPAWN_TIMEOUT_MS = 30_000;
const REGISTER_TIMEOUT_MS = 60_000;

function fail(msg) {
  process.stdout.write(JSON.stringify({ ok: false, error: msg }) + '\n');
  process.exit(1);
}

function ok(extra) {
  process.stdout.write(JSON.stringify({ ok: true, ...extra }) + '\n');
  process.exit(0);
}

function currentSessionId() {
  return process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID || '';
}

function sentinelFileFor(taskName) {
  return path.join(os.tmpdir(), `${SENTINEL_PREFIX}${taskName}${SENTINEL_SUFFIX}`);
}

function readSentinelFile(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * All live sentinels: one per registration (`claude-autonomous-watchdog-
 * ClaudeAutonomousWatchdog-<ts>.json`) plus the legacy single file. Entries
 * whose fireAt is >48h past are pruned on sight — their task has long fired.
 * @returns {Array<{file:string, data:object}>}
 */
function listSentinels() {
  const out = [];
  const tmp = os.tmpdir();
  let entries = [];
  try { entries = fs.readdirSync(tmp); } catch { return out; }
  for (const name of entries) {
    if (!name.startsWith(SENTINEL_PREFIX) || !name.endsWith(SENTINEL_SUFFIX)) continue;
    const file = path.join(tmp, name);
    const data = readSentinelFile(file);
    if (data) out.push({ file, data });
  }
  const legacy = readSentinelFile(LEGACY_SENTINEL_FILE);
  if (legacy) out.push({ file: LEGACY_SENTINEL_FILE, data: legacy });
  const now = Date.now();
  return out.filter((s) => {
    const fireAt = Date.parse(s.data?.fireAt || '');
    if (Number.isFinite(fireAt) && now - fireAt > SENTINEL_EXPIRY_MS) {
      try { fs.unlinkSync(s.file); } catch { /* ignore */ }
      return false;
    }
    return true;
  });
}

/**
 * Resolve which sentinel belongs to the calling session. There is no global
 * "the one sentinel" — parallel autonomous sessions each register their own,
 * and picking the wrong one writes the done-flag into a foreign project and
 * mutes that session's watchdog (2026-07-05 incident: TIjedea run flagged the
 * hll-overlay run as done).
 *
 * Pure function (no fs) so it is unit-testable:
 *   1. Single sentinel → that one (single-session fast path, cwd-drift safe),
 *      unless it names another session and the cwd is outside its project —
 *      a session without a watchdog of its own must not take that one.
 *   2. Multiple → candidates whose flagPath directory equals the cwd or is an
 *      ancestor of it (Step 8 runs from the project/worktree root the flag
 *      belongs to); the deepest such directory wins.
 *   3. Tie on equally deep directories with identical flagPath → first one
 *      (harmless duplicate); different flagPaths or no candidate → no match,
 *      caller must fail loudly and demand an explicit path.
 *
 * @param {Array<{file:string, data:object}>} sentinels
 * @param {string} cwd
 * @param {string} [sessionId] the calling session, '' when unknown
 * @returns {{match: {file:string, data:object}|null, candidates: Array}}
 */
function pickSentinel(sentinels, cwd, sessionId = currentSessionId()) {
  if (!sentinels.length) return { match: null, candidates: [] };
  const owner = sentinels[0].data?.sessionId;
  if (sentinels.length === 1 && !(owner && sessionId && owner !== sessionId)) {
    return { match: sentinels[0], candidates: sentinels };
  }
  const norm = (p) => path.resolve(p).toLowerCase().replace(/[\\/]+$/, '');
  const cwdN = norm(cwd);
  const scored = sentinels
    .filter((s) => typeof s.data?.flagPath === 'string' && s.data.flagPath)
    .map((s) => ({ s, dir: norm(path.dirname(s.data.flagPath)) }))
    .filter(({ dir }) => cwdN === dir || cwdN.startsWith(dir + path.sep));
  if (!scored.length) return { match: null, candidates: sentinels };
  scored.sort((a, b) => b.dir.length - a.dir.length);
  const tied = scored.filter((c) => c.dir.length === scored[0].dir.length);
  if (tied.length > 1) {
    const flags = new Set(tied.map((c) => norm(c.s.data.flagPath)));
    if (flags.size > 1) return { match: null, candidates: sentinels };
  }
  return { match: scored[0].s, candidates: sentinels };
}

// --- Validation guards for sentinel-derived destructive operations ---
// The sentinel file lives under %TEMP% and is world-writable in same-user
// scope. Any same-user process could tamper with it to redirect deletions
// to arbitrary task names or files. Validate strictly before acting.

const SCRIPT_PREFIX = 'claude-autonomous-watchdog-';
const SCRIPT_SUFFIX = '.ps1';

function isValidWatchdogTaskName(taskName) {
  if (typeof taskName !== 'string') return false;
  // Must match exactly: <PREFIX>-<digits>
  const re = new RegExp(`^${TASK_PREFIX}-\\d+$`);
  return re.test(taskName);
}

function isValidWatchdogScriptPath(scriptPath) {
  if (typeof scriptPath !== 'string' || scriptPath.length === 0) return false;
  const tempDir = path.resolve(os.tmpdir());
  const absPath = path.resolve(scriptPath);
  // Must live directly under TEMP (no traversal, no sibling dirs)
  if (path.dirname(absPath).toLowerCase() !== tempDir.toLowerCase()) return false;
  const basename = path.basename(absPath);
  if (!basename.startsWith(SCRIPT_PREFIX)) return false;
  if (!basename.endsWith(SCRIPT_SUFFIX)) return false;
  return true;
}

const SPAWN_OPTS = { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, windowsHide: true };

/** schtasks answered "no such task" — the task is gone either way. */
// German schtasks says "Das System kann die angegebene Datei nicht finden".
function taskNotFound(result) {
  return /cannot find|nicht gefunden|nicht finden|does not exist/i.test(
    ((result && result.stderr) || '') + ((result && result.stdout) || ''));
}

/**
 * Remove every registration whose sentinel names `flagPath`: its scheduled
 * task, helper script and sentinel. Used before a new registration for the
 * same project and once its done-flag is written — the task then has nothing
 * left to do (#544). Sentinels are untrusted (same-user TEMP): names and
 * paths are validated before anything is deleted.
 * @param {string} flagPath
 * @param {{spawn?: Function, sentinels?: Array<{file:string, data:object}>}} [deps]
 * @returns {string[]} task names whose task is gone now
 */
function removeRegistrationsFor(flagPath, { spawn = spawnSync, sentinels = listSentinels() } = {}) {
  const flagN = path.resolve(flagPath).toLowerCase();
  const removed = [];
  for (const prev of sentinels) {
    const prevFlag = typeof prev.data?.flagPath === 'string'
      ? path.resolve(prev.data.flagPath).toLowerCase() : null;
    if (prevFlag !== flagN) continue;
    if (prev.data.taskName && isValidWatchdogTaskName(prev.data.taskName)) {
      let del = null;
      try { del = spawn('schtasks.exe', ['/Delete', '/TN', prev.data.taskName, '/F'], SPAWN_OPTS); }
      catch { /* spawn failed: the task may still be armed, the flag still disarms it */ }
      if (del && (del.status === 0 || taskNotFound(del))) removed.push(prev.data.taskName);
    }
    if (prev.data.scriptPath && isValidWatchdogScriptPath(prev.data.scriptPath) &&
        fs.existsSync(prev.data.scriptPath)) {
      try { fs.unlinkSync(prev.data.scriptPath); } catch { /* ignore */ }
    }
    try { fs.unlinkSync(prev.file); } catch { /* ignore */ }
  }
  return removed;
}

/**
 * Build the recovery PowerShell script that the scheduled task executes on fire.
 * It checks the done-flag and, if missing, runs the mode-specific recovery.
 * `recoveryFlagPath`, `workingDir`, `resumePrompt` are only consulted for the
 * "resume" action — they are computed by the (Windows-only) caller and passed
 * in, never derived here, so the pure builder stays cross-platform testable.
 * @param {{action:string, hours:number, flagPath:string, stalledPath:string,
 *          recoveryFlagPath?:string, workingDir?:string, resumePrompt?:string}} o
 * @returns {string} PowerShell script body, written to a self-deleting .ps1.
 */
/** Quote one argument per the Windows CommandLineToArgvW rules. */
function quoteWinArg(arg) {
  const q = String(arg).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${q}"`;
}

/**
 * `claude` usually resolves to a `claude.cmd` npm shim, so Start-Process runs it
 * through cmd.exe, which ignores CommandLineToArgvW escaping: a `\"` flips its
 * quote state and a following `&`, `|`, `>` would run as a shell command, and
 * `%VAR%` expands even inside quotes. The resume prompt is a short marker
 * sentence, so cmd metacharacters and line breaks are replaced by spaces.
 */
function shimSafePrompt(prompt) {
  return String(prompt).replace(/["&|<>^%\r\n]/g, ' ');
}

function buildRecoveryScript({
  action, hours, flagPath, stalledPath, recoveryFlagPath, workingDir, resumePrompt, taskName, sessionId,
}) {
  const flagPs = psEscape(flagPath);
  const stalledPs = psEscape(stalledPath || '');
  const taskPs = psEscape(taskName || '');

  // Shared visible stalled marker — notify AND resume both surface it, so a hang
  // is never invisible even when a relaunch is impossible.
  const notifyMarker = (context) => `  $msg = @(
    "Claude autonomous session was unresponsive after ${hours}h and never reached completion.",
    "",
    "The run wedged (likely an Anthropic API hang or a stuck subagent).${context}",
    "Check AUTONOMOUS-RESUME.json for saved state, then resume or restart the session.",
    "",
    "Stalled at: $ts"
  )
  Set-Content -LiteralPath '${stalledPs}' -Value $msg -Encoding UTF8`;

  // Recovery action when the flag is missing — differs by mode.
  let recoveryPs;
  if (action === 'shutdown') {
    // The task goes first: nothing after shutdown.exe is sure to run.
    // Busy guard: a user job from shutdown.busyProcesses / busy lock keeps the PC
    // on. Exit 3 = busy; any other result (incl. check failure) fails open.
    const nodePs = psEscape(process.execPath);
    const busyPs = psEscape(path.join(__dirname, 'autonomous-busy-check.js'));
    // Session guard: the run this task watches is wedged, but ANOTHER session may
    // be working (sessions-active.js, exit 3). Then the power-off is handed to the
    // bedtime watcher, which waits for it instead of cutting it off. A wedged run
    // The watched run itself must never count: wedged, it is still "busy" and may
    // keep writing (a retry loop, a stuck subagent), which would hold the forced
    // power-off back for good. Its session id, known when the task is registered,
    // is left out of the check and of the watcher that takes over.
    // Person guard: whoever came back and stopped the fail-safe timer by hand still
    // has this task armed; a power-off would switch the PC off under their hands.
    // `--handover`: coming back ends the plan, the watcher asks that person once (#1487).
    const sid = /^[\w-]{1,80}$/.test(String(sessionId || '')) ? String(sessionId) : '';
    const checkArgs = sid ? `check --self '${sid}'` : 'check --all';
    const startArgs = sid ? `start --handover --exclude '${sid}'` : 'start --handover';
    const sessionsPs = psEscape(path.join(__dirname, 'sessions-active.js'));
    const bedtimePs = psEscape(path.join(__dirname, 'bedtime-shutdown.js'));
    recoveryPs = `  Add-Content -Path $logPath -Value "[$ts] flag MISSING at $flag — forcing shutdown"
  Remove-WatchdogTask
  $busyOut = ''
  try { $busyOut = (& '${nodePs}' '${busyPs}' check) -join ' '; $busyExit = $LASTEXITCODE } catch { $busyExit = 1 }
  $sessOut = ''
  try { $sessOut = (& '${nodePs}' '${sessionsPs}' ${checkArgs}) -join ' '; $sessExit = $LASTEXITCODE } catch { $sessExit = 1 }
  $hereOut = ''
  try { $hereOut = (& '${nodePs}' '${bedtimePs}' person) -join ' '; $hereExit = $LASTEXITCODE } catch { $hereExit = 1 }
  if ($busyExit -eq 3) {
    Add-Content -Path $logPath -Value "[$ts] PC bleibt an: busy job still running — shutdown skipped ($busyOut)"
  } elseif ($sessExit -eq 3) {
    Add-Content -Path $logPath -Value "[$ts] another session still works — power-off handed to the bedtime watcher ($sessOut)"
    try { & '${nodePs}' '${bedtimePs}' ${startArgs} | Out-Null } catch { Add-Content -Path $logPath -Value "[$ts] bedtime watcher could not be started: $_" }
  } elseif ($hereExit -eq 3) {
    Add-Content -Path $logPath -Value "[$ts] somebody is at the PC — power-off handed to the bedtime watcher ($hereOut)"
    try { & '${nodePs}' '${bedtimePs}' ${startArgs} | Out-Null } catch { Add-Content -Path $logPath -Value "[$ts] bedtime watcher could not be started: $_" }
  } else {
    & "$env:SystemRoot\\System32\\shutdown.exe" /s /t ${SHUTDOWN_DELAY_SEC} /c "devops: der Lauf reagiert nach ${hours} h nicht mehr. Der PC wird in ${SHUTDOWN_DELAY_SEC} s heruntergefahren. Abbrechen: shutdown /a"
  }`;
  } else if (action === 'resume') {
    const recoveryFlagPs = psEscape(recoveryFlagPath || '');
    const dirPs = psEscape(workingDir || '');
    // Start-Process joins an -ArgumentList array with spaces and adds no quotes,
    // so the prompt must be ONE pre-quoted argument string (Windows argv rules).
    const promptPs = psEscape(quoteWinArg(shimSafePrompt(resumePrompt || '')));
    // notify first (always visible), then a ONE-SHOT relaunch guarded by a
    // recovery flag so a repeatedly-firing task can never fork-bomb `claude`.
    // No `claude` on PATH → notify-only, no error.
    recoveryPs = `  Add-Content -Path $logPath -Value "[$ts] flag MISSING at $flag — resume mode"
${notifyMarker(' A one-shot resume was attempted (see watchdog log).')}
  $recoveryFlag = '${recoveryFlagPs}'
  if (Test-Path -LiteralPath $recoveryFlag) {
    Add-Content -Path $logPath -Value "[$ts] recovery already attempted — notify-only, not relaunching"
  } else {
    Set-Content -LiteralPath $recoveryFlag -Value $ts -Encoding UTF8
    $claude = Get-Command claude -ErrorAction SilentlyContinue
    if ($claude) {
      try {
        Start-Process -FilePath $claude.Source -ArgumentList '-p ${promptPs}' -WorkingDirectory '${dirPs}' -WindowStyle Hidden
        Add-Content -Path $logPath -Value "[$ts] resume launched via $($claude.Source)"
      } catch {
        Add-Content -Path $logPath -Value "[$ts] resume launch FAILED: $($_.Exception.Message)"
      }
    } else {
      Add-Content -Path $logPath -Value "[$ts] claude not found on PATH — notify-only"
    }
  }`;
  } else {
    recoveryPs = `  Add-Content -Path $logPath -Value "[$ts] flag MISSING at $flag — writing stalled marker (notify mode)"
${notifyMarker(' Nothing was shut down.')}`;
  }
  // Progress guard (#1487). The loop also ends when this run's own script file is gone: `flag`, `unregister`
  // and a new registration for the folder delete it, and the new run must not be measured by the old task.
  const dirPs = psEscape(workingDir || '');
  const progressPs = !workingDir ? '' : `
$self = $MyInvocation.MyCommand.Path
$stoodDown = $false
$hardEnd = (Get-Date).AddHours(${GRACE_HOURS})
while (-not (Test-Path -LiteralPath $flag)) {
  if ($self -and -not (Test-Path -LiteralPath $self)) { $stoodDown = $true; break }
  if ((Get-Date) -ge $hardEnd) { Add-Content -Path $logPath -Value "[$(Get-Date -Format 'o')] hard end reached, ${GRACE_HOURS} h past the window"; break }
  $progOut = ''
  try { $progOut = (& '${psEscape(process.execPath)}' '${psEscape(path.join(__dirname, 'autonomous-progress.js'))}' check --dir '${dirPs}') -join ' '; $progExit = $LASTEXITCODE } catch { $progExit = 1 }
  if ($progExit -ne 3) { break }
  Add-Content -Path $logPath -Value "[$(Get-Date -Format 'o')] the run still makes progress, looking again in ${PROGRESS_POLL_SEC} s ($progOut)"
  Start-Sleep -Seconds ${PROGRESS_POLL_SEC}
}
if ($stoodDown) {
  Add-Content -Path $logPath -Value "[$(Get-Date -Format 'o')] this watchdog was stood down while it waited — no action"
  exit 0
}
$ts = (Get-Date -Format 'o')`;
  // A one-shot task is NOT removed by Task Scheduler after it fired (#544):
  // every run left a dead ClaudeAutonomousWatchdog-* entry behind. The script
  // deletes its own task on every exit path; a second delete is a no-op.
  return `$ErrorActionPreference = 'Continue'
$flag = '${flagPs}'
$taskName = '${taskPs}'
$logPath = Join-Path $env:TEMP 'claude-autonomous-watchdog.log'
$ts = (Get-Date -Format 'o')
function Remove-WatchdogTask {
  if (-not $taskName) { return }
  try { & "$env:SystemRoot\\System32\\schtasks.exe" /Delete /TN $taskName /F *> $null } catch {}
}${progressPs}
if (Test-Path -LiteralPath $flag) {
  Add-Content -Path $logPath -Value "[$ts] flag present at $flag — no action"
} else {
${recoveryPs}
}
# Remove this run's task, then self-delete this script
Remove-WatchdogTask
try { Remove-Item -Path $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue } catch {}
`;
}

// --- Sweep of expired watchdog tasks (#544) ---
// Tasks registered before the self-delete above existed, or whose run was
// killed before the script could remove it, stay in Task Scheduler forever.
// `reap` removes the ones that can never fire again. Tasks come from
// buildReapQueryPs() as { name, path, state, next, args }.

/** Pure: which tasks are expired watchdog leftovers. */
function classifyWatchdogTasks(tasks, now = Date.now()) {
  const remove = [];
  const keep = [];
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || !isValidWatchdogTaskName(t.name)) continue; // never ours to touch
    const next = t.next ? Date.parse(t.next) : NaN;
    let reason = null;
    if (t.path && t.path !== '\\') reason = 'not in the root folder';
    else if (String(t.state) === 'Running') reason = 'running';
    else if (Number.isFinite(next) && next > now) reason = 'armed for a future run';
    if (reason) keep.push({ name: t.name, reason });
    else remove.push({ name: t.name, script: scriptPathFromArgs(t.args) });
  }
  return { remove, keep };
}

/** The helper script a task runs: `-File "<path>"` in its action arguments. */
function scriptPathFromArgs(args) {
  const m = /-File\s+"([^"]+)"/i.exec(String(args || ''));
  return m ? m[1] : null;
}

/** Pure: whether a sweep is due — at most one per cooldown window. */
function reapDue(stamp, now = Date.now(), cooldownHours = 24) {
  const at = stamp && Date.parse(stamp.at);
  return !Number.isFinite(at) || now - at >= cooldownHours * 3600_000;
}

/** PowerShell that lists our tasks as JSON — states and dates culture-free. */
function buildReapQueryPs() {
  return [
    `$ErrorActionPreference = 'Stop'`,
    `$out = @(Get-ScheduledTask -TaskPath '\\' -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -like '${TASK_PREFIX}-*' } | ForEach-Object {`,
    `  $i = $_ | Get-ScheduledTaskInfo`,
    `  [pscustomobject]@{ name = $_.TaskName; path = $_.TaskPath; state = [string]$_.State;`,
    `    next = $(if ($i.NextRunTime) { $i.NextRunTime.ToUniversalTime().ToString('o') } else { $null });`,
    `    args = ($_.Actions | Select-Object -First 1).Arguments }`,
    `})`,
    `ConvertTo-Json -InputObject $out -Compress`,
  ].join('\n');
}

const REAP_STAMP = path.join(os.tmpdir(), 'claude-autonomous-watchdog-reap.json');

function runReap(args) {
  const apply = args.includes('--apply');
  const cdArg = args.find((a) => a.startsWith('--cooldown-hours='));
  const cooldownHours = cdArg ? Number(cdArg.split('=')[1]) : 0;
  if (cooldownHours > 0) {
    let stamp = null;
    try { stamp = JSON.parse(fs.readFileSync(REAP_STAMP, 'utf8')); } catch { /* first sweep */ }
    if (!reapDue(stamp, Date.now(), cooldownHours)) ok({ skipped: true, reason: 'cooldown', last: stamp.at });
  }
  const res = spawnSync('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildReapQueryPs()],
    { encoding: 'utf8', timeout: 30_000, windowsHide: true });
  if (res.status !== 0) fail(`task query failed: ${(res.stderr || res.stdout || '').trim()}`);
  let tasks = [];
  try { tasks = JSON.parse((res.stdout || '').trim() || '[]'); } catch { fail('task query returned no JSON'); }
  const { remove, keep } = classifyWatchdogTasks(Array.isArray(tasks) ? tasks : [tasks]);
  const removed = [];
  if (apply) {
    for (const r of remove) {
      const del = spawnSync('schtasks.exe', ['/Delete', '/TN', r.name, '/F'], { ...SPAWN_OPTS });
      if (del.status !== 0) continue;
      if (r.script && isValidWatchdogScriptPath(r.script)) {
        try { fs.unlinkSync(r.script); } catch { /* already gone */ }
      }
      try { fs.unlinkSync(sentinelFileFor(r.name)); } catch { /* none */ }
      removed.push(r.name);
    }
    try { fs.writeFileSync(REAP_STAMP, JSON.stringify({ at: new Date().toISOString(), removed })); } catch { /* best effort */ }
  }
  ok({ apply, remove: remove.map((r) => r.name), removed, keep });
}

/**
 * Build the PowerShell command that registers the one-shot watchdog task.
 *
 * Culture-agnostic by construction: the fire time is passed to `Get-Date` as
 * separate integer components (-Year/-Month/-Day/-Hour/-Minute), never as a
 * locale-formatted date string. This sidesteps the `schtasks /SD /ST` trap where
 * a hard-coded en-US `MM/DD/YYYY` is rejected by a non-US `schtasks` — e.g. a
 * de-DE install expects `TT.MM.JJJJ` and answers a US string with
 * "FEHLER: Ungültiges Startdatum", which left the 8h deadman unarmed.
 * `Register-ScheduledTask` with `New-ScheduledTaskTrigger -At <DateTime>` takes a
 * real DateTime object, so no date string is ever parsed against the active culture.
 *
 * The wall-clock components come from the local-time getters of `fireAt`, matching
 * the previous `/ST` semantics (the Task Scheduler interprets `-At` as local time).
 * Battery flags are set so the deadman still fires on a laptop running AFK on
 * battery — the schtasks default (DisallowStartIfOnBatteries) would have skipped it.
 *
 * @param {{taskName:string, scriptPath:string, fireAt:Date}} opts
 * @returns {string} PowerShell script to run via `powershell.exe -Command`.
 */
function buildRegisterPsCommand({ taskName, scriptPath, fireAt }) {
  const tnPs = psEscape(taskName);
  const spPs = psEscape(scriptPath);
  const year = fireAt.getFullYear();
  const month = fireAt.getMonth() + 1; // getMonth() is 0-based
  const day = fireAt.getDate();
  const hour = fireAt.getHours();
  const minute = fireAt.getMinutes();
  return [
    `$ErrorActionPreference = 'Stop'`,
    `try {`,
    `  $at = Get-Date -Year ${year} -Month ${month} -Day ${day} -Hour ${hour} -Minute ${minute} -Second 0`,
    `  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${spPs}"'`,
    `  $trigger = New-ScheduledTaskTrigger -Once -At $at`,
    `  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries`,
    `  Register-ScheduledTask -TaskName '${tnPs}' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null`,
    `} catch {`,
    `  Write-Error $_.Exception.Message`,
    `  exit 1`,
    `}`,
  ].join('\n');
}

function runRegister(args) {
  const [flagPathRaw, hoursRaw, actionRaw, resumePromptRaw] = args;
  if (!flagPathRaw || !hoursRaw) {
    fail('Usage: register <flag-path> <hours> [shutdown|notify|resume] [resume-prompt]');
  }
  const hours = Number(hoursRaw);
  if (!Number.isFinite(hours) || hours < 0.1 || hours > MAX_HOURS) {
    fail(`hours must be 0.1..${MAX_HOURS}`);
  }
  const action = actionRaw || 'shutdown';
  if (action !== 'shutdown' && action !== 'notify' && action !== 'resume') {
    fail("action must be 'shutdown', 'notify' or 'resume'");
  }
  const resumePrompt = resumePromptRaw || '';
  if (action === 'resume' && !resumePrompt) {
    fail("action 'resume' requires a resume-prompt argument");
  }
  const flagPath = path.resolve(flagPathRaw);
  // notify/resume drop a visible marker next to the flag; same dir, fixed name.
  const stalledPath = path.join(path.dirname(flagPath), 'AUTONOMOUS-STALLED.txt');
  // resume mode: a one-per-run relaunch guard + the working dir for the fresh
  // session (both computed here, on Windows, and passed to the pure builder).
  const recoveryFlagPath = path.join(path.dirname(flagPath), 'AUTONOMOUS-RECOVERY.flag');
  const workingDir = path.dirname(flagPath);

  // Clean up a previous watchdog FOR THIS PROJECT ONLY (same flagPath).
  // Parallel autonomous sessions in other projects keep their watchdogs —
  // the old global "only one active at a time" takeover deleted the sibling
  // session's task and let its sentinel shadow ours (2026-07-05 incident).
  removeRegistrationsFor(flagPath);

  // A registration starts a new run: the done-flag and the one-shot relaunch
  // guard of an earlier run in this directory would otherwise disarm the new
  // watchdog from its first second (flag present → "no action") and make the
  // resume scan skip the new run as finished.
  for (const stale of [flagPath, recoveryFlagPath]) {
    try { fs.unlinkSync(stale); } catch { /* absent */ }
  }

  const taskName = `${TASK_PREFIX}-${Date.now()}`;
  const fireAt = new Date(Date.now() + hours * 3600_000);

  // Write a separate PowerShell script — robust escaping, self-deletes after run.
  const scriptPath = path.join(os.tmpdir(),
    `claude-autonomous-watchdog-${Date.now()}.ps1`);
  // BOM: Windows PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so a non-ASCII
  // character (the em dashes in the log lines) turns into a quote and the whole
  // script fails to parse — no shutdown, no busy guard, no self-removal.
  fs.writeFileSync(scriptPath,
    '﻿' + buildRecoveryScript({
      action, hours, flagPath, stalledPath, recoveryFlagPath, workingDir, resumePrompt, taskName,
      // The run that registers this task is the one it watches.
      sessionId: currentSessionId(),
    }), 'utf8');

  // Register via the PowerShell ScheduledTasks module rather than `schtasks /SD /ST`:
  // the trigger time is passed as a real DateTime, so it is culture-agnostic and
  // does not break on non-US locales (see buildRegisterPsCommand).
  const psCommand = buildRegisterPsCommand({ taskName, scriptPath, fireAt });
  const result = spawnSync('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand],
    { ...SPAWN_OPTS, timeout: REGISTER_TIMEOUT_MS });

  if (result.status !== 0) {
    // No task means no use for its script. A timed-out Register call may
    // still land a task: without its script it does nothing when it fires,
    // and the session-start reap removes it afterwards.
    try { fs.unlinkSync(scriptPath); } catch { /* ignore */ }
    const why = result.error ? result.error.message : (result.stderr || result.stdout || '').trim();
    fail(`watchdog task registration failed: ${why}`);
  }

  fs.writeFileSync(sentinelFileFor(taskName), JSON.stringify({
    taskName,
    flagPath,
    scriptPath,
    fireAt: fireAt.toISOString(),
    hours,
    action,
    sessionId: currentSessionId(),
    ...(action === 'resume' ? { resumePrompt } : {}),
  }, null, 2));

  ok({ taskName, flagPath, fireAt: fireAt.toISOString(), scriptPath, action });
}

function runFlag(args) {
  const [flagPathRaw] = args;
  let flagPath;
  if (flagPathRaw) {
    flagPath = path.resolve(flagPathRaw);
  } else {
    // No path supplied → resolve THIS session's sentinel. With parallel
    // autonomous sessions there are several sentinels; writing the flag into
    // a foreign project would mute that session's watchdog, so ambiguity is
    // a hard failure, never a guess.
    const { match, candidates } = pickSentinel(listSentinels(), process.cwd());
    if (!match) {
      if (!candidates.length) {
        fail('No flag-path supplied and no sentinel found ' +
          '(call register first, or pass an explicit path).');
      }
      fail('No watchdog sentinel matches this session and directory ' +
        'unambiguously (other or parallel autonomous sessions) — pass the flag ' +
        'path explicitly. Candidates: ' +
        candidates.map((c) => c.data.flagPath).join(' | '));
    }
    flagPath = match.data.flagPath;
  }
  fs.mkdirSync(path.dirname(flagPath), { recursive: true });
  fs.writeFileSync(flagPath, JSON.stringify({
    doneAt: new Date().toISOString(),
    note: 'Autonomous session reached completion (Step 8c).',
  }, null, 2));
  // The flag disarms the watchdog; its task would only log "no action" when
  // it fires, so it goes now instead of piling up in Task Scheduler (#544).
  ok({ flagPath, unregistered: removeRegistrationsFor(flagPath) });
}

function resolveSentinelOrFail(sentinels, what) {
  const { match, candidates } = pickSentinel(sentinels, process.cwd());
  if (match) return match;
  if (!candidates.length) return null;
  fail(`No watchdog sentinel matches this session and directory ` +
    `unambiguously (other or parallel autonomous sessions) — pass the ${what} ` +
    `explicitly. Candidates: ` +
    candidates.map((c) => `${c.data.taskName} → ${c.data.flagPath}`).join(' | '));
}

function runUnregister(args) {
  let taskName = args[0];
  const sentinels = listSentinels();
  let sentinel = null;
  if (taskName) {
    sentinel = sentinels.find((s) => s.data.taskName === taskName) || null;
  } else {
    sentinel = resolveSentinelOrFail(sentinels, 'task name');
    if (!sentinel) ok({ skipped: true, reason: 'no sentinel' });
    taskName = sentinel.data.taskName;
  }

  // Reject task names that don't match our prefix — protects against a
  // tampered sentinel pointing at unrelated scheduled tasks.
  if (!isValidWatchdogTaskName(taskName)) {
    fail(`Refusing to delete task with unexpected name format: ${taskName}`);
  }

  const result = spawnSync('schtasks.exe',
    ['/Delete', '/TN', taskName, '/F'], SPAWN_OPTS);

  // Not-found is acceptable — the task may have already fired or never existed.
  const notFound = taskNotFound(result);
  if (result.status !== 0 && !notFound) {
    fail(`schtasks /Delete failed: ${(result.stderr || result.stdout || '').trim()}`);
  }

  // Best-effort cleanup of helper script + sentinel (only this registration's)
  if (sentinel?.data.scriptPath &&
      isValidWatchdogScriptPath(sentinel.data.scriptPath) &&
      fs.existsSync(sentinel.data.scriptPath)) {
    try { fs.unlinkSync(sentinel.data.scriptPath); } catch { /* ignore */ }
  }
  if (sentinel) {
    try { fs.unlinkSync(sentinel.file); } catch { /* ignore */ }
  }

  ok({ taskName, deleted: !notFound });
}

function runStatus(args) {
  let taskName = args[0];
  const sentinels = listSentinels();
  let sentinel = null;
  if (taskName) {
    sentinel = sentinels.find((s) => s.data.taskName === taskName) || null;
  } else {
    sentinel = resolveSentinelOrFail(sentinels, 'task name');
    if (!sentinel) ok({ active: false, reason: 'no sentinel' });
    taskName = sentinel.data.taskName;
  }
  const result = spawnSync('schtasks.exe',
    ['/Query', '/TN', taskName], SPAWN_OPTS);
  ok({
    taskName,
    active: result.status === 0,
    fireAt: sentinel?.data.fireAt,
    flagPath: sentinel?.data.flagPath,
  });
}

// --- CLI entry (skipped when require()'d by tests) ---
if (require.main === module) {
  if (process.platform !== 'win32') {
    ok({ skipped: true, reason: 'non-windows platform' });
  }
  const [, , subcmd, ...args] = process.argv;
  if (subcmd === 'register') runRegister(args);
  else if (subcmd === 'flag') runFlag(args);
  else if (subcmd === 'unregister') runUnregister(args);
  else if (subcmd === 'status') runStatus(args);
  else if (subcmd === 'reap') runReap(args);
  else {
    fail(`Unknown subcommand: ${subcmd || '(empty)'}. ` +
      `Use: register | flag | unregister | status | reap`);
  }
}

module.exports = {
  GRACE_HOURS,
  listSentinels,
  quoteWinArg,
  shimSafePrompt,
  buildRegisterPsCommand,
  buildRecoveryScript,
  buildReapQueryPs,
  classifyWatchdogTasks,
  scriptPathFromArgs,
  reapDue,
  isValidWatchdogTaskName,
  isValidWatchdogScriptPath,
  pickSentinel,
  removeRegistrationsFor,
  sentinelFileFor,
};
