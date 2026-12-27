#!/usr/bin/env node
/**
 * @script refresh-usage-headless
 * @version 0.6.0
 * @plugin devops
 *
 * Headless Usage Fetcher for claude.ai
 *
 * Spawns a dedicated, isolated Edge instance with its own user-data-dir under
 * ~/.claude/edge-usage-profile — completely independent of the user's main
 * Edge windows/tabs. Fetches usage via a cookie-authed in-page call to the
 * internal API (GET /api/organizations/{id}/usage — the settings page became
 * an SPA overlay in 2026-05 that never renders headless, so DOM scraping is
 * only a last-resort fallback), then leaves the hidden instance for reuse.
 * The user's main Edge is never touched.
 *
 * Login: the scraper profile starts empty. On first run it needs a one-time
 * visible login to claude.ai; cookies then persist in the scraper profile
 * and subsequent runs are fully headless/invisible.
 *
 * Exit codes:
 *   0 = success
 *   2 = not logged in (a visible login window is opened only WITHOUT --no-login)
 *   3 = parse error
 *   4 = scrape failed
 *   5 = scraper instance could not be launched
 *   6 = cloud container only: the CLI gave no reading (cloud-usage.js)
 *
 * Flags:
 *   --quiet           suppress debug logs (--summary still prints)
 *   --summary         after success, print formatted usage box
 *   --check-only      report whether the scraper CDP is currently alive (0/5)
 *   --no-login        never open a visible login window — on a logged-out
 *                     profile just return code 2 and serve cache. Used by the
 *                     automatic completion-card path so it stays zero-interaction
 *                     (the card needs only the 5h/weekly numbers, which the native
 *                     statusLine source already provides token-free). A one-time
 *                     login is offered only on an explicit manual run (no flag).
 *   --login-prompt    the automatic hook path (SessionStart / prompt budget
 *                     refresh): on a logged-out profile open ONE maximized login
 *                     window in the foreground, machine-wide at most once per
 *                     AUTO_LOGIN_RETRY_MS — the user only has to sign in. Without
 *                     it a revoked claude.ai session stayed silent ("refresh
 *                     failed: not logged in") until someone typed "refresh usage".
 */

const { execSync, execFileSync, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { psQuote } = require('./lib/ps-quote');
const { planId, planLabel, sessionDelivered } = require('../hooks/lib/plan');
const { usageShape, weeklyAllLimit, recordDrift, clearDrift } = require('../hooks/lib/usage-drift');

// Store usage data in ~/.claude — same location regardless of CWD or worktree
const SCRIPTS_DIR = path.join(os.homedir(), '.claude');
const USAGE_LIVE_PATH = path.join(SCRIPTS_DIR, 'usage-live.json');
const SCRAPER_PROFILE_DIR = path.join(SCRIPTS_DIR, 'edge-usage-profile');
const SCRAPER_PID_FILE = path.join(SCRIPTS_DIR, 'edge-usage-scraper.pid');
// Sticky "a visible login window was opened — don't open another" marker. A PID
// is unreliable on Windows (Edge re-execs into a singleton and the launched PID
// dies within seconds), so we guard on an age-bounded marker instead: at most
// ONE visible login window per LOGIN_RETRY_AFTER_MS, cleared the instant a
// scrape succeeds.
const LOGIN_MARKER_FILE = path.join(SCRIPTS_DIR, 'edge-usage-login-pending.json');
const LOGIN_RETRY_AFTER_MS = 30 * 60 * 1000;
// The automatic path (--login-prompt) reopens an ignored login window far less
// often than a manual run: every parallel session's hook would otherwise pull
// one to the foreground every 30 min while the user is busy elsewhere.
const AUTO_LOGIN_RETRY_MS = 4 * 60 * 60 * 1000;
// Machine-wide locks so parallel sessions don't each spawn an Edge window.
const LAUNCH_LOCK_FILE = path.join(SCRIPTS_DIR, 'edge-usage-launch.lock');
const LOGIN_LOCK_FILE = path.join(SCRIPTS_DIR, 'edge-usage-login.lock');
const LAUNCH_LOCK_STALE_MS = 60 * 1000;     // a cold launch finishes well under a minute
const LOGIN_LOCK_STALE_MS = 5 * 60 * 1000;  // leave time for the user to finish logging in
// If the cached usage-live.json is fresher than this, skip the Edge launch
// entirely and just print the cached summary. Prevents window-spam when the
// card is rendered in rapid succession.
const FRESH_CACHE_MAX_AGE_SECONDS = 15;
const USAGE_URL = 'https://claude.ai/settings/usage';
const LOGIN_URL = 'https://claude.ai/login';
const CDP_PORT = 9223;
const CDP_URL = `http://127.0.0.1:${CDP_PORT}`;
const EDGE_EXE = findEdgeExecutable();

/** Locate Edge executable across common install paths and registry. */
function findEdgeExecutable() {
  const candidates = [
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
  ];
  for (const p of candidates) {
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  // Registry fallback
  try {
    const reg = execSync(
      'reg query "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\msedge.exe" /ve',
      { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    const match = reg.match(/REG_SZ\s+(.+)/);
    if (match) {
      const regPath = match[1].trim();
      try { if (fs.statSync(regPath).isFile()) return regPath; } catch {}
    }
  } catch {}
  // Last resort — hope it's on PATH
  return 'msedge.exe';
}

// A claude.ai cloud container has no Edge: the CLI delivers the reading there, and every
// caller of this script gets it without a case of its own.
if (require.main === module && require('../hooks/lib/environment').isCloud()) {
  process.exit(require('./cloud-usage').main(process.argv.slice(2), { cacheIsOk: true }));
}

// Platform guard — Edge CDP scraper is Windows-only. Only EXIT when run as the
// main script; when required (e.g. by the unit tests on a Linux CI runner) the
// platform-agnostic exports must stay importable without killing the process.
if (process.platform !== 'win32' && require.main === module) {
  if (!process.argv.includes('--quiet')) {
    console.log('refresh-usage-headless: Edge CDP scraper is Windows-only. Skipping.');
  }
  process.exit(5);
}

const isQuiet = process.argv.includes('--quiet');
const printSummary = process.argv.includes('--summary');
const checkOnly = process.argv.includes('--check-only');
// Automatic card path passes this — it must never steal focus with a login
// window. Only an explicit manual run (without the flag) may open one.
const noLogin = process.argv.includes('--no-login');
// Automatic hook path — may open the login window, rate-limited machine-wide.
const loginPrompt = process.argv.includes('--login-prompt');

function log(...args) {
  if (!isQuiet) console.log(...args);
}

function parseUsageText(text) {
  const pctMatches = [...text.matchAll(/(?:\d{1,2}:\d{2})?(\d{1,3}) % (?:verwendet|used)/g)];
  const pcts = pctMatches.map(m => parseInt(m[1]));

  // Match session reset: "Zurücksetzung in 2 Std. 30 Min." or just "30 Min." (< 1h left)
  const resetMatch = text.match(
    /(?:Zurücksetzung in|Resets? in)\s+(?:(\d+)\s*(?:Std\.|hr)\.?\s*)?(\d+)\s*(?:Min\.|min)/
  );
  // Fallback: hours-only format "Zurücksetzung in 2 Std." (no minutes)
  const resetMatchHoursOnly = !resetMatch && text.match(
    /(?:Zurücksetzung in|Resets? in)\s+(\d+)\s*(?:Std\.|hr)/
  );
  const resetMinutes = resetMatch
    ? (parseInt(resetMatch[1]) || 0) * 60 + (parseInt(resetMatch[2]) || 0)
    : resetMatchHoursOnly
      ? (parseInt(resetMatchHoursOnly[1]) || 0) * 60
      : null;

  const weeklyMatch = text.match(
    /(?:Alle Modelle|All Models)[\s\S]*?(?:Zurücksetzung|Reset)\s+(\w+)\.?,?\s*(\d{1,2}:\d{2})/
  );

  if (pcts.length < 2) return null;

  // Compute weekly reset in minutes from resetDay + resetTime
  let weeklyResetMinutes = null;
  if (weeklyMatch) {
    const dayAbbrev = (weeklyMatch[1] || '').replace(/\.$/, '').toLowerCase();
    const dayMap = { so: 0, su: 0, mo: 1, di: 2, tu: 2, mi: 3, we: 3, do: 4, th: 4, fr: 5, sa: 6 };
    const targetDow = dayMap[dayAbbrev];
    if (targetDow != null && weeklyMatch[2]) {
      const [hh, mm] = weeklyMatch[2].split(':').map(Number);
      const now = new Date();
      const nowDow = now.getDay();
      let daysUntil = (targetDow - nowDow + 7) % 7;
      if (daysUntil === 0) {
        // Same day — check if reset time is still ahead
        const resetTodayMs = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm).getTime();
        if (now.getTime() >= resetTodayMs) daysUntil = 7; // already passed today → next week
      }
      const resetDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntil, hh, mm);
      weeklyResetMinutes = Math.round((resetDate.getTime() - now.getTime()) / 60000);
    }
  }

  // Fallback: when weekly reset is < 24h away, claude.ai shows duration format
  // ("Zurücksetzung in X Std. Y Min." or just "X Min.") instead of day+time.
  // "Alle Modelle" appears FIRST under weekly limits, followed by per-model
  // sections (e.g. "Nur Sonnet"). Take the FIRST duration match after
  // "Alle Modelle" — that's the weekly reset, not a per-model one.
  if (weeklyResetMinutes == null) {
    const afterAllModels = text.match(/(?:Alle Modelle|All Models)([\s\S]*)/);
    if (afterAllModels) {
      const firstDuration = afterAllModels[1].match(
        /(?:Zurücksetzung in|Resets? in)\s+(?:(\d+)\s*(?:Std\.|hr)\.?\s*)?(\d+)\s*(?:Min\.|min)/
      );
      if (firstDuration) {
        weeklyResetMinutes = (parseInt(firstDuration[1]) || 0) * 60 + (parseInt(firstDuration[2]) || 0);
      }
    }
  }
  // Fallback: hours-only format ("Zurücksetzung in X Std." without minutes)
  if (weeklyResetMinutes == null) {
    const afterAllModels = text.match(/(?:Alle Modelle|All Models)([\s\S]*)/);
    if (afterAllModels) {
      const firstHoursDuration = afterAllModels[1].match(
        /(?:Zurücksetzung in|Resets? in)\s+(\d+)\s*(?:Std\.|hr)/
      );
      if (firstHoursDuration) {
        weeklyResetMinutes = (parseInt(firstHoursDuration[1]) || 0) * 60;
      }
    }
  }

  return {
    timestamp: new Date().toISOString(),
    session: { pct: pcts[0], resetInMinutes: resetMinutes },
    weekly: {
      pct: pcts[1],
      resetDay: weeklyMatch ? weeklyMatch[1] + '.' : null,
      resetTime: weeklyMatch ? weeklyMatch[2] : null,
      resetInMinutes: weeklyResetMinutes
    },
    weeklySonnet: pcts[2] != null ? { pct: pcts[2] } : undefined,
    plan: 'Max Plan'
  };
}

/**
 * Map the claude.ai internal usage API payload onto the usage-live.json schema.
 * Primary data source since the settings page became an SPA overlay that never
 * renders headless (DOM scrape dead since 2026-05-31) — the in-page,
 * cookie-authed `GET /api/organizations/{id}/usage` is richer and immune to UI
 * redesigns.
 *
 * @param {object|null} usage       parsed /usage response (five_hour, seven_day, …)
 * @param {object|null} rateLimits  parsed /rate_limits response (rate_limit_tier)
 * @param {number} nowMs
 * @returns {object|null} snapshot in the existing usage-live.json schema, or
 *   null when the payload carries no trustworthy five_hour utilization. An
 *   idle window (`five_hour: null` beside a valid seven_day) maps to 0 %.
 */
function mapApiUsage(usage, rateLimits, nowMs) {
  // Clamped to [0,100]: an over-quota reading (>100%) must not overflow the
  // 14-char bar, and the statusline writer's validPct would reject it anyway.
  const pctOf = (v) => (typeof v === 'number' && Number.isFinite(v)
    ? Math.min(100, Math.max(0, Math.round(v)))
    : null);
  const resetMin = (iso) => {
    const t = typeof iso === 'string' ? Date.parse(iso) : NaN;
    return Number.isFinite(t) ? Math.max(0, Math.round((t - nowMs) / 60_000)) : null;
  };

  // seven_day stays primary; limits[] (weekly_all) is the fallback when it is absent.
  const weeklyAll = weeklyAllLimit(usage);
  const weeklySrc = usage && usage.seven_day && pctOf(usage.seven_day.utilization) !== null
    ? { pct: pctOf(usage.seven_day.utilization), resetsAt: usage.seven_day.resets_at }
    : (weeklyAll ? { pct: pctOf(weeklyAll.percent), resetsAt: weeklyAll.resets_at } : null);
  const weeklyPct = weeklySrc ? weeklySrc.pct : null;
  // #1009: `five_hour: null` means the 5-hour window has not started (no usage
  // since its reset) or, on Ultra, that there is no such limit. With a valid weekly
  // reading that is 0 %, not "no data". Anything else that is not a usable window
  // writes NOTHING, so a good snapshot is never overwritten by a guess: a garbage
  // `five_hour` (Pro at 95 % must not read as 0 % and free), and an absent key on
  // every plan but Ultra. Only Ultra without the key is weekly-only (session null).
  const fh = usage ? usage.five_hour : undefined;
  let session;
  if (fh === null) {
    if (weeklyPct === null) return null;
    session = { pct: 0, resetInMinutes: null };
  } else if (fh === undefined) {
    if (weeklyPct === null || planId(rateLimits && rateLimits.rate_limit_tier) !== 'ultra') return null;
    session = null;
  } else {
    const p = pctOf(fh.utilization);
    if (p === null) return null;
    session = { pct: p, resetInMinutes: resetMin(fh.resets_at) };
  }

  const snapshot = {
    timestamp: new Date(nowMs).toISOString(),
    session,
    weekly: weeklyPct === null ? null : {
      pct: weeklyPct,
      resetDay: null,  // API carries durations only — no day/time strings
      resetTime: null,
      resetInMinutes: resetMin(weeklySrc.resetsAt),
    },
    plan: tierLabel(rateLimits && rateLimits.rate_limit_tier),
  };
  // Scoped weekly limits (Fable) come from limits[] only, so a plan without one has none.
  const scoped = (Array.isArray(usage.limits) ? usage.limits : [])
    .filter((l) => l && l.kind === 'weekly_scoped' && l.scope && l.scope.model && typeof l.scope.model.display_name === 'string' && pctOf(l.percent) !== null)
    .map((l) => ({ name: l.scope.model.display_name, pct: pctOf(l.percent), resetInMinutes: resetMin(l.resets_at) }));
  if (scoped.length) snapshot.scoped = scoped;
  const sonnetPct = pctOf(usage.seven_day_sonnet && usage.seven_day_sonnet.utilization);
  if (sonnetPct !== null) snapshot.weeklySonnet = { pct: sonnetPct };
  return snapshot;
}

/** Plan label from the API's rate_limit_tier (plan.js resolves the aliases); unknown/absent tiers → generic label. */
function tierLabel(tier) {
  return planLabel(planId(tier)) || 'Max Plan';
}

async function isCDPAvailable() {
  try {
    const res = await fetch(CDP_URL + '/json/version', { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch { return false; }
}

/**
 * Kill every Edge process that belongs to the dedicated scraper profile.
 *
 * Robust against Edge's bootstrap re-exec on Windows: the PID returned by
 * spawn() is a short-lived launcher that exits seconds after handing off to the
 * real singleton, so `taskkill /PID <stored>` silently no-ops while the real
 * browser lingers — this is what let orphans pile up across parallel sessions
 * (observed: 14 stray CDP instances ≈ 4 GB). Matching the unique
 * --user-data-dir on the LIVE command line kills the ACTUAL instances.
 *
 * Self-skips while a login window is pending so it can never kill the visible
 * window the user is logging in with. Windows-only (the scraper is Windows-only)
 * and never touches the user's main Edge — only this isolated profile.
 */
function reapScraperInstances() {
  if (process.platform !== 'win32') return;
  if (loginPending()) return; // never reap the visible login window mid-login
  const needle = path.basename(SCRAPER_PROFILE_DIR); // 'edge-usage-profile'
  const ps =
    "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | " +
    "Where-Object { $_.CommandLine -like '*" + needle + "*' } | " +
    "ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop } catch {} }";
  // Encoded, not `-Command "${ps}"`: cmd stripped the inner quotes around
  // Name='msedge.exe', Get-CimInstance rejected the filter and the reap never
  // killed anything. The hidden off-screen scraper then survived every "reap",
  // and the visible login window was handed to it — a ghost window at
  // -32000,-32000 that the taskbar preview showed but no click brought up.
  try {
    execFileSync('powershell.exe', powershellArgs(ps), { timeout: 8000, stdio: 'ignore', windowsHide: true });
  } catch { /* best-effort reap */ }
}

/** PowerShell argv for a script, base64-encoded so no shell quoting layer can mangle it. */
function powershellArgs(script) {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

/**
 * Who owns <pid> right now? (#328)
 *
 * The PID file is written once at launch and nothing observes the child's
 * exit — the launcher spawns Edge detached + unref'd and this process exits
 * seconds later — so the file goes stale the moment the scraper quits, and
 * Windows reuses PIDs within hours. A blind `taskkill /PID <stale> /T` then
 * kills whatever owns that number today; observed: the user's MAIN Edge tree,
 * right after a completion card rendered. So before any kill, ask the OS who
 * holds the pid and require BOTH the image name and our unique profile dir on
 * the live command line.
 *
 * @returns {'ours'|'foreign'|'gone'|'unknown'} — only `ours` may be killed.
 *   `unknown` (query failed / timed out) is deliberately not killable: a
 *   scraper we cannot verify is caught by the command-line reap anyway.
 */
function classifyScraperPid(pid, { exec = execSync, needle = path.basename(SCRAPER_PROFILE_DIR) } = {}) {
  if (!(pid > 0)) return 'gone';
  const ps =
    `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}'; ` +
    "if ($p) { $p.Name + '|' + $p.CommandLine }";
  let out;
  try {
    out = exec(`powershell -NoProfile -NonInteractive -Command "${ps}"`, {
      encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return 'unknown';
  }
  const line = String(out || '').trim();
  if (!line) return 'gone';
  const sep = line.indexOf('|');
  const name = (sep === -1 ? line : line.slice(0, sep)).trim().toLowerCase();
  const cmdline = sep === -1 ? '' : line.slice(sep + 1);
  return (name === 'msedge.exe' && cmdline.includes(needle)) ? 'ours' : 'foreign';
}

/**
 * Kill the scraper instance. PID-file path first — but only after
 * `classifyScraperPid()` has confirmed the pid still belongs to OUR scraper
 * (#328); a stale file pointing at a foreign process is just deleted. No `/T`:
 * the command-line reap below already catches children and the real singleton
 * the short-lived launcher pid missed. Bounded by timeouts so a wedged query or
 * taskkill can't hang the whole refresh under the MCP's 60s budget. Never
 * touches the user's main Edge.
 *
 * Dependencies are injectable for the unit tests only; production callers pass
 * nothing.
 */
function killScraperInstance({ exec = execSync, pidFile = SCRAPER_PID_FILE, reap = reapScraperInstances, classify = classifyScraperPid } = {}) {
  let pid = 0;
  try { pid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10); } catch {}
  if (pid > 0) {
    const owner = classify(pid, { exec });
    if (owner === 'ours') {
      try { exec(`taskkill /F /PID ${pid}`, { stdio: 'ignore', timeout: 5000, windowsHide: true }); } catch {}
    } else {
      log(`Scraper PID file is stale (pid ${pid} is ${owner}) — not killing, dropping the file`);
    }
  }
  try { fs.unlinkSync(pidFile); } catch {}
  reap();
}

/**
 * Open the visible login window so that it actually stays open.
 *
 * 2026-10-01: a manual "refresh usage" reaped the hidden scraper and launched
 * the login window right away — while the reaped Edge was still shutting down.
 * The new launch handed off to that dying singleton and vanished with it, so
 * the user saw no window at all. Wait until the old instance has released the
 * profile (CDP gone), launch, then check the window is still up a few seconds
 * later and relaunch once if it is not.
 *
 * @returns {Promise<boolean>} true when the login window is up
 */
async function openLoginWindow({
  launch = () => launchScraperInstance({ visible: true, url: LOGIN_URL }),
  cdpAlive = isCDPAvailable,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  releaseWaitMs = 10000,
  settleMs = 4000,
} = {}) {
  for (let waited = 0; waited < releaseWaitMs && await cdpAlive(); waited += 500) await sleep(500);
  for (let attempt = 1; attempt <= 2; attempt++) {
    const pid = await launch();
    if (pid) {
      await sleep(settleMs);
      if (await cdpAlive()) return true;
      log(`Login window vanished after launch (attempt ${attempt}/2)`);
    }
  }
  return false;
}

/** Age of a lock file in ms, or Infinity if absent/unreadable. */
function lockAgeMs(lockFile) {
  try { return Date.now() - fs.statSync(lockFile).mtimeMs; } catch { return Infinity; }
}

/**
 * Atomically acquire a machine-wide lock so only ONE parallel session performs
 * a guarded action (cold launch / opening the login window). Uses exclusive
 * create ('wx'), which is atomic at the OS level — no check-then-act race.
 *
 * @param {string} lockFile
 * @param {() => boolean} isStale  reclaim predicate for an abandoned lock
 * @returns {boolean} true if this process won the lock
 */
function acquireLock(lockFile, isStale) {
  try { if (isStale()) fs.unlinkSync(lockFile); } catch {}
  try {
    const fd = fs.openSync(lockFile, 'wx');
    fs.writeSync(fd, String(process.pid));
    fs.closeSync(fd);
    return true;
  } catch { return false; }
}

function releaseLock(lockFile) {
  try { fs.unlinkSync(lockFile); } catch {}
}

// The scraper only needs claude.ai cookies. Left alone, the profile grew to
// 2.5 GB: implicit Windows-account sign-in turned on sync, which pulled the
// user's extensions in, and component updates, metrics and an uncapped disk
// cache added the rest. One cold launch then read ~180 MB and wrote ~100 MB.
const SCRAPER_DISK_CACHE_BYTES = 32 * 1024 * 1024;
// Chromium honours only the LAST --disable-features switch, so every feature
// goes into this one list.
const SCRAPER_DISABLED_FEATURES = [
  'msEdgeFeatureOverrides',
  'msImplicitSignin',
];
// Regrowable bloat removed once from profiles created before the lean flags.
// Cookies, Login Data, Local/Session Storage, IndexedDB and Local State stay —
// the login must survive.
const SCRAPER_PRUNE_DIRS = [
  'BrowserMetrics',
  'component_crx_cache',
  'ProvenanceData',
  path.join('Default', 'Cache'),
  path.join('Default', 'Code Cache'),
  path.join('Default', 'GPUCache'),
  path.join('Default', 'DawnWebGPUCache'),
  path.join('Default', 'Extensions'),
  path.join('Default', 'Local Extension Settings'),
  path.join('Default', 'Extension State'),
];
const SCRAPER_SLIM_MARKER = '.dotclaude-slim-v1';

/**
 * Edge command line for the dedicated scraper instance. Both window modes share
 * one profile, so the lean switches apply to both: a login window must not turn
 * sync or extensions back on.
 *
 * @param {{ visible?: boolean, url?: string, profileDir?: string, port?: number }} opts
 * @returns {string[]}
 */
function buildScraperArgs({ visible = false, url = USAGE_URL, profileDir = SCRAPER_PROFILE_DIR, port = CDP_PORT } = {}) {
  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-component-update',
    '--disable-background-networking',
    '--no-pings',
    `--disk-cache-size=${SCRAPER_DISK_CACHE_BYTES}`,
    `--disable-features=${SCRAPER_DISABLED_FEATURES.join(',')}`,
  ];
  if (!visible) {
    // Don't use --headless=new: claude.ai detects it and serves the login page
    // even with valid cookies. Run a real Edge window but off-screen + tiny so
    // it stays invisible. Auth/cookies behave identically to the visible login
    // session.
    args.push(
      '--window-position=-32000,-32000',
      '--window-size=1,1',
      '--disable-gpu',
      '--silent-launch'
    );
  } else {
    // Visible login window. The headless branch above persists off-screen
    // (-32000,-32000) 1x1 bounds into the SHARED scraper profile. Without
    // explicit bounds here, Edge restores those persisted bounds and the login
    // window opens off-screen + 1px — "displaced/hidden" — so the user can
    // never log in and every session keeps spawning more. Force an on-screen,
    // maximized window that overrides the persisted bounds.
    args.push(
      '--start-maximized',
      '--window-position=0,0',
      '--window-size=1280,900'
    );
  }
  args.push(url);
  return args;
}

/**
 * Delete a trash folder in a detached `rd`, so the caller never waits on it.
 * Deleting 2 GB of small cache files took minutes, far past the launch lock's
 * staleness window, and a parallel session then launched Edge into the half-
 * pruned profile.
 */
function purgeDetached(dir) {
  try {
    const child = spawn('cmd.exe', ['/d', '/c', 'rd', '/s', '/q', dir], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* spawn failure only skips the purge; the trash is retried next launch */ }
}

/**
 * One-time prune of a profile that grew before the lean switches existed. Call
 * only while no scraper instance runs (under the launch lock, after the reap).
 * Each folder is renamed into a sibling trash folder — instant, and atomic per
 * folder — and the trash is deleted in the background. A folder Edge still
 * holds open cannot be renamed; the marker is then not written and the next
 * cold launch retries. Leftover trash is purged again on every call.
 *
 * @param {{ profileDir?: string, move?: (from: string, to: string) => void, purge?: (dir: string) => void }} opts
 * @returns {'pruned'|'done'|'absent'|'retry'}
 */
function slimScraperProfile({
  profileDir = SCRAPER_PROFILE_DIR,
  move = (from, to) => fs.renameSync(from, to),
  purge = purgeDetached,
} = {}) {
  const marker = path.join(profileDir, SCRAPER_SLIM_MARKER);
  const trash = `${profileDir}.trash`;
  if (!fs.existsSync(profileDir)) return 'absent';
  let result = 'done';
  if (!fs.existsSync(marker)) {
    let ok = true;
    const stamp = Date.now();
    for (const rel of SCRAPER_PRUNE_DIRS) {
      const target = path.join(profileDir, rel);
      if (!fs.existsSync(target)) continue;
      try {
        fs.mkdirSync(trash, { recursive: true });
        move(target, path.join(trash, `${stamp}-${rel.replace(/[\\/ ]/g, '_')}`));
      } catch (err) { ok = false; log(`Profile prune skipped ${rel}:`, err && err.message); }
    }
    if (ok) {
      try { fs.writeFileSync(marker, new Date().toISOString()); result = 'pruned'; } catch { result = 'retry'; }
    } else {
      result = 'retry';
    }
  }
  if (fs.existsSync(trash)) purge(trash);
  return result;
}

/**
 * Launch a dedicated Edge instance with its own user-data-dir and CDP port.
 * Runs fully isolated from the user's main Edge — separate cookies, separate
 * processes, separate tabs. Main Edge is never touched.
 *
 * @param {{ visible?: boolean, url?: string }} opts
 *   visible: true opens a window (needed for first-time login); false runs headless.
 *   url: initial URL to load.
 * @returns {Promise<number|null>} child PID on success, null on timeout
 */
async function launchScraperInstance({ visible = false, url = USAGE_URL } = {}) {
  if (slimScraperProfile() === 'pruned') log('Pruned scraper profile bloat (one-time)');
  try { fs.mkdirSync(SCRAPER_PROFILE_DIR, { recursive: true }); } catch { /* an existing dir is fine; a real failure surfaces in the CDP poll */ }

  const args = buildScraperArgs({ visible, url });

  log(`Launching dedicated scraper instance (${visible ? 'visible' : 'headless'})...`);
  // windowsHide: opt-out the login window must be visible when the user has to sign in
  const child = spawn(EDGE_EXE, args, { detached: true, stdio: 'ignore', windowsHide: !visible });
  // Without a listener, an async spawn error (missing/blocked Edge exe) after
  // unref() becomes an uncaught exception → node exits 1, bypassing every
  // cache fallback. Swallow it — the CDP-ready poll below fails cleanly instead.
  child.on('error', (err) => { log('Scraper spawn error:', err && err.message); });
  child.unref();
  try { fs.writeFileSync(SCRAPER_PID_FILE, String(child.pid)); } catch {}

  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 1000));
    if (await isCDPAvailable()) {
      log('Scraper CDP ready on port', CDP_PORT);
      return child.pid;
    }
  }
  log('Scraper instance did not become ready within 20 seconds');
  return null;
}

/**
 * Raw CDP WebSocket helper.
 * Sends commands to the browser or a specific target session — fully invisible.
 */
function createCDPConnection(wsUrl) {
  // Use Node 22+ built-in WebSocket, or fallback to ws package
  const WS = globalThis.WebSocket || require('ws');
  const ws = new WS(wsUrl);
  let msgId = 1;
  const pending = new Map();

  ws.addEventListener('message', (event) => {
    // Guarded parse — a malformed frame in this sync event callback would
    // otherwise become an uncaught exception (node exit 1, no cache fallback).
    let data;
    try {
      data = JSON.parse(typeof event.data === 'string' ? event.data : event.data.toString());
    } catch { return; }
    if (data.id && pending.has(data.id)) {
      const { resolve, reject } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) reject(new Error(data.error.message));
      else resolve(data.result);
    }
  });

  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });

  function send(method, params = {}, sessionId) {
    const id = msgId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 15000);
      pending.set(id, {
        resolve: (r) => { clearTimeout(timeout); resolve(r); },
        reject: (e) => { clearTimeout(timeout); reject(e); }
      });
      ws.send(JSON.stringify(msg));
    });
  }

  function close() {
    ws.close();
  }

  return { ready, send, close };
}

async function scrapeViaCDP() {
  let cdp;
  let targetId;
  try {
    // Get browser WebSocket endpoint
    const versionRes = await fetch(CDP_URL + '/json/version');
    const { webSocketDebuggerUrl } = await versionRes.json();
    log('Connecting to', webSocketDebuggerUrl);

    cdp = createCDPConnection(webSocketDebuggerUrl);
    await cdp.ready;
    log('Connected to Edge via raw CDP WebSocket');

    // Create background target — this is the key: background:true prevents focus steal
    const { targetId: tid } = await cdp.send('Target.createTarget', {
      url: USAGE_URL,
      background: true
    });
    targetId = tid;
    log('Background target created:', targetId);

    // Attach to the target to get a session for sending commands
    const { sessionId } = await cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true
    });
    log('Attached to target, sessionId:', sessionId);

    // Primary source: cookie-authed in-page fetch against the internal usage
    // API. Since ~2026-05-31 claude.ai redirects /settings/usage to
    // /new#settings/usage (settings became an SPA overlay that never renders in
    // a headless background target), so DOM scraping is dead — but any
    // same-origin page context can fetch /api/organizations/{id}/usage with the
    // profile's session cookies. Poll a few times: right after navigation the
    // document may still be about:blank, where the relative fetch fails.
    let evalData = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise(r => setTimeout(r, 2000));
      const evalResult = await cdp.send('Runtime.evaluate', {
        expression: `(async () => {
          try {
            const orgsRes = await fetch('/api/organizations', { credentials: 'include' });
            if (orgsRes.status === 401 || orgsRes.status === 403) return JSON.stringify({ notLoggedIn: true });
            // Anchor to the PATHNAME — a substring test would misread query
            // params like ?returnTo=/login on a logged-in redirect as logout.
            try {
              const p = new URL(orgsRes.url).pathname;
              if (p === '/login' || p === '/logout' || p.startsWith('/login/') || p.startsWith('/logout/')) {
                return JSON.stringify({ notLoggedIn: true });
              }
            } catch { /* unparseable final URL — fall through to content checks */ }
            if (!orgsRes.ok) return JSON.stringify({ retry: 'orgs http ' + orgsRes.status });
            const orgs = await orgsRes.json();
            const orgId = Array.isArray(orgs) && orgs[0] && (orgs[0].uuid || orgs[0].id);
            if (!orgId) return JSON.stringify({ retry: 'no org in response' });
            const usageRes = await fetch('/api/organizations/' + orgId + '/usage', { credentials: 'include' });
            if (usageRes.status === 401 || usageRes.status === 403) return JSON.stringify({ notLoggedIn: true });
            if (!usageRes.ok) return JSON.stringify({ retry: 'usage http ' + usageRes.status });
            const usage = await usageRes.json();
            let rateLimits = null;
            try {
              const rlRes = await fetch('/api/organizations/' + orgId + '/rate_limits', { credentials: 'include' });
              if (rlRes.ok) rateLimits = await rlRes.json();
            } catch { /* tier label is optional */ }
            return JSON.stringify({ usage, rateLimits });
          } catch (e) {
            return JSON.stringify({ retry: String(e) });
          }
        })()`,
        awaitPromise: true,
        returnByValue: true
      }, sessionId);
      try { evalData = JSON.parse(evalResult.result?.value || '{}'); } catch { evalData = {}; }
      if (evalData.notLoggedIn || evalData.usage) break;
      log(`Usage API not reachable yet (attempt ${attempt + 1}/8): ${evalData.retry || 'empty result'}`);
    }
    if (!evalData) evalData = {};

    if (evalData.notLoggedIn) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      targetId = null;
      cdp.close();
      log('Not logged in to claude.ai');
      return 2;
    }

    if (evalData.usage != null) {
      const drift = usageShape(evalData.usage);
      if (drift) recordDrift(drift); else clearDrift();
    }
    let parsed = evalData.usage ? mapApiUsage(evalData.usage, evalData.rateLimits, Date.now()) : null;

    // Last resort: one single DOM text grab (no polling — the old 24s poll is
    // pointless against the overlay). Only useful if claude.ai ever serves the
    // legacy usage page again while the API is unavailable.
    if (!parsed) {
      const domResult = await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const main = document.querySelector('main');
          return (main && main.innerText) || '';
        })()`,
        returnByValue: true
      }, sessionId).catch(() => null);
      const text = domResult?.result?.value || '';
      if (text) parsed = parseUsageText(text);
    }

    // Close the background target
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    targetId = null;
    cdp.close();

    if (!parsed) {
      log('Usage API unreachable and no parsable DOM fallback — transient failure');
      return 3;
    }

    // Remember the technical fact "this account has a 5 h window" (plan.js fiveHourWindow).
    try {
      const prevLive = JSON.parse(fs.readFileSync(USAGE_LIVE_PATH, 'utf8'));
      if ((prevLive && prevLive.fiveHourSeen === true) || sessionDelivered(parsed.session)) parsed.fiveHourSeen = true;
    } catch { if (sessionDelivered(parsed.session)) parsed.fiveHourSeen = true; }
    writeJsonAtomic(USAGE_LIVE_PATH, parsed);
    log('Usage data refreshed:', JSON.stringify(parsed));

    return 0;
  } catch (err) {
    log('CDP scrape failed:', err.message);
    if (targetId && cdp) {
      await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
    }
    if (cdp) cdp.close();
    return 4;
  }
}

function formatDuration(ms) {
  const totalMin = Math.round(ms / 60000);
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

function formatWeeklyDuration(totalMinutes) {
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const m = totalMinutes % 60;
    return m > 0 ? `${totalHours}h ${m}m` : `${totalHours}h`;
  }
  const d = Math.floor(totalHours / 24);
  const h = totalHours % 24;
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

function formatUsageSummary(data) {
  const pct5h = data.session?.pct || 0;
  const pctWeekly = data.weekly?.pct ?? null; // null: unknown, never 0 %
  const pctSonnet = data.weeklySonnet?.pct ?? null;

  const reset5hStr = data.session?.resetInMinutes
    ? `resets in ${formatDuration(data.session.resetInMinutes * 60000)}`
    : 'unknown';
  const weeklyResetStr = data.weekly?.resetInMinutes
    ? ` \u2014 resets in ${formatWeeklyDuration(data.weekly.resetInMinutes)}`
    : data.weekly?.resetDay && data.weekly?.resetTime
      ? ` \u2014 resets ${data.weekly.resetDay} ${data.weekly.resetTime}`
      : '';
  const sonnetPart = pctSonnet !== null ? ` | Sonnet: ${Math.round(pctSonnet)}%` : '';

  let status;
  if (pct5h >= 80) status = 'SLOW DOWN \u2014 5h limit near';
  else if (pctWeekly >= 70) status = 'CONSERVE \u2014 weekly >70%';
  else if (pctWeekly === null) status = 'Week usage unknown';
  else status = 'Budget healthy';

  const isCached = data._cached === true;
  const cacheLabel = isCached ? `CACHED ${data._ageMinutes}m ago` : 'LIVE just now';

  const line = '\u2500'.repeat(40);
  return [
    line,
    `\uD83D\uDCCA USAGE [${cacheLabel}]`,
    `5h: ${Math.round(pct5h)}% \u2014 ${reset5hStr}`,
    pctWeekly === null ? 'Weekly: unknown' : `Weekly: ${Math.round(pctWeekly)}%${sonnetPart}${weeklyResetStr}`,
    `Status: ${status}`,
    line,
  ];
}

function printUsageSummary() {
  let data;
  try { data = JSON.parse(fs.readFileSync(USAGE_LIVE_PATH, 'utf8')); }
  catch { return; }

  console.log(formatUsageSummary(data).join('\n'));
}

/** Check if cached usage-live.json exists and has data. Returns age in minutes or -1. */
function getCacheAge() {
  try {
    const data = JSON.parse(fs.readFileSync(USAGE_LIVE_PATH, 'utf8'));
    if (!data.timestamp) return -1;
    return Math.round((Date.now() - new Date(data.timestamp).getTime()) / 60000);
  } catch { return -1; }
}

/** Atomic write (tmp + rename) — a concurrent reader (MCP, statusLine writer)
 *  never sees a partial file, and we never clobber mid-write. On Windows/NTFS
 *  renameSync over a target held open by a reader throws EPERM/EACCES — retry
 *  once, then fall back to a direct write (non-atomic, but losing atomicity
 *  beats silently losing a successful live fetch). */
function writeJsonAtomic(filePath, data) {
  const json = JSON.stringify(data, null, 2) + '\n';
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, json);
  try {
    fs.renameSync(tmp, filePath);
    return;
  } catch {}
  try {
    fs.renameSync(tmp, filePath); // one immediate retry — reader windows are short
    return;
  } catch {}
  try { fs.writeFileSync(filePath, json); } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

/** Human-readable label for a scraper failure code — persisted into the cache
 *  marker so the MCP can surface the REAL reason instead of guessing from an
 *  exit code it never sees (cache fallback exits 0). */
function failureLabel(code) {
  return {
    2: 'not logged in',
    3: 'usage API/page yielded no data',
    4: 'CDP scrape failed',
    5: 'scraper instance could not launch',
  }[code] || `failure code ${code}`;
}

/** Mark cached data with age + failure info so the caller knows it's stale AND why. */
function markCached(ageMin, reason) {
  try {
    const data = JSON.parse(fs.readFileSync(USAGE_LIVE_PATH, 'utf8'));
    data._cached = true;
    data._ageMinutes = ageMin;
    if (reason) {
      data._failureReason = reason;
      data._failedAt = new Date().toISOString();
    }
    writeJsonAtomic(USAGE_LIVE_PATH, data);
  } catch {}
}

function useCacheOrExit(code) {
  const cacheAge = getCacheAge();
  if (cacheAge >= 0) {
    log(`Falling back to cached data (${cacheAge}m old)`);
    markCached(cacheAge, failureLabel(code));
    if (printSummary) printUsageSummary();
    process.exit(0);
  }
  process.exit(code);
}

/**
 * A visible login window was opened recently and login hasn't succeeded yet.
 *
 * Age-bounded on purpose: a PID check is unreliable (Edge's launched PID dies
 * within seconds of re-exec, so a tasklist lookup falsely reports "gone" and the
 * old code reopened a window every few minutes). The marker instead guarantees
 * AT MOST one visible window per LOGIN_RETRY_AFTER_MS — and it's cleared the
 * moment any session scrapes successfully, so a real login stops the prompts
 * immediately. A window the user closed without logging in simply allows one
 * retry after the window elapses.
 */
/** Pure: is `marker` still inside the no-reopen retry window relative to nowMs? */
function isMarkerPending(marker, nowMs) {
  if (!marker || !marker.openedAt) return false;
  const opened = Date.parse(marker.openedAt);
  if (Number.isNaN(opened)) return false;
  return (nowMs - opened) < LOGIN_RETRY_AFTER_MS;
}

/**
 * Pure policy: may main() open a visible login window after a logged-out scrape?
 * Never in --no-login mode (the automatic completion-card path, which must stay
 * zero-interaction) and never while a window is already pending (so parallel
 * sessions can't stack windows). A login window is only ever offered on an
 * explicit manual run.
 */
function shouldOpenLoginWindow({ noLogin, loginPending, loginPrompt = false, markerAgeMs = Infinity }) {
  if (noLogin || loginPending) return false;
  // Automatic path: one window per AUTO_LOGIN_RETRY_MS across all sessions.
  if (loginPrompt) return markerAgeMs >= AUTO_LOGIN_RETRY_MS;
  return true;
}

function loginPending() {
  try {
    return isMarkerPending(JSON.parse(fs.readFileSync(LOGIN_MARKER_FILE, 'utf8')), Date.now());
  } catch { return false; }
}

/** Age of the login marker in ms, or Infinity when there is none. */
function loginMarkerAgeMs(nowMs = Date.now()) {
  try {
    const opened = Date.parse(JSON.parse(fs.readFileSync(LOGIN_MARKER_FILE, 'utf8')).openedAt);
    return Number.isNaN(opened) ? Infinity : nowMs - opened;
  } catch { return Infinity; }
}

/**
 * Pull the visible login window to the foreground, maximized. Edge launched
 * from a detached hook process does not get the foreground on its own — Windows'
 * foreground lock leaves it blinking in the taskbar, which is easy to miss. A
 * synthetic Alt press lifts the lock for SetForegroundWindow. Targets only the
 * scraper profile's browser process (its own --user-data-dir), never the
 * user's main Edge. Best effort: Windows only, never throws.
 */
function bringLoginWindowToFront({ run = execFileSync, platform = process.platform, profileDir = SCRAPER_PROFILE_DIR } = {}) {
  if (platform !== 'win32') return false;
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    "Add-Type -Name W -Namespace D -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport(\"user32.dll\")] public static extern bool ShowWindow(IntPtr h,int c); [DllImport(\"user32.dll\")] public static extern void keybd_event(byte k,byte s,uint f,UIntPtr e); [DllImport(\"user32.dll\")] public static extern bool MoveWindow(IntPtr h,int x,int y,int w,int t,bool r);'",
    // Restore → move onto the primary work area → maximize. Edge restores the
    // hidden scraper's persisted off-screen placement (-32000,-32000) as the
    // window's normal bounds; maximizing alone left it reported as maximized
    // while the user still saw nothing on screen.
    "Add-Type -AssemblyName System.Windows.Forms",
    "$wa=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea",
    `$dir=${psQuote(profileDir)}`,
    "$ids = Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like \"*$dir*\" -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { $_.ProcessId }",
    "$hit=$false",
    "foreach ($id in $ids) { $p = Get-Process -Id $id; if ($p.MainWindowHandle -ne 0) { $h=$p.MainWindowHandle; [D.W]::ShowWindow($h,9) | Out-Null; [D.W]::MoveWindow($h,$wa.X,$wa.Y,[Math]::Min(1280,$wa.Width),[Math]::Min(900,$wa.Height),$true) | Out-Null; [D.W]::ShowWindow($h,3) | Out-Null; [D.W]::keybd_event(0x12,0,0,[UIntPtr]::Zero); [D.W]::keybd_event(0x12,0,2,[UIntPtr]::Zero); [D.W]::SetForegroundWindow($p.MainWindowHandle) | Out-Null; $hit=$true } }",
    "if ($hit) { exit 0 } else { exit 1 }",
  ].join('; ');
  try {
    run('powershell.exe', powershellArgs(ps), { stdio: 'ignore', timeout: 15000, windowsHide: true });
    return true;
  } catch { return false; }
}

function writeLoginMarker() {
  try {
    fs.writeFileSync(LOGIN_MARKER_FILE, JSON.stringify({ openedAt: new Date().toISOString() }));
  } catch { /* non-fatal — worst case one extra retry */ }
}

function clearLoginMarker() {
  try { fs.unlinkSync(LOGIN_MARKER_FILE); } catch {}
}

async function main() {
  if (checkOnly) {
    process.exit((await isCDPAvailable()) ? 0 : 5);
  }

  // 15s short-circuit: if cached data is fresh enough, skip Edge entirely.
  // Eliminates window-spam from rapid back-to-back invocations.
  const cacheAgeMin = getCacheAge();
  if (cacheAgeMin >= 0) {
    const ageSec = Math.round((Date.now() - new Date(JSON.parse(fs.readFileSync(USAGE_LIVE_PATH, 'utf8')).timestamp).getTime()) / 1000);
    if (ageSec < FRESH_CACHE_MAX_AGE_SECONDS) {
      log(`Using fresh cache (${ageSec}s old, < ${FRESH_CACHE_MAX_AGE_SECONDS}s threshold)`);
      if (printSummary) printUsageSummary();
      process.exit(0);
    }
  }

  // If CDP is already up, a scraper instance from a previous run is still
  // alive — reuse it silently, no relaunch. Otherwise spawn a fresh
  // dedicated instance (main Edge is never touched either way).
  const cdpAlreadyUp = await isCDPAvailable();

  // A visible login window is pending (opened recently, login not yet
  // confirmed). NEVER cold-launch a competing headless instance against the
  // same profile + CDP port while it's open — that's the singleton/port
  // collision that ghost-spawns processes. If its CDP is up we fall through and
  // scrape THROUGH it: that's precisely how we detect the user finished logging
  // in (the scrape then succeeds and clears the marker below).
  if (loginPending() && !cdpAlreadyUp) {
    log('Login window pending — not launching a competing instance; serving cache');
    useCacheOrExit(2);
    return;
  }

  if (!cdpAlreadyUp) {
    // Machine-wide launch lock: with many parallel sessions, only one process
    // cold-launches the dedicated instance. Losers fall back to cache this turn;
    // once the shared instance is up on the CDP port, every later turn reuses it.
    const wonLaunch = acquireLock(
      LAUNCH_LOCK_FILE,
      () => lockAgeMs(LAUNCH_LOCK_FILE) > LAUNCH_LOCK_STALE_MS
    );
    if (!wonLaunch) {
      log('Another session is launching the scraper — using cache this turn');
      useCacheOrExit(5);
      return;
    }
    // Reap stale PID file + any wedged orphan instances, then launch EXACTLY
    // one. The reap self-skips while a login is pending (guarded above too).
    killScraperInstance();
    const pid = await launchScraperInstance({ visible: false, url: USAGE_URL });
    releaseLock(LAUNCH_LOCK_FILE);
    if (!pid) {
      log('Could not launch scraper instance');
      useCacheOrExit(5);
      return;
    }
  }

  const code = await scrapeViaCDP();

  if (code === 0) {
    // Successful scrape means we're logged in — clear the login marker so
    // nothing reopens a window, and release the login lock for completeness.
    clearLoginMarker();
    releaseLock(LOGIN_LOCK_FILE);
    // Leave the hidden scraper alive for fast reuse on the next invocation.
    // It's a single off-screen msedge.exe with its own isolated profile —
    // no visible window, no interference with the user's main Edge.
    if (printSummary) printUsageSummary();
    process.exit(0);
  }

  if (code === 2) {
    // Genuinely logged out. The automatic card path passes --no-login, so it
    // NEVER opens a window — it just serves cache (the card's 5h/weekly numbers
    // come from the native statusLine source anyway). A window is offered only on
    // an explicit manual run, at most once per LOGIN_RETRY_AFTER_MS, and never
    // while one is already pending — so parallel sessions can't stack windows.
    if (!shouldOpenLoginWindow({ noLogin, loginPending: loginPending(), loginPrompt, markerAgeMs: loginMarkerAgeMs() })) {
      log(noLogin
        ? 'LOGIN_REQUIRED: --no-login (automatic path) — serving cache, no window'
        : 'LOGIN_REQUIRED: a login window is pending or was offered recently — not opening another');
      useCacheOrExit(2);
      return;
    }
    // Machine-wide login lock guards the brief open critical-section so two
    // sessions hitting code 2 at the same instant don't both open a window.
    const wonLogin = acquireLock(
      LOGIN_LOCK_FILE,
      () => lockAgeMs(LOGIN_LOCK_FILE) > LOGIN_LOCK_STALE_MS && !loginPending()
    );
    if (!wonLogin) {
      log('LOGIN_REQUIRED: another session is already opening a login window — skipping');
      useCacheOrExit(2);
      return;
    }
    // Reap the hidden scraper FIRST (loginPending is still false here, so the
    // reap runs), then claim the sticky marker BEFORE opening the window — so a
    // concurrent cold-launching session can't reap the visible window during
    // its ~20 s startup. The marker suppresses every further window until a
    // scrape succeeds or LOGIN_RETRY_AFTER_MS passes. Caller (SKILL.md) tells
    // the user inline.
    killScraperInstance();
    try { fs.unlinkSync(SCRAPER_PID_FILE); } catch {}
    writeLoginMarker();
    log('LOGIN_REQUIRED: scraper profile is not logged in to claude.ai');
    if (!(await openLoginWindow())) log('LOGIN_REQUIRED: the login window could not be kept open');
    else if (!bringLoginWindowToFront()) log('LOGIN_REQUIRED: could not bring the login window to the foreground');
    process.exit(2);
  }

  // Scrape failed (parse/CDP/transient) — reap so the next run relaunches fresh
  // (self-skips if a login is pending), then fall back to cached data.
  killScraperInstance();
  useCacheOrExit(code);
}

if (require.main === module) {
  main().catch((err) => {
    try { log('refresh-usage-headless fatal:', err && err.message); } catch {}
    useCacheOrExit(5);
  });
}

module.exports = {
  formatUsageSummary,
  parseUsageText,
  mapApiUsage,
  writeJsonAtomic,
  isMarkerPending,
  shouldOpenLoginWindow,
  loginPending,
  bringLoginWindowToFront,
  AUTO_LOGIN_RETRY_MS,
  reapScraperInstances,
  powershellArgs,
  classifyScraperPid,
  killScraperInstance,
  openLoginWindow,
  buildScraperArgs,
  slimScraperProfile,
  SCRAPER_PRUNE_DIRS,
  SCRAPER_SLIM_MARKER,
  LOGIN_RETRY_AFTER_MS,
  FRESH_CACHE_MAX_AGE_SECONDS,
};
