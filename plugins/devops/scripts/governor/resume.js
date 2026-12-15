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
 */
'use strict';

const fs = require('fs');
const path = require('path');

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
  if (!e.sessionId || !SAFE_ID.test(e.sessionId) || !e.registered) return false;
  if (liveIds.has(e.sessionId)) return false;
  if (now - (e.created_at || 0) > r.maxAgeMs) return false;
  return true;
}

function resumePrompt(e) {
  const at = new Date(e.created_at || Date.now());
  const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  const tree = e.branch ? ` It was deferred on branch ${e.branch}@${String(e.head || '').slice(0, 8)}: check that the tree still matches before you run it.` : '';
  return `[governor resume] At ${hhmm} the load governor deferred this command of yours, and this session ended while it waited:\n`
    + `  ${e.command}\n`
    + `The resources are free again, so the governor started this session once more, headless.${tree}\n`
    + 'Continue the work that waited for this command: re-run it unchanged, then finish the task as you would have. '
    + 'Nobody can answer a question in this run: a step that needs a decision or an approval stays open and goes into your report. '
    + 'If this session reports to a thread or chat and its tools are here, report there as usual.';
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
  return shim ? { file: shim, shell: true } : null;
}

/** `<resume.command> -p --resume <id>` in cwd, prompt on stdin, output to governor/logs/resume-<id>.log. */
function spawnSession({ sessionId, cwd, prompt }, cfg, p, deps = {}) {
  if (process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN === '1') return { ok: false, why: 'no-spawn' };
  if (!SAFE_ID.test(String(sessionId || ''))) return { ok: false, why: 'bad-session-id' };
  if (!cwd || !fs.existsSync(cwd)) return { ok: false, why: 'cwd-missing' };
  const bin = resolveCommand(cfg.resume.command);
  if (!bin) return { ok: false, why: 'command-not-found' };
  const spawn = deps.spawn || require('child_process').spawn;
  const { HEADLESS_ENV } = require('../../hooks/lib/title-pending');
  fs.mkdirSync(p.logs, { recursive: true });
  const logFile = path.join(p.logs, `resume-${sessionId}.log`);
  const out = fs.openSync(logFile, 'a');
  // The marker tells the hooks that this run has no Desktop app tools: a title it cannot set is kept (#1375).
  // Only safe tokens reach the command line (the id is checked); the prompt goes over stdin.
  const child = spawn(bin.file, ['-p', '--resume', sessionId], {
    cwd, detached: true, stdio: ['pipe', out, out], windowsHide: true, shell: bin.shell,
    env: { ...childEnv(), [HEADLESS_ENV]: '1' },
  });
  // The exit code lands in the log: an empty log used to hide a run that never happened.
  child.on('exit', (code) => { try { fs.appendFileSync(logFile, `\n[resume exit ${code}]\n`); } catch { /* best effort */ } });
  child.on('error', () => {});
  if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(prompt); }
  child.unref();
  try { fs.closeSync(out); } catch { /* the child holds its own handle */ }
  return { ok: true, pid: child.pid };
}

/** Default spawn for a governor queue entry. */
function spawnResume(e, cfg, p) {
  return spawnSession({ sessionId: e.sessionId, cwd: e.cwd, prompt: resumePrompt(e) }, cfg, p);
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
    + 'decision or an approval stays open and goes into your report. If this session reports to a thread or chat and its tools are here, report there as usual.';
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
  if (!(deps.claimOnce || claimOnce)(path.join(p.home, 'resumed'), `concept-${sessionId}-${version || 0}`)) return { ok: false, why: 'already-resumed' };
  return (deps.spawn || spawnSession)({ sessionId, cwd, prompt: conceptPrompt({ version, action }) }, cfg, p);
}

module.exports = { shouldResume, resumePrompt, childEnv, resolveCommand, spawnSession, spawnResume, claimOnce, sessionLive, conceptPrompt, resumeConcept };
