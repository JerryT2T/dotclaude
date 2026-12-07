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

/** Default spawn: `<resume.command> -p --resume <id>`, prompt on stdin, output to a log under governor/logs. */
function spawnResume(e, cfg, p) {
  if (process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN === '1') return { ok: false, why: 'no-spawn' };
  const cwd = e.cwd && fs.existsSync(e.cwd) ? e.cwd : null;
  if (!cwd) return { ok: false, why: 'cwd-missing' };
  const { spawn } = require('child_process');
  fs.mkdirSync(p.logs, { recursive: true });
  const out = fs.openSync(path.join(p.logs, `resume-${e.sessionId}.log`), 'a');
  // Only safe tokens reach the command line (the id is checked); the prompt goes over stdin.
  const child = spawn(cfg.resume.command, ['-p', '--resume', e.sessionId], {
    cwd, detached: true, stdio: ['pipe', out, out], windowsHide: true, env: childEnv(), shell: process.platform === 'win32',
  });
  child.on('error', () => {});
  if (child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(resumePrompt(e)); }
  child.unref();
  try { fs.closeSync(out); } catch { /* the child holds its own handle */ }
  return { ok: true, pid: child.pid };
}

module.exports = { shouldResume, resumePrompt, childEnv, spawnResume };
