#!/usr/bin/env node
/**
 * @hook prompt.governor.resume
 * @version 0.1.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description Tells the session when deferred heavy commands can run again.
 *   The governor never runs a deferred command itself (that would bypass
 *   Claude's permission prompts and could run against a stale tree). Instead
 *   the watcher marks an entry `ready` once resources are free; this hook,
 *   on the next prompt in the same repo, injects "N command(s) can run again"
 *   with each command and a drift note, then removes the entries so the
 *   notice never repeats. Claude re-runs them under normal permissions.
 *   Also relays, once, the report of a headless resume of THIS session
 *   (scripts/governor/resume.js takeReport): that run had no thread or chat
 *   tools, so the person has not seen what it did.
 *   Silent and fail-open when disabled or nothing is ready.
 */

require('../lib/plugin-guard');

function main(hook) {
  const { hasAdapter } = require('../../scripts/governor/adapters');
  if (!hasAdapter()) return null;
  // A collected / open-url prompt produces no turn: removing queue entries now would lose them.
  try { if (require('../lib/batch-state').willBeCollected(hook)) return null; } catch { /* fail open */ }
  const { paths, loadConfig } = require('../../scripts/governor/config');
  const S = require('../../scripts/governor/state');
  const Q = require('../../scripts/governor/queue');
  const p = paths();
  const cfg = loadConfig(p);
  if (!cfg.enabled) return null;
  const sessionId = String(hook.session_id || '').replace(/[^A-Za-z0-9_-]/g, '');
  require('../../scripts/governor/turn').markTurn(p, sessionId, true); // #1386: a turn runs now
  const cwd = typeof hook.cwd === 'string' ? hook.cwd : process.cwd();
  const now = Date.now();
  const liveSessions = new Set(S.readDir(p.sessions).map((x) => x.data.sessionId).filter(Boolean));
  const out = [];
  // Fixed instruction prose in full once per session, one short line afterwards.
  // The report relay and the command list below are always printed in full.
  let told = false;
  try {
    const { sessionFile } = require('../lib/session-id');
    require('fs').writeFileSync(sessionFile('dotclaude-devops-governor-resume-told', sessionId), '1', { flag: 'wx' });
  } catch { told = true; }
  const report = require('../../scripts/governor/resume').takeReport(p, sessionId, now);
  if (report) {
    const at = new Date(report.at);
    const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    const lead = told
      ? `[governor] Headless resume at ${hhmm}; the person has NOT seen its report. Relay it first (same rules as before), then answer. Its final output:\n`
      : `[governor] At ${hhmm} the governor resumed this session headless, after a deferred command could run again. `
        + 'That run had no thread or chat tools, so the person has NOT seen its report. Relay it in this reply first '
        + '(in a Claude Projects thread: post it), checked against the tree as it is now, then answer the new prompt. Its final output:\n';
    out.push(lead
      + report.text.split('\n').map((l) => `  | ${l}`).join('\n'));
  }
  const ready = Q.readyFor(Q.list(p.queue), now, cfg, { cwd, sessionId, liveSessions });
  if (!ready.length) return out.length ? out.join('\n\n') : null;
  const lines = ready.map((e) => {
    const drift = e.branch ? ` (deferred on branch ${e.branch}@${String(e.head || '').slice(0, 8)}; re-check the tree still matches before running)` : '';
    S.removeFile(require('path').join(p.queue, `${e.id}.json`));
    return `  - ${e.command}${drift}`;
  });
  require('../../scripts/governor/log').hookLogger(p, cfg, 'resume').event('queue-inject', { session: sessionId, n: ready.length, ids: ready.map((e) => e.id) });
  const head = told
    ? `[governor] ${ready.length} deferred command(s) can run again; re-run the ones still needed:`
    : `[governor] ${ready.length} deferred command(s) can run again — resources are free. Re-run the ones still needed, under normal permissions:`;
  out.push(`${head}\n${lines.join('\n')}`);
  return out.join('\n\n');
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'UserPromptSubmit' }); } catch { /* fail open */ }
}

module.exports = { main };
