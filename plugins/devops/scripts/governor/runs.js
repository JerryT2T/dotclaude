/**
 * @module governor/runs
 * @description One record per session of its headless run (`claude -p --resume <id>`, resume.js), #1428:
 *   `governor/runs/<sessionId>.json` {sessionId, pid, startedAt, why, cwd, logFile, starts[], endedAt?, code?, takenOver?, notified?}.
 *   It keeps two processes from working on one session id:
 *   - `claimRun` is the lock: a second spawn for the session is refused while the first run lives, and after
 *     `resume.maxPerSession` governor resumes within `resume.maxAgeMs`.
 *   - `takeOver` runs in the hooks of a session somebody opened or prompted (ss.governor.attach,
 *     prompt.governor.resume): it ends a headless run that still works and leaves a note on what that run
 *     did, which the next prompt hands to Claude (`takeNote`).
 *   A pid alone is never trusted (it may be reused): the process is ended only when its command line is
 *   this session's `-p --resume <id>`. When that cannot be read, nothing is ended and the note says so.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const S = require('./state');

const SAFE_ID = /^[A-Za-z0-9_-]+$/;
const CLAIM_MS = 60000; // a claim whose spawn never recorded a pid is void after this
const QUERY_MS = 6000;
const JOURNAL_BYTES = 4 * 1024 * 1024;
const JOURNAL_LINES = 12;

const runsDir = (p) => path.join(p.home, 'runs');
const runFile = (p, id) => path.join(runsDir(p), `${id}.json`);
const noteFile = (p, id) => path.join(runsDir(p), `${id}.note`);

function readRun(p, id) {
  if (!SAFE_ID.test(String(id || ''))) return null;
  const r = S.readJson(runFile(p, id), null);
  return r && r.sessionId === id ? r : null;
}

/** The run still works, as far as its record and pid tell. */
function isActive(run, now = Date.now(), alive = S.isAlive) {
  if (!run || run.endedAt) return false;
  return run.pid ? alive(run.pid) : now - (run.startedAt || 0) < CLAIM_MS;
}

/** Governor resumes of this session inside the resume window. */
function recentStarts(run, now, maxAgeMs) {
  return ((run && run.starts) || []).filter((t) => now - t < maxAgeMs);
}

/** The session used up its governor resumes for this window: another pause or deferral would not bring it back. */
function isCapped(p, id, cfg, now = Date.now()) {
  const r = (cfg && cfg.resume) || {};
  return Number.isFinite(r.maxPerSession) && recentStarts(readRun(p, id), now, r.maxAgeMs || 6 * 3600000).length >= r.maxPerSession;
}

/**
 * Claim the session's one headless run before the spawn.
 * @param {{sessionId:string, why?:string, cwd?:string, logFile?:string, capped?:boolean}} o capped: counts toward resume.maxPerSession
 * @returns {{ok:boolean, why?:string}}
 */
function claimRun(p, o, cfg, now = Date.now(), alive = S.isAlive) {
  const r = (cfg && cfg.resume) || {};
  const lock = `${runFile(p, o.sessionId)}.claim`;
  try {
    fs.mkdirSync(runsDir(p), { recursive: true });
    const st = fs.statSync(lock, { throwIfNoEntry: false });
    if (st && now - st.mtimeMs > CLAIM_MS) S.removeFile(lock);
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' }); // governor and concept watcher may spawn at the same moment
  } catch { return { ok: false, why: 'already-running' }; }
  try {
    const prev = readRun(p, o.sessionId);
    if (isActive(prev, now, alive)) return { ok: false, why: 'already-running' };
    if (o.capped && isCapped(p, o.sessionId, cfg, now)) return { ok: false, why: 'resume-cap' };
    const starts = recentStarts(prev, now, r.maxAgeMs || 6 * 3600000);
    S.writeJson(runFile(p, o.sessionId), {
      sessionId: o.sessionId, pid: null, startedAt: now, why: o.why || null, cwd: o.cwd || null, logFile: o.logFile || null,
      starts: o.capped ? [...starts, now] : starts,
    });
    return { ok: true };
  } finally { S.removeFile(lock); }
}

function patchRun(p, id, fields) {
  const cur = readRun(p, id);
  if (cur) try { S.writeJson(runFile(p, id), { ...cur, ...fields }); } catch { /* advisory */ }
}

/** The child of `startedAt` ended; a newer run's record is left alone. */
function endRun(p, id, startedAt, now = Date.now(), code = null) {
  const cur = readRun(p, id);
  if (cur && !cur.endedAt && cur.startedAt === startedAt) patchRun(p, id, { endedAt: now, code });
}

/** Command line of a pid: a string, '' when no such process, null when it could not be read in time. */
function commandLine(pid, timeout = QUERY_MS) {
  const { execFileSync } = require('child_process');
  const opt = { encoding: 'utf8', timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    if (process.platform === 'win32') {
      return String(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}').CommandLine`], opt)).trim();
    }
    return String(execFileSync('ps', ['-o', 'args=', '-p', String(Number(pid))], opt)).trim();
  } catch (e) { return process.platform !== 'win32' && e && e.status === 1 ? '' : null; }
}

/** Whether a command line is the headless run of this session. */
function isRunOf(cmd, id) {
  const t = String(cmd || '').replace(/["']/g, ' ').split(/\s+/);
  return t.includes('-p') && t.some((x, i) => x === '--resume' && t[i + 1] === id);
}

/** End the run and what it started. */
function killTree(pid) {
  try {
    if (process.platform === 'win32') require('child_process').execFileSync('taskkill.exe', ['/PID', String(Number(pid)), '/T', '/F'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
    else { try { process.kill(-pid, 'SIGTERM'); } catch { process.kill(pid, 'SIGTERM'); } }
  } catch { /* judged by isAlive below */ }
}

const cut = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** What the session's transcript records since `since`: background work, commands and files, newest last. */
function journal(transcript, since) {
  if (!transcript) return [];
  let text = '';
  try {
    const size = fs.statSync(transcript).size;
    const len = Math.min(size, JOURNAL_BYTES);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(transcript, 'r');
    try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
    text = buf.toString('utf8');
  } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!(Date.parse(e.timestamp) >= since) || !e.message || !Array.isArray(e.message.content)) continue;
    for (const c of e.message.content) {
      if (!c || c.type !== 'tool_use') continue;
      const i = c.input || {};
      let row = null;
      if (typeof i.command === 'string') row = `${i.run_in_background ? 'background command' : 'command'}: ${cut(i.command, 160)}`;
      else if (c.name === 'Agent' || c.name === 'Task') row = `agent: ${cut(i.description, 120)}`;
      else if (/^(Edit|Write|NotebookEdit)$/.test(c.name)) row = `changed ${cut(i.file_path || i.notebook_path, 200)}`;
      if (row && !out.includes(row)) out.push(row);
    }
  }
  // Background work and changed files matter most when the list is long.
  if (out.length <= JOURNAL_LINES) return out;
  const key = out.filter((r) => !r.startsWith('command:'));
  const rest = out.filter((r) => r.startsWith('command:'));
  const keep = new Set([...key.slice(-JOURNAL_LINES), ...rest.slice(-Math.max(0, JOURNAL_LINES - key.length))]);
  return [`(${out.length - keep.size} more not listed)`, ...out.filter((r) => keep.has(r))];
}

const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

function noteText(run, { ended, rows }) {
  const lead = `[governor] A headless copy of THIS session was at work since ${hhmm(run.startedAt)}${run.why ? ` (${run.why})` : ''}. `;
  const state = ended
    ? 'It was ended just now, so only this process works on the session; background work it had started ended with it. '
      + 'This is newer than any note that the previous process had already ended.'
    : `It may STILL RUN (process ${run.pid}): it could not be identified or ended. Until it is gone, change none of its files; tell the person.`;
  const did = rows.length ? `\nWhat it did:\n${rows.map((r) => `  - ${r}`).join('\n')}` : '\nIts transcript names no command or changed file.';
  return `${lead}${state}${did}\nCheck the files and results it left before you repeat a step, and tell the person in one line what happened.`;
}

/**
 * Somebody opened or prompted the session: end a headless run of it that still works.
 * Never from inside a headless run, never this process itself.
 * `atStart` (SessionStart, 5 s for the whole hook): a shorter look, and an unreadable command line is left to the
 * first prompt, which has the time to look again before it warns.
 * @returns {{ended:boolean}|null} null: nothing was running
 */
function takeOver(p, id, { transcript = null, atStart = false, now = Date.now(), env = process.env, alive = S.isAlive, cmdOf = commandLine, kill = killTree } = {}) {
  if (require('../../hooks/lib/title-pending').isHeadless(env)) return null;
  const run = readRun(p, id);
  if (!run || !run.pid || !isActive(run, now, alive)) return null;
  if (run.pid === Number(env.CLAUDE_PID) || run.pid === process.pid || run.pid === process.ppid) return null;
  const cmd = cmdOf(run.pid, atStart ? 2000 : QUERY_MS);
  if (cmd === null && atStart) return { ended: false };
  if (cmd !== null && !isRunOf(cmd, id)) { patchRun(p, id, { endedAt: now }); return null; } // gone, the pid is someone else's
  const rows = journal(transcript, run.startedAt);
  const say = (ended) => { try { fs.writeFileSync(noteFile(p, id), noteText(run, { ended, rows })); } catch { /* the note is lost */ } };
  let ended = false;
  if (cmd !== null) {
    // Note and mark first: a hook cut off by its time budget must never end a run that nobody hears about.
    say(true);
    patchRun(p, id, { takenOver: true });
    kill(run.pid);
    ended = !alive(run.pid);
  }
  if (ended) patchRun(p, id, { endedAt: now });
  else {
    if (!run.warned) say(false); else S.removeFile(noteFile(p, id)); // said once
    patchRun(p, id, { takenOver: false, warned: true });
  }
  // The report relay waits for this line; without it the marker blocks for two hours.
  if (ended && run.logFile) try { fs.appendFileSync(run.logFile, '\n[resume exit taken-over]\n'); } catch { /* best effort */ }
  return { ended };
}

/** The takeover note for the next prompt, once. */
function takeNote(p, id) {
  if (!SAFE_ID.test(String(id || ''))) return null;
  try {
    const text = fs.readFileSync(noteFile(p, id), 'utf8');
    fs.unlinkSync(noteFile(p, id));
    return text || null;
  } catch { return null; }
}

function listRuns(p) { return S.readDir(runsDir(p)).map((x) => x.data).filter((r) => r && r.sessionId); }

/** Runs that ended by themselves and that nobody was told about yet. */
function unannounced(p, now = Date.now(), maxAgeMs = 6 * 3600000, alive = S.isAlive) {
  return listRuns(p).filter((r) => r.pid && !r.notified && !r.takenOver && now - (r.startedAt || 0) < maxAgeMs && !isActive(r, now, alive));
}

/** "dotclaude" for P:/Projects/dotclaude/.claude/worktrees/x: a worktree's own folder name says nothing. */
function projectName(cwd) {
  const t = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return path.posix.basename(t.split('/.claude/worktrees/')[0]) || 'a project';
}

/** A run still at work: its end must be recorded and announced by the watcher that spawned it. */
function anyActive(p, now = Date.now(), maxAgeMs = 6 * 3600000, alive = S.isAlive) {
  return listRuns(p).some((r) => now - (r.startedAt || 0) < maxAgeMs && isActive(r, now, alive));
}

module.exports = { anyActive, isCapped, runsDir, readRun, isActive, claimRun, patchRun, endRun, isRunOf, commandLine, killTree, journal, takeOver, takeNote, unannounced, projectName };
