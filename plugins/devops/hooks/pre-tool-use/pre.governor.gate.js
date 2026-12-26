#!/usr/bin/env node
/**
 * @hook pre.governor.gate
 * @version 0.5.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Bash|PowerShell
 * @description Admission gate of the Claude load governor.
 *   1. Records a foreground tool call (not run_in_background), scoped to the
 *      session id with a short TTL, so the watcher only caps — never pauses —
 *      what Claude is waiting on.
 *   2. Heavy-looking starts (builds, tests, installs, docker, generators) and,
 *      while a resource they need is under priority/over budget, escape routes
 *      (wsl, schtasks, Start-Process -Verb, sc create, systemd-run) ask for a
 *      slot: policy.admit against the watcher's state file (fail open when the
 *      state is missing or stale). Allowed → proceed. Deferred → the command
 *      is RECORDED in the watcher's queue; the governor does not run it. The
 *      call is refused and Claude is told it will be offered again when
 *      resources free up — meanwhile defer the dependent steps and report
 *      them as open. A deferral is overridden once by a fresh one-shot pass
 *      for this exact command of this session in this cwd, granted by
 *      `cli.js wait <id>` when it admitted (TTL admission.passTtlMs) — the
 *      re-run is not refused again.
 *   A deferral also hands Claude the rename that puts 🧘 on the title
 *      (lib/load-wait-title): the session watches the load, it is not stopped.
 *   Spawns the watcher (detached) on both the allow and defer paths when the
 *   state is missing/stale, so a defer is re-evaluated. Fail open on any error.
 */

require('../lib/plugin-guard');

const path = require('path');

const SHELLS = { Bash: 'bash', PowerShell: 'powershell' };
/**
 * `<governor home>/explained/<session>`: the full defer text went out in this session. The first writer
 * wins ('wx'); a compaction removes it again (ss.knowledge.index), so the rules come back once.
 */
function explainedFile(p, sid) {
  return path.join(p.home, 'explained', sid);
}

function firstExplanation(p, sid) {
  const fs = require('fs');
  const file = explainedFile(p, sid);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, String(Date.now()), { flag: 'wx' });
    return true;
  } catch (e) {
    return !(e && e.code === 'EEXIST');
  }
}

function spawnWatcher() {
  if (process.env.DOTCLAUDE_GOVERNOR_NO_SPAWN === '1') return;
  try {
    const { spawn } = require('child_process');
    spawn(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'governor', 'watcher.js')], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch { /* fail open */ }
}

/** In a Claude Project thread the same work can run in the cloud; a plain local session has no such choice. */
function cloudOffer(hook) {
  try { if (!require('../lib/project-thread').isMarked(hook.session_id)) return ''; } catch { return ''; }
  const cli = path.resolve(__dirname, '..', '..', 'scripts', 'handoff.js').replace(/\\/g, '/');
  return 'When the wait gets long and the rest needs nothing of this computer, offer the person ONCE to go on in the cloud. On a yes: '
    + `node "${cli}" write --left "…" --why "…" --push, then hand its note to the coordinator.\n`;
}

function main(hook, deps = {}) {
  const shell = SHELLS[hook.tool_name];
  if (!shell) return null;
  const { hasAdapter } = require('../../scripts/governor/adapters');
  if (!(deps.supported ?? hasAdapter())) return null;
  const { paths, loadConfig } = require('../../scripts/governor/config');
  const S = require('../../scripts/governor/state');
  const P = require('../../scripts/governor/policy');
  const p = paths();
  const cfg = loadConfig(p);
  if (!cfg.enabled) return null;
  const input = hook.tool_input && typeof hook.tool_input === 'object' ? hook.tool_input : {};
  const command = typeof input.command === 'string' ? input.command : '';
  if (!command) return null;
  const sid = String(hook.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '');
  const tid = String(hook.tool_use_id || Date.now()).replace(/[^A-Za-z0-9_-]/g, '');
  const now = deps.now || Date.now();
  const fgFile = path.join(p.foreground, `${sid}-${tid}.json`);
  // Classify once (it parses the whole command); light commands stop after the cheap foreground record.
  const c = P.classifyCommand(command);
  if (!input.run_in_background) S.writeJson(fgFile, { sessionId: sid, startedAt: now, command: command.slice(0, 160), kind: c.kind });
  if (!c.kind && !c.escape) return null;
  const state = S.readState(p);
  const res = P.admit({ command, now, state, kinds: (state && state.kinds) || {}, cfg });
  const log = require('../../scripts/governor/log').hookLogger(p, cfg, 'gate');
  log.event('admit', { decision: res.decision, reason: res.reason, kind: res.kind, escape: c.escape || undefined, session: sid, command });
  if (res.decision === 'allow') {
    if (res.reason === 'watcher-absent') spawnWatcher();
    // Reserve the admitted job's expected peak and its build/test slot until the
    // watcher has measured it (#1115) — parallel admits in one tick see it.
    else if (res.kind) S.recordAdmission(p, { kind: res.kind, mb: res.expectedMB, session: sid }, now, cfg.admission.reserveMs);
    return null;
  }
  // `cli.js wait <id>` admitted this exact command of this session in this cwd moments ago: honor
  // that once instead of re-deferring on a load that hovers at the threshold. The pass is consumed
  // (one shot) and reserves like an allow; another session or cwd never takes it.
  const cwd = typeof hook.cwd === 'string' ? hook.cwd : process.cwd();
  if (S.takePass(p, { session: sid, cwd, command }, now, cfg.admission.passTtlMs)) {
    if (res.kind) S.recordAdmission(p, { kind: res.kind, mb: res.expectedMB, session: sid }, now, cfg.admission.reserveMs);
    log.event('admit-pass', { kind: res.kind, reason: res.reason, session: sid, command });
    return null;
  }
  // Deferred: record it with the state it was deferred at (drift context for Claude); do NOT run it.
  const Q = require('../../scripts/governor/queue');
  const git = deps.git || ((cc) => { const { gitOut } = require('../lib/git-timeout'); return { branch: gitOut(cc, ['rev-parse', '--abbrev-ref', 'HEAD']), head: gitOut(cc, ['rev-parse', 'HEAD']) }; });
  let g = {};
  try { g = git(cwd) || {}; } catch { g = {}; }
  const registered = require('fs').existsSync(path.join(p.sessions, `${sid}.json`));
  const e = Q.newEntry({ command, cwd, branch: g.branch || null, head: g.head || null, sessionId: sid, kind: res.kind, reason: res.reason, now, registered });
  const rec = Q.record(p.queue, e, now, cfg);
  log.event('queue-defer', { id: rec.id, kind: rec.kind, reason: res.reason, reused: rec.id !== e.id || undefined });
  S.removeFile(fgFile);
  if (!state || now - (state.heartbeat || 0) >= cfg.admission.staleMs) spawnWatcher();
  const yieldsTo = res.reason.startsWith('priority:') ? 'an app that has priority right now' : 'the 80 % resource budget';
  const cli = path.resolve(__dirname, '..', '..', 'scripts', 'governor', 'cli.js').replace(/\\/g, '/');
  // Local HH:MM: a reason quoted turns later must read as a snapshot, never as the cause of a later failure (#812).
  const at = new Date(now);
  const passMin = Math.max(1, Math.round(cfg.admission.passTtlMs / 60000));
  const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  // The rules below are the same on every defer: a session gets them once, later defers one short line.
  // Measured 2026-12-06: single sessions were deferred 33–45 times and each full text cost ~230 tokens.
  const first = deps.firstDefer !== undefined ? deps.firstDefer : firstExplanation(p, sid);
  const title = deps.titleText !== undefined ? deps.titleText : require('../lib/load-wait-title').waitText(hook, { home: p.home });
  const withTitle = (text) => (title ? `${text}\n${title}` : text);
  if (!first) {
    return {
      block: withTitle(`[governor ${hhmm}] Deferred again: ${P.pressedText(res, state)} (${res.reason}). Recorded as ${rec.id}; wait: node "${cli}" wait ${rec.id} --timeout 60m (Bash run_in_background, armed before this turn ends). `
        + 'Same rules as the first defer this session: exit 0 → re-run it yourself, never start it another way, continue other work.'),
    };
  }
  return {
    block: withTitle(`[governor ${hhmm}] Not starting this now — heavy work yields to ${yieldsTo}. Pressed: ${P.pressedText(res, state)} (${res.reason}).\n`
      + `This is a snapshot of the load at ${hhmm}, not a diagnosis of errors that show up later.\n`
      + `Recorded as ${rec.id}. Arm the waker NOW, before this turn ends: run node "${cli}" wait ${rec.id} --timeout 60m with Bash run_in_background (bounded; exit 0 = admitted, 2 = still pressed after the timeout). `
      + 'Its task notification is what wakes this session when the resources are free: a session that ends its turn on a deferred step without it stays idle until the person writes again (a live idle session is never resumed). '
      + `On exit 0 re-run the SAME command yourself, unchanged, from this session and directory and within ${passMin} min, under normal permissions (the gate lets it through once).\n`
      + cloudOffer(hook)
      + 'Do NOT start it another way; defer the steps that depend on its result, report them as open, and continue with other work while the waiter runs.'),
  };
}

if (require.main === module) {
  try { require('../lib/hook-input').runHook(main, { event: 'PreToolUse' }); } catch { /* fail open */ }
}

module.exports = { main, explainedFile };
