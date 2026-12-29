#!/usr/bin/env node
/**
 * @hook prompt.burn.resume
 * @version 0.4.0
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
 *   A session can also end without any limit (the app restarted, #1439). Its
 *   burn then went quiet: a prompt typed into the SAME session after two
 *   silent hours is a resume too, and a `BURN_RESUME:` that a new session got
 *   (the burn guard, scripts/burn-guard.js) applies the run's policy instead of
 *   waiting for lanes that are gone. When the week has reset since the start
 *   there is nothing left to burn: no question, one line for the user that the
 *   burn is over, and the user's own tasks are finished as a normal run.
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
/** In the burn's own session: a lane may work longer than 20 minutes while the user types, two silent hours are no lane. */
const STALE_SAME_SESSION_MIN = 120;
const ASKED_PREFIX = 'dotclaude-devops-burn-resume-asked';

const { weekOverLine } = require('../lib/burn-state');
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

/** Local day and time, e.g. "27.12., 11:00". */
function dayOf(isoTime) {
  const d = new Date(isoTime || NaN);
  if (!Number.isFinite(d.getTime())) return 'unbekannt';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}., ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Switched on, and its week is over. */
function weekOver(state, nowMs) {
  return weekRolled(state, nowMs) && !(state.burn && state.burn.active === false);
}

function weekRolled(state, nowMs) {
  return !!(state.weekResetAt && nowMs >= Date.parse(state.weekResetAt));
}

/** A burn that ran in a week that is over: say so, burn nothing, finish what the user ordered. */
function weekOverBlock({ state, sessionId, root }) {
  const sid = sessionId ? ` --session=${sessionId}` : '';
  // The user's own "Run beenden" stands; a burn that drained for another reason still owes the user's tasks.
  const choice = state.drained && state.drainReason === 'user-ended' ? 'end' : 'off';
  return [
    `[burn-resume] Der Burn-Run in diesem Worktree gehört zu einer Woche, die vorbei ist: Reset am ${dayOf(state.weekResetAt)}, letztes Lebenszeichen ${dayOf(state.heartbeatAt)} (${counts(state)}). Das Budget, für das er lief, gibt es nicht mehr — der Burn ist vorbei. Keine Frage "Burn fortsetzen?".`,
    `Zeig dem Nutzer zuerst diese Zeile, wörtlich: ${weekOverLine(state)}`,
    `Führe aus: node "${SCRIPT}" resumed --trigger=manual --choice=${choice}${sid} --state="${statePath(root)}"`,
    `dann resume-check --apply${sid} (${MODE_DOC} Step 0.6): die Agents von damals laufen nicht mehr. Danach der Conveyor ohne Burn: keine neuen Runden, nur was offen ist.`,
    'Sagt der Prompt, dass etwas entfallen oder der Run enden soll, gilt das.',
  ].join('\n');
}

function manualBlock({ state, evidence, sessionId, root, crossSession, quiet = false }) {
  const why = quiet
    ? `Der Burn-Run dieser Session ist offen, aber seit ${dayOf(state.heartbeatAt)} still (${counts(state)}) — die Session war weg, ohne Limit-Stopp. Der Nutzer stößt jetzt von Hand an.`
    : crossSession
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

function autoBlock({ state, evidence, sessionId, root, prompt, nowMs, gone = false }) {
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
    `[burn-resume] Auto-Resume: der Burn-Run in diesem Worktree wurde ${gone ? `ohne Limit-Stopp unterbrochen, seine Session ist weg (letztes Lebenszeichen ${dayOf(state.heartbeatAt)})` : evidence && evidence.limited ? 'vom Limit gestoppt' : 'für das 5-Stunden-Fenster pausiert'} (${counts(state)}). Der Nutzer ist weg — keine Frage.`,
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
function decide({ prompt, state, evidence, sessionId, root, nowMs, askedThisSession, processStartedAt = null }) {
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
    if (!auto && weekOver(state, nowMs)) return weekOverBlock({ state, sessionId, root });
    return auto
      ? autoBlock({ state, evidence, sessionId, root, prompt: text, nowMs })
      : manualBlock({ state, evidence, sessionId, root, crossSession: false });
  }

  const beat = state.heartbeatAt ? Date.parse(state.heartbeatAt) : NaN;
  const quietMin = Number.isFinite(beat) ? (nowMs - beat) / 60000 : 0;
  const other = !!(sessionId && state.sessionId && state.sessionId !== sessionId);

  if (auto) {
    // A new session took over from one that is gone: its lanes went with it, a gate would wait for them forever.
    if (/^\s*BURN_RESUME:/.test(text) && other && quietMin > STALE_HEARTBEAT_MIN) return autoBlock({ state, evidence, sessionId, root, prompt: text, nowMs, gone: true });
    // The burn was not stopped, but its session went idle with the run open
    // (a hold waiting for other sessions, a stop that left no trace): one
    // gate call tells what to do — `wait` means the lanes are busy.
    if (BURN_PREFIX.test(text)) return tickBlock({ sessionId, root });
    return null;
  }

  // Another session opened the worktree of an open run that went quiet, or the burn's own session came back after
  // it was gone (#1439).
  // …unless its process never ended: then a lane may still be at one long task, and only the gate can tell.
  if (!other && quietMin > STALE_SAME_SESSION_MIN && processStartedAt != null && processStartedAt <= beat && (state.inFlight || []).length) {
    return weekOver(state, nowMs) ? tickBlock({ sessionId, root }) : null;
  }
  if (quietMin > (other ? STALE_HEARTBEAT_MIN : STALE_SAME_SESSION_MIN) && !askedThisSession && ['running', 'draining', 'paused', undefined].includes(state.status)) {
    if (weekOver(state, nowMs)) return weekOverBlock({ state, sessionId, root });
    // Only the end of a burn is news in its own session; a run with the burn off simply goes on.
    if (!other && (state.drained || (state.burn && state.burn.active === false))) return null;
    return manualBlock({ state, evidence, sessionId, root, crossSession: other, quiet: !other });
  }
  return null;
}

/** When the process of this session started (ms), null when unknown. */
function processStart(sessionId) {
  try {
    const { readRecords } = require('../../scripts/sessions-active.js');
    const r = readRecords(path.join(require('os').homedir(), '.claude', 'sessions')).find((x) => x.sessionId === sessionId || x.hostSessionId === sessionId);
    return r && Number.isFinite(r.startedAt) ? r.startedAt : null;
  } catch {
    return null;
  }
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
      // Asked since the burn's last sign of life: a later standstill is a new question.
      try { asked = !!sessionId && Number((readSessionFile(ASKED_PREFIX, sessionId, { exact: true }) || {}).content) > (Date.parse(state.heartbeatAt) || 0); } catch { /* unreadable marker = not asked yet */ }
      const block = decide({
        prompt: hook.prompt || '',
        state,
        evidence: limitEvidence(hook.transcript_path),
        sessionId,
        root,
        nowMs: clockMs(),
        askedThisSession: asked,
        processStartedAt: sessionId ? processStart(sessionId) : null,
      });
      if (!block) process.exit(0);
      if (/AskUserQuestion|der Burn ist vorbei/.test(block) && sessionId) {
        try { writeSessionFile(sessionFile(ASKED_PREFIX, sessionId), String(Date.now())); } catch { /* worst case: the question comes once more */ }
      }
      process.stdout.write(block + '\n');
    } catch {
      // never surface an internal error as a hook failure
    }
    process.exit(0);
  });
}

module.exports = { idle, decide, AUTO_PREFIX, STALE_HEARTBEAT_MIN, STALE_SAME_SESSION_MIN };
