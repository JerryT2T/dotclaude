#!/usr/bin/env node
/**
 * @script statusline-usage
 * @version 0.1.0
 * @plugin devops
 *
 * Native usage source for the completion-card battery line.
 *
 * Claude Code pipes the session JSON to a `statusLine` command on stdin. That
 * JSON carries the live subscription rate limits:
 *   rate_limits.five_hour.used_percentage / .resets_at  (epoch SECONDS)
 *   rate_limits.seven_day.used_percentage / .resets_at
 * This script maps them onto the EXISTING usage-live.json schema (the same shape
 * refresh-usage-headless.js produces) and writes ~/.claude/usage-live.json — so
 * the warm cache stays minute-fresh with ZERO browser scrape and ZERO extra
 * Claude turn (the host runs this command on every status-line render).
 *
 * It ALSO prints a one-line status string to stdout, so it doubles as a real
 * status line. The Edge scraper (refresh-usage-headless.js) stays the lazy
 * fallback for this source's gaps: rate_limits is absent before the first API
 * response and for some Max OAuth logins (anthropics/claude-code#40094),
 * weeklySonnet + exact plan tier are not in the JSON, and a known bug can leak
 * an epoch-sized number into used_percentage (#52326 — guarded by rejecting >100).
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// A half-written plugin folder (mid-update) must never blank the status line:
// without plan.js the row follows the remembered window fact alone.
let planId = () => 'unknown';
let fiveHourWindow = (id, session, seen) => ({ applies: !!session && seen === true });
// Same rule as plan.js sessionDelivered, so the fallback never decides differently.
let sessionDelivered = (s) => !!s && s.pct != null && Number.isFinite(Number(s.pct))
  && ((s.resetInMinutes != null && Number.isFinite(Number(s.resetInMinutes))) || Number(s.pct) > 0);
try { ({ planId, fiveHourWindow, sessionDelivered } = require('../hooks/lib/plan')); } catch { /* fallbacks above */ }

const USAGE_JSON_PATH = path.join(os.homedir(), '.claude', 'usage-live.json');
// Rewrite at most this often when values are unchanged — but DO bump the
// timestamp past this age so the MCP server's warm-freshness check keeps
// hitting the fast path while the user is active.
const WRITE_THROTTLE_MS = 5000;

/** A used_percentage is only trusted as a finite number in [0,100]. The >100
 *  reject also defuses the epoch-leak bug (anthropics/claude-code#52326). */
function validPct(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
}

/** Epoch-seconds reset stamp → whole minutes from `nowMs`, floored at 0.
 *  Returns null when the stamp is missing/non-numeric. */
function resetInMinutes(resetsAtSec, nowMs) {
  if (typeof resetsAtSec !== 'number' || !Number.isFinite(resetsAtSec)) return null;
  return Math.max(0, Math.round((resetsAtSec * 1000 - nowMs) / 60000));
}

/**
 * The absolute reset time (epoch ms) of a window read from `prev`: the stored
 * anchor, else its countdown from the snapshot's timestamp. Re-deriving minutes
 * from a moving timestamp and rounding each time would freeze a countdown that
 * is rendered more often than every 30 s. Null when the window names no reset.
 */
function anchorOf(win, stamped, prevTimestamp, nowMs) {
  if (!win || win.resetInMinutes == null) return null;
  if (Number.isFinite(Number(stamped)) && Number(stamped) > 0) return Number(stamped);
  const ts = Date.parse(prevTimestamp || '');
  return (Number.isFinite(ts) ? ts : nowMs) + Number(win.resetInMinutes) * 60000;
}

/**
 * The previous 5 h window carried over while the host sends none (#40094).
 * A window that was DELIVERED (known reset) carries until its own reset: an
 * account with a real limit must not read as free in a brief host gap. An idle
 * placeholder (0 %, no reset) carries as is only for an account that had a real
 * window (`seen`); otherwise it is just the "no limit" stand-in.
 *
 * The countdown is anchored in `sessionResetAt` (anchorOf), kept beside the
 * snapshot. Returns `{ session, resetAt }` or null.
 */
function carriedSession(prev, nowMs, seen) {
  const s = prev && prev.session;
  if (!s) return null;
  if (s.resetInMinutes == null) {
    if (!seen || Number(s.pct) > 0) return null;
    return { session: s, resetAt: null };
  }
  const resetAt = anchorOf(s, prev.sessionResetAt, prev.timestamp, nowMs);
  const left = (resetAt - nowMs) / 60000;
  return left > 0 ? { session: { ...s, resetInMinutes: Math.round(left) }, resetAt } : null;
}

/**
 * The previous weekly window while the host sends none, counted down to its
 * anchor (`weeklyResetAt`) and dropped once that passed. Without a known reset
 * it carries as is. Returns `{ weekly, resetAt }` or null.
 */
function carriedWeekly(prev, nowMs) {
  const w = prev && prev.weekly;
  if (!w) return null;
  const resetAt = anchorOf(w, prev.weeklyResetAt, prev.timestamp, nowMs);
  if (resetAt == null) return { weekly: w, resetAt: null };
  const left = (resetAt - nowMs) / 60000;
  return left > 0 ? { weekly: { ...w, resetInMinutes: Math.round(left) }, resetAt } : null;
}

/**
 * The scoped weekly limits (Fable) come from the scraper only, so every render
 * carries them, each counted down to its own `resetAt`. An entry goes once its
 * reset passed; one without a reset goes with the week it was read in.
 */
function carriedScoped(prev, nowMs) {
  if (!prev || !Array.isArray(prev.scoped)) return [];
  const weekAt = anchorOf(prev.weekly, prev.weeklyResetAt, prev.timestamp, nowMs);
  return prev.scoped.flatMap((l) => {
    if (!l) return [];
    const resetAt = anchorOf(l, l.resetAt, prev.timestamp, nowMs);
    const until = resetAt == null ? Number(l.weekResetAt) || weekAt : resetAt;
    if (until != null && until <= nowMs) return [];
    if (resetAt == null) return [until == null ? l : { ...l, weekResetAt: until }];
    return [{ ...l, resetInMinutes: Math.round((resetAt - nowMs) / 60000), resetAt }];
  });
}

/**
 * Build the usage-live.json snapshot from the host status JSON, merging with the
 * previous on-disk snapshot so an absent/invalid window never clobbers a good
 * value (#40094 / pre-first-API-response). Returns null when NEITHER window has
 * trustworthy native data AND nothing can be carried over — caller then leaves
 * the file untouched and lets the scraper fallback handle it.
 *
 * @param {object} statusJson  parsed host stdin JSON
 * @param {object|null} prev   parsed previous usage-live.json (or null)
 * @param {number} nowMs       Date.now()
 * @param {string} [_tier]     unused: the plan never decides the 5 h row (kept for callers)
 */
function buildSnapshot(statusJson, prev, nowMs, _tier) {
  const rl = statusJson && statusJson.rate_limits;
  const five = rl && rl.five_hour;
  const seven = rl && rl.seven_day;

  const sessionValid = !!(five && validPct(five.used_percentage));
  const weeklyValid = !!(seven && validPct(seven.used_percentage));

  // No usable native window at all → signal "don't write".
  if (!sessionValid && !weeklyValid) return null;

  const seen = (prev && prev.fiveHourSeen === true)
    || (sessionValid && sessionDelivered({ pct: five.used_percentage, resetInMinutes: resetInMinutes(five.resets_at, nowMs) }));
  const carried = sessionValid ? null : carriedSession(prev, nowMs, seen);
  const session = sessionValid
    ? { pct: five.used_percentage, resetInMinutes: resetInMinutes(five.resets_at, nowMs) }
    : (carried && carried.session);

  const keptWeek = weeklyValid ? null : carriedWeekly(prev, nowMs);
  const weekly = weeklyValid
    ? {
        pct: seven.used_percentage,
        resetDay: null,  // native source carries duration only, no day/time string
        resetTime: null,
        resetInMinutes: resetInMinutes(seven.resets_at, nowMs),
      }
    : (keptWeek && keptWeek.weekly);

  // Need at least one real window to justify a write.
  if (!session && !weekly) return null;

  const snapshot = {
    timestamp: new Date(nowMs).toISOString(),
    session,
    weekly,
    plan: (prev && prev.plan) || 'Max Plan', // tier not in JSON — keep last/known label
  };
  // weeklySonnet is not exposed natively — preserve a prior value if present,
  // otherwise omit (matches the scraper emitting `undefined` when absent).
  if (prev && prev.weeklySonnet) snapshot.weeklySonnet = prev.weeklySonnet;
  const scoped = carriedScoped(prev, nowMs);
  if (scoped.length) snapshot.scoped = scoped;
  if (keptWeek && keptWeek.resetAt) snapshot.weeklyResetAt = keptWeek.resetAt;
  if (seen) snapshot.fiveHourSeen = true;
  if (carried && carried.resetAt) snapshot.sessionResetAt = carried.resetAt;
  return snapshot;
}

/** True when `next` differs from `prev` on any user-visible field, so we can
 *  skip churny sub-throttle rewrites that would only bump the timestamp. */
function snapshotChanged(prev, next) {
  if (!prev) return true;
  const a = prev.session || {}, b = next.session || {};
  const c = prev.weekly || {}, d = next.weekly || {};
  return a.pct !== b.pct || a.resetInMinutes !== b.resetInMinutes
      || c.pct !== d.pct || c.resetInMinutes !== d.resetInMinutes;
}

/** Compact one-line status string for the terminal status line. */
function renderStatusLine(snapshot, statusJson, tier) {
  const model = statusJson && statusJson.model && statusJson.model.display_name;
  if (!snapshot) return model || '';
  const parts = [];
  if (model) parts.push(model);
  if (snapshot.session && fiveHourWindow(tier || planId(snapshot.plan), snapshot.session, snapshot.fiveHourSeen === true).applies) parts.push(`5h ${snapshot.session.pct}%`);
  if (snapshot.weekly) parts.push(`Wk ${snapshot.weekly.pct}%`);
  return parts.join('  ·  ');
}

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

/** Atomic write (tmp + rename) so a concurrent reader never sees a partial file. */
function writeAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, filePath);
}

/**
 * Plan id for this render: the shared lookup (credentials first, the snapshot
 * label second; budget.js resolvePlan, cached per session in the temp dir so a
 * render stays cheap). Falls back to the label alone.
 */
function resolveTier(label, statusJson) {
  try {
    const sid = statusJson && typeof statusJson.session_id === 'string' && /^[\w-]{1,80}$/.test(statusJson.session_id) ? statusJson.session_id : null;
    return require('../hooks/lib/budget').resolvePlan(label, { sessionId: sid }).tier;
  } catch {
    return planId(label);
  }
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch { /* no stdin available */ }
  let statusJson = null;
  try { statusJson = JSON.parse(raw); } catch { statusJson = null; }

  const prev = readJson(USAGE_JSON_PATH);
  const nowMs = Date.now();

  const tier = resolveTier(prev && prev.plan, statusJson);
  let display = prev;
  if (statusJson) {
    const snapshot = buildSnapshot(statusJson, prev, nowMs, tier);
    if (snapshot) {
      const prevTs = prev && prev.timestamp ? Date.parse(prev.timestamp) : 0;
      const stale = !prevTs || (nowMs - prevTs) > WRITE_THROTTLE_MS;
      if (snapshotChanged(prev, snapshot) || stale) {
        try { writeAtomic(USAGE_JSON_PATH, snapshot); display = snapshot; }
        catch { /* non-fatal — status line still prints */ }
      }
    }
  }

  process.stdout.write(renderStatusLine(display, statusJson, tier));
}

if (require.main === module) main();

module.exports = {
  main,
  validPct,
  resetInMinutes,
  buildSnapshot,
  snapshotChanged,
  renderStatusLine,
};
