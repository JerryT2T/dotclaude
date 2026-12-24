/**
 * @module governor/queue
 * @description Deferred heavy commands. The governor does NOT run them
 *   (running detached would bypass Claude's permission prompts and could run
 *   against a stale working tree — deliberate spec change, see
 *   deep-knowledge/load-governor.md). It only RECORDS them; when headroom
 *   returns the watcher marks an entry `ready`, and a UserPromptSubmit /
 *   SessionStart hook tells the session (or the next session in the same
 *   repo) that it can re-run them under normal permissions. Each entry keeps
 *   the cwd/branch/HEAD it was deferred at as drift context for Claude.
 *   A `pause` entry (#1428) is work Claude stopped by itself: no command, a note
 *   on what is left, ready once the app it waits for is gone and nothing presses.
 *   Entries expire after 24 h. Decisions are pure; the fs helpers are thin.
 */
'use strict';

const path = require('path');
const { writeJson, readDir, removeFile } = require('./state');

function newId(now) { return `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`; }

// registered: the session had a governor record when it deferred — the proof that a later missing
// record means it ended (resume.js); a session the governor never saw is never resumed.
function newEntry({ command, cwd, branch, head, sessionId, kind, reason, now, registered }) {
  return {
    id: newId(now), command, cwd: cwd || null, branch: branch || null, head: head || null,
    sessionId: sessionId || null, registered: Boolean(registered), kind: kind || null, reason: reason || null,
    created_at: now, status: 'queued', starvationNotified: false,
  };
}

/** Work Claude paused by itself. `untilExit`: exe name; `untilApp`: app key that held priority when it paused. */
function newPause({ note, reason, untilExit, untilApp, ...rest }) {
  return { ...newEntry({ ...rest, command: null, reason }), type: 'pause', note, untilExit: untilExit || null, untilApp: untilApp || null };
}

const exeName = (s) => String(s || '').toLowerCase().replace(/^.*[\\/]/, '').replace(/\.exe$/, '');

/**
 * Whether what an entry waits for is over (load pressure is checked by the caller).
 * @param {{procs?:object[], runningApps?:Set<string>}} seen the last scan; without it an app counts as still running
 */
function pauseOver(e, now, cfg, seen) {
  if (e.type !== 'pause') return true;
  if (e.untilExit || e.untilApp) {
    if (!seen || !seen.procs || !seen.procs.length) return false;
    if (e.untilExit && seen.procs.some((x) => exeName(x.name) === exeName(e.untilExit))) return false;
    return !(e.untilApp && seen.runningApps && seen.runningApps.has(e.untilApp));
  }
  return now - (e.created_at || 0) >= ((cfg.resume && cfg.resume.pauseMinMs) || 0);
}

/** One line for a person or Claude: the command, or what the pause left open. */
function label(e) { return e.type === 'pause' ? `paused work: ${e.note}` : String(e.command); }

function isExpired(e, now, cfg) { return now - (e.created_at || 0) >= cfg.queueExpiryMs; }

/** Mark an entry ready to re-run (headroom returned). Idempotent. */
function markReady(e, now) { return { ...e, status: 'ready', readyAt: now }; }

function starving(e, now, cfg) { return e.status !== 'ready' && !e.starvationNotified && now - e.created_at >= cfg.starvationMs; }

/**
 * Entries a session may be told about: ready and unexpired; the deferring
 * session gets its own, another session in the same cwd only once the
 * deferring session is gone. A pause belongs to its own session only.
 * De-duplicated by command + cwd.
 * @param {{cwd?:string, sessionId?:string, liveSessions?:Set<string>}} who
 */
function readyFor(entries, now, cfg, who = {}) {
  const live = who.liveSessions || new Set();
  const seen = new Set();
  return entries.filter((e) => e.status === 'ready' && !isExpired(e, now, cfg))
    .filter((e) => (e.sessionId && e.sessionId === who.sessionId)
      || (e.type !== 'pause' && (!who.cwd || !e.cwd || e.cwd === who.cwd) && !(e.sessionId && live.has(e.sessionId))))
    .sort((a, b) => a.created_at - b.created_at)
    .filter((e) => { const k = `${e.cwd}\n${label(e)}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

function save(dir, e) { writeJson(path.join(dir, `${e.id}.json`), e); }

/** Record a deferral; the same command + cwd already recorded is reused (back to `queued`), never duplicated. */
function record(dir, e, now, cfg) {
  const dup = list(dir).find((x) => label(x) === label(e) && (x.type !== 'pause' || x.sessionId === e.sessionId) && x.cwd === e.cwd && !isExpired(x, now, cfg));
  const out = dup ? { ...dup, ...(e.type === 'pause' ? { created_at: e.created_at, untilExit: e.untilExit, untilApp: e.untilApp, mentioned: undefined } : {}), status: 'queued', sessionId: e.sessionId || dup.sessionId, registered: e.registered, reason: e.reason, resumedAt: undefined, wokenAt: undefined } : e;
  save(dir, out);
  return out;
}
function list(dir) { return readDir(dir).map((x) => x.data).filter((e) => e && e.id); }
function remove(dir, id) { return removeFile(path.join(dir, `${id}.json`)); }

module.exports = { newPause, pauseOver, label, newEntry, isExpired, markReady, starving, readyFor, record, save, list, remove };
