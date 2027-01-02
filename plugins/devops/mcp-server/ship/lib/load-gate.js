/**
 * @module ship/lib/load-gate
 * @description What ship_build asks the load governor (scripts/governor).
 *
 *   A shell command Claude starts passes the governor's admission gate
 *   (hooks/pre-tool-use/pre.governor.gate.js). The build, lint and test steps
 *   of a ship are spawned by the ship tool itself and never passed it: several
 *   ships — of several repos — each started a full build and a test suite on a
 *   machine that was already over budget, every step ran many times slower,
 *   hit its limit and was started again from zero.
 *
 *   Questions, answered from the watcher's state file with the same
 *   policy.admit the gate uses:
 *   - waitForLoad(command): may this step start now? While the answer is no,
 *     the ship waits and asks again every few seconds — the load changes while
 *     it waits, and the first free moment is taken. The wait is bounded; after
 *     it the step starts anyway (a slow run beats a ship that never ends).
 *   - machinePressed(): asked when a running step reaches its time limit. A
 *     pressed machine means "slow, not stuck": the caller raises the limit in
 *     place instead of killing the step.
 *
 *   - holdForeground(step): while a step runs, the watcher knows that somebody
 *     waits for it (#1503).
 *   - heldBack(pid): is the running step capped or paused right now? The ship
 *     says so in its progress line and result.
 *
 *   An admitted step is recorded like a gate admission (state.recordAdmission),
 *   so ships and shell commands starting in the same seconds see each other's
 *   slot and RAM reservation.
 *
 *   Fails open everywhere: no governor, switched off, no fresh watcher state or
 *   any error → the step starts at once. Never throws.
 */

import { createRequire } from "node:module";
import { join } from "node:path";

const require = createRequire(import.meta.url);

/** How often a waiting step asks again. */
export const LOAD_POLL_MS = 5_000;
/** Progress line while waiting. */
export const LOAD_NOTE_MS = 30_000;
/** Longest wait of one ship_build call for a free machine, all steps together. */
export const DEFAULT_LOAD_WAIT_SEC = 600;

/** This process as the governor's "session": its own reservations must not hold up its next step. */
const SELF = `ship-${process.pid}`;

/** The governor modules plus paths and config, or null when they cannot be loaded. */
export function readGovernor() {
  try {
    const C = require("../../../scripts/governor/config.js");
    const S = require("../../../scripts/governor/state.js");
    const P = require("../../../scripts/governor/policy.js");
    const p = C.paths();
    return { p, cfg: C.loadConfig(p), S, P };
  } catch {
    return null;
  }
}

/** Watcher state when it is fresh, else null (no watcher = nobody measures = fail open). */
function freshState(gov, now) {
  const state = gov.S.readState(gov.p);
  const hb = state && Number.isFinite(state.heartbeat) ? state.heartbeat : null;
  return hb !== null && now - hb < gov.cfg.admission.staleMs ? state : null;
}

/**
 * One reading: would the governor start `command` now?
 * @returns {{ decision: "allow"|"defer", reason: string, kind: string|null, text?: string, expectedMB?: number }}
 */
export function askLoad(command, { now = Date.now(), gov = readGovernor(), session = SELF } = {}) {
  try {
    if (!gov || !gov.cfg.enabled) return { decision: "allow", reason: "governor-off", kind: null };
    const state = gov.S.readState(gov.p);
    const seen = state ? { ...state, admitted: (state.admitted || []).filter((a) => !a || a.session !== session) } : state;
    const res = gov.P.admit({ command, now, state: seen, kinds: (state && state.kinds) || {}, cfg: gov.cfg });
    if (res.decision === "defer") {
      return { decision: "defer", reason: res.reason, kind: res.kind, text: gov.P.pressedText(res, state) };
    }
    return { decision: "allow", reason: res.reason, kind: res.kind, expectedMB: res.expectedMB };
  } catch {
    return { decision: "allow", reason: "error", kind: null };
  }
}

/** Reserve the admitted step's slot and expected RAM until the watcher has measured it. */
export function reserveLoad(res, { now = Date.now(), gov = readGovernor(), session = SELF } = {}) {
  try {
    if (!gov || !res || !res.kind || res.reason === "watcher-absent" || res.reason === "governor-off" || res.reason === "error") return false;
    gov.S.recordAdmission(gov.p, { kind: res.kind, mb: res.expectedMB, session }, now, gov.cfg.admission.reserveMs);
    return true;
  } catch {
    return false;
  }
}

function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
}

/**
 * Wait until the governor admits `command`, at most `maxWaitMs`. Always resolves.
 * @param {string} command the command the step is about to run
 * @param {object} [o]
 * @param {string} [o.step] name for the progress line
 * @param {number} [o.maxWaitMs] 0 = ask once, never wait
 * @returns {Promise<{ outcome: "free"|"waited"|"timeout", waitedMs: number, reason?: string, text?: string }>}
 *   free = started at once · waited = the machine was pressed, then free · timeout = still pressed after
 *   maxWaitMs (the caller starts the step anyway). reason/text describe the last pressure seen.
 */
export async function waitForLoad(command, {
  step = "step", maxWaitMs = DEFAULT_LOAD_WAIT_SEC * 1000, pollMs = LOAD_POLL_MS, noteMs = LOAD_NOTE_MS, progress = null,
  now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ask = askLoad, reserve = reserveLoad,
} = {}) {
  const start = now();
  let last = null;
  let lastNote = null;
  try {
    for (;;) {
      const res = ask(command, { now: now() });
      const waitedMs = now() - start;
      if (!res || res.decision !== "defer") {
        reserve(res, { now: now() });
        return last ? { outcome: "waited", waitedMs, reason: last.reason, text: last.text } : { outcome: "free", waitedMs: 0 };
      }
      last = res;
      if (waitedMs >= maxWaitMs) return { outcome: "timeout", waitedMs, reason: res.reason, text: res.text };
      if (progress && (lastNote === null || now() - lastNote >= noteMs)) {
        lastNote = now();
        progress(`${step}: waiting for the machine ${fmtDur(waitedMs)} — ${res.text || res.reason}`);
      }
      await sleep(Math.max(1, Math.min(pollMs, maxWaitMs - waitedMs)));
    }
  } catch {
    return { outcome: "free", waitedMs: Math.max(0, now() - start) };
  }
}

/**
 * Tell the watcher that this process waits for what it starts next, until the returned function is called.
 * @returns {() => void}
 */
export function holdForeground(step, command, { now = Date.now(), gov = readGovernor(), pid = process.pid } = {}) {
  try {
    if (!gov || !gov.cfg.enabled) return () => {};
    const file = join(gov.p.foreground, `ship-${pid}-${step}.json`);
    gov.S.writeJson(file, { ppid: pid, startedAt: now, command: String(command).slice(0, 160), kind: gov.P.commandKind(command) });
    return () => { try { gov.S.removeFile(file); } catch { /* the watcher's sweep takes it */ } };
  } catch {
    return () => {};
  }
}

/**
 * Does the governor hold the step with this root pid back right now?
 * @returns {{ level: "capped"|"paused", text: string }|null}
 */
export function heldBack(pid, { now = Date.now(), gov = readGovernor() } = {}) {
  try {
    const state = gov && gov.cfg.enabled ? freshState(gov, now) : null;
    const t = state && (state.throttles || []).find((x) => String(x.jobId).startsWith(`${pid}@`) || (x.pids || []).some((p) => p.pid === pid));
    if (!t) return null;
    return { level: t.level === gov.P.LEVEL.PAUSE ? "paused" : "capped", text: (t.resources || []).join(", ").toUpperCase() };
  } catch {
    return null;
  }
}

/**
 * Is the machine pressed right now: an app with priority on CPU, disk or RAM, one of them over the 80 % budget,
 * or free RAM under the admission headroom?
 * @returns {{ pressed: boolean, resources?: string[], reason?: string, text?: string }|null} null = unknown
 *   (no governor or no fresh watcher state) — the caller measures by itself.
 */
export function machinePressed({ now = Date.now(), gov = readGovernor() } = {}) {
  try {
    if (!gov || !gov.cfg.enabled) return null;
    const state = freshState(gov, now);
    if (!state) return null;
    const p = state.pressure || {};
    const prio = (p.priority || []).filter((r) => r === "cpu" || r === "disk" || r === "ram");
    const resources = [...new Set([...prio, ...(p.over || []).filter((r) => r === "cpu" || r === "disk" || r === "ram")])];
    const free = state.sys && Number.isFinite(state.sys.freeMB) ? state.sys.freeMB : Infinity;
    if (!resources.includes("ram") && free < gov.cfg.admission.headroomMB) resources.push("ram");
    if (!resources.length) return { pressed: false };
    const reason = prio.length ? `priority:${state.priorityBy || "app"}` : `budget:${resources.join(",")}`;
    return { pressed: true, resources, reason, text: gov.P.pressedText({ pressed: resources, reason }, state) };
  } catch {
    return null;
  }
}
