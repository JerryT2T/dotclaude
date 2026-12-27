#!/usr/bin/env node
/**
 * @hook prompt.burn.resume
 * @version 0.3.0
 * @event UserPromptSubmit
 * @plugin devops
 * @description After a usage limit stopped a burn: ask on a manual nudge, apply the run's policy on an automatic resume.
 *   The model would otherwise simply carry on burning.
 *
 *   A burn run lives in BURN-STATE.json at the project root of its worktree.
 *   When the 5-hour or weekly limit stops the session mid-run, the next
 *   prompt in that session is one of two things:
 *
 *   - **The user nudging by hand** ("weiter", anything typed): the user is
 *     back and may want the rest of the window for themselves. The hook tells
 *     Claude to ask ONE question first — Burn fortsetzen (recommended: filling
 *     the limits is what the burn was started for, and non-burn sessions go
 *     first anyway) · Burn abschalten · Run beenden — and to apply the answer
 *     with `burn-plan.js resumed --trigger=manual`.
 *   - **An automatic resume** (`BURN_RESUME:` from the burn's own window
 *     crons, `BURN_TICK:` from a hold's retry cron, `AUTONOMOUS_RESUME:` from
 *     autonomous mode's reset cron): the user is away, so nothing is asked.
 *     The run's policy (`resume.auto` in the state — continue unless the run
 *     was started with it off) is applied with `--trigger=auto`; a week that
 *     has reset since the burn started turns the burn off regardless — the
 *     budget it was burning is gone.
 *   - **A tick into a burn that was not stopped** (`BURN_RESUME:` /
 *     `BURN_TICK:` while the state says running): the session went idle with
 *     the burn open — a hold waiting for other sessions, a hard stop that left
 *     no trace. Claude is told to call the gate once and follow it.
 *
 *   "Stopped by a limit" is read from the transcript: the newest main-chain
 *   assistant line is Claude Code's synthetic rate-limit message
 *   (hooks/lib/burn-state.js), or the state itself says `paused`. Once a
 *   resume was recorded after that stop (`lastResume.at`), the hook is
 *   silent again. A different session opening the worktree of an open,
 *   stale run is asked once per session.
 *
 *   A `BURN_RESUME:` / `BURN_TICK:` cron that fires into a finished run (or
 *   no run at all) gets a `[burn-closed]` block: nothing to resume — without
 *   it the router would send the prompt into burn mode's resume path.
 *
 *   Silent on everything else: no state, a finished or empty run, machine
 *   turns (task notifications, cron-silent prompts, `BURN_AUTOSTART:` — the
 *   start of a burn is burn mode's own Step 0.3), a burn the user is working in.
 */

require('../lib/plugin-guard');

const path = require('path');
const { parseHookInput } = require('../lib/hook-input');
const { projectRoot } = require('../lib/project-root');
const { statePath, readStateFile, isOpenRun, tally, limitEvidence } = require('../lib/burn-state');
const { sessionFile, readSessionFile, writeSessionFile } = require('../lib/session-id');
const { isSilent, isMachineTurn } = require('./prompt.flow.silent-turn');

const AUTO_PREFIX = /^\s*(BURN_RESUME:|BURN_TICK:|AUTONOMOUS_RESUME:)/;
const BURN_PREFIX = /^\s*(BURN_RESUME:|BURN_TICK:)/;
const OTHER_MACHINE_PREFIX = /^\s*(AUTONOMOUS_AUTOSTART:|RUN_BACKLOG_AUTOSTART:|BURN_AUTOSTART:)/;
const STALE_HEARTBEAT_MIN = 20;
const ASKED_PREFIX = 'dotclaude-devops-burn-resume-asked';

const SCRIPT = path.resolve(__dirname, '..', '..', 'scripts', 'burn-plan.js');
const MODE_DOC = 'skills/do-run/modes/burn.md';

function counts(state) {
  const t = tally(state);
  return `${t.done} gelandet · ${t.queue} offen · ${t.inFlight} unklar`;
}

function afterStop(state, evidence) {
  const last = state.lastResume && Date.parse(state.lastResume.at);
  if (!last) return true;
  const stopAt = evidence && evidence.at ? Date.parse(evidence.at) : NaN;
  if (Number.isFinite(stopAt)) return stopAt > last;
  if (state.status === 'paused' && state.pause && state.pause.since) return Date.parse(state.pause.since) > last;
  return false;
}

// Same clock as burn-plan.js: DEVOPS_BURN_NOW pins it for dry runs, so the
// hook and the script it tells Claude to run agree on "now".
function clockMs() {
  const fixed = process.env.DEVOPS_BURN_NOW;
  if (fixed) {
    const n = /^\d+$/.test(fixed) ? Number(fixed) : Date.parse(fixed);
    if (Number.isFinite(n)) return n;
  }
  return Date.now();
}

function weekRolled(state, nowMs) {
  return !!(state.weekResetAt && nowMs >= Date.parse(state.weekResetAt));
}

function manualBlock({ state, evidence, sessionId, root, crossSession }) {
  const why = crossSession
    ? `Ein Burn-Run in diesem Worktree ist offen und seit über ${STALE_HEARTBEAT_MIN} Minuten still (${counts(state)}).`
    : `Der Burn-Run in diesem Worktree wurde ${evidence && evidence.limited ? `vom ${evidence.kind === 'weekly' ? 'Wochen' : evidence.kind === 'session' ? '5-Stunden-' : ''}Limit gestoppt` : 'pausiert'} (${counts(state)}). Der Nutzer stößt jetzt von Hand an.`;
  const sid = sessionId ? ` --session=${sessionId}` : '';
  return [
    `[burn-resume] ${why}`,
    'Setz den Burn NICHT einfach fort. Frag zuerst — ein AskUserQuestion, Header "Burn", Optionen in genau dieser Reihenfolge:',
    '  1. "Burn fortsetzen (Recommended)" — Plan aus der aktuellen Usage neu berechnen und weiterbrennen, bis die Limits gefüllt sind; andere Sessions gehen weiter vor.',
    '  2. "Burn abschalten" — Offene Hauptaufgaben normal fertigstellen (Standard-Tiefe, eine Lane); Füll-Tasks und neue Runden entfallen.',
    '  3. "Run beenden" — Nichts Neues starten; laufende Tasks sichern, Report und Card.',
    'Beantwortet der Prompt die Frage schon eindeutig ("burn aus", "weiter burnen", "stopp"), nimm das als Antwort und frag nicht.',
    `Dann: node "${SCRIPT}" resumed --trigger=manual --choice=<off|continue|end>${sid} --state="${statePath(root)}"`,
    `und weiter nach ${MODE_DOC} Step 0.6 (resume-check --apply${sid}, dann der Conveyor).`,
  ].join('\n');
}

function autoBlock({ state, evidence, sessionId, root, prompt, nowMs }) {
  // A burn somebody switched off (the user, a weekly reset) is never switched on again by a cron.
  const switchedOff = !!(state.burn && state.burn.active === false);
  // …and a run that is winding down (ended by the user, out of time or week) is not brought back by one.
  const drained = !!state.drained;
  const policy = drained ? 'end' : (weekRolled(state, nowMs) || switchedOff ? 'off' : (state.resume && state.resume.auto === 'off' ? 'off' : 'continue'));
  const reason = drained
    ? 'der Run läuft nur noch aus — nichts Neues starten, Offenes sichern und abschließen'
    : weekRolled(state, nowMs)
    ? 'die Woche wurde seit dem Burn-Start zurückgesetzt — das verbrannte Budget gibt es nicht mehr'
    : switchedOff
      ? 'der Burn wurde abgeschaltet — nur der Nutzer schaltet ihn wieder ein'
      : `Richtlinie des Runs: ${policy === 'continue' ? 'Burn fortsetzen' : 'Burn abschalten'}`;
  const sid = sessionId ? ` --session=${sessionId}` : '';
  const lines = [
    `[burn-resume] Auto-Resume: der Burn-Run in diesem Worktree wurde ${evidence && evidence.limited ? 'vom Limit gestoppt' : 'für das 5-Stunden-Fenster pausiert'} (${counts(state)}). Der Nutzer ist weg — keine Frage.`,
    `Richtlinie: ${policy} (${reason}).`,
    `Führe aus: node "${SCRIPT}" resumed --trigger=auto --choice=${policy}${sid} --state="${statePath(root)}"`,
    `dann weiter nach ${MODE_DOC} Step 0.6 (resume-check --apply${sid}, dann der Conveyor).`,
  ];
  if (/^\s*AUTONOMOUS_RESUME:/.test(prompt)) {
    lines.push('Danach autonomous mode Step 0.2 für die ÜBRIGEN Worktrees — diesen hier nicht noch einmal anstoßen.');
  }
  return lines.join('\n');
}

function tickBlock({ sessionId, root }) {
  const sid = sessionId ? ` --session=${sessionId}` : '';
  return [
    '[burn-tick] Der Burn in diesem Worktree läuft, kein Limit-Stopp. Keine Frage, kein Neustart.',
    `Führe aus: node "${SCRIPT}" gate${sid} --state="${statePath(root)}"`,
    'und folge der Entscheidung nach skills/auto-agents/deep-knowledge/burn-conveyor.md (bei `wait` ist nichts zu tun: die Lanes arbeiten).',
  ].join('\n');
}

/** A burn cron fired into a run that is over (or gone): say so, or the router would resume it. */
function closedBlock() {
  return [
    '[burn-closed] Dieser Prompt ist ein übrig gebliebener Burn-Cron: der Burn-Run in diesem Worktree ist beendet (oder es gibt keinen).',
    'Nichts fortsetzen, nichts neu starten, kein `resumed`, kein `init`. Lösch übrige Cron-Jobs, deren Prompt mit `BURN_RESUME:` oder `BURN_TICK:` beginnt (CronList, CronDelete) — ein `BURN_AUTOSTART:` gehört einem neuen Burn und bleibt —, und beende den Turn ohne Ausgabe.',
  ].join('\n');
}

/**
 * Pure decision — exported for tests.
 * @returns {string|null} the instruction block, or null for silence
 */
function decide({ prompt, state, evidence, sessionId, root, nowMs, askedThisSession }) {
  if (!state || !isOpenRun(state)) {
    if (!BURN_PREFIX.test(typeof prompt === 'string' ? prompt : '')) return null;
    // Drained but never closed (the turn ended before the report): the gate says `finish`.
    if (state && typeof state.status === 'string' && state.status !== 'finished') return tickBlock({ sessionId, root });
    return closedBlock();
  }
  const text = typeof prompt === 'string' ? prompt : '';
  if (OTHER_MACHINE_PREFIX.test(text)) return null;

  const auto = AUTO_PREFIX.test(text);
  if (!auto && (isMachineTurn(text) || isSilent(text))) return null;

  const stopped = !!(evidence && evidence.limited) || state.status === 'paused';
  if (stopped && afterStop(state, evidence)) {
    return auto
      ? autoBlock({ state, evidence, sessionId, root, prompt: text, nowMs })
      : manualBlock({ state, evidence, sessionId, root, crossSession: false });
  }

  if (auto) {
    // The burn was not stopped, but its session went idle with the run open
    // (a hold waiting for other sessions, a stop that left no trace): one
    // gate call tells what to do — `wait` means the lanes are busy.
    if (BURN_PREFIX.test(text)) return tickBlock({ sessionId, root });
    return null;
  }

  // Another session opened the worktree of an open run that went quiet.
  const beat = state.heartbeatAt ? Date.parse(state.heartbeatAt) : NaN;
  const stale = Number.isFinite(beat) && (nowMs - beat) / 60000 > STALE_HEARTBEAT_MIN;
  const other = sessionId && state.sessionId && state.sessionId !== sessionId;
  if (other && stale && !askedThisSession && ['running', 'draining', 'paused', undefined].includes(state.status)) {
    return manualBlock({ state, evidence, sessionId, root, crossSession: true });
  }
  return null;
}

/** True when this prompt is none of this hook's business: no reply, nothing written (dispatch/idle.js). */
function idle(hook) {
  return !BURN_PREFIX.test(String(hook.prompt || '')) && !require('fs').existsSync(statePath(projectRoot(hook.cwd || process.cwd())));
}

if (require.main === module) {
  let inputData = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => { inputData += d; });
  process.stdin.on('end', () => {
    try {
      const hook = parseHookInput(inputData);
      if (!hook) process.exit(0);
      const root = projectRoot(hook.cwd || process.cwd());
      const state = readStateFile(statePath(root));
      if (!state || !isOpenRun(state)) {
        const closed = decide({ prompt: hook.prompt || '', state, sessionId: hook.session_id || null, root });
        if (closed) process.stdout.write(closed + '\n');
        process.exit(0);
      }
      const sessionId = hook.session_id || null;
      let asked = false;
      try { asked = !!(sessionId && readSessionFile(ASKED_PREFIX, sessionId, { exact: true })); } catch { /* unreadable marker = not asked yet */ }
      const block = decide({
        prompt: hook.prompt || '',
        state,
        evidence: limitEvidence(hook.transcript_path),
        sessionId,
        root,
        nowMs: clockMs(),
        askedThisSession: asked,
      });
      if (!block) process.exit(0);
      if (/AskUserQuestion/.test(block) && sessionId) {
        try { writeSessionFile(sessionFile(ASKED_PREFIX, sessionId), String(Date.now())); } catch { /* worst case: the question comes once more */ }
      }
      process.stdout.write(block + '\n');
    } catch {
      // never surface an internal error as a hook failure
    }
    process.exit(0);
  });
}

module.exports = { idle, decide, AUTO_PREFIX, STALE_HEARTBEAT_MIN };
