/**
 * @module governor/turn
 * @description Per-session turn state and `wait` heartbeats (#1386). Hooks record whether a
 *   session's turn runs (UserPromptSubmit: running, Stop: idle + time); a `cli.js wait <id>`
 *   touches a heartbeat file while it holds a queue entry. The watcher reads both to decide
 *   whether a live but idle session needs one wake-up (resume.js shouldWake). Kept in their own
 *   files under governor/turns and governor/waiters: the session record is rewritten by the
 *   watcher, a second writer there could lose a field. All best effort, never throws.
 */
'use strict';

const path = require('path');
const S = require('./state');

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function turnFile(p, sessionId) { return path.join(p.turns, `${sessionId}.json`); }

/**
 * @param {boolean} running true on UserPromptSubmit, false on Stop
 * @param {number} pending background tasks still running at that Stop (their end wakes the session)
 */
function markTurn(p, sessionId, running, now = Date.now(), pending = 0) {
  if (!SAFE_ID.test(String(sessionId || ''))) return false;
  try { S.writeJson(turnFile(p, sessionId), { sessionId, turnRunning: Boolean(running), at: now, ...(pending > 0 ? { pending } : {}) }); return true; } catch { return false; }
}

/** @returns {{turnRunning:boolean, at:number}|null} */
function readTurn(p, sessionId) {
  if (!SAFE_ID.test(String(sessionId || ''))) return null;
  const t = S.readJson(turnFile(p, sessionId), null);
  return t && typeof t.turnRunning === 'boolean' ? t : null;
}

function waiterFile(p, id) { return path.join(p.waiters, `${id}.json`); }

function beatWaiter(p, id, now = Date.now()) {
  if (!SAFE_ID.test(String(id || ''))) return;
  try { S.writeJson(waiterFile(p, id), { id, at: now }); } catch { /* advisory */ }
}

function clearWaiter(p, id) {
  if (!SAFE_ID.test(String(id || ''))) return;
  try { S.removeFile(waiterFile(p, id)); } catch { /* advisory */ }
}

/** A `wait` for this entry beat within `maxAgeMs` (poll is 3 s). */
function waiterFresh(p, id, now = Date.now(), maxAgeMs = 30000) {
  if (!SAFE_ID.test(String(id || ''))) return false;
  const w = S.readJson(waiterFile(p, id), null);
  return Boolean(w && Number.isFinite(w.at) && now - w.at <= maxAgeMs);
}

module.exports = { markTurn, readTurn, beatWaiter, clearWaiter, waiterFresh };
