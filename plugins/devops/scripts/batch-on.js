#!/usr/bin/env node
/**
 * batch-on — re-arms a `/do-batch` collection that ended on its own (expiry or
 * note cap) without a model turn, for the band's "Weiter sammeln" button
 * (docs/dev/mods.md § Batch collect). The notes stay where they are; the mode
 * gets a fresh window, and the watchdog is started again like in the skill's
 * activation step.
 *
 * stdin  JSON  { cwd, sessionId? }
 * stdout JSON  { ok: true, notes }  or  { ok: false, reason }
 * exit   0 only with `ok: true`.
 *
 * Refuses `inactive` when there is no mode file (nothing to continue: the band
 * only offers the button for an ended collection), `foreign` when the collection
 * belongs to another session (#841). A collection that is still running is left
 * as it is and answers ok (idempotent: a double press changes nothing).
 * A full collection gets room for as many further notes as its cap allowed.
 */
'use strict';

const fs = require('fs');
const B = require('../hooks/lib/batch-state');
const W = require('./batch-watchdog');

function on(request, now = Date.now()) {
  const cwd = request && typeof request.cwd === 'string' ? request.cwd : '';
  if (!cwd) return { ok: false, reason: 'no-cwd' };
  const mode = B.readMode(cwd);
  if (!mode) return { ok: false, reason: 'inactive' };
  if (B.isForeignSession(cwd, request.sessionId)) return { ok: false, reason: 'foreign' };
  let notes = 0;
  try { notes = B.countNotes(cwd); } catch { /* count is display only */ }
  const reason = B.expiryReason(cwd, now);
  const own = (() => { try { return B.countOwnNotes(cwd, request.sessionId); } catch { return notes; } })();
  if (mode.active === true && !reason) { B.claimMode(cwd, request.sessionId); return { ok: true, notes: own }; }
  const opts = {};
  if (typeof request.sessionId === 'string' && request.sessionId) opts.sessionId = request.sessionId;
  else if (typeof mode.sessionId === 'string' && mode.sessionId) opts.sessionId = mode.sessionId;
  // Decide first: a cap that is reached (also while the window ran out too) gets room for as many further notes as it allowed.
  if (typeof mode.maxNotes === 'number' && mode.maxNotes > 0) opts.maxNotes = notes >= mode.maxNotes ? notes + mode.maxNotes : mode.maxNotes;
  let before = null;
  try { before = fs.readFileSync(B.modePath(cwd), 'utf8'); } catch { /* restored as "no file" below */ }
  B.activate(cwd, opts);
  if (!B.isModeActive(cwd, now)) {
    // A failure leaves the mode file exactly as it was.
    try { if (before !== null) fs.writeFileSync(B.modePath(cwd), before, 'utf8'); } catch { /* best effort */ }
    return { ok: false, reason: 'not-armed' };
  }
  try { W.start(cwd); } catch { /* the watchdog only reminds; collecting works without it */ }
  return { ok: true, notes: own };
}

if (require.main === module) {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => { input += d; });
  process.stdin.on('end', () => {
    let out;
    try { out = on(JSON.parse(input || '{}')); } catch (e) { out = { ok: false, reason: String(e && e.message || e) }; }
    process.stdout.write(JSON.stringify(out) + '\n');
    process.exitCode = out.ok ? 0 : 1;
  });
}

module.exports = { on };
