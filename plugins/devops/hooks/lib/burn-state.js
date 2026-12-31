/**
 * @module burn-state
 * @version 0.2.0
 * @plugin devops
 * @description Read-side helpers for a `/do-run burn` run, shared by
 *   `scripts/burn-plan.js` and the `prompt.burn.resume` hook:
 *
 *   - where BURN-STATE.json lives (the project root of the run's worktree);
 *   - whether a state describes a run that is still open (queue or lanes
 *     left, not finished);
 *   - whether the session behind a transcript was stopped by a usage limit;
 *   - the burn phase of a session (`burnPhase`): its title shows 🔥 while
 *     the run is open, its closing card ends 🟩 once it finished (0.2.0).
 *
 *   The limit signal is the transcript's own record of the stop: when the
 *   5-hour or weekly limit hits, Claude Code writes a synthetic assistant
 *   line `{"type":"assistant","error":"rate_limit","isApiErrorMessage":true,
 *   "message":{"model":"<synthetic>","content":[{"type":"text","text":
 *   "You've hit your session limit · resets 10:50pm (Europe/Berlin)"}]}}`.
 *   Only the NEWEST main-chain assistant line counts: once the session has
 *   answered normally again, the stop is history.
 */

const fs = require('fs');
const path = require('path');

const STATE_FILE = 'BURN-STATE.json';
const PREV_STATE_FILE = 'BURN-STATE.prev.json';

/** Tail bytes scanned for the newest assistant line — same budget as context-size.js. */
const TAIL_BYTES = 512 * 1024;

/** Phrases Claude Code uses when a plan limit stops a turn. */
const LIMIT_TEXT_RX = /hit your (?:session|weekly|usage|opus|sonnet)?\s*limit|usage limit reached|(?:5-hour|weekly|session|opus) limit reached|limit reached\s*[∙·•|]/i;

function statePath(root) {
  return path.join(root, STATE_FILE);
}

/**
 * @param {string} file absolute path of BURN-STATE.json
 * @returns {object|null} parsed state, or null when missing / unreadable
 */
function readStateFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A run is open while it is not finished and still has work queued or in
 * flight — or is an active burn that refills its own queue and has not been
 * told to end: its queue is empty between two rounds, and it is still the
 * run a limit stop interrupts. A v1 state (no `status`) counts as open under
 * the first rule — the pre-v2 resume contract.
 */
function isOpenRun(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.status === 'finished') return false;
  const queue = Array.isArray(state.queue) ? state.queue.length : 0;
  const inFlight = Array.isArray(state.inFlight) ? state.inFlight.length : 0;
  if (queue + inFlight > 0) return true;
  const refills = !!(state.refill && state.refill.enabled && state.burn && state.burn.active);
  return refills && !state.drained && typeof state.status === 'string';
}

/** Short tally for questions and notices: `3 gelandet · 4 offen · 1 unklar`. */
function tally(state) {
  const n = (k) => (Array.isArray(state && state[k]) ? state[k].length : 0);
  return { done: n('done'), queue: n('queue'), inFlight: n('inFlight') };
}

function readTail(file, bytes = TAIL_BYTES) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

function textOf(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((c) => (c && typeof c.text === 'string' ? c.text : '')).join(' ');
}

/** Which limit stopped the turn, from its text. */
function limitKind(text) {
  if (/weekly/i.test(text)) return 'weekly';
  if (/session|5-hour/i.test(text)) return 'session';
  return 'unknown';
}

/**
 * Newest main-chain assistant line of a transcript slice, classified.
 * @param {string} text JSONL (may start mid-line)
 * @returns {{ limited: boolean, kind?: string, at?: string, text?: string }}
 */
function limitEvidenceFromText(text) {
  if (!text) return { limited: false };
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"assistant"')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj.type !== 'assistant' || obj.isSidechain) continue;
    const body = textOf(obj.message);
    const limited = obj.error === 'rate_limit'
      || (obj.isApiErrorMessage === true && LIMIT_TEXT_RX.test(body));
    if (!limited) return { limited: false };
    return { limited: true, kind: limitKind(body), at: obj.timestamp || null, text: body.slice(0, 200) };
  }
  return { limited: false };
}

/**
 * Was the session behind `transcriptPath` stopped by a usage limit, with
 * nothing answered since?
 */
function limitEvidence(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== 'string') return { limited: false };
  return limitEvidenceFromText(readTail(transcriptPath));
}

/**
 * True when `prompt` starts or drives a burn: the literal `/do-run burn` (also
 * `/devops:do-run burn` and its expanded slash-command form), the legacy
 * `/run-burn`, or a burn machine prompt (`BURN_AUTOSTART:` / `BURN_RESUME:` /
 * `BURN_TICK:`). Before BURN-STATE.json exists, this is how the first turn
 * already shows 🔥.
 */
function isBurnPrompt(prompt) {
  const p = String(prompt ?? '');
  return /(?:^|\s)\/(?:devops:)?do-run\s+burn\b/i.test(p)
    || /(?:^|\s)\/(?:devops:)?run-burn\b/i.test(p)
    || /<command-name>\/?(?:devops:)?do-run<\/command-name>[\s\S]{0,200}?<command-args>\s*burn\b/i.test(p)
    || /<command-name>\/?(?:devops:)?run-burn<\/command-name>/i.test(p)
    || /^\s*BURN_(?:AUTOSTART|RESUME|TICK):/m.test(p);
}

/** How long after `state finish` the run's closing card still counts as the burn's end: the passes and the ship run in between. */
const FINISH_WINDOW_MS = 3 * 60 * 60 * 1000;

/** Statuses of a run that still works (a limit stop, `paused`, shows 🔋 instead). */
const RUNNING = new Set(['running', 'draining']);

/** The one line that tells the user their burn's week is over (the resume hook and the gate say the same). */
function weekOverLine(state) {
  const d = new Date((state && state.weekResetAt) || NaN);
  const p = (n) => String(n).padStart(2, '0');
  const when = Number.isFinite(d.getTime()) ? ` am ${p(d.getDate())}.${p(d.getMonth() + 1)}. um ${p(d.getHours())}:${p(d.getMinutes())}` : '';
  return `devops: Die Woche dieses Burns wurde${when} zurückgesetzt: Der Burn ist vorbei, ich suche nichts Neues mehr und mache nur fertig, was aus deinem Auftrag offen ist.`;
}

/** The run only finishes: its week is over. */
function weekOver(state, now) {
  if (state.burn && state.burn.active === false) return false;
  return state.drainReason === 'week-reset' || (!!state.weekResetAt && now >= Date.parse(state.weekResetAt));
}

/**
 * The burn phase of `sessionId` in the project of `cwd`: 'running' while its
 * run is open and working, 'finished' for up to FINISH_WINDOW_MS after the run
 * finished, null otherwise — no state, another session's run, a paused run,
 * a run whose week is over (it no longer burns, #1439), or a finish long past. A state without `sessionId` belongs to whoever asks.
 * Never throws.
 *
 * @param {string} cwd
 * @param {string|null|undefined} sessionId
 * @param {{ now?: number, root?: string }} [opts] `root` skips the project-root walk
 * @returns {'running'|'finished'|null}
 */
function burnPhase(cwd, sessionId, { now = Date.now(), root } = {}) {
  try {
    const dir = root || require('./project-root').projectRoot(cwd || process.cwd());
    const state = readStateFile(statePath(dir));
    if (!state) return null;
    if (state.sessionId && sessionId && state.sessionId !== sessionId) return null;
    if (state.status === 'finished') {
      const at = Date.parse(state.finishedAt || '');
      return Number.isFinite(at) && now - at >= 0 && now - at <= FINISH_WINDOW_MS ? 'finished' : null;
    }
    return RUNNING.has(state.status) && isOpenRun(state) && !weekOver(state, now) ? 'running' : null;
  } catch {
    return null;
  }
}

module.exports = {
  STATE_FILE,
  FINISH_WINDOW_MS,
  burnPhase,
  weekOverLine,
  isBurnPrompt,
  PREV_STATE_FILE,
  LIMIT_TEXT_RX,
  statePath,
  readStateFile,
  isOpenRun,
  tally,
  limitEvidence,
  limitEvidenceFromText,
};
