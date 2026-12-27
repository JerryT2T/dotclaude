#!/usr/bin/env node
'use strict';
/**
 * @script cloud-usage
 * @version 0.1.0
 * @plugin devops
 * @description The account's usage inside a claude.ai cloud container, where neither the status
 *   line nor the Edge fetch exists. One minimal call of the ordinary CLI (`claude -p`) prints a
 *   `rate_limit_event`; its windows go into ~/.claude/usage-live.json in the shape every reader
 *   already knows (statusline-usage.js buildSnapshot, plus `source: "cli"`).
 *
 *     node cloud-usage.js [--json] [--quiet] [--max-age-min <n>] [--force]
 *
 *   Cost, measured 2026-12-26 with CLI 2.1.358: about 670 input and 4 output tokens on Haiku
 *   (0.00014 USD at list price) and 1.2 s. The same call without the flags below: 33,000 tokens, 7.5 s.
 *   A reading is reused for REUSE_MS, one call runs at a time per container.
 *
 *   No reading is never a number: the file keeps the last real one, marked `_cached` with the
 *   reason, or carries only the reason. Credentials are never read, the CLI signs itself in.
 *   refresh-usage-headless.js hands over to this script in the cloud, so its callers (get_usage,
 *   the card, the budget refresh, burn-plan) need no case of their own.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { isCloud } = require('../hooks/lib/environment');
const { writeFileAtomic } = require('../hooks/lib/atomic-write');
const { buildSnapshot } = require('./statusline-usage');

const REUSE_MS = 5 * 60_000;
const FAILURE_REUSE_MS = 60_000; // a call that just failed is not repeated by the next caller
// Together below the 60 s its synchronous callers grant.
const CALL_TIMEOUT_MS = 30_000;
const LOCK_WAIT_MS = 20_000;
const LOCK_STALE_MS = CALL_TIMEOUT_MS + 15_000;
const GUARD = 'DEVOPS_CLOUD_USAGE_CHILD';
const EXIT_NO_READING = 6;

/**
 * Safe mode: no hooks, plugins, skills, CLAUDE.md. `--bare` would be leaner still, but it cannot
 * sign in here (API key only), and an output limit below the answer makes the CLI retry three times.
 */
const ARGS = [
  '-p', 'Reply with ok', '--model', 'haiku', '--output-format', 'stream-json', '--verbose',
  '--safe-mode', '--setting-sources', '', '--strict-mcp-config', '--tools', '', '--disable-slash-commands',
  '--no-session-persistence', '--system-prompt', 'Answer only: ok',
];

/** The child belongs to no session: without these variables it also sends half the tokens. The sign-in stays. */
function childEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === 'ANTHROPIC_API_KEY') continue; // a project's key would be billed and knows no weekly limit
    if (k === 'CLAUDECODE' || k === 'CLAUDE_PID' || (k.startsWith('CLAUDE_CODE_') && !k.startsWith('CLAUDE_CODE_OAUTH'))) continue;
    out[k] = v;
  }
  return { ...out, [GUARD]: '1', DEVOPS_COMPLETION_NO_USAGE: '1' };
}

/** A share of a window (0.54) → percent (54); over the limit reads as 100; anything else is no number. */
function percent(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 2) return null;
  return Math.min(100, Math.round(v * 1000) / 10);
}

function epochSeconds(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? (v > 1e11 ? v / 1000 : v) : undefined;
}

/**
 * The windows of the last usable `rate_limit_event`, as the status line's `rate_limits`; null when
 * no line has one. Only the two windows by name: a scoped limit is never taken for the week.
 */
function parseRateLimits(stdout) {
  let found = null;
  for (const line of String(stdout || '').split('\n')) {
    if (!line.includes('rate_limit_event')) continue;
    let info;
    try { const e = JSON.parse(line); info = e && e.type === 'rate_limit_event' ? e.rate_limit_info : null; } catch { continue; }
    if (!info || typeof info !== 'object') continue;
    const windows = info.unifiedWindows && typeof info.unifiedWindows === 'object'
      ? info.unifiedWindows
      : { [info.rateLimitType]: info }; // an event of the one limit it is about
    const limits = {};
    for (const name of ['five_hour', 'seven_day']) {
      const w = windows[name];
      const pct = w && typeof w === 'object' ? percent(w.utilization) : null;
      if (pct !== null) limits[name] = { used_percentage: pct, resets_at: epochSeconds(w.resetsAt ?? w.resets_at) };
    }
    if (Object.keys(limits).length) found = { ...found, ...limits };
  }
  return found;
}

/** One CLI call. The event counts also when the call itself was refused (a used-up limit). */
function measure({ env = process.env, spawn = spawnSync, timeout = CALL_TIMEOUT_MS } = {}) {
  let r;
  for (const bin of ['claude', env.CLAUDE_CODE_EXECPATH].filter(Boolean)) {
    r = spawn(bin, ARGS, {
      cwd: os.tmpdir(), env: childEnv(env), encoding: 'utf8', timeout, killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!r.error || r.error.code !== 'ENOENT') break;
  }
  const limits = parseRateLimits(r.stdout);
  if (limits && limits.seven_day) return { limits };
  if (r.error) return { reason: r.error.code === 'ENOENT' ? 'claude CLI not found' : r.error.code === 'ETIMEDOUT' ? `claude CLI gave no answer in ${Math.round(timeout / 1000)} s` : `claude CLI failed (${r.error.code || 'error'})` };
  if (limits) return { reason: 'the claude CLI named no weekly window' };
  return { reason: `the claude CLI sent no rate limit event (exit ${r.status})` };
}

const read = (file) => { try { const d = JSON.parse(fs.readFileSync(file, 'utf8')); return d && typeof d === 'object' ? d : null; } catch { return null; } };
const ageMs = (iso, now) => { const t = Date.parse(iso || ''); return Number.isFinite(t) && t <= now + 60_000 ? Math.max(0, now - t) : Infinity; };

/** A real reading of the week, young enough and from before no reset. */
function usable(d, maxAgeMs, now) {
  if (!d || d._cached || !d.weekly) return false;
  const age = ageMs(d.timestamp, now);
  const reset = d.weekly.resetInMinutes;
  return age <= maxAgeMs && (reset == null || age < reset * 60_000);
}

/** `wx` file as the lock; a holder that died is replaced. Returns a release function or null. */
function lock(file) {
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => { try { fs.unlinkSync(file); } catch { /* taken over */ } };
    } catch (e) {
      if (e.code !== 'EEXIST') return () => {}; // no lock possible: better a second call than none
      try { if (Date.now() - fs.statSync(file).mtimeMs < LOCK_STALE_MS) return null; fs.unlinkSync(file); } catch { /* released meanwhile */ }
    }
  }
  return null;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The current reading, measured only when the stored one is older than `maxAgeMs`.
 * @returns {{ ok: boolean, data: object|null, reused?: boolean, reason?: string }} `ok: false`: usage is
 *   unknown now; `data` is then the last real reading marked as such, or nothing usable
 */
function refresh({ home = os.homedir(), env = process.env, maxAgeMs = REUSE_MS, force = false, spawn, timeout, waitMs = LOCK_WAIT_MS } = {}) {
  const file = path.join(home, '.claude', 'usage-live.json');
  const stored = (askedAt) => {
    const d = read(file);
    const now = Date.now();
    // A forced call takes what another call measured since it was asked for. Strictly since: a
    // reading stamped in the same millisecond was already there when the caller asked.
    const since = now - askedAt - 1;
    if (usable(d, force ? since : maxAgeMs, now)) return { ok: true, reused: true, data: d };
    if (d && d._cached && ageMs(d._failedAt, now) <= (force ? since : FAILURE_REUSE_MS)) return { ok: false, reused: true, data: d, reason: d._failureReason };
    return null;
  };
  if (env[GUARD] === '1') return { ok: false, data: read(file), reason: 'called from its own CLI call' };

  const askedAt = Date.now();
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch { /* the write below reports it */ }
  let release = null;
  while (true) {
    const hit = stored(askedAt);
    if (hit) return hit;
    release = lock(`${file}.cloud-lock`);
    if (release) break;
    if (Date.now() - askedAt >= waitMs) return { ok: false, data: read(file), reason: 'another reading is still running' };
    sleep(200);
  }
  try {
    const hit = stored(askedAt); // finished between the look and the lock
    if (hit) return hit;
    const { limits, reason } = measure({ env, spawn, timeout });
    const now = Date.now();
    const prev = read(file);
    let data;
    if (limits) {
      data = buildSnapshot({ rate_limits: limits }, prev, now);
      data.plan = (prev && prev.plan) || null; // the event names no plan: unknown, not a guessed label
      data.source = 'cli';
    } else {
      const last = prev && prev.weekly ? prev : { timestamp: null, session: null, weekly: null, plan: (prev && prev.plan) || null };
      const age = ageMs(last.timestamp, now);
      data = { ...last, source: 'cli', _cached: true, _ageMinutes: Number.isFinite(age) ? Math.round(age / 60_000) : null, _failureReason: reason, _failedAt: new Date(now).toISOString() };
    }
    try { writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`); } catch { /* the caller still gets the result */ }
    return limits ? { ok: true, reused: false, data } : { ok: false, reused: false, data, reason };
  } finally { release(); }
}

/** What a run states about the account: the week in percent, or why it is unknown. */
function summary(r, now = Date.now()) {
  if (!r.ok || !r.data.weekly) return { weekPct: null, reason: r.reason || 'no reading' };
  const at = Date.parse(r.data.timestamp);
  const { weekly, session, fiveHourSeen } = r.data;
  return {
    weekPct: weekly.pct,
    weekResetAt: weekly.resetInMinutes == null ? null : new Date(at + weekly.resetInMinutes * 60_000).toISOString(),
    ...(session && fiveHourSeen ? { windowPct: session.pct } : {}),
    at: r.data.timestamp, ageMinutes: Math.max(0, Math.round((now - at) / 60_000)),
  };
}

function line(s) {
  if (s.weekPct == null) return `usage unknown: ${s.reason}`;
  return `week ${s.weekPct}%${s.windowPct == null ? '' : ` · 5h window ${s.windowPct}%`}${s.weekResetAt ? ` · week resets ${s.weekResetAt}` : ''}${s.ageMinutes ? ` · read ${s.ageMinutes} min ago` : ''}`;
}

/** `cacheIsOk`: the exit code contract of refresh-usage-headless.js, 0 also when it could only mark the last reading. */
function main(argv = process.argv.slice(2), { cacheIsOk = false } = {}) {
  if (!isCloud()) {
    console.error('cloud-usage: only for a claude.ai cloud container; on the computer the status line and refresh-usage-headless.js deliver the usage.');
    return 5;
  }
  const i = argv.indexOf('--max-age-min');
  const min = i >= 0 ? Number(argv[i + 1]) : NaN;
  const r = refresh({ force: argv.includes('--force'), ...(min >= 0 ? { maxAgeMs: min * 60_000 } : {}) });
  const s = summary(r);
  if (argv.includes('--json')) console.log(JSON.stringify({ ok: r.ok, ...s }));
  else if (!argv.includes('--quiet') || argv.includes('--summary')) console.log(line(s));
  return r.ok || (cacheIsOk && r.data && r.data.weekly) ? 0 : EXIT_NO_READING;
}

if (require.main === module) process.exitCode = main();

module.exports = { ARGS, REUSE_MS, GUARD, EXIT_NO_READING, childEnv, percent, parseRateLimits, measure, refresh, summary, line, main };
