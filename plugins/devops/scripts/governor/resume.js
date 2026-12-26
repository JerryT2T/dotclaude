/**
 * @module governor/resume
 * @description Resume a session that ended while its deferred command waited (#1295).
 *   The governor still never runs a deferred command itself (queue.js). When an
 *   entry turns `ready` and the session that deferred it is no longer alive, the
 *   watcher starts that session ONCE again, headless (`claude -p --resume <id>`),
 *   with a prompt naming the command. The resumed session re-runs it under its
 *   normal permissions; its SessionStart / UserPromptSubmit hooks register it and
 *   inject the ready entries as usual. Never while the session is live, never for
 *   an entry whose session the governor never saw registered (no proof it ended),
 *   never twice (`resumedAt` is written before the spawn), never past
 *   `resume.maxAgeMs` after the deferral. Off with `"resume": { "enabled": false }`
 *   in governor/config.json. Decisions are pure; the spawn is injectable.
 *   A `pause` entry (queue.js, #1428) resumes the same way with its note instead of a command.
 *   runs.js keeps one headless run per session and hands over to a session somebody opens meanwhile.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Runs = require('./runs');

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/**
 * @param {object} e queue entry
 * @param {number} now
 * @param {object} cfg merged governor config
 * @param {Set<string>} liveIds session ids with a live (or not yet judged) record
 */
function shouldResume(e, now, cfg, liveIds) {
  const r = cfg.resume || {};
  if (!r.enabled || !e || e.status !== 'ready' || e.resumedAt) return false;
  if (e.wokenAt) return false;
  if (!e.sessionId || !SAFE_ID.test(e.sessionId) || !e.registered) return false;
  if (liveIds.has(e.sessionId)) return false;
  if (now - (e.created_at || 0) > r.maxAgeMs) return false;
  return true;
}

/**
 * #1386: a ready entry whose session is live but idle (turn ended, nobody `wait`ing) is woken once.
 * `turn` is turn.readTurn, `waiter` true while a fresh `cli.js wait` holds the entry. Both the ready
 * state, the idle state and the session transcript must be older than resume.wakeGraceMs: a `wait` admits within seconds and
 * its own notification wakes the session, a Stop blocked by another hook continues the turn.
 */
function shouldWake(e, now, cfg, liveIds, turn, waiter, transcriptMtime) {
  const r = cfg.resume || {};
  if (!r.enabled || !r.wake || !e || e.status !== 'ready' || e.resumedAt || e.wokenAt) return false;
  if (!e.sessionId || !SAFE_ID.test(e.sessionId) || !e.registered || !liveIds.has(e.sessionId)) return false;
  if (!turn || turn.turnRunning !== false || waiter) return false;
  // Its own background work still runs: the end of that work wakes the session. A headless second copy
  // finds those tasks missing and writes them into the shared transcript as stopped, and the finish
  // notification never reached the session (2026-12-21: a test campaign lay finished for four hours).
  if (turn.pending > 0) return false;
  const grace = Number.isFinite(r.wakeGraceMs) ? r.wakeGraceMs : 300000;
  // Stop also fires when another Stop hook blocks and the turn continues: a transcript written within
  // the grace says the session still works. No transcript found = no proof of idleness = no wake.
  if (!Number.isFinite(transcriptMtime) || now - transcriptMtime < grace) return false;
  if (now - (turn.at || 0) < grace || now - (Number.isFinite(e.readyAt) ? e.readyAt : now) < grace) return false;
  return now - (e.created_at || 0) <= r.maxAgeMs;
}

/** mtime (ms) of the session transcript `<claude home>/projects/<project>/<id>.jsonl`, or null when none is found. */
function transcriptMtime(sessionId, claudeHome = path.join(require('os').homedir(), '.claude')) {
  if (!SAFE_ID.test(String(sessionId || ''))) return null;
  let best = null;
  try {
    const root = path.join(claudeHome, 'projects');
    for (const d of fs.readdirSync(root)) {
      try {
        const m = fs.statSync(path.join(root, d, `${sessionId}.jsonl`)).mtimeMs;
        if (best === null || m > best) best = m;
      } catch { /* not in this project */ }
    }
  } catch { /* no projects dir */ }
  return best;
}

/** What a headless run must not do: work that outlasts it dies with it, and nobody hears about it. */
const LASTING = 'Work you start here ends with this run: wait for a long command in this run instead of leaving it in the background. '
  + 'Cannot go on because of the load → register a pause (governor `cli.js pause --note "<what is left>"`) and say so in your report. ';

function pausePrompt(e, ended) {
  const at = new Date(e.created_at || Date.now());
  const when = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const tree = e.branch ? ` It was paused on branch ${e.branch}@${String(e.head || '').slice(0, 8)}: check that the tree still matches first.` : '';
  return `[governor ${ended ? 'resume' : 'wake'}] At ${when} you paused your own work (${e.reason || 'load'})${ended ? ' and this session ended meanwhile' : ''}. What was left:\n`
    + `  ${e.note}\n`
    + `The reason for the pause is gone, so the governor started this session once more, headless.${tree}\n`
    + `Continue that work and finish the task as you would have. ${LASTING}`
    + 'Nobody can answer a question in this run: a step that needs a decision or an approval stays open and goes into your report. '
    + 'If this session reports to a thread or chat and its tools are here, report there as usual; '
    + 'if they are missing, make your final reply that report: the session\'s next prompt relays it to the person.';
}

function wakePrompt(e) {
  if (e.type === 'pause') return pausePrompt(e, false);
  return `[governor wake] Your deferred command can run now and your turn had ended, so nothing was waiting for it:\n  ${e.command}\n`
    + 'Resources are free again. Re-run it unchanged (check the tree still matches the branch it was deferred on), then continue the work that waited for it. '
    + LASTING
    + 'Nobody can answer a question in this run: a step that needs a decision stays open and goes into your report.';
}

function resumePrompt(e) {
  if (e.type === 'pause') return pausePrompt(e, true);
  const at = new Date(e.created_at || Date.now());
  const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const tree = e.branch ? ` It was deferred on branch ${e.branch}@${String(e.head || '').slice(0, 8)}: check that the tree still matches before you run it.` : '';
  return `[governor resume] At ${hhmm} the load governor deferred this command of yours, and this session ended while it waited:\n`
    + `  ${e.command}\n`
    + `The resources are free again, so the governor started this session once more, headless.${tree}\n`
    + 'Continue the work that waited for this command: re-run it unchanged, then finish the task as you would have. '
    + LASTING
    + 'Nobody can answer a question in this run: a step that needs a decision or an approval stays open and goes into your report. '
    + 'If this session reports to a thread or chat and its tools are here, report there as usual; '
    + 'if they are missing, make your final reply that report: the session\'s next prompt relays it to the person.';
}

/** Environment for the child: no markers of the session that started the watcher. */
function childEnv(env = process.env) {
  const out = { ...env };
  for (const k of Object.keys(out)) if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || k.startsWith('CLAUDE_CODE_')) delete out[k];
  return out;
}

/**
 * The executable to start. A detached `cmd.exe /c claude …` exited 1 without a line of output and
 * never ran the turn (2026-12-07, the first live resume), while the same claude.exe started directly
 * ran it: on Windows resolve the command to a real .exe on PATH and start it without a shell. Only a
 * .cmd/.bat shim (npm install) still needs the shell.
 * @returns {{file:string, shell:boolean}|null}
 */
function resolveCommand(cmd, deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return { file: cmd, shell: false };
  if (/\.exe$/i.test(cmd) && path.isAbsolute(cmd)) return { file: cmd, shell: false };
  let hits = [];
  try {
    const where = deps.where || ((c) => require('child_process').execFileSync('where.exe', [c], { encoding: 'utf8', windowsHide: true, timeout: 5000 }));
    hits = String(where(cmd) || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch { return null; }
  const exe = hits.find((h) => /\.exe$/i.test(h));
  if (exe) return { file: exe, shell: false };
  const shim = hits.find((h) => /\.(cmd|bat)$/i.test(h));
  // The shell gets one string: C:\Users\Max Muster\…\claude.cmd needs its quotes.
  return shim ? { file: /^[\w:\\.-]+$/.test(shim) ? shim : `"${shim}"`, shell: true } : null;
}

/**
 * `<resume.command> -p --resume <id>` in cwd, prompt on stdin, output to governor/logs/resume-<id>.log.
 * One run per session at a time (runs.js); `capped` counts it toward resume.maxPerSession.
 */
function spawnSession({ sessionId, cwd, prompt, why, capped = false }, cfg, p, deps = {}) {
  if (process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN === '1') return { ok: false, why: 'no-spawn' };
  if (!SAFE_ID.test(String(sessionId || ''))) return { ok: false, why: 'bad-session-id' };
  if (!cwd || !fs.existsSync(cwd)) return { ok: false, why: 'cwd-missing' };
  const bin = resolveCommand(cfg.resume.command);
  if (!bin) return { ok: false, why: 'command-not-found' };
  const spawn = deps.spawn || require('child_process').spawn;
  const { HEADLESS_ENV } = require('../../hooks/lib/title-pending');
  fs.mkdirSync(p.logs, { recursive: true });
  const logFile = path.join(p.logs, `resume-${sessionId}.log`);
  const startedAt = Date.now();
  const claim = Runs.claimRun(p, { sessionId, why, cwd, logFile, capped }, cfg, startedAt);
  if (!claim.ok) return claim;
  let offset = 0;
  try { offset = fs.statSync(logFile).size; } catch { /* first run */ }
  const out = fs.openSync(logFile, 'a');
  // The marker tells the hooks that this run has no Desktop app tools: a title it cannot set is kept (#1375).
  // Only safe tokens reach the command line (the id is checked); the prompt goes over stdin.
  const child = spawn(bin.file, ['-p', '--resume', sessionId], {
    cwd, detached: true, stdio: ['pipe', out, out], windowsHide: true, shell: bin.shell,
    env: { ...childEnv(), [HEADLESS_ENV]: '1' },
  });
  // The exit code lands in the log: an empty log used to hide a run that never happened.
  child.on('exit', (code) => { Runs.endRun(p, sessionId, startedAt, Date.now(), code); try { fs.appendFileSync(logFile, `\n[resume exit ${code}]\n`); } catch { /* best effort */ } });
  child.on('error', () => Runs.endRun(p, sessionId, startedAt));
  if (child.pid) Runs.patchRun(p, sessionId, { pid: child.pid });
  if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(prompt); }
  child.unref();
  try { fs.closeSync(out); } catch { /* the child holds its own handle */ }
  recordReport(p, sessionId, { logFile, offset, at: Date.now() });
  return { ok: true, pid: child.pid };
}

/*
 * The headless run's report (2026-12-19). A resumed Claude Projects / Remote Control session has no
 * thread tools in `-p`, so its final reply only lands in the log: the tests ran, the branch was
 * pushed, and the person saw nothing until they asked why the work never continued. The spawn leaves
 * a marker (log + offset); the session's next prompt takes the report once and hands it to Claude
 * (prompt.governor.resume), which relays it where the person can see it.
 */
const REPORT_WAIT_MS = 2 * 3600000;
const REPORT_MAX_CHARS = 2000;

function reportDir(p) { return path.join(p.home, 'reports'); }

/** An earlier report not relayed yet keeps its offset: two headless runs in a row are relayed together. */
function recordReport(p, sessionId, rec) {
  try {
    const file = path.join(reportDir(p), `${sessionId}.json`);
    let prev = null;
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none pending */ }
    if (prev && prev.logFile === rec.logFile && Number.isFinite(prev.offset)) rec = { ...rec, offset: prev.offset };
    fs.mkdirSync(reportDir(p), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rec));
  } catch { /* advisory: only the relay of the report is lost */ }
}

/**
 * Take the unrelayed report of a headless run of `sessionId`, once. Null while the run still works
 * (its record says so, or no exit line yet and under REPORT_WAIT_MS), when nothing is pending, or when the run printed nothing.
 * @returns {{at:number, text:string}|null}
 */
function takeReport(p, sessionId, now = Date.now()) {
  if (!SAFE_ID.test(String(sessionId || ''))) return null;
  const file = path.join(reportDir(p), `${sessionId}.json`);
  let rec;
  try { rec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  let log = '';
  try { log = fs.readFileSync(rec.logFile, 'utf8').slice(rec.offset || 0); } catch { /* gone: nothing to relay */ }
  const run = Runs.readRun(p, sessionId);
  if (Runs.isActive(run, now)) return null; // an exit line of an earlier run says nothing about this one
  // A run whose process is gone has ended, also when the watcher that would write the exit line was replaced.
  const exited = Boolean(run && run.pid) || /\[resume exit [^\]]*\]/.test(log);
  if (!exited && now - (rec.at || 0) < REPORT_WAIT_MS) return null;
  try { fs.unlinkSync(file); } catch { /* another prompt took it */ return null; }
  let text = log.split(/\[resume exit [^\]]*\]/).map((t) => t.trim()).filter(Boolean).join('\n\n');
  if (text.length > REPORT_MAX_CHARS) text = `…${text.slice(-REPORT_MAX_CHARS)}`;
  return text ? { at: rec.at || 0, text } : null;
}

/** Wake a live idle session: same transport as the resume (`claude -p --resume`), other prompt. */
const reasonOf = (e) => (e.type === 'pause' ? `to continue paused work: ${String(e.note).slice(0, 120)}` : `to re-run a deferred command: ${String(e.command).slice(0, 120)}`);

function spawnWake(e, cfg, p) {
  return spawnSession({ sessionId: e.sessionId, cwd: e.cwd, prompt: wakePrompt(e), why: reasonOf(e), capped: true }, cfg, p);
}

/** Default spawn for a governor queue entry. */
function spawnResume(e, cfg, p) {
  return spawnSession({ sessionId: e.sessionId, cwd: e.cwd, prompt: resumePrompt(e), why: reasonOf(e), capped: true }, cfg, p);
}

/** First caller for `key` wins (file created with 'wx'); every later one gets false. */
function claimOnce(dir, key) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, String(key).replace(/[^A-Za-z0-9_.-]/g, '-')), String(Date.now()), { flag: 'wx' });
    return true;
  } catch { return false; }
}

/** The session has a governor record whose Claude process still runs (a resume already happened, or it lives). */
function sessionLive(p, sessionId) {
  const S = require('./state');
  const rec = S.readJson(path.join(p.sessions, `${sessionId}.json`), null);
  return Boolean(rec && rec.claudePid && S.isAlive(rec.claudePid));
}

function conceptPrompt({ version, action }) {
  const what = [version ? `round ${version}` : '', action ? `action "${action}"` : ''].filter(Boolean).join(', ');
  return `[concept resume] A decision was submitted on your open concept page${what ? ` (${what})` : ''} after this session had ended, `
    + 'so the concept watcher started this session once more, headless. Read the pending submission back and continue the concept '
    + 'as auto-concept says (the SessionStart notice names it). Nobody can answer a question in this run: a step that needs a '
    + 'decision or an approval stays open and goes into your report. If this session reports to a thread or chat and its tools are here, report there as usual; '
    + 'if they are missing, make your final reply that report: the session\'s next prompt relays it to the person.';
}

/**
 * #1295, concept side: the owner of a concept watcher is gone and a submission waits. Resume the owning
 * session once per (session, round): off with resume.enabled false, never when its id is unknown or
 * unsafe, never when a live process of that session is registered (someone already brought it back).
 * @returns {{ok:boolean, why?:string}}
 */
function resumeConcept({ sessionId, cwd, version, action }, deps = {}) {
  const { paths, loadConfig } = require('./config');
  const p = deps.p || paths();
  const cfg = deps.cfg || loadConfig(p);
  if (!cfg.resume || !cfg.resume.enabled) return { ok: false, why: 'disabled' };
  if (!sessionId || !SAFE_ID.test(sessionId)) return { ok: false, why: 'no-session' };
  if ((deps.sessionLive || sessionLive)(p, sessionId)) return { ok: false, why: 'session-live' };
  if (Runs.isActive(Runs.readRun(p, sessionId))) return { ok: false, why: 'already-running' }; // before the claim: this round stays open
  if (!(deps.claimOnce || claimOnce)(path.join(p.home, 'resumed'), `concept-${sessionId}-${version || 0}`)) return { ok: false, why: 'already-resumed' };
  return (deps.spawn || spawnSession)({ sessionId, cwd, prompt: conceptPrompt({ version, action }), why: 'to read a submitted concept page' }, cfg, p);
}

/** An entry a resume may still serve once it turns ready: the watcher stays for it after the last session ended. */
function awaitsResume(e, now, cfg) {
  const r = cfg.resume || {};
  return Boolean(r.enabled && e && !e.resumedAt && !e.wokenAt && e.registered && e.sessionId && SAFE_ID.test(e.sessionId)
    && e.cwd && now - (e.created_at || 0) <= r.maxAgeMs);
}

module.exports = { awaitsResume, transcriptMtime, recordReport, takeReport, shouldResume, shouldWake, wakePrompt, spawnWake, resumePrompt, childEnv, resolveCommand, spawnSession, spawnResume, claimOnce, sessionLive, conceptPrompt, resumeConcept };
