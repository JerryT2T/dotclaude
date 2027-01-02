'use strict';
/**
 * @module governor/held-notices
 * @description Desktop notices that wait while an app has priority (a game), so that none pops up over it (#1489).
 *   `scripts/lib/desktop-notify.js` puts them here, the watcher shows them as one notice once the priority is over.
 *   A later notice with the same key replaces the earlier one, `drop` removes one that has become pointless, and
 *   one older than its `expiresAt` is never shown.
 *
 *   Priority is known only while a watcher runs, i.e. while Claude Code is open. A job that runs with Claude
 *   closed shows its notice at once, also over a game: holding it back with nobody there to show it would lose it.
 */

const path = require('path');
const S = require('./state');

const MAX_AGE_MS = 24 * 3600000;
const LIMIT = 20;

const fileOf = (p) => path.join(p.home, 'notices.json');
const read = (p) => { const d = S.readJson(fileOf(p), {}); return Array.isArray(d.notices) ? d.notices : []; };
function write(p, notices) {
  if (!notices.length) { S.removeFile(fileOf(p)); return; }
  S.writeJson(fileOf(p), { notices: notices.slice(-LIMIT) });
}
const keyOf = (msg) => String(msg.key || msg.title || 'devops');

/** An app holds priority right now, as a live watcher says. */
function priorityHeld(p, { now = Date.now(), staleMs = 30000, alive = S.isAlive } = {}) {
  const s = S.readState(p);
  return Boolean(s && now - (s.heartbeat || 0) < staleMs && alive(s.pid) && s.pressure && (s.pressure.priority || []).length);
}

/** @returns {boolean} the notice waits; false: show it now */
function hold(p, msg, { now = Date.now(), ...o } = {}) {
  if (!msg || msg.urgent || !priorityHeld(p, { now, ...o })) return false;
  const entry = { key: keyOf(msg), title: String(msg.title || ''), body: String(msg.body || ''), at: now, expiresAt: now + (msg.maxAgeMs || MAX_AGE_MS) };
  write(p, [...read(p).filter((n) => n.key !== entry.key), entry]);
  return true;
}

const drop = (p, key) => { const all = read(p); const rest = all.filter((n) => n.key !== key); if (rest.length !== all.length) write(p, rest); };
const waiting = (p, now = Date.now()) => read(p).filter((n) => n.expiresAt > now);

/** Everything that still counts as one notice, and the list is empty afterwards. null: nothing waits. */
function take(p, now = Date.now()) {
  const due = waiting(p, now);
  write(p, []);
  if (!due.length) return null;
  if (due.length === 1) return { title: due[0].title, body: due[0].body };
  return { title: `${due.length} Hinweise`, body: due.map((n) => `${n.title}: ${n.body}`).join(' · ') };
}

module.exports = { hold, drop, take, waiting, priorityHeld, MAX_AGE_MS };
