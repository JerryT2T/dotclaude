#!/usr/bin/env node
/**
 * @module dotclaude-mcp
 * @version 0.16.0
 * @plugin devops
 * @description THE devops MCP server (`dotclaude`) — one process per session
 *   for every devops tool. Until 0.15.0 there were three servers per session
 *   (three separate servers, ~85-98 MB each);
 *   the ship tools (ship/server.js) and match_issues (issues/server.js) are
 *   now tool groups of this server, each imported on its own after the card
 *   tools, so a broken group drops its own tools and nothing else.
 *   Ship steps run out of process (ship/cli.js via lib/run-child.js): the
 *   event loop stays free, so a card or usage call during a 15-minute
 *   ship_build answers at once. Crash robustness (lib/crash-guard.js): every
 *   tool handler is guarded, uncaught errors are logged and the server keeps
 *   serving, child process trees are killed on timeout and on shutdown.
 *   Tools:
 *   - `health_check`           — boot diagnostics (#324) + tool-group status
 *   - `get_usage`              — live usage via the claude.ai internal API
 *                                (cookie-authed in-page fetch, headless Edge)
 *   - `render_completion_card` — fetches usage, computes build-ID, renders card.
 *       V&V gate: stamps ⚠ UNVERIFIED/RED when the Light-verification flags show
 *       the turn is finishing without a passing check — or ◐ "test still
 *       running" when that check is a background run whose result is still
 *       out (light-bgrun) — renders the `validation`
 *       block, and writes the validation-attested flag consumed by
 *       stop.flow.guard.
 *
 *   Registered in plugin.json → started automatically by Claude Code.
 *   Stdout is the JSON-RPC wire — all logging goes to stderr.
 *
 *   SECOND ENTRY POINT — offline card renderer:
 *
 *     node mcp-server/index.js --render-card <payload.json>   (or `-` for stdin)
 *
 *   Prints the card markdown to stdout and writes the same Stop-gate flags the
 *   tool writes, then exits. Same renderer, same coercions, no MCP and no
 *   third-party module in the graph — the SDK and zod are imported lazily,
 *   after the CLI branch has already exited.
 *
 *   Why it exists: the card used to have a single point of failure. When the
 *   MCP servers did not come up for a session (CONNECT_TIMEOUT under parallel
 *   load, a mid-session cache rebuild, a crashed spawn), `render_completion_card`
 *   was simply absent — ToolSearch could not load it either — so stop.flow.guard
 *   blocked once, Claude reported "no card possible", and the gate yielded for
 *   the rest of the session. Both enforcement points (stop.flow.guard's block
 *   reason, post.flow.completion's reminder) now name this path.
 */

// The MCP SDK and zod are imported LAZILY, right before the server is built.
// Everything above that point — the whole card renderer plus the --render-card
// CLI — then runs on a bare node with no third-party module in the graph, which
// is exactly what the CLI fallback exists for: the session where the MCP server
// itself never came up.
import { execSync, execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { register as registerHeartbeat } from "./lib/heartbeat.js";
import { ensureDeps } from "./lib/ensure-deps.js";
import { detectRepoMode } from "./ship/lib/repo-mode.js";
import { isToolingState } from "./ship/lib/hygiene.js";
import { classifyResult } from "./lib/test-verdict.js";
import { correctShipVariant, renderDowngradeNote } from "./lib/variant-guard.js";
import { dropForeignOpenItems, foreignTokensFor } from "./lib/foreign-branches.js";
import { backlogHint } from "./lib/backlog-hint.js";
import { dropNextStepOpenItems, dropSelfManagedNotices, refuseInScopeFindings } from "./lib/open-admission.js";
import { hasPending, pendingWhat, renderPendingLine, hasConcept, normalizePending, normalizeConcept, CONCEPT_LABEL } from "./lib/pending.js";
import { clampText, clampEllipsis } from "./lib/soft-limits.js";
import { mdHardBreaks, mdText } from "./lib/card-markdown.js";
import { summarizeShip, shipDurationTest } from "./ship/lib/ship-timings.js";
import { CARD_VARIANTS, coerceCardInput, validateCardInput, formatIssues, unknownCardKeys } from "./lib/card-input.js";
import { batchGuide, conceptCloseoutOnly, conceptUrl, readBatch, readRunContractLine, sameProjectRoot, titlePrefixFor, titleInstruction, demandedTitle, currentSessionTitle, isLinkedSub, burnPhaseOf, burnTitlePrefix, titleStateForKey, hasMandatoryStep, onlyTasksPending, isLocalDone, TITLE_SCHEME, projectThreadMode, currentThreadTitle, threadTitleDeaf, threadTitleInstruction, coordinatorSession, coordinatorStatusInstruction } from "./lib/mode-state.js";
import { staleServerLine } from "./lib/server-version.js";
import { GUIDE_HANDOFF_BUTTON, canMinimize, cardDataBlock, conceptOpenButton, continueLocalButton, cardWidgetInstruction, isDesktopSession, modelButtons, safeSessionId, sessionOpenButton, threadCardWidget, THREAD_WIDGET_TOOL, warmCardClient, writeCardWidgetFile } from "./lib/card-widget.js";
import { bandCarriesCard, writeBandCard } from "./lib/band-marker.js";
import { detectLaunchPath } from "./lib/launch-path.js";
import { linkedPlan, linkedKeepTokens } from "./lib/linked-sessions.js";
import { archiveDecision, archiveInstruction, resolveDecision, resolveInstruction, threadStatus, writeArchiveFlag } from "./lib/session-archive.js";
import { readToolCallCount, resolveSessionFile } from "./lib/tool-call-count.js";
import { answerHtml, normalizeAnswer } from "./lib/answer-markdown.js";
import {
  assessFreshness,
  isLiveSnapshot,
  describeScrapeFailure,
  pickNewestVersionScript,
  swrEligible,
  ageSnapshot,
} from "./lib/usage-freshness.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

// The delegation policy's budget class, from the SAME checkout as this server
// (never the newest cache version — thresholds must agree with the hooks that
// injected the `[budget]` line). Loaded lazily and never fatal: a missing or
// dangling lib turns the block into null, not the tool into an MCP error.
const cjsRequire = createRequire(import.meta.url);
const cardSizeLib = cjsRequire("../hooks/lib/card-size.js");
// Which requirements are still Claude's own work (waitsOn) — shared with
// stop.flow.guard and ship_release so all three read the status the same way.
const validationGaps = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'validation-gaps.js'));
const cardPregate = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'card-pregate.js'));
const { offerRefusal } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'setup-offer.js'));
const shipCardData = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'ship-carddata.js'));
// A deliberate verification skip (#612): read from the card's `verification`
// field, handed to stop.flow.browsertest through the light-skipped flag.
const { cardSkipReason, LIGHT_SKIPPED_FLAG } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'browsertest-guard.js'));

/**
 * The validation items Claude itself still owns: everything except a not-met
 * requirement that waits on the user, a deploy, a third party or running
 * background work. Only these may turn a card red or name a "fix first" point.
 */
function ownedValidation(input) {
  const validation = Array.isArray(input.validation) ? input.validation : [];
  // A status-less or evidence-less item is owned whatever it claims to wait
  // on — the Stop gate blocks it too, so the row must not show it as settled.
  return validation.filter(v => v && !(v.status && v.status !== 'met' && validationGaps.WAITS_ON.includes(v.waitsOn)
    && typeof v.evidence === 'string' && v.evidence.trim()));
}

function classifyBudget(snapshot) {
  try {
    const { readBudget, budgetSummary } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'budget.js'));
    return budgetSummary(readBudget({ snapshot: snapshot ?? null }));
  } catch (err) {
    console.error('[dotclaude-mcp] budget class unavailable:', err?.message || err);
    return null;
  }
}

/**
 * Plan id of a usage snapshot: the one lookup (budget.js resolvePlan), credentials
 * first, the snapshot's label second. Without budget.js only the label is left.
 */
function usagePlanId(usageData) {
  try {
    return cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'budget.js')).resolvePlan(usageData && usageData.plan, { home: homedir() }).tier;
  } catch {
    try { return cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'plan.js')).planId(usageData && usageData.plan); } catch { return 'unknown'; }
  }
}

/**
 * The 5 h window of a snapshot as the displays see it (plan.js fiveHourWindow is
 * the one rule): `applies` false means no row anywhere. Without a `session`
 * there is nothing to show on any plan. Never fatal: if plan.js cannot load, the
 * row shows as it did before the plan rules existed.
 */
function fiveHourView(usageData) {
  const session = usageData && usageData.session;
  let view;
  try {
    const { fiveHourWindow } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'plan.js'));
    view = fiveHourWindow(usagePlanId(usageData), session, !!(usageData && usageData.fiveHourSeen === true));
  } catch (err) {
    console.error('[dotclaude-mcp] plan rules unavailable:', err?.message || err);
    const n = Number(session && session.pct);
    const r = session && session.resetInMinutes != null && Number.isFinite(Number(session.resetInMinutes)) ? Number(session.resetInMinutes) : null;
    view = { state: 'idle', pct: Number.isFinite(n) ? n : 0, resetInMinutes: r, applies: !!(usageData && usageData.fiveHourSeen === true) || r != null || n > 0 };
  }
  if (!session) return { ...view, applies: false };
  return view;
}

/** Share of a window already elapsed; an unknown reset is no elapsed time at all (never 100 %, never a pace). */
function elapsedOf(resetMinutes, windowMin) {
  return resetMinutes != null ? ((windowMin - resetMinutes) / windowMin) * 100 : 0;
}

/** Scoped weekly limits (Fable) from the snapshot, those with a percent above 0 only. */
function usedScopedLimits(usageData) {
  return Array.isArray(usageData && usageData.scoped)
    ? usageData.scoped.filter((l) => l && typeof l.pct === 'number' && l.pct > 0)
    : [];
}

// Named constants — avoid magic numbers scattered through the module
const BAR_WIDTH              = 14;
const WINDOW_5H_MIN          = 300;
const WINDOW_WK_MIN          = 10080;
// Context-health note thresholds. 120/200 fired on 78 % of ship cards (median
// 561 calls) — a note that is always there is not a signal. A ship session is
// long by nature; nudge only when the context is genuinely deep.
const HEALTH_WARN_THRESHOLD  = 1000;

// Card body budget (characters). The summary/title is clamped on a word
// boundary (see lib/soft-limits.js#clampText); result-line and evidence-post
// budgets live next to their renderers below (RESULT_LINE_MAX etc.).
const SUMMARY_MAX            = 60;
// Pace flag: usage running more than this many points ahead of the clock. The
// old +10pp flagged 91 of 100 ship cards — the warning was the normal state.
const PACE_WARN_PP           = 20;

/** Safely parse a JSON string; returns the original value on failure. */
function tryParse(v) {
  try { return JSON.parse(v); } catch { return v; }
}

// `cta` is an object of placeholders, but the hook text lists it beside plain
// fields, so callers pass `cta: "Umsetzen?"` — which used to fail the whole
// card with invalid_type. A JSON string still parses; any other string becomes
// the free-text `info` placeholder instead of an error.
function ctaInput(v) {
  if (typeof v !== 'string') return v;
  const parsed = tryParse(v);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  const text = v.trim();
  return text ? { info: text } : undefined;
}

// Resolved at CALL time, not module load: a mid-session plugin-cache rebuild
// (ss.plugin.update) deletes the version dir this server was started from, and
// a baked path then dies with MODULE_NOT_FOUND → node exit 1 (the observed
// "scrape exit code 1" incident). Prefer this server's own checkout when it
// still exists, else the newest cache version that ships the script.
function resolveScraperScript() {
  const baked = join(PLUGIN_ROOT, 'scripts', 'refresh-usage-headless.js');
  try { if (statSync(baked).isFile()) return baked; } catch {}
  return pickNewestVersionScript(
    join(homedir(), '.claude', 'plugins', 'cache', 'dotclaude', 'devops'),
    ['scripts', 'refresh-usage-headless.js'],
  );
}
const USAGE_JSON_PATH = join(homedir(), '.claude', 'usage-live.json');
const USAGE_BASELINE_PATH = join(homedir(), '.claude', 'usage-baseline.json');
// The native statusLine writer (scripts/statusline-usage.js) keeps
// usage-live.json minute-fresh from the host's rate_limits JSON. If the file is
// at most this old, serve it directly and skip the Edge scrape entirely.
// In a claude.ai cloud container a reading is one small model call
// (scripts/cloud-usage.js, which refresh-usage-headless.js hands over to):
// it is served for as long as that script itself would reuse it.
const IN_CLOUD = process.env.CLAUDE_CODE_REMOTE === 'true';
const WARM_MAX_AGE_MS = IN_CLOUD ? 5 * 60_000 : 60_000;

// ---------------------------------------------------------------------------
// Usage-meter renderer (canonical source — authoritative implementation)
// ---------------------------------------------------------------------------

const clampPct = (v) => Math.max(0, Math.min(100, Number.isFinite(v) ? v : 0));

// Dim a text block to the muted blockquote color — used by the legacy
// get_usage meter renderer below (renderUsageMeterForCard). The completion
// card itself no longer uses blockquotes (§ 2 of the design doc has none).
function blockquote(block) {
  if (!block) return block;
  return block.split('\n').map(l => (l.length ? '> ' + l : '>')).join('\n');
}

// The bar encodes the TIME window, the marker encodes USAGE inside it:
//   \u2501 heavy  \u2014 time already elapsed in this cycle
//   \u2500 light  \u2014 time still left
//   \u254f marker \u2014 where consumption currently stands
// Marker right of the heavy/light junction = burning faster than the clock.
function renderBar(pct, elapsedPct) {
  const total = BAR_WIDTH;
  const usagePos = Math.min(total - 1, Math.round(clampPct(pct) / 100 * total));
  const elapsedEnd = Math.round(clampPct(elapsedPct) / 100 * total);

  let bar = '';
  for (let i = 0; i < total; i++) {
    if (i === usagePos) {
      bar += '\u254f'; // usage marker \u2014 same glyph in both time zones
    } else if (i < elapsedEnd) {
      bar += '\u2501'; // heavy horizontal \u2014 time elapsed
    } else {
      bar += '\u2500'; // light horizontal \u2014 time left
    }
  }
  return bar;
}

function formatDelta(delta) {
  if (delta == null) return '';
  if (isNaN(delta)) delta = 0;
  const sign = delta >= 0 ? '+' : '';
  return sign + delta + '%';
}

// Compute delta between two usage snapshots, handling cycle resets.
// If fresh pct < previous pct, a new cycle started — baseline is 0.
function computeDelta(freshPct, prevPct) {
  if (freshPct == null || prevPct == null) return null; // no baseline value, no delta (never "+X%" of a whole window)
  const f = Number(freshPct);
  const p = Number(prevPct);
  if (!Number.isFinite(f) || !Number.isFinite(p)) return null;
  return f < p ? f : f - p;
}

/** Both deltas of a live snapshot against the stored baseline; a window missing on either side has none. */
function deltasOf(data, baseline) {
  return {
    delta5h: computeDelta(data?.session?.pct, baseline?.session?.pct),
    deltaWk: computeDelta(data?.weekly?.pct, baseline?.weekly?.pct),
  };
}

function formatResetShort(minutes) {
  if (minutes == null || isNaN(minutes)) return '\u2014';
  if (minutes >= 1440) {
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    return d + 'd ' + String(h).padStart(2, ' ') + 'h';
  }
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h + 'h ' + String(m).padStart(2, ' ') + 'm';
}

// One row, fixed column grid \u2014 every field starts at the same offset on both
// lines. Padding is plain spaces only; the card renders the block inside a code
// fence, so the monospace grid is what actually makes the columns line up (a
// proportional font would break any space-based alignment).
//
//   label(2) sp bar(14) sp pct(4) sp delta(5) '\u00b7 ' reset(6) warn
function renderUsageLine(label, pct, elapsedPct, delta, resetMinutes) {
  const bar = renderBar(pct, elapsedPct);
  const pctStr = String(Math.round(pct)).padStart(3, ' ') + '%';
  const deltaStr = formatDelta(delta);
  // Fixed-width delta column so the '\u00b7 reset' field never shifts between rows.
  const deltaPart = (deltaStr || '').padEnd(5, ' ');
  // Fixed-width reset column ('4h 33m' / '6d 23h') \u2014 minutes and hours are
  // space-padded inside so their digits align too.
  const resetStr = formatResetShort(resetMinutes).padEnd(6, ' ');
  const pace = pct - elapsedPct;
  const warn = resetMinutes != null && pace > PACE_WARN_PP ? '  \u26a0 Pace!' : '';
  return label.padEnd(2, ' ') + '  ' + bar + ' ' + pctStr + ' ' + deltaPart + '\u00b7 ' + resetStr + warn;
}

/** Age label for stale notes: '~47h old' / '~33d old'. */
function formatAgeLabel(ageMinutes) {
  if (!Number.isFinite(ageMinutes)) return '';
  if (ageMinutes >= 2880) return `~${Math.round(ageMinutes / 1440)}d old`;
  if (ageMinutes >= 60) return `~${Math.round(ageMinutes / 60)}h old`;
  return `~${ageMinutes}m old`;
}

/** Expired snapshots render as an explicit warning instead of percent bars \u2014
 *  a 33-day-old "93%" bar reads as current and is worse than no bar. */
function renderExpiredNote(usageData, freshness, lang = 'en', now = Date.now()) {
  const L = EXPIRED_NOTE[lang] || EXPIRED_NOTE.en;
  const ts = usageData?.timestamp ? Date.parse(usageData.timestamp) : NaN;
  const when = Number.isFinite(ts) ? formatLastReading(ts, now, lang) : L.unknown;
  const ago = Number.isFinite(freshness.ageMinutes) ? L.ago(formatAgeShort(freshness.ageMinutes)) : '';
  const reason = describeFailureForUser(usageData?._failureReason, lang);
  return `\u26a0 ${L.head} ${when}${ago}${reason ? ' \u2014 ' + reason : ''}`;
}

/** User-facing words for the stale-usage note. It used to print a UTC ISO
 *  stamp and the scraper's internal reason ("not logged in"), which read as
 *  "your Claude login is broken" while only the scraper's own Edge profile had
 *  been signed out by claude.ai (2026-10-01, account_session_invalid). */
const EXPIRED_NOTE = {
  de: {
    head: 'Keine aktuellen Usage-Daten \u2014 Stand',
    unknown: 'unbekannt',
    ago: (a) => ` (vor ${a})`,
    today: 'heute',
    yesterday: 'gestern',
    signedOut: 'der Usage-Abruf nutzt ein eigenes Edge-Profil, und claude.ai hat es abgemeldet (dein Claude-Login ist nicht betroffen); sag \u00bbrefresh usage\u00ab, um es einmal anzumelden',
  },
  en: {
    head: 'No current usage data \u2014 last reading',
    unknown: 'unknown',
    ago: (a) => ` (${a} ago)`,
    today: 'today',
    yesterday: 'yesterday',
    signedOut: 'the usage fetcher uses its own Edge profile and claude.ai signed it out (your Claude login is fine); say "refresh usage" to sign it in once',
  },
};

/** '21 h' / '3 d' / '12 min' \u2014 the age without the "~\u2026 old" wording. */
function formatAgeShort(ageMinutes) {
  if (ageMinutes >= 2880) return `${Math.round(ageMinutes / 1440)} d`;
  if (ageMinutes >= 60) return `${Math.round(ageMinutes / 60)} h`;
  return `${Math.max(0, Math.round(ageMinutes))} min`;
}

/** Local wall-clock time of the last reading: 'heute 14:02', 'gestern 22:48',
 *  '28.09. 22:48' / 'Sep 28, 22:48' \u2014 never a UTC ISO stamp. */
function formatLastReading(ts, now, lang = 'en') {
  const L = EXPIRED_NOTE[lang] || EXPIRED_NOTE.en;
  const d = new Date(ts);
  const time = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((dayStart(new Date(now)) - dayStart(d)) / 86400000);
  if (days === 0) return `${L.today} ${time}`;
  if (days === 1) return `${L.yesterday} ${time}`;
  if (lang === 'de') return `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}. ${time}`;
  return `${d.toLocaleString('en-US', { month: 'short' })} ${d.getDate()}, ${time}`;
}

/** The scraper's persisted failure reason, in words a user can act on. */
function describeFailureForUser(reason, lang = 'en') {
  if (!reason) return '';
  const L = EXPIRED_NOTE[lang] || EXPIRED_NOTE.en;
  if (/not logged in/i.test(reason)) return L.signedOut;
  return reason;
}

function renderUsageMeter(usageData, delta5h, deltaWk) {
  if (!usageData || (!usageData.session && !usageData.weekly)) {
    return '\u26a0 Usage data unavailable';
  }

  const freshness = assessFreshness(usageData, Date.now());
  if (freshness.expired) {
    return renderExpiredNote(usageData, freshness);
  }

  const w = usageData.weekly;
  const lines = [];

  if (w) {
    lines.push(renderUsageLine('Wk', w.pct, elapsedOf(w.resetInMinutes, WINDOW_WK_MIN), deltaWk, w.resetInMinutes));
  }
  for (const l of usedScopedLimits(usageData)) {
    lines.push(renderUsageLine('Fb', l.pct, elapsedOf(l.resetInMinutes, WINDOW_WK_MIN), null, l.resetInMinutes));
  }
  // Order is always Wk -> Fb -> 5h.
  const fw = fiveHourView(usageData);
  if (fw.applies) lines.push(renderUsageLine('5h', fw.pct, elapsedOf(fw.resetInMinutes, WINDOW_5H_MIN), delta5h, fw.resetInMinutes));
  // Week unknown (`weekly: null`) and no other window: say so instead of an empty meter.
  if (!lines.length) lines.push('\u26a0 Usage data unavailable');

  // Staleness is surfaced here too \u2014 get_usage consumers previously saw stale
  // numbers with no hint in either the JSON or this meter string.
  if (usageData._loginRequired) {
    lines.push('\u26a0 Edge fetch offline (not logged in) \u2014 showing cached data; say "refresh usage" to reconnect');
  } else if (freshness.cached && freshness.ageMinutes > 30) {
    const suffix = usageData._failureReason ? ` (${usageData._failureReason})` : '';
    lines.push(`cached \u00b7 ${formatAgeLabel(freshness.ageMinutes)}${suffix}`);
  }

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Usage-meter variant for completion card (with deltas + code fence)
// ---------------------------------------------------------------------------

// The two bar rows live in a code fence: the card is rendered in a
// PROPORTIONAL font, where space padding cannot align columns at all ('Wk' is
// wider than '5h', a space narrower than a digit). Monospace is the only thing
// that makes the fixed column grid of renderUsageLine actually line up.
// Surrounding notes (health, cached, login) stay in the dim blockquote.
function fence(block) {
  return '```\n' + block + '\n```';
}

function renderUsageMeterForCard(usageData, delta5h, deltaWk, healthLine) {
  if (!usageData || (!usageData.session && !usageData.weekly)) {
    // The context-health note is independent of the usage scrape \u2014 keep it.
    const noteLines = ['\u26a0 Usage data unavailable'];
    if (healthLine) noteLines.unshift(healthLine, '');
    return blockquote(noteLines.join('\n'));
  }

  // Expired snapshots must not render as percent bars \u2014 show the explicit
  // "no current data" note instead (same policy as the get_usage meter).
  const cardFreshness = assessFreshness(usageData, Date.now());
  if (cardFreshness.expired) {
    const noteLines = [renderExpiredNote(usageData, cardFreshness)];
    if (healthLine) noteLines.unshift(healthLine, '');
    return blockquote(noteLines.join('\n'));
  }

  const w = usageData.weekly;
  const bars = [];

  if (w) {
    bars.push(renderUsageLine('Wk', w.pct, elapsedOf(w.resetInMinutes, WINDOW_WK_MIN), deltaWk, w.resetInMinutes));
  }
  for (const l of usedScopedLimits(usageData)) {
    const elapsedFb = elapsedOf(l.resetInMinutes, WINDOW_WK_MIN);
    if (!omitWeeklyWindow(l.pct, elapsedFb, l.resetInMinutes)) bars.push(renderUsageLine('Fb', l.pct, elapsedFb, null, l.resetInMinutes));
  }
  // Order is always Wk -> Fb -> 5h.
  const fw = fiveHourView(usageData);
  if (fw.applies) bars.push(renderUsageLine('5h', fw.pct, elapsedOf(fw.resetInMinutes, WINDOW_5H_MIN), delta5h, fw.resetInMinutes));

  // Trailing pad columns would show up as stray whitespace inside the fence.
  // No bar at all means the week is unknown (`weekly: null`) and nothing else applies.
  const blocks = [bars.length ? fence(bars.map(l => l.replace(/\s+$/, '')).join('\n')) : blockquote('\u26a0 Usage data unavailable')];

  // Health line sits above the bars, dimmed as subinfo.
  if (healthLine) blocks.unshift(blockquote(healthLine));

  // Failure indicator \u2014 the automatic path never opens a login window, so this
  // is a SOFT, non-actionable note: the numbers shown come from statusLine/cache,
  // and the optional Edge scrape (its only extra is the manual weekly-Sonnet box)
  // is offline until a one-time manual login. Never nags, never blocks.
  if (usageData._loginRequired) {
    blocks.push(blockquote('\u26a0 Edge fetch offline (not logged in) \u2014 showing statusLine/cached; say "refresh usage" to reconnect'));
  } else if (cardFreshness.cached && cardFreshness.ageMinutes > 30) {
    const suffix = usageData._failureReason ? ` (${usageData._failureReason})` : '';
    blocks.push(blockquote(`cached \u00b7 ${formatAgeLabel(cardFreshness.ageMinutes)}${suffix}`));
  }

  return blocks.join('\n\n');
}

// ---------------------------------------------------------------------------
// Completion card renderer
// ---------------------------------------------------------------------------

// Variants that render a body at all — test-minimal is title + one result
// line + decision heading only (§ 2, § 3 of the design doc).
function hasBody(variant) { return variant !== 'test-minimal'; }

/**
 * Resolve the GitHub HTTPS base URL from the git remote origin.
 * Returns e.g. "https://github.com/owner/repo" or '' on failure.
 */
const GIT_PROBE_OPTS = { windowsHide: true, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] };

/**
 * The repo's remote names, or null when the probe failed (not a repo, git
 * missing, timeout) — a failed probe is never read as "no remote".
 */
function remoteNames(cwd) {
  try {
    return execSync('git remote', { windowsHide: true, ...GIT_PROBE_OPTS, cwd: cwd || undefined })
      .split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Is `cwd` inside a git work tree? `false` only on git's own "not a git
 * repository" answer; `null` whenever nothing can be concluded:
 *  - no `cwd`: the server's own cwd is the plugin directory
 *    (${CLAUDE_PLUGIN_ROOT} in .mcp.json), never the project — probing it
 *    made every cwd-less card file-only and downgraded a real ship;
 *  - the directory is gone — a ship card is often rendered after
 *    ship_cleanup removed the worktree it names;
 *  - git did not answer in time (ship/lib/repo-mode.js draws the same line),
 *    is missing, or refused the repo ("dubious ownership").
 * The probe runs under LC_ALL=C so git's refusal is matched in English.
 */
function insideWorkTree(cwd) {
  if (!cwd) return null;
  try {
    if (!statSync(cwd).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd, encoding: 'utf8', timeout: GIT_PROBE_OPTS.timeout, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
    });
    return String(out).trim() === 'true';
  } catch (err) {
    return /not a git repository/i.test(String((err && err.stderr) || '')) ? false : null;
  }
}

/**
 * Is the work tree at `cwd` clean (no modified, staged or untracked file)?
 * true / false, or null when that cannot be told — same rules as
 * insideWorkTree, so a failed probe never hides the pipeline line.
 */
function workTreeClean(cwd) {
  if (!cwd) return null;
  try {
    if (!statSync(cwd).isDirectory()) return null;
    const out = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], {
      cwd, encoding: 'utf8', timeout: GIT_PROBE_OPTS.timeout, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
    });
    return String(out).trim() === '';
  } catch {
    return null;
  }
}

/** `git status` of `cwd`, NUL-separated; throws when it cannot be read. */
function readWorkTreeStatus(cwd) {
  return execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd, encoding: 'utf8', timeout: GIT_PROBE_OPTS.timeout, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * A no-remote `ready` card says "Committed" — true only when the work is.
 * True when the caller names no commit and the work tree holds changes other
 * than the plugin's own runtime files. A named commit wins: what else lies in
 * the folder need not be this turn's. Unreadable → false, the heading stays.
 * Kept on the params: title, heading and session title ask in the same call.
 */
function hasUncommittedWork(input, readStatus = readWorkTreeStatus) {
  if (typeof input._uncommitted === 'boolean') return input._uncommitted;
  const state = input.state || {};
  let dirty = false;
  if (input.cwd && !state.commit && !state.merged && !state.pushed) {
    try {
      // A rename's second entry is a bare path; the first one already counts.
      dirty = String(readStatus(input.cwd)).split('\0')
        .some((e) => /^[ MTADRCU?!]{2} /.test(e) && !(e.startsWith('?? ') && isToolingState(e.slice(3))));
    } catch { /* not readable */ }
  }
  input._uncommitted = dirty;
  return dirty;
}

/**
 * Card callers outside /do-ship never ran ship_preflight, so they rarely pass
 * `state.mode`. Without it a local-only repo still got the Ship button and the
 * push → PR → merge track (#500). Fill it in the way repo-mode.js decides it:
 * a work tree whose `origin` is missing is `git-no-remote`. An explicit mode
 * always wins; a failed probe changes nothing.
 */
/**
 * After a merged ship, a page that only waits for its close-out (final report
 * live, #693) is no decision left: a "waiting" concept field there turned the
 * ship card into "Concept — wartet auf deine Entscheidungen" (observed on
 * v0.341.0). The ship outcome wins; iterating/implementing still override.
 */
function dropShippedConceptWait(params) {
  if (params.variant !== 'ship-successful' && params.variant !== 'released') return;
  const c = normalizeConcept(params.concept);
  if (c && c.phase === 'waiting' && conceptCloseoutOnly(params.cwd)) delete params.concept;
}

function withDetectedRepoMode(params) {
  const state = params.state || {};
  if (state.mode) return;
  // No work tree at all — a network share, a scratch folder: there is no
  // commit, branch, PR or merge to draw, no build id to compute and nothing to
  // ship, so the card takes the file-only form (audit 2026-09-26: such a card
  // showed "○ commit → ○ push → ○ PR → ○ merge · Build no-build-id" and a Ship
  // button). A probe that timed out proves nothing and changes nothing.
  if (insideWorkTree(params.cwd) === false) {
    params.state = { ...state, mode: 'file-only' };
    return;
  }
  // A repo rooted above the project: ship_release refused it, so a
  // ship-successful claim is false (#871). Probed only for that variant.
  // Needs a cwd: without one git would probe the server's own directory.
  if (params.variant === 'ship-successful' && params.cwd && detectRepoMode(params.cwd) === 'git-foreign-root') {
    params.state = { ...state, mode: 'git-foreign-root' };
    return;
  }
  const names = remoteNames(params.cwd);
  if (state.delivered === 'local-commit-only' || (names && !names.includes('origin'))) {
    params.state = { ...state, mode: 'git-no-remote' };
  }
}

/**
 * Without a remote there is nobody to ask "ship?": a finished turn ships
 * itself — /do-ship commits, merges into the local base and tags (#500
 * follow-up). So a plain `ready` card in a repo with NO remote at all and
 * unshipped work is not drawn; the caller gets the instruction to run the
 * local ship, whose own card replaces this one.
 *
 * Deliberately narrow — anything else gets the normal card:
 *   - only the plain `ready` key: red tests, unverified work, open background
 *     work, a concept page or an armed batch never merge into main unasked;
 *   - only when `git remote` is empty (a repo with just `upstream` is not
 *     local-only — it may be pushed by hand);
 *   - only tracked changes or unshipped commits count (a stray untracked file
 *     must not trigger a ship that commits it);
 *   - never during a ship (sentinel) or for a ship's own outcome card;
 *   - at most once per unchanged state and session: when the ship could not
 *     run (preflight blocked, no skill available), the next render draws the
 *     card instead of asking again — no loop, and the Stop gate gets its card.
 *
 * @returns {string|null} the instruction, or null to render the card as usual
 */
function localShipInstruction(params) {
  if (params.variant !== 'ready') return null;
  // #714: an open question or a requirement waiting on the user is the next
  // step — never ship behind it.
  if (openQuestionOf(params)) return null;
  const state = params.state || {};
  if (state.mode !== 'git-no-remote' || state.delivered) return null;
  const cwd = params.cwd || process.cwd();
  try {
    const names = remoteNames(cwd);
    if (!names || names.length > 0) return null;
    if (hasPending(params.pending) || hasConcept(params.concept) || readBatch(cwd)) return null;
    if (resolveCardKey({ ...params, vv: readVVState(params.session_id) }) !== 'ready') return null;
    const { isActive } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'ship-sentinel.js'));
    if (isActive(cwd)) return null;
    // AUD-C002: a run contract with "Ship manuell" is the user's explicit
    // answer to "ship?" — never merge into the local base behind it. A
    // self-marker id ("self", "local_…", none) reads leniently, the same way
    // mode-state.js#readRunContractLine does; a real id reads strictly.
    const sid = params.session_id;
    const selfMarker = !sid || sid === 'self' || String(sid).startsWith('local_');
    const { readContractForCard } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'run-contract.js'));
    let contract = readContractForCard(cwd, selfMarker ? {} : { sessionId: sid });
    // The lenient read takes any live contract; one copied in from another
    // checkout (Desktop seeds worktrees with untracked .claude/) is not this project's.
    if (selfMarker && contract && contract.root && !sameProjectRoot(contract.root, cwd)) contract = null;
    if (contract && !contract.closedAt && contract.ship !== 'auto') return null;
    const { hasUnshippedWork, defaultBranchRef } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'ship-unshipped.js'));
    const git = (dir, args) => execFileSync('git', args, { windowsHide: true, ...GIT_PROBE_OPTS, cwd: dir });
    // No base branch yet (a repo without a first commit): nothing to land on.
    if (!defaultBranchRef(cwd, git)) return null;
    const tracked = git(cwd, ['status', '--porcelain', '--untracked-files=no']).trim();
    if (!tracked && !hasUnshippedWork(cwd)) return null;
    // Once per state: HEAD + the tracked changes.
    const signature = git(cwd, ['rev-parse', 'HEAD']).trim() + '\n' + tracked;
    const flag = join(tmpdir(), `dotclaude-devops-local-ship-${params.session_id || 'unknown'}`);
    let previous = null;
    try { previous = readFileSync(flag, 'utf8'); } catch { /* first time */ }
    if (previous === signature) return null;
    writeFileSync(flag, signature, 'utf8');
  } catch {
    return null; // any doubt → the normal card
  }
  const en = params.lang === 'en';
  return en
    ? '[LOCAL SHIP — DO NOT OUTPUT THIS BLOCK]\nThis repo has no remote, so a finished turn is shipped locally without asking: nothing was rendered. Do it now, without asking the user.\nException: the user said not to commit or ship ("do not commit", "no commit", "leave it uncommitted"). Then commit nothing, skip both steps and call this tool again with the same input: the card is then drawn and says that the changes are uncommitted.\n1. Uncommitted changes, or HEAD on main/master: commit the turn\'s work on a feature branch first (`git switch -c <feat/topic>` is allowed on main; stage only the files of this work, never secrets).\n2. Run the devops:do-ship skill (cwd as above). Without a remote it merges the branch into its local base and tags it; its completion card ends the turn instead of this one.\nIf the ship cannot run, render this card again — it is then drawn normally.'
    : '[LOCAL SHIP — DIESEN BLOCK NICHT AUSGEBEN]\nDieses Repo hat kein Remote: eine fertige Arbeit wird ohne Rückfrage lokal geshippt, deshalb wurde keine Card gezeichnet. Jetzt, ohne den Nutzer zu fragen.\nAusnahme: Der Nutzer will keinen Commit oder Ship („nicht committen“, „ohne Commit“, „do not commit“). Dann nichts committen, beide Schritte weglassen und dieses Tool mit derselben Eingabe erneut aufrufen: Die Card wird dann gezeichnet und sagt, dass die Änderungen uncommittet sind.\n1. Uncommittete Änderungen oder HEAD auf main/master: die Arbeit dieses Turns zuerst auf einem Feature-Branch committen (`git switch -c <feat/topic>` ist auf main erlaubt; nur die Dateien dieser Arbeit stagen, nie Secrets).\n2. Den Skill devops:do-ship starten (cwd wie oben). Ohne Remote merged er den Branch lokal in seine Basis und taggt; seine Completion-Card beendet den Turn statt dieser.\nKann der Ship nicht laufen, diese Card erneut rendern — dann wird sie normal gezeichnet.';
}

function getRepoUrl(cwd) {
  try {
    // A repo without an origin has no URL to link to — asking for it anyway
    // printed "error: No such remote 'origin'" to stderr (#500).
    const names = remoteNames(cwd);
    if (!names || !names.includes('origin')) return '';
    const raw = execSync('git remote get-url origin', { windowsHide: true, ...GIT_PROBE_OPTS, cwd: cwd || undefined }).trim();
    // SSH: git@github.com:owner/repo.git
    const sshMatch = raw.match(/git@github\.com:(.+?)(?:\.git)?$/);
    if (sshMatch) return 'https://github.com/' + sshMatch[1];
    // HTTPS: https://github.com/owner/repo.git
    const httpsMatch = raw.match(/https:\/\/github\.com\/(.+?)(?:\.git)?$/);
    if (httpsMatch) return 'https://github.com/' + httpsMatch[1];
    return '';
  } catch {
    return '';
  }
}

function getBuildId(overrideCwd) {
  try {
    // Use overrideCwd when provided (e.g. worktree path from caller),
    // otherwise resolve git toplevel from the MCP server's own cwd.
    const cwd = overrideCwd || execSync('git rev-parse --show-toplevel', { windowsHide: true,
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    return execSync(
      '"' + process.execPath + '" "' + join(PLUGIN_ROOT, 'scripts', 'build-id.js') + '"',
      { windowsHide: true, encoding: 'utf8', timeout: 10000, cwd }
    ).trim();
  } catch (err) {
    console.error('[dotclaude-mcp] build-id computation failed:', err.message);
    return 'no-build-id';
  }
}

function renderTitle(summary) {
  // H3 + bold: a smaller heading than H1 so the whole card fits more on screen
  // without scrolling, while the \u2728\u2728\u2728 marker + bold keep the headline prominent
  // (and keep card-guard's marker detection intact). Stays OUTSIDE any
  // blockquote \u2014 it must pop, not dim.
  // Clamp here, not only in the schema transform: the CLI fallback and the
  // renderer must agree, and a 100-character headline is a paragraph.
  return '### **\u2728\u2728\u2728 ' + mdText(clampText(String(summary), SUMMARY_MAX).value) + ' \u2728\u2728\u2728**';
}

// ---------------------------------------------------------------------------
// Result lines (§ 2.2) — replace the old Changes block. Derived from
// `changes[]`: each entry's `description` (falling back to `area`) becomes
// one `›` line, capped at 3 with a "+N weitere" tail. Deviations lead: every
// unmet requirement (`**Nicht erreicht:**` / `**Not achieved:**`), then every
// partial one (`**⚠ Nicht voll erfüllt:**` / `**⚠ Not fully met:**`, #630) —
// each on its own line; without one, a red test or an abort reason. Never
// folded into the evidence row or an open point.
// ---------------------------------------------------------------------------

const DEVIATION_LABEL = { de: '**Nicht erreicht:**', en: '**Not achieved:**' };
const PARTIAL_LABEL = { de: '**⚠ Nicht voll erfüllt:**', en: '**⚠ Not fully met:**' };
const RESULT_TAIL = { de: (n) => '+' + n + ' weitere', en: (n) => '+' + n + ' more' };
const RESULT_LINE_MAX = 120;
const RESULT_LINE_LIMIT = 3;

/** The turn's deviations as `{ label, text }`, unmet before partial; [] when none. */
function deviations(input, lang) {
  // Every not-met requirement is named, also one that waits on the user: the
  // card must say what was not (fully) delivered, only the red routing is
  // Claude's own. A deploy wait counts as met (requirementsPost) — not named.
  const validation = Array.isArray(input.validation) ? input.validation : [];
  const name = (v) => v.requirement + (v.evidence ? ' — ' + v.evidence : '');
  // Same rule as classify/ownedValidation: a deploy wait counts as met only with evidence.
  const deployWait = (v) => v.waitsOn === 'deploy' && typeof v.evidence === 'string' && v.evidence.trim() !== '';
  const unmet = validation.filter(v => v && v.status === 'unmet' && !deployWait(v));
  const partial = validation.filter(v => v && v.status === 'partial' && !deployWait(v));
  if (unmet.length || partial.length) {
    const U = DEVIATION_LABEL[lang] || DEVIATION_LABEL.de;
    const P = PARTIAL_LABEL[lang] || PARTIAL_LABEL.de;
    return [...unmet.map(v => ({ label: U, text: name(v) })), ...partial.map(v => ({ label: P, text: name(v) }))];
  }
  const L = DEVIATION_LABEL[lang] || DEVIATION_LABEL.de;
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const badTest = tests.find(t => t && glyphForGate(t) === '✗');
  if (badTest) {
    // The tests lane reads as "2 Tests rot (npm test)"; any other gate keeps its own words.
    if (classifyGate(badTest) === 'test') return [{ label: L, text: testsPostText({ t: badTest, ...classifyResult(badTest.result) }, lang) + (badTest.method ? ' (' + badTest.method + ')' : '') }];
    return [{ label: L, text: (badTest.method ? badTest.method + ': ' : '') + badTest.result }];
  }
  if (input.variant === 'aborted' && input.cta && input.cta.reason) return [{ label: L, text: input.cta.reason }];
  return [];
}

/**
 * ≤3 `›` result-line texts (WITHOUT the `› ` marker itself).
 *
 * `clamp` (default true) cuts each line at RESULT_LINE_MAX with an ellipsis —
 * the terminal budget (§ 5.4). The Desktop widget passes `false`: it wraps,
 * and a line cut mid-sentence read as "the card only shows half" (observed
 * 2026-09-21). The three-line cap and the "+N weitere" tail apply either way.
 */
function buildResultLines(input, lang, { clamp = true } = {}) {
  const tail = RESULT_TAIL[lang] || RESULT_TAIL.de;
  const cut = (text, max) => (clamp ? clampEllipsis(text, max) : String(text || '').trim());
  const lines = [];

  for (const d of deviations(input, lang)) lines.push(d.label + ' ' + cut(d.text, RESULT_LINE_MAX));

  const changes = Array.isArray(input.changes) ? input.changes : [];
  // test-minimal: the one line is what was started (§ 3), carried in cta.description.
  if (!changes.length && input.variant === 'test-minimal' && input.cta && input.cta.description) {
    lines.push(cut(String(input.cta.description), RESULT_LINE_MAX));
  }
  for (const c of changes) {
    let text = String((c && c.description) || '');
    const area = String((c && c.area) || '');
    // A description that starts lowercase is a predicate whose subject is an
    // identifier-like area ("auto-agents" + "nutzt dieselben Schwellen") — keep
    // the subject. A worded area ("Ship" + "merged ohne Tag", #396 coercion)
    // is still discarded.
    if (area && text && /^[a-zäöü]/.test(text) && /^\S+$/.test(area) && /[-._:/]/.test(area)) text = area + ' ' + text;
    if (!text) text = area;
    const desc = cut(text, RESULT_LINE_MAX);
    if (desc) lines.push(desc);
  }

  if (lines.length <= RESULT_LINE_LIMIT) return lines;
  const shown = lines.slice(0, RESULT_LINE_LIMIT);
  const rest = lines.length - RESULT_LINE_LIMIT;
  const last = RESULT_LINE_LIMIT - 1;
  shown[last] = cut(shown[last], 90) + '  ' + tail(rest);
  return shown;
}

// ---------------------------------------------------------------------------
// Evidence row (§ 2.3) — always the same three posts (requirements / tests /
// live check), deviations moved to the front and never dimmed, a handful of
// deviation-ONLY posts (lint, build, review, the V&V stamp) shown only when
// they carry a finding.
// ---------------------------------------------------------------------------

/**
 * ✓ met · ✗ failed · ◐ partly or not run — one gate's glyph, from the one
 * classifier (lib/test-verdict.js). An unreadable result in the test lane is
 * ◐, never ✓; in the other lanes it is prose about what was seen ("Overlay
 * sichtbar"), which names no failure.
 */
function glyphForGate(t) {
  const { verdict } = classifyResult(t.result);
  if (verdict === 'fail') return '✗';
  if (verdict === 'partial' || verdict === 'not-run') return '◐';
  return verdict === 'pass' || classifyGate(t) !== 'test' ? '✓' : '◐';
}

/** The gate to name first: a red one, then any other deviation, else undefined. */
function worstGate(gates) {
  return gates.find(t => glyphForGate(t) === '✗') || gates.find(t => glyphForGate(t) === '◐');
}

const TEST_LANE_ORDER = ['fail', 'partial', 'not-run', 'pass', 'unknown'];

/**
 * The test lane as one verdict: its entries, the one that decides, and that
 * one's verdict. An unreadable entry counts only when no other says anything.
 * null without a test entry.
 */
function testLane(input) {
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const entries = tests.filter(t => t && classifyGate(t) === 'test').map(t => ({ t, ...classifyResult(t.result) }));
  if (!entries.length) return null;
  const rank = (e) => TEST_LANE_ORDER.indexOf(e.verdict);
  const top = entries.reduce((best, e) => (rank(e) < rank(best) ? e : best));
  return { entries, top, verdict: top.verdict };
}

/** "3464 Tests grün" / "2 Tests rot" (§ 2.3); the caller's own words when there is no such count. */
function testsPostText(entry, lang) {
  const { verdict, passed, failed } = entry;
  const line = (n, state) => n + ' ' + (lang === 'en' ? 'test' : 'Test') + (n === 1 ? '' : 's') + ' ' + state;
  if (verdict === 'fail' && failed) return line(failed, lang === 'en' ? 'red' : 'rot');
  if (verdict === 'pass' && passed) return line(passed, lang === 'en' ? 'green' : 'grün');
  return String(entry.t.result || '') || (lang === 'en' ? 'no test result' : 'kein Testergebnis');
}

/** Which evidence lane a `tests[]` entry belongs to, from its `method`. */
function classifyGate(t) {
  const m = String((t && t.method) || '').toLowerCase();
  if (/lint/.test(m)) return 'lint';
  if (/tsc|typecheck|type-check|build/.test(m)) return 'build';
  if (/review/.test(m)) return 'review';
  if (/live|browser/.test(m)) return 'live';
  // No method at all (a coerced bare string) is the test lane by default.
  if (!m || /test|vitest|jest|pytest|spec|suite/.test(m)) return 'test';
  // Preflight, smoke, gates, …: no lane of their own — shown only with a finding.
  return 'other';
}

const WAITING_LABEL = {
  de: { user: 'wartet auf dich', deploy: 'erst nach Deploy prüfbar', external: 'wartet extern', pending: 'in Arbeit' },
  en: { user: 'waits on you', deploy: 'verifiable after deploy', external: 'waits on a third party', pending: 'in progress' },
};

/**
 * "2/3 Anforderungen · 1 wartet auf dich" — the met count, then every not-met
 * requirement by who it waits on. A deploy wait counts as met: the work is
 * done, only its proof comes later. A requirement that waits on nobody is
 * Claude's own gap: it keeps the row ◐/✗ instead of hiding in "0/3".
 */
function requirementsPost(validation, lang) {
  if (!validation.length) return null;
  const { total, met: metRaw, waiting } = validationGaps.classify(validation);
  // Built and done, only its check has to wait for the deploy: that is not a
  // shortfall, so it counts as met ("3/3 · 1 erst nach Deploy prüfbar").
  const met = metRaw + waiting.deploy;
  const owned = ownedValidation({ validation });
  const unmet = owned.filter(v => v.status === 'unmet').length;
  const noun = lang === 'en' ? 'Requirements' : 'Anforderungen';
  const labels = WAITING_LABEL[lang === 'en' ? 'en' : 'de'];
  const waitingText = Object.keys(labels).filter(k => waiting[k] > 0).map(k => waiting[k] + ' ' + labels[k]);
  const tail = waitingText.length ? ' · ' + waitingText.join(' · ') : '';
  if (unmet > 0) return { glyph: '✗', text: unmet + (lang === 'en' ? ' unmet' : ' unerfüllt') + tail, dim: false };
  // ◐ while something is left to Claude (an own gap, or background work still
  // running — pending is "not done yet"). A gap that only waits on the user or
  // a third party is still not delivered: ⚠ in amber, never a green ✓ (#630).
  const ownGap = owned.some(v => v.status !== 'met') || waiting.pending > 0;
  if (met < total) return ownGap
    ? { glyph: '◐', text: met + '/' + total + ' ' + noun + tail, dim: false }
    : { glyph: '⚠', tone: 'warn', text: met + '/' + total + ' ' + noun + tail, dim: false };
  return { glyph: '✓', text: total + '/' + total + ' ' + noun + tail, dim: !tail };
}

function testsPost(tests, lang) {
  const lane = testLane({ tests });
  if (!lane) return null;
  const glyph = glyphForGate(lane.top.t);
  // The raw method/result stays available for the widget tooltip.
  const tooltip = lane.entries.map(({ t }) => (t.method ? t.method + ' → ' : '') + t.result).join(' · ');
  return { glyph, text: testsPostText(lane.top, lang), dim: glyph === '✓', tooltip };
}

/** Slot 3 — a real-data/browser check, or the post-ship PR fact. */
function liveCheckPost(tests, key, lang) {
  if (key === 'ship-successful' || key === 'ship-successful-kept' || key === 'ship-successful-closeout' || key === 'ship-successful-deploy') return null;
  const live = tests.filter(t => classifyGate(t) === 'live');
  if (!live.length) return null;
  const worst = worstGate(live);
  const tooltip = live.map(t => (t.method ? t.method + ' → ' : '') + t.result).join(' · ');
  if (worst) return { glyph: glyphForGate(worst), text: String(worst.result || ''), dim: false, tooltip };
  const n = live.length;
  const text = lang === 'en'
    ? n + (n === 1 ? ' live check ok' : ' live checks ok')
    : n + (n === 1 ? ' Live-Check ok' : ' Live-Checks ok');
  return { glyph: '✓', text, dim: true, tooltip };
}

/** Deviation-ONLY posts — never shown when the gate is clean. */
function deviationOnlyPosts(tests) {
  const posts = [];
  const lint = tests.find(t => classifyGate(t) === 'lint');
  if (lint && glyphForGate(lint) !== '✓') posts.push({ glyph: '🧹', text: String(lint.result || ''), dim: false });
  const build = tests.find(t => classifyGate(t) === 'build');
  if (build && glyphForGate(build) !== '✓') posts.push({ glyph: '🏗', text: String(build.result || ''), dim: false });
  const review = tests.find(t => classifyGate(t) === 'review');
  if (review && glyphForGate(review) !== '✓') posts.push({ glyph: '👁', text: String(review.result || ''), dim: false });
  // Gates without a lane (preflight, smoke, …) surface only with a finding,
  // named after the gate so the reader knows what failed.
  for (const t of tests.filter(t => classifyGate(t) === 'other')) {
    const glyph = glyphForGate(t);
    if (glyph === '✓') continue;
    posts.push({ glyph, text: (t.method ? t.method + ': ' : '') + String(t.result || ''), dim: false });
  }
  return posts;
}

/** Analysis cards — "✓ 12 Dateien gelesen", "✓ 3 Befunde belegt" (best-effort, read from `tests[]`). */
function analysisPosts(input) {
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const posts = [];
  const filesGate = tests.find(t => /datei|file/i.test(String(t.method || '')));
  if (filesGate) posts.push({ glyph: glyphForGate(filesGate), text: String(filesGate.result || ''), dim: true });
  const findingsGate = tests.find(t => /befund|finding/i.test(String(t.method || '')));
  if (findingsGate) posts.push({ glyph: glyphForGate(findingsGate), text: String(findingsGate.result || ''), dim: true });
  return posts;
}

/** Released cards — slot 1-3 become the promotion facts. */
function promotionPosts(input, lang) {
  const posts = [];
  const promo = input.promotion || {};
  if (Array.isArray(promo.tags) && promo.tags.length) {
    posts.push({ glyph: '✓', text: (lang === 'en' ? 'tags ' : 'Tags ') + promo.tags.join('/'), dim: true });
  }
  if (promo.sha) posts.push({ glyph: '✓', text: (lang === 'en' ? 'bit-identical' : 'bit-identisch') + ' — ' + String(promo.sha).slice(0, 7), dim: true });
  if (promo.release) posts.push({ glyph: '✓', text: lang === 'en' ? 'GitHub Release' : 'GitHub-Release', dim: true });
  return posts;
}

/** Ordered evidence posts: deviations (✗ / ◐ / ⚠) first, dim green after. */
function buildEvidencePosts(input, lang, key) {
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const validation = Array.isArray(input.validation) ? input.validation : [];

  let main;
  if (key === 'released-beta' || key === 'released-stable') {
    // A ship + promote run (do-ship "ship stable") ends with ONE released
    // card: the ship's requirements and tests lead, the promotion facts follow.
    // A promotion-only run passes neither, so only the promotion posts show.
    main = [requirementsPost(validation, lang), testsPost(tests, lang), ...promotionPosts(input, lang)].filter(Boolean);
  } else if (key === 'analysis') {
    main = analysisPosts(input);
  } else {
    main = [requirementsPost(validation, lang), testsPost(tests, lang), liveCheckPost(tests, key, lang)].filter(Boolean);
  }

  const dev = deviationOnlyPosts(tests);
  if (input.vv && input.vv.running) {
    // Its check is still running — "no test ran" would be false.
    dev.push({ glyph: '◐', text: lang === 'en' ? 'test still running in the background' : 'Test läuft noch im Hintergrund', dim: false });
  } else if (input.vv && input.vv.unverified && input.vv.skipReason) {
    // A deliberate skip (#612) — the reason rides on the card, not below it.
    dev.push({ glyph: '⚠', text: (lang === 'en' ? 'unverified — skipped: ' : 'ungeprüft — übersprungen: ') + input.vv.skipReason, dim: false });
  } else if (input.vv && input.vv.unverified) {
    dev.push({ glyph: '⚠', text: lang === 'en' ? 'unverified — no test ran' : 'ungeprüft — kein Test lief', dim: false });
  }
  if (hasPending(input.pending)) {
    dev.push({ glyph: '◐', text: lang === 'en' ? 'evidence provisional' : 'Belege vorläufig', dim: false });
  }

  const all = [...dev, ...main];
  const isDeviation = (p) => p.glyph === '✗' || p.glyph === '◐' || p.glyph === '⚠';
  return [...all.filter(isDeviation), ...all.filter(p => !isDeviation(p))];
}

function renderEvidenceRowMd(posts) {
  if (!posts.length) return '';
  return posts.map(p => p.glyph + ' ' + p.text).join('  ');
}

// ---------------------------------------------------------------------------
// Budget line (§ 2.4) — replaces the fenced usage meter. Bar = elapsed time,
// marker = usage. 5h shows from 50 % used or 1 h before reset; Wk shows once
// usage is > 10 pp ahead of time or 24 h before reset; with neither the line
// is omitted. Context health (§ old renderContextHealth) sits dim at the end.
// ---------------------------------------------------------------------------

// A depth indicator only: it used to append "/compact" (or "/clear"), but a
// long session no longer has to compact before shipping — a large-context
// ship runs in a fresh subagent (hooks/lib/ship-delegate.js).
function renderContextHealth(toolCallCount) {
  if (toolCallCount <= HEALTH_WARN_THRESHOLD) return '';
  return '🧠 ' + toolCallCount + ' Calls';
}

const BUDGET_BAR_WIDTH = 14;

/** "3 h 39 m" / "6 d 20 h" — the watermark format inside the budget bar. */
function formatResetSpaced(minutes) {
  if (minutes == null || isNaN(minutes)) return '—';
  if (minutes >= 1440) {
    const d = Math.floor(minutes / 1440);
    const h = Math.floor((minutes % 1440) / 60);
    return d + ' d ' + h + ' h';
  }
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h + ' h ' + m + ' m';
}

/** Terminal fallback glyph bar: ▰ time elapsed · │ usage marker with its number right behind it ("│45% ▱▱") · ▱ time left. */
function budgetGlyphBar(pct, elapsedPct, width = BUDGET_BAR_WIDTH) {
  const usagePos = Math.min(width - 1, Math.round(clampPct(pct) / 100 * width));
  const elapsedEnd = Math.round(clampPct(elapsedPct) / 100 * width);
  let bar = '';
  for (let i = 0; i < width; i++) {
    if (i === usagePos) bar += '│' + Math.round(pct) + '% ';
    else if (i < elapsedEnd) bar += '▰';
    else bar += '▱';
  }
  return bar.trimEnd();
}

/**
 * A used-up window (>= 100 %) is red whatever the pace, unless its reset is
 * this close: only there (and below 100 %) the tolerance below applies.
 * Weekly windows: 3 h; the 5-hour window: 1 h.
 */
const EXHAUSTED_NEAR_RESET_MIN = { week: 180, fiveHour: 60 };

/** Marker colour by usage-minus-time in percentage points (§ 2.4), both directions. */
function markerLevel(pct, elapsedPct, resetMinutes, windowMin = WINDOW_WK_MIN) {
  if (resetMinutes !== undefined && pct >= 100) {
    const near = windowMin <= WINDOW_5H_MIN ? EXHAUSTED_NEAR_RESET_MIN.fiveHour : EXHAUSTED_NEAR_RESET_MIN.week;
    if (resetMinutes == null || resetMinutes > near) return 'red';
  }
  if (resetMinutes === null) return 'white'; // no reset known: no pace verdict
  const diff = pct - elapsedPct;
  if (diff > 25) return 'red';
  if (diff > 10) return 'yellow';
  // Behind the pace counts the same (mint / green), but only from the window's
  // second half: early in the week a low usage says nothing.
  if (resetMinutes != null && resetMinutes <= windowMin / 2) {
    if (-diff > 25) return 'green';
    if (-diff > 10) return 'mint';
  }
  return 'white';
}

/** A window is omitted while it is both < 50 % used AND > 1 h from reset. */
function omitWindow(pct, resetMinutes) {
  return (pct || 0) < 50 && (resetMinutes == null || resetMinutes > 60);
}

/**
 * The weekly window has its own rule: absolute usage says little over seven
 * days, being ahead of the linear pace does. It shows once usage runs more
 * than 10 pp ahead of elapsed time (the yellow marker threshold) or in the
 * last 24 h before the reset, whatever the pace.
 */
const WEEKLY_SHOW_BEFORE_RESET_MIN = 1440;
function omitWeeklyWindow(pct, elapsedPct, resetMinutes) {
  if (resetMinutes == null) return true; // no reset known: no pace, no last-day rule
  if (markerLevel(pct || 0, elapsedPct, resetMinutes ?? null, WINDOW_WK_MIN) !== 'white') return false;
  return resetMinutes == null || resetMinutes > WEEKLY_SHOW_BEFORE_RESET_MIN;
}

/** The bar tooltip in the card's language (AUD-035 — it was German on English cards). */
const BUDGET_TOOLTIP = {
  de: (pct, reset) => pct + '% verbraucht · Reset in ' + reset,
  en: (pct, reset) => pct + '% used · resets in ' + reset,
};
/** Tail for a stale-while-revalidate snapshot: how old the numbers are. */
const BUDGET_AGE_TAIL = {
  de: (min) => ' · Stand vor ' + min + ' min',
  en: (min) => ' · as of ' + min + ' min ago',
};

function buildBudgetModel(usageData, delta5h, deltaWk, healthLine, lang = 'de') {
  const baseTooltip = BUDGET_TOOLTIP[lang] || BUDGET_TOOLTIP.de;
  const ageMin = usageData && usageData._swrAgeMinutes;
  const ageTail = ageMin >= 1 ? (BUDGET_AGE_TAIL[lang] || BUDGET_AGE_TAIL.de)(ageMin) : '';
  const tooltipFor = (pct, reset) => baseTooltip(pct, reset) + ageTail;
  if (!usageData || (!usageData.session && !usageData.weekly)) return null;
  const freshness = assessFreshness(usageData, Date.now());
  if (freshness.expired) {
    return { omitted: false, expiredNote: renderExpiredNote(usageData, freshness, lang), bars: [], contextHealth: healthLine || '' };
  }

  const fw = fiveHourView(usageData);
  const w = usageData.weekly;
  const elapsed5h = elapsedOf(fw.resetInMinutes, WINDOW_5H_MIN);
  const bars = [];
  let warn = false;

  if (w) {
    const elapsedWk = elapsedOf(w.resetInMinutes, WINDOW_WK_MIN);
    if (!omitWeeklyWindow(w.pct, elapsedWk, w.resetInMinutes)) {
      const level = markerLevel(w.pct, elapsedWk, w.resetInMinutes ?? null, WINDOW_WK_MIN);
      if (level !== 'white') warn = true;
      bars.push({
        label: 'Wk', pct: w.pct, elapsedPct: elapsedWk, level,
        watermark: formatResetSpaced(w.resetInMinutes),
        tooltip: tooltipFor(Math.round(w.pct), formatResetSpaced(w.resetInMinutes)),
      });
    }
  }
  // Scoped weekly limits (Fable): the SAME rule as Wk, and only once used.
  for (const l of usedScopedLimits(usageData)) {
    const elapsedFb = elapsedOf(l.resetInMinutes, WINDOW_WK_MIN);
    if (omitWeeklyWindow(l.pct, elapsedFb, l.resetInMinutes)) continue;
    const level = markerLevel(l.pct, elapsedFb, l.resetInMinutes ?? null, WINDOW_WK_MIN);
    if (level !== 'white') warn = true;
    bars.push({
      label: 'Fb', pct: l.pct, elapsedPct: elapsedFb, level,
      watermark: formatResetSpaced(l.resetInMinutes),
      tooltip: tooltipFor(Math.round(l.pct), formatResetSpaced(l.resetInMinutes)),
    });
  }
  // Order is always Wk -> Fb -> 5h.
  if (fw.applies && !omitWindow(fw.pct, fw.resetInMinutes)) {
    // No pace verdict without a known reset (the bar still draws, never as ahead of time).
    const level = markerLevel(fw.pct, elapsed5h, fw.resetInMinutes ?? null, WINDOW_5H_MIN);
    if (level !== 'white') warn = true;
    bars.push({
      label: '5h', pct: fw.pct, elapsedPct: elapsed5h, level,
      watermark: formatResetSpaced(fw.resetInMinutes),
      tooltip: tooltipFor(Math.round(fw.pct), formatResetSpaced(fw.resetInMinutes)),
    });
  }
  return { omitted: bars.length === 0, bars, warn, contextHealth: healthLine || '' };
}

/** The terminal line's bar names and its reset text; the widget has its own in card-widget.js. */
const BUDGET_LINE_TEXT = {
  de: { Wk: 'Woche gesamt', Fb: 'Woche Fable', '5h': '5 Stunden', left: (t) => 'noch ' + t },
  en: { Wk: 'Week total', Fb: 'Week Fable', '5h': '5 hours', left: (t) => t + ' left' },
};

function renderBudgetLineMd(budget, lang = 'de') {
  if (!budget) return '';
  if (budget.expiredNote) return budget.expiredNote;
  if (budget.omitted) return '';
  const text = BUDGET_LINE_TEXT[lang] || BUDGET_LINE_TEXT.de;
  const segs = budget.bars.map(b => (text[b.label] || b.label) + ' ' + budgetGlyphBar(b.pct, b.elapsedPct) + '  ' + (/\d/.test(b.watermark) ? text.left(b.watermark) : b.watermark));
  let line = (budget.warn ? '⚠ ' : '') + segs.join('   ');
  if (budget.contextHealth) line += '   ' + budget.contextHealth;
  return line;
}

// ---------------------------------------------------------------------------
// Pipeline line (§ 2.5) — "where it lies". Glyph BEFORE the step, ring
// channels continue the line, file-only / analysis get their own forms.
// ---------------------------------------------------------------------------

function renderPipelineLine(input, lang, buildId) {
  const state = input.state || {};
  const delivery = input.delivery || {};
  const commitDone = !!(state.commit || state.pushed || state.merged);

  // Work that changed no file of a repo — analysing the PC, a scheduled task,
  // a setting, folders outside the repo — has no track to show: an
  // all-pending commit → push → PR → merge (or a "no changes" line) is noise.
  const touched = commitDone || !!state.pr || !!delivery.ship || !!delivery.promote;
  if (!touched) {
    if (input.variant === 'analysis' || input.variant === 'fallback') return '';
    if (state.mode !== 'file-only' && workTreeClean(input.cwd) === true) return '';
  }

  if (state.mode === 'file-only') {
    const n = state.filesModified;
    const noun = lang === 'en' ? (n === 1 ? 'file changed' : 'files changed') : 'Dateien geändert';
    const noRepo = lang === 'en' ? 'no repo' : 'kein Repo';
    // A count only when the caller knows it — a detected file-only mode
    // (withDetectedRepoMode) must not claim "0 files changed".
    const count = typeof n === 'number' ? n + ' ' + noun + ' · ' : '';
    return '📂 ' + count + noRepo + (input.cwd ? ' · ' + input.cwd : '');
  }
  // No remote: the track ends at the local commit — push, PR and merge have
  // nowhere to go, so they are not drawn as pending steps (#500).
  // Multi-app repos (#695): named components replace the root version, and
  // the root Build-ID only shows when the root app itself shipped.
  const components = shipComponents(delivery);
  const rootShipped = !components.length || components.some(c => c.root);
  const version = components.length ? ''
    : (delivery.ship && delivery.ship.version) || (input.cta && input.cta.version) || '';
  const tail = (line) => {
    if (components.length === 1) line += ' · ' + componentLine(components[0]);
    if (rootShipped) line += ' · Build ' + buildId;
    if (components.length > 1) line += components.map(c => '\n🧩 ' + componentLine(c)).join('');
    return line;
  };
  if (state.mode === 'git-no-remote') {
    const localWord = lang === 'en' ? 'local only, no remote' : 'nur lokal, kein Remote';
    let local = state.merged
      ? '✓ commit → ✓ merge ' + state.merged + ' · ' + localWord
      : (commitDone ? '✓' : '○') + ' commit · ' + localWord;
    if (state.branch) local += ' · ' + state.branch;
    // A local ship still bumps and commits the version.
    if (version) local += ' · ' + displayVersion(version);
    return tail(local);
  }
  // Promote only: the tags moved, nothing went through this track in this turn —
  // drawn as open steps it read as a release that is not merged.
  if (input.variant === 'released' && !delivery.ship && !commitDone && !state.pr) return rootShipped ? 'Build ' + buildId : '';
  // A merge implies its push — unless the caller says there was none.
  const pushDone = !!(state.pushed || (state.merged && state.pushed !== false));
  const prDone = !!state.pr;
  const mergeDone = !!state.merged;
  const prLabel = 'PR' + (state.pr && state.pr.number ? ' #' + state.pr.number : '');
  const steps = [
    (commitDone ? '✓' : '○') + ' commit',
    (pushDone ? '✓' : '○') + ' push',
    (prDone ? '✓' : '○') + ' ' + prLabel,
    (mergeDone ? '✓' : '○') + ' merge',
  ];
  let line = steps.join(' → ');
  if (mergeDone) line += '   ' + state.merged;
  else if (state.branch) line += ' · ' + state.branch;

  // A ring project shows its versions on the channel ladder line below; the
  // pipeline line then names no version of its own.
  if (version && !delivery.promote) line += ' · ' + displayVersion(version);
  return tail(line);
}

/**
 * The do-run run-contract line — what the user chose in the do-run router
 * and what actually ran (spec `2026-09-24-run-contract-design.md` § J).
 * Pure read via `mode-state.js#readRunContractLine`, every failure already
 * swallowed there; null on every card without an active or just-closed
 * contract — the line is then simply absent, byte-identical to before.
 */
function renderRunContractLine(input, lang) {
  return readRunContractLine(input.cwd, lang, input.session_id);
}

/**
 * The "🧩 Override aktiv: Projekt do-ship (Step 8 ergänzt)" line — the skill
 * overrides the override loader injected since the last card
 * (hooks/lib/skill-overrides.js; written by post.skill.overrides /
 * prompt.skill.overrides under the harness session id, resolved like the
 * tool-call counter). The record is marked rendered here; the next user
 * prompt clears it. null without a record — the line is then absent.
 */
const OVERRIDES_MAX_AGE_MS = 4 * 60 * 60 * 1000;
function readOverridesLine(input, lang) {
  try {
    const lib = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'skill-overrides.js'));
    const file = resolveSessionFile(lib.RECORD_PREFIX + '-', input.session_id, { cwd: input.cwd, maxAgeMs: OVERRIDES_MAX_AGE_MS, requireProject: true });
    if (!file) return null;
    const line = lib.cardLine(lib.readRecordFile(file), lang);
    if (line) lib.markRendered(file);
    return line;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Channel ladder (ring model) — alpha › beta › stable with the version each
// channel serves. Channels on the same version merge into one group; the
// highest version leads (accent), the lagging ones follow quieter with their
// distance (−3 · 7 d). Replaces the old channel ticks on the pipeline line and
// the stableLag context line — every version appears once.
// ---------------------------------------------------------------------------

const LADDER_ORDER = ['alpha', 'beta', 'stable'];

function stripV(v) {
  return v ? String(v).trim().replace(/^v/, '') : '';
}

/**
 * A version as the card shows it (#695): a bare semver gets its "v"
 * ("0.10.0" / "v0.10.0" → "v0.10.0"), anything else stays as given — a
 * caller-composed "Desktop 0.10.0" must not read "vDesktop 0.10.0".
 */
function displayVersion(v) {
  const s = v == null ? '' : String(v).trim();
  if (!s) return '';
  const bare = s.replace(/^v(?=\d)/, '');
  return /^\d+\.\d+\.\d+/.test(bare) ? 'v' + bare : s;
}

/**
 * The shipped components of a multi-app repo (`delivery.ship.components`,
 * #695), normalized; [] when the caller passed none. An entry needs a name
 * or a version to be shown.
 */
function shipComponents(delivery) {
  const list = delivery && delivery.ship && Array.isArray(delivery.ship.components) ? delivery.ship.components : [];
  return list
    .filter(c => c && typeof c === 'object')
    .map(c => ({
      name: String(c.name || '').trim(),
      version: String(c.version || '').trim(),
      tag: String(c.tag || '').trim(),
      channel: String(c.channel || '').trim(),
      root: c.root === true,
    }))
    .filter(c => c.name || c.version);
}

/** "Desktop app 0.10.0" — a named component keeps its version as given; a bare one gets displayVersion. */
function componentHead(c) {
  if (!c.name) return displayVersion(c.version);
  return c.version ? c.name + ' ' + c.version : c.name;
}

/** "Desktop app 0.10.0 · desktop-v0.10.0 · alpha" — head, then tag and channel when known. */
function componentLine(c) {
  return [componentHead(c), c.tag, c.channel].filter(Boolean).join(' · ');
}

function compareSemver(a, b) {
  const pa = stripV(a).split(/[.-]/).map(n => parseInt(n, 10) || 0);
  const pb = stripV(b).split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

/**
 * @returns {null | { groups: Array<{ channels: string[], version: string, top: boolean,
 *   skipped?: boolean, lag?: { versions?: number, days?: number } }>, allEqual: boolean }}
 */
function buildChannelLadder(input) {
  const delivery = input.delivery || {};
  const promote = delivery.promote;
  if (!promote) return null;
  const channels = { ...(promote.channels || {}) };
  // The version this card reports sits on the channel it landed on, even when
  // the caller only filled `ship.version`.
  // An untagged ship (#1356) landed on no channel: its version never fills one.
  const reported = shipUntagged(delivery) ? ''
    : stripV((delivery.ship && delivery.ship.version) || (input.cta && input.cta.version));
  const current = promote.current || 'alpha';
  if (reported && !channels[current]) channels[current] = reported;
  // A channel above the landed one never trails it: stable ⊆ beta ⊆ alpha.
  const at = LADDER_ORDER.indexOf(current);
  if (reported) for (let i = 0; i < at; i++) if (!channels[LADDER_ORDER[i]]) channels[LADDER_ORDER[i]] = reported;

  const top = LADDER_ORDER.map(ch => stripV(channels[ch])).filter(Boolean)
    .reduce((hi, v) => (!hi || compareSemver(v, hi) > 0 ? v : hi), '');
  if (!top) return null;
  const lags = { beta: promote.betaLag, stable: promote.stableLag };

  const groups = [];
  for (const ch of LADDER_ORDER) {
    const v = stripV(channels[ch]);
    const last = groups[groups.length - 1];
    if (last && v && last.version === v) { last.channels.push(ch); continue; }
    const g = { channels: [ch], version: v, top: !!v && v === top };
    if (!v && ch === 'beta' && promote.fastTrack) g.skipped = true;
    const lag = lags[ch];
    if (v && v !== top && lag && Number(lag.versions) > 0) {
      g.lag = { versions: Number(lag.versions) };
      if (lag.days) g.lag.days = Number(lag.days);
    }
    groups.push(g);
  }
  return { groups, allEqual: groups.length === 1 };
}

const LADDER_WORDS = {
  de: { skipped: 'übersprungen', days: 'd' },
  en: { skipped: 'skipped', days: 'd' },
};

function ladderLag(lag, lang) {
  if (!lag) return '';
  const w = LADDER_WORDS[lang] || LADDER_WORDS.de;
  return '−' + lag.versions + (lag.days ? ' · ' + lag.days + ' ' + w.days : '');
}

/** Terminal form: `alpha **v0.193.0** › beta v0.190.2 (−3) › stable v0.188.0 (−5 · 7 d)`. */
function renderChannelLadderMd(ladder, lang) {
  if (!ladder) return '';
  const w = LADDER_WORDS[lang] || LADDER_WORDS.de;
  return ladder.groups.map(g => {
    const name = g.channels.join(' · ');
    if (g.skipped) return name + ' ' + w.skipped;
    if (!g.version) return name + ' —';
    const ver = 'v' + g.version;
    const lag = ladderLag(g.lag, lang);
    return name + ' ' + (g.top ? '**' + ver + '**' + (ladder.allEqual ? ' ✓' : '') : ver) + (lag ? ' (' + lag + ')' : '');
  }).join(' › ');
}

// ---------------------------------------------------------------------------
// Decision block (§ 2.6, § 3) — heading as a question (or a state ending in
// `.` when there is nothing to decide), an optional context line, ≤ 3 points,
// and the button set the Desktop widget draws.
// ---------------------------------------------------------------------------

// The localized SENTENCE of each heading. The head in front of it — status
// icon, activity icon, English keyword — comes from the title scheme
// (hooks/lib/title-scheme.js) via `cardHead`, the same state id the session
// title gets: title `👉 ➜ 📦 X` ↔ heading `👉 📦 Ready — Shippen?`.
const HEADINGS = {
  de: {
    // #714: ship is offered only when nothing is open — an `open` point or a
    // requirement waiting on the user turns the card into the `question` key.
    ready: () => 'Shippen?',
    // #1085: the turn's result went to another session (`handoff`).
    handoff: (c) => c.ship ? `an Session „${c.title}“ übergeben — Shippen?` : `an Session „${c.title}“ übergeben`,
    // No remote (#500): nothing to ship to — the work ends at the local commit.
    'ready-local': () => 'Lokal committet — noch etwas?',
    // The same card while the work is not committed (the user said no commit, the ship could not run).
    'ready-uncommitted': () => 'Änderungen liegen uncommittet im Ordner — noch etwas?',
    // The close-out ended at the local commit and nothing is left for the user.
    'done-local': () => 'Lokal abgeschlossen.',
    // A finished /do-run burn (2026-12-19): its work is landed and pushed on the burn branch — green, ship optional.
    'done-burn': () => 'Burn fertig — alles gelandet, Ship wenn du willst.',
    // File-only close-out with nothing left: done, no question.
    'done-files': () => 'Auf der Platte abgeschlossen.',
    question: (c) => c.question
      ? c.question
      : `Wartet auf dich: ${c.waitsFor} — wie entscheidest du?`,
    'test-local': () => 'Erst testen?',
    // Names what is actually red: failing tests, else unmet requirements,
    // else partially met ones — an unmet requirement is not a "red test".
    'ready-red': (c) => `Trotzdem shippen mit ${c.red
      ? (c.redTests ? c.redTests + ' ' : '') + (c.redTests === 1 ? 'rotem Test' : 'roten Tests')
      : c.testsShort
        ? 'unvollständigem Testergebnis'
      : c.unmet
        ? c.unmet + (c.unmet === 1 ? ' unerfüllter Anforderung' : ' unerfüllten Anforderungen')
        : c.n + (c.n === 1 ? ' teilweise erfüllter Anforderung' : ' teilweise erfüllten Anforderungen')}?`,
    'ship-blocked': (c) => `${c.reason} umgehen und trotzdem shippen?`,
    'ship-successful': (c) => c.untagged
      ? `${c.ver} → ${c.base} — gemergt, kein Release-Tag.`
      : !c.ring
      ? `${c.ver} → ${c.base}${c.shipTail}.`
      : c.landed === 'stable' ? `${c.ver} — stable.`
        : c.landed === 'beta' ? `${c.ver} — nach Stable promoten?`
          : `${c.ver} — nach Beta promoten?`,
    'ship-successful-kept': (c) => `${c.ver} — weiter in \`${c.branch}\`?`,
    // #693: the open concept only waits for its close-out — no branch to go on in.
    'ship-successful-closeout': (c) => `${c.ring ? c.ver : `${c.ver} → ${c.base}${c.shipTail}`} — Konzept abschließen – Abschlussbericht wartet.`,
    'ship-successful-deploy': () => 'Gemergt, aber nicht live — Migration jetzt deployen?',
    'released-beta': (c) => `${c.ver ? c.ver + ' — ' : ''}nach Stable?`,
    'released-stable': (c) => `${c.ver ? c.ver + ' — ' : ''}fertig.`,
    'ready-files': () => 'Fertig auf der Platte — noch etwas?',
    test: () => 'Erst testen, dann shippen?',
    'test-minimal': () => 'viel Spaß',
    analysis: (c) => (c && c.idle ? 'gelesen — nichts offen.' : 'gelesen — umsetzen oder Fragen?'),
    aborted: (c) => `abgebrochen wegen ${c.reason} — anders versuchen?`,
    fallback: () => 'erledigt — noch etwas?',
    paused: (c) => ({
      restart: 'Claude Code neu starten',
      reboot: 'PC neu starten',
      'usage-reset': 'weiter nach dem Limit-Reset' + (c.resetAt ? ` (${c.resetAt})` : ''),
      thread: 'der Rest läuft in einem anderen Thread',
    })[c.pauseReason] || 'weiter, wann du willst',
    pending: (c) => `noch nicht fertig — ${c.what}`,
    concept: (c) => c.what,
    batch: (c) => `sammelt — ${c.n} ${c.n === 1 ? 'Eintrag' : 'Einträge'}`,
    'vv-unverified': () => 'Ungeprüft shippen?',
    'vv-running': () => 'Test läuft noch — Ergebnis abwarten?',
    delivered: () => 'Teil fertig — der Haupt-Chat integriert und shippt.',
  },
  en: {
    ready: () => 'Ship?',
    handoff: (c) => c.ship ? `handed to session “${c.title}” — ship?` : `handed to session “${c.title}”`,
    'ready-local': () => 'Committed locally — anything else?',
    'ready-uncommitted': () => 'Changes lie uncommitted in the folder — anything else?',
    'done-local': () => 'Done locally.',
    'done-burn': () => 'Burn done — everything landed, ship when you like.',
    'done-files': () => 'Done on disk.',
    question: (c) => c.question
      ? c.question
      : `Waiting on you: ${c.waitsFor} — what's your call?`,
    'test-local': () => 'Test first?',
    'ready-red': (c) => `Ship anyway with ${c.red
      ? (c.redTests ? c.redTests + ' ' : '') + (c.redTests === 1 ? 'red test' : 'red tests')
      : c.testsShort
        ? 'an incomplete test result'
      : c.unmet
        ? c.unmet + (c.unmet === 1 ? ' unmet requirement' : ' unmet requirements')
        : c.n + (c.n === 1 ? ' partially met requirement' : ' partially met requirements')}?`,
    'ship-blocked': (c) => `Bypass ${c.reason} and ship anyway?`,
    'ship-successful': (c) => c.untagged
      ? `${c.ver} → ${c.base} — merged, no release tag.`
      : !c.ring
      ? `${c.ver} → ${c.base}${c.shipTail}.`
      : c.landed === 'stable' ? `${c.ver} — stable.`
        : c.landed === 'beta' ? `${c.ver} — promote to stable?`
          : `${c.ver} — promote to beta?`,
    'ship-successful-kept': (c) => `${c.ver} — continue on \`${c.branch}\`?`,
    'ship-successful-closeout': (c) => `${c.ring ? c.ver : `${c.ver} → ${c.base}${c.shipTail}`} — Close out the concept – final report is waiting.`,
    'ship-successful-deploy': () => 'Merged, but not live — deploy the migration now?',
    'released-beta': (c) => `${c.ver ? c.ver + ' — ' : ''}to stable?`,
    'released-stable': (c) => `${c.ver ? c.ver + ' — ' : ''}done.`,
    'ready-files': () => 'Done on disk — anything else?',
    test: () => 'Test first, then ship?',
    'test-minimal': () => 'have fun',
    analysis: (c) => (c && c.idle ? 'read through — nothing open.' : 'read through — questions?'),
    aborted: (c) => `aborted because of ${c.reason} — try differently?`,
    fallback: () => 'done — anything else?',
    paused: (c) => ({
      restart: 'restart Claude Code',
      reboot: 'restart the PC',
      'usage-reset': 'continue after the limit reset' + (c.resetAt ? ` (${c.resetAt})` : ''),
      thread: 'the rest runs in another thread',
    })[c.pauseReason] || 'pick it up whenever you like',
    pending: (c) => `not done yet — ${c.what}`,
    concept: (c) => c.what,
    batch: (c) => `collecting — ${c.n} ${c.n === 1 ? 'entry' : 'entries'}`,
    'vv-unverified': () => 'Ship unverified?',
    'vv-running': () => 'Test still running — wait for its result?',
    delivered: () => 'Part done — the main chat integrates and ships.',
  },
};

/**
 * The title-scheme head of a card's outcome (no concept / batch / pending
 * override): `{ id, mandatory, hkey }` — the state id the title AND the CTA
 * heading start with, whether a mandatory user step raises 🟩 to 👉, and the
 * HEADINGS key that writes the sentence. One function for both surfaces, so
 * title and CTA cannot drift.
 */
/**
 * #1356: a merged ship that created NO ring tag (`delivery.ship.tag: null`,
 * the ship result's `tagSkipped` — e.g. bump none). One place for every
 * path: such a ship never reads "Released Alpha" and offers nothing to promote.
 */
function shipUntagged(delivery) {
  return !!(delivery && delivery.ship && delivery.ship.tag === null);
}

/** The ship landed on the ring ladder: a promote stage, a remote, and a tag. */
function shipOnRing(delivery, state) {
  return !!delivery.promote && state.mode !== 'git-no-remote' && !shipUntagged(delivery);
}

function cardHead(input, key, delivery, state) {
  const plan = linkedPlanFor(input, key, 'de');
  if (plan && plan.head) return { id: plan.head.id, mandatory: plan.head.mandatory, hkey: 'linked', plan };
  if (QUESTION_KEYS.has(key) && !keptTestPoints(input, key, 'de') && openQuestionOf(input)) return { id: 'question', mandatory: true, hkey: 'question' };
  const noShip = (state.mode === 'git-no-remote' || state.mode === 'file-only') && (key === 'ready' || key === 'test');
  const fileDone = (key === 'ready' || key === 'ready-files') && state.mode === 'file-only' && isLocalDone(input);
  const hkey = fileDone ? 'done-files'
    : key === 'ready' && isLocalDone(input) ? 'done-local'
      // A finished burn ends green: nothing mandatory left, the ship is an offer, not the user's move.
      : key === 'ready' && !hasMandatoryStep(input) && !hasPending(input.pending) && burnPhaseOf(input) === 'finished' ? 'done-burn'
        : key === 'ready' && state.mode === 'git-no-remote' && hasUncommittedWork(input) ? 'ready-uncommitted'
          : noShip ? key + '-local' : key;
  const id = titleStateForKey(hkey, {
    ring: shipOnRing(delivery, state),
    untagged: shipUntagged(delivery),
    landed: delivery.promote && delivery.promote.current,
    // Ship + promote in one run: the merge happened in THIS run (state.merged);
    // a promote-only card carries the ladder (and often delivery.ship) but no merge.
    shipInRun: !!state.merged,
    activity: input.cta && input.cta.activity,
    pauseReason: input.pause && input.pause.reason,
  });
  // #693: the close-out waits on the user's page — never "done".
  const mandatory = key === 'ship-successful-closeout' || hasMandatoryStep(input);
  return { id, mandatory, hkey };
}

/**
 * The side-session plan of a card (lib/linked-sessions.js): title state,
 * heading sentence, `›` lines and buttons from one place. Null without `linked`.
 */
function linkedPlanFor(input, key, lang) {
  if (!Array.isArray(input.linked) || !input.linked.length) return null;
  const ownQuestion = QUESTION_KEYS.has(key) && !keptTestPoints(input, key, 'de') && !!openQuestionOf(input);
  const mode = (input.state || {}).mode;
  const noShipKey = mode === 'git-no-remote' || mode === 'file-only';
  return linkedPlan(input, key, { lang, ownQuestion, noShipKey, ownRunning: hasPending(input.pending), pendingWhat: hasPending(input.pending) ? pendingWhat(input.pending, lang) : '' });
}

/** The session-title prefix the card's outcome leaves — `cardHead`'s state. */
function outcomeTitlePrefix(params) {
  const { id, mandatory } = cardHead(params, resolveCardKey(params), params.delivery || {}, params.state || {});
  return TITLE_SCHEME.prefixOf(id, { mandatory });
}

const POINTS_LIMIT = 3;

// The concept heading follows the page's PHASE (the § 3 override row): while
// the page waits it asks nothing but names the wait; while iterating or
// implementing it says so and promises to report back — a card that keeps
// saying "wartet auf deine Entscheidungen" during an implementation run was
// the wrong CTA (observed 2026-09-21). Real background work rides along as
// its own sentence, exactly like `conceptWhat` in pending.js.
const CONCEPT_HEADING = {
  de: { waiting: 'wartet auf deine Entscheidungen', tail: ' — ich melde mich' },
  en: { waiting: 'waiting for your decisions', tail: ' — I will report back' },
};
// The heading head mirrors the session title: `👉 ➜ 🧭` only while
// the page waits for the user; iterating / implementing means Claude works,
// so the card shows `⏳ ➜ 🧭` like the title (concept 2026-10-19).
function conceptHeadState(concept) {
  const { phase } = normalizeConcept(concept) || { phase: 'waiting' };
  return phase === 'waiting' ? 'concept-waiting' : 'concept-working';
}
function conceptHeadingWhat(concept, pending, lang) {
  const { phase } = normalizeConcept(concept) || { phase: 'waiting' };
  const L = CONCEPT_HEADING[lang] || CONCEPT_HEADING.de;
  const work = pendingWhat(pending, lang);
  if (phase === 'waiting') return L.waiting + (work ? ' · ' + work : '');
  return (CONCEPT_LABEL[lang] || CONCEPT_LABEL.de)[phase] + (work ? '. ' + work.charAt(0).toUpperCase() + work.slice(1) : '') + L.tail;
}
const POINTS_TAIL = { de: (n) => ' +' + n + ' weitere', en: (n) => ' +' + n + ' more' };

function normalizeFinalTestItems(items, lang) {
  if (!Array.isArray(items)) return [];
  const suffix = lang === 'en' ? ' — after deployment' : ' — nach Deployment';
  return items.map(it => {
    if (typeof it === 'string') return it;
    if (it && typeof it === 'object' && it.action) return it.action + (it.afterDeployment ? suffix : '') + (it.optional ? ' (optional)' : '');
    return '';
  }).filter(Boolean);
}

function normalizeDeployGateItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map(it => {
    if (typeof it === 'string') return it;
    if (!it || typeof it !== 'object') return '';
    const head = [it.kind, it.artifact].filter(Boolean).join(' · ');
    return head + (it.action ? ' — ' + it.action : '');
  }).filter(Boolean);
}

/** The single finding a `ship-blocked` card names as its one point. */
function topGateFinding(input, lang) {
  const tests = Array.isArray(input.tests) ? input.tests : [];
  const bad = worstGate(tests.filter(t => classifyResult(t.result).verdict !== 'unknown'));
  if (bad) return (bad.method ? bad.method + ': ' : '') + bad.result;
  if (input.cta && input.cta.reason) return input.cta.reason;
  return lang === 'en' ? 'blocking finding' : 'blockierender Befund';
}

/** `ready-red` points — fix these first, named from validation/tests. */
function redFindings(input) {
  const validation = ownedValidation(input);
  const bad = validation.filter(v => v.status === 'unmet' || v.status === 'partial');
  if (bad.length) return bad.map(v => v.requirement + (v.evidence ? ' — ' + v.evidence : ''));
  const tests = Array.isArray(input.tests) ? input.tests : [];
  return tests.filter(t => ['fail', 'partial', 'not-run'].includes(classifyResult(t.result).verdict)).map(t => (t.method ? t.method + ': ' : '') + t.result);
}

/**
 * A `ship-foreign` open item (#1263) as `{ repo, pr, owner, dependabot }`, or null. A Dependabot PR is
 * flagged by the item or recognised from its text, so it never joins "Alle shippen".
 */
function shipForeignOf(it) {
  if (!it || it.kind !== 'ship-foreign' || !it.repo || !it.pr) return null;
  const dependabot = it.dependabot === true || /dependabot/i.test(String(it.text || ''));
  return { repo: String(it.repo).trim(), pr: String(it.pr).replace(/^#/, '').trim(), owner: String(it.ownerSession || '').trim(), dependabot };
}

/**
 * The open items the drop guards 0b-0f must not touch: a well-formed ship-foreign item (repo + pr) that is
 * not an in-scope finding. Anything else, including a malformed ship-foreign item, goes through the guards.
 */
function heldShipForeign(open) {
  return Array.isArray(open) ? open.filter(it => it && typeof it === 'object' && shipForeignOf(it) && it.finding !== 'in-scope') : [];
}

/** The urgent claude.ai-copy gap (3+ minor versions) of this machine, or null; never throws. */
function cloudGapOf() {
  try {
    return cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'desktop-copy.js')).urgentCloudGap({ pluginRoot: PLUGIN_ROOT });
  } catch {
    return null;
  }
}

/** The ship buttons' items of the card (card-widget.js#shipForeignButtons), in card order. */
function shipForeignItems(input) {
  return normalizeOpenItems(input.open).filter(it => it.ship).map(it => it.ship);
}

/**
 * `open` entries as `{ text, reply }`. A string is a point without a prepared
 * answer; `{ text, reply }` carries the answer the user gives when they want
 * the point tackled ("Ja, die Änderung bitte auch dort machen.").
 */
function normalizeOpenItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map(it => {
    if (typeof it === 'string') return { text: it.trim(), reply: '', cleanup: false, ship: null };
    if (it && typeof it === 'object') return { text: String(it.text || '').trim(), reply: String(it.reply || '').trim(), cleanup: it.kind === 'cleanup', ship: shipForeignOf(it) };
    return { text: '', reply: '', cleanup: false, ship: null };
  }).filter(it => it.text);
}

/** An open point about promoting: its text or reply names a promotion. */
function isPromotionPoint(it) {
  return /^\/?promote\b/i.test(String(it.reply || '').trim()) || /\bpromot(?:e|en|es|ion|ing)\b/i.test(it.text);
}

const OPEN_REPLY_FALLBACK = {
  de: { question: (t) => t + ' Ja, bitte.', point: (t) => t + ' — bitte angehen.' },
  en: { question: (t) => t + ' Yes, please.', point: (t) => t + ' — please tackle it.' },
};

/**
 * The prepared answer per open point, in card order — what the widget's
 * conclude button puts into the composer (card-widget.js#conclusionPrompt).
 * A point without its own `reply` gets a plain "yes" to its text: the card
 * assumes the user wants every point tackled. A promotion point (a skipped
 * promotion, a guard error, a promote reply) adds nothing: the card's Promote
 * buttons are the way to act on it, never Nachbessern (2026-10-30). Nor does a
 * point the card's own "Web-Guide starten" button answers (#1371).
 */
function openReplies(input, lang) {
  const F = OPEN_REPLY_FALLBACK[lang] || OPEN_REPLY_FALLBACK.de;
  // Cleanup hints (kind "cleanup") are no rework: their replies ride on Aufräumen (cleanupReplies).
  return normalizeOpenItems(withoutGuideItems(input)).filter(it => !isPromotionPoint(it) && !it.cleanup && !it.ship).map(it => {
    if (it.reply) return it.reply;
    const text = it.text.replace(/\s+$/, '');
    return /\?$/.test(text) ? F.question(text) : F.point(text.replace(/[.!]$/, ''));
  });
}

/**
 * The prepared answers of the cleanup hints (kind "cleanup", from ship_hygiene),
 * in card order: what the Aufräumen button puts into the composer. A finished
 * card stays finished — these are extras, never the user's turn (2026-11-17).
 */
function cleanupReplies(input, lang) {
  const F = OPEN_REPLY_FALLBACK[lang] || OPEN_REPLY_FALLBACK.de;
  return normalizeOpenItems(input.open).filter(it => it.cleanup).map(it => it.reply || F.point(it.text.replace(/\s+$/, '').replace(/[.!?]$/, '')));
}

/**
 * The test card's prepared answers (#784): its open points, then every
 * partial/unmet requirement that is still Claude's own (no `waitsOn`) — the
 * concrete points its Nachbessern button carries. A gap that waits on the
 * user, a deploy, a third party or running work is no rework: "bitte angehen"
 * on it asks for something Claude cannot do. Empty means nothing is open, and
 * the button is left out.
 */
function testReplies(input, lang) {
  const F = OPEN_REPLY_FALLBACK[lang] || OPEN_REPLY_FALLBACK.de;
  const replies = openReplies(input, lang);
  const validation = Array.isArray(input.validation) ? input.validation : [];
  const waiting = new Set(validation.filter(v => v && v.waitsOn).map(v => v.requirement + (v.evidence ? ' — ' + v.evidence : '')));
  for (const d of deviations(input, lang)) {
    if (waiting.has(d.text)) continue;
    const reply = F.point(d.text.replace(/\s+$/, '').replace(/[.!]$/, ''));
    if (!replies.includes(reply)) replies.push(reply);
  }
  return replies;
}

/** The decision-box point for a deliberate verification skip (#612), or null. */
function verificationSkipPoint(input, lang) {
  const reason = input.vv && input.vv.unverified && input.vv.skipReason;
  if (!reason) return null;
  return (lang === 'en' ? 'Verification skipped: ' : 'Verifikation übersprungen: ') + reason;
}

function pointsForKey(input, key, lang) {
  const points = basePointsForKey(input, key, lang);
  const skip = verificationSkipPoint(input, lang);
  return skip && key !== 'vv-running' ? [skip, ...points] : points;
}

// Every point line carries its kind as a leading icon, so a question or a
// manual step stands out in the box: ❓ a question to answer, 👉 a step the
// user does by hand, 🧪 a check to run. A line that already opens with one of
// them keeps it.
const POINT_ICONS = ['❓', '👉', '🧪'];
function pointIcon(icon, s) {
  return POINT_ICONS.some(i => s.startsWith(i + ' ')) ? s : icon + ' ' + s;
}
function openPointIcon(s) {
  return pointIcon(/\?\s*$/.test(s) ? '❓' : '👉', s);
}
/** Display only: icon the open points among the shown lines (heading and cap count stay plain). */
function iconizePoints(points, input) {
  const items = normalizeOpenItems(input.open);
  const open = new Set(items.filter(it => !it.cleanup && !it.ship).map(it => it.text));
  const cleanup = new Set(items.filter(it => it.cleanup).map(it => it.text));
  const ship = new Set(items.filter(it => it.ship).map(it => it.text));
  return points.map(p => (ship.has(p) ? pointIcon('🚀', p) : cleanup.has(p) ? pointIcon('🧹', p) : open.has(p) ? openPointIcon(p) : p));
}

/** Max characters of one card point's text (#3 d-limit): two lines at the band's width. */
const POINT_MAX = 120;

/**
 * The 120-char limit on every point the renderer builds. The text counts
 * without its leading status icon; a longer point is cut at a word boundary
 * with "…" (the clamp the second try gets after the refusal). `over` names
 * each point that was too long — { n: 1-based position, length, text }.
 * @returns {{ points: string[], over: Array<{ n: number, length: number, text: string }> }}
 */
function limitPoints(points) {
  const over = [];
  const out = (Array.isArray(points) ? points : []).map((p, i) => {
    const s = String(p);
    const icon = POINT_ICONS.concat(['🧹']).find(ic => s.startsWith(ic + ' ')) || '';
    const text = icon ? s.slice(icon.length + 1) : s;
    if (text.length <= POINT_MAX) return s;
    over.push({ n: i + 1, length: text.length, text });
    const cut = clampText(text, POINT_MAX - 1).value.replace(/[.\s]+$/, '');
    return (icon ? icon + ' ' : '') + cut + '…';
  });
  return { points: out, over };
}

/** Per-session flag: the card was refused once for over-long points (refuse-once, like the V&V gate). */
const POINTS_REFUSED_FLAG = 'dotclaude-devops-card-points-refused';
const POINTS_REFUSED_TTL_MS = 15 * 60 * 1000;

/**
 * Refuse-once for over-long points (#3 d-enforce): the first over-length card
 * of a turn returns the refusal text naming each point and its length; the
 * retry (flag set) renders, clamped. '' = render. No session id → never
 * refuses (the clamp still applies); DEVOPS_CARD_PREGATE=0 disables it.
 */
function pointsRefusal(params, over) {
  const sid = params && params.session_id;
  const file = join(tmpdir(), POINTS_REFUSED_FLAG + '-' + safeSessionId(sid));
  if (!over || over.length === 0) {
    try { unlinkSync(file); } catch { /* none */ }
    return '';
  }
  if (!sid || sid === 'unknown' || process.env.DEVOPS_CARD_PREGATE === '0') return '';
  try {
    if (Date.now() - statSync(file).mtimeMs < POINTS_REFUSED_TTL_MS) {
      unlinkSync(file);
      return '';
    }
  } catch { /* first time */ }
  try { writeFileSync(file, String(Date.now())); } catch { return ''; }
  const lines = over.map(o => `- point ${o.n}: ${o.length} characters (max ${POINT_MAX}): "${o.text.slice(0, 60)}…"`);
  return `[dotclaude] Card not rendered: ${over.length} point(s) over ${POINT_MAX} characters — a point is at most two lines in the band.\n` +
    lines.join('\n') + '\n' +
    `Shorten each to ≤ ${POINT_MAX} characters (the decision first, detail into \`answer\`) and call render_completion_card again with the same arguments. A second call renders anyway, clamped with "…".`;
}

/** "npm test: timed out after 600 s — kein Testergebnis …": the run that proves nothing, named. */
function unverifiedTestPoint(t, lang) {
  const what = clampEllipsis([t.method, t.result].filter(Boolean).join(': '), 60);
  return (what ? what + ' — ' : '') + (lang === 'en'
    ? 'no test result; run the tests or ship anyway.'
    : 'kein Testergebnis; Tests laufen lassen oder trotzdem shippen.');
}

function basePointsForKey(input, key, lang) {
  const open = normalizeOpenItems(input.open).map(it => it.text);
  const userTest = (Array.isArray(input.userTest) ? input.userTest : []).map(String).filter(Boolean);
  const finalTest = normalizeFinalTestItems(input.userFinalTest, lang);
  const deploy = normalizeDeployGateItems(input.deployGate);
  const mixed = open.length > 0 && (userTest.length > 0 || finalTest.length > 0);
  const testTag = (s) => (mixed ? '🧪 ' + s : s);

  switch (key) {
    case 'ready':
    case 'ready-files':
      return [...open, ...finalTest.map(testTag)];
    case 'ready-red':
      return [...(input.variant === 'test' ? userTest.map(testTag) : []), ...(open.length ? open : redFindings(input))];
    case 'ship-blocked':
      return [topGateFinding(input, lang)].filter(Boolean);
    // `open` after a merge: a promotion do-ship had to skip (Step 5d), a
    // remote branch it could not delete (Step 5c) — decisions, listed first.
    case 'ship-successful':
    case 'ship-successful-closeout':
      return [...open, ...finalTest.map(testTag)];
    case 'ship-successful-deploy':
      return deploy;
    // The released card carries the lagging-consumer note (promote mode) and,
    // after a ship in the same run, the ship's own manual checks and the
    // harden/polish findings — none of them may be dropped.
    case 'released-beta':
    case 'released-stable':
      return [...open, ...finalTest.map(testTag)];
    // Open points ride on the test card too — its conclude button answers
    // them. The steps to test come first and are never folded (#750).
    case 'test':
      return [...userTest.map(testTag), ...open];
    // An analysis card shows the open points the answer left (#759), with their
    // replies on the conclude button next to Umsetzen / Frage.
    case 'analysis':
      return [...open];
    // A delivered part names only what the main chat or the user must still settle.
    case 'delivered':
      return [...open, ...finalTest.map(testTag)];
    case 'vv-unverified':
      // A deliberate skip names itself (pointsForKey) — the generic line only
      // stands in when the card carries no reason.
      if (verificationSkipPoint(input, lang)) return open;
      if (!(input.vv && input.vv.unverified) && unverifiedTest(input)) return [unverifiedTestPoint(unverifiedTest(input), lang), ...open];
      return [lang === 'en'
        ? 'npm test did not run — run it first, or ship anyway.'
        : 'npm test lief nicht — Tests laufen lassen oder trotzdem shippen.'];
    case 'vv-running':
      return [lang === 'en'
        ? 'A test run is still going in the background — its result verifies once it ends.'
        : 'Ein Testlauf läuft noch im Hintergrund — sein Ergebnis verifiziert, sobald er endet.'];
    default:
      return [];
  }
}

/**
 * ≤3 shown, the rest folded into a "+N weitere" tail for the heading. The
 * first `keep` points are always shown and not counted against the limit —
 * the test card's steps to run (#750).
 */
function capPoints(points, lang, keep = 0) {
  const kept = points.slice(0, keep);
  const rest = points.slice(keep);
  if (rest.length <= POINTS_LIMIT) return { shown: points, tail: '' };
  const tail = (POINTS_TAIL[lang] || POINTS_TAIL.de)(rest.length - POINTS_LIMIT);
  return { shown: [...kept, ...rest.slice(0, POINTS_LIMIT)], tail };
}

/** How many leading points of a card are steps the user must test — never folded (#750). */
function keptTestPoints(input, key, lang) {
  if (key !== 'test' && !(key === 'ready-red' && input.variant === 'test')) return 0;
  const userTest = (Array.isArray(input.userTest) ? input.userTest : []).map(String).filter(Boolean);
  if (!userTest.length) return 0;
  return userTest.length + (verificationSkipPoint(input, lang) ? 1 : 0);
}

/** True when a requirement, or the test lane, is red or only partly met — routes `ready` to `ready-red`. */
function evidenceHasDeviation(input) {
  const validation = ownedValidation(input);
  if (validation.some(v => v.status === 'unmet' || v.status === 'partial')) return true;
  const lane = testLane(input);
  return !!lane && (lane.verdict === 'fail' || lane.verdict === 'partial');
}

/** The test entry that carries no result (never ran, timed out, unreadable), or null. */
function unverifiedTest(input) {
  const lane = testLane(input);
  return lane && (lane.verdict === 'not-run' || lane.verdict === 'unknown') ? lane.top.t : null;
}

/** The follow-up a kept ship names (`nextStep`), trimmed; '' when none. */
function keptNextStep(input) {
  return String((input && input.nextStep) || '').trim();
}

/** A ship that is one item of an orchestrated queue: do-ship's `(Queue n/N)` summary suffix. */
function isQueuedShip(input) {
  return typeof input.summary === 'string' && /\(Queue \d+\s*\/\s*\d+\)/i.test(input.summary);
}

/** The § 3 table row this card renders, before the pending/concept/batch overrides. */
function resolveCardKey(input) {
  const variant = input.variant;
  const state = input.state || {};
  const delivery = input.delivery || {};

  if (variant === 'ready' || variant === 'ready-files') {
    if (input.vv && input.vv.unverified) return input.vv.running ? 'vv-running' : 'vv-unverified';
    if (evidenceHasDeviation(input)) return 'ready-red';
    // Without a repo the work is done on disk — nothing to ship (ready-files).
    if (variant === 'ready-files' || state.mode === 'file-only') return 'ready-files';
    // A named test run without a result is no green one: "Ungeprüft shippen?".
    return unverifiedTest(input) ? 'vv-unverified' : 'ready';
  }
  if (variant === 'ship-blocked') return 'ship-blocked';
  if (variant === 'ship-successful') {
    if (state.deployPending) return 'ship-successful-deploy';
    // #693: an open concept whose page only waits for the close-out (final
    // report appended) is the one step left — never "weiter in <branch>",
    // even when the worktree was kept for exactly that close-out.
    if (!hasConcept(input.concept) && conceptCloseoutOnly(input.cwd)) return 'ship-successful-closeout';
    // A queued ship (`--queued=n/N`: /do-run backlog, an auto-cleanup queue)
    // keeps its worktree for the orchestrator, not for the user: "weiter in
    // <branch>?" + a Continue button made the user type "weiter" for a run
    // that goes on by itself. It gets the plain merge heading.
    // "weiter in <branch>?" also needs the follow-up itself (`nextStep`): a
    // kept worktree with nothing named left a finished user with a question
    // and a Continue button whose prompt only asked "what's next?". Without
    // it the card reads like any finished ship (promote, or the plain merge).
    if (state.kept && keptNextStep(input) && !isQueuedShip(input)) return 'ship-successful-kept';
    return 'ship-successful';
  }
  if (variant === 'released') {
    return promoteTarget(input, delivery) === 'stable' ? 'released-stable' : 'released-beta';
  }
  // Red tests come before the user's own: Fix first, "Trotzdem shippen"
  // second, the steps to test stay. Without a repo there is no Ship to replace.
  if (variant === 'test') {
    const lane = testLane(input);
    return lane && lane.verdict === 'fail' && state.mode !== 'file-only' ? 'ready-red' : 'test';
  }
  if (variant === 'test-minimal') return 'test-minimal';
  if (variant === 'analysis') return 'analysis';
  if (variant === 'aborted') return 'aborted';
  if (variant === 'paused') return 'paused';
  if (variant === 'delivered') return 'delivered';
  return 'fallback';
}

/**
 * What still blocks the ship (#714, #1117): the first `open` question (ends in
 * `?`) and every `unmet` requirement with `waitsOn: "user"` — or null when nothing does.
 * Ship is offered only when this is null.
 */
function openQuestionOf(input) {
  const open = normalizeOpenItems(input.open);
  const validation = Array.isArray(input.validation) ? input.validation : [];
  // #1117: only a real question (ends in `?`) or an unmet own requirement blocks
  // the ship; statements and `partial` rows are follow-up points.
  const waits = validation.filter(v => v && typeof v === 'object' && v.waitsOn === 'user' && v.status === 'unmet');
  const question = open.filter(o => !o.ship).find(o => /[?？]["')\]*_`]*\s*$/.test(String(o.text || '').trim()));
  if (!question && !waits.length) return null;
  return { first: question ? question.text : '', waits };
}

/** Ship-offering keys a pending question replaces (#714). */
const QUESTION_KEYS = new Set(['ready', 'test']);

/**
 * The `question` heading's text: the top open point verbatim, phrased as a
 * question when it is a statement ("Doku fehlt" → "Doku fehlt — angehen?").
 */
function questionText(text, lang) {
  const t = String(text || '').trim();
  if (!t || /\?$/.test(t)) return t;
  return t.replace(/[.!:]\s*$/, '') + (lang === 'en' ? ' — tackle it?' : ' — angehen?');
}

/**
 * The channel a promotion landed on: the delivery ladder's `current`, else the
 * promotion facts' `to`, else the CTA's — a promote-only payload often carries
 * only one of them (#700).
 */
function promoteTarget(input, delivery) {
  return (delivery.promote && delivery.promote.current)
    || (input.promotion && input.promotion.to)
    || (input.cta && input.cta.to) || '';
}

const semverParts = (v) => String(v).replace(/^v/, '').split(/[.-]/).slice(0, 3).map(n => parseInt(n, 10) || 0);

/**
 * The version a promote card names when neither the ship nor the CTA carries
 * one (#700): the target channel's version, else the highest version on the
 * ladder (a promotion re-tags the newest build). '' when the ladder is empty —
 * the heading then drops the token instead of printing "Promoted  BETA".
 */
function promotedVersion(input, delivery, key) {
  const channels = (delivery.promote && delivery.promote.channels) || {};
  const target = promoteTarget(input, delivery)
    || (key === 'released-stable' ? 'stable' : key === 'released-beta' ? 'beta' : '');
  if (target && channels[target]) return channels[target];
  const all = Object.values(channels).filter(Boolean);
  if (!all.length) return '';
  return all.reduce((best, v) => {
    const a = semverParts(v), b = semverParts(best);
    for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? v : best;
    return best;
  });
}

function decisionContext(input, key, delivery, state, lang) {
  const version = (delivery.ship && delivery.ship.version) || (input.cta && input.cta.version)
    || promotedVersion(input, delivery, key);
  // "N roten Tests" adds up the red tests the results NAME ("3462 grün · 2 rot"
  // → 2); a red result without a number ("exit code 1") counts as red, unnumbered.
  const lane = testLane(input);
  const redEntries = lane ? lane.entries.filter(e => e.verdict === 'fail') : [];
  const redCount = redEntries.reduce((sum, e) => sum + (e.failed || 0), 0);
  const validation = ownedValidation(input);
  const unmetCount = validation.filter(v => v.status && v.status !== 'met').length;
  const strictlyUnmet = validation.filter(v => v.status === 'unmet').length;
  // #695: one named component replaces the version in the heading and adds
  // its tag and channel after the base; several are counted here and listed
  // one per line on the pipeline line.
  const components = shipComponents(delivery);
  const one = components.length === 1 ? components[0] : null;
  const ver = one ? componentHead(one)
    : components.length > 1 ? components.length + (lang === 'en' ? ' components' : ' Komponenten')
      : displayVersion(version);
  return {
    version: String(version || '').replace(/^v/, ''),
    ver,
    shipTail: one ? [one.tag, one.channel].filter(Boolean).map(s => ' · ' + s).join('') : '',
    // AUD-C015: a ship without a remote has no channel tags to move —
    // promote.js needs origin — so no ring heading and no Promote buttons.
    ring: shipOnRing(delivery, state),
    // #1356: merged without a ring tag — the heading says so instead of "Released Alpha".
    untagged: shipUntagged(delivery),
    base: (delivery.ship && delivery.ship.base) || state.merged || 'main',
    n: unmetCount || 1,
    red: redEntries.length > 0,
    // Only the test lane is short of green: partly run, or with warnings.
    testsShort: !!lane && !unmetCount && lane.verdict === 'partial',
    // What the ready-red heading names: red tests first, else unmet
    // requirements, else (n) partially met ones.
    redTests: redCount,
    unmet: strictlyUnmet,
    reason: (input.cta && input.cta.reason) || topGateFinding(input, lang),
    branch: state.branch || '',
    // The channel a ship landed on (ship + promote in one run).
    landed: (delivery.promote && delivery.promote.current) || '',
    // #583: why a paused card stops — heading and context line name it.
    pauseReason: (input.pause && input.pause.reason) || '',
    resetAt: (input.pause && input.pause.resetAt) || '',
    // #1134: a read-only card with no next step and no open point waits on
    // nothing — its heading states the outcome instead of asking.
    idle: input.readOnly === true && !String(input.nextStep || '').trim()
      && normalizeOpenItems(input.open).length === 0,
  };
}

/** The one action that resumes a paused card (#548, reasons #583). */
function pausedResumeLine(pause, lang) {
  const reason = pause && pause.reason;
  const at = pause && pause.resetAt;
  if (lang === 'en') {
    if (reason === 'restart') return 'Restart Claude Code, then write here to continue.';
    if (reason === 'thread') return 'Nothing for you to do here: this thread waits for the other one.';
    if (reason === 'reboot') return 'Restart the PC, then open this session and write here to continue.';
    if (reason === 'usage-reset') return (at ? `After the limit resets at ${at}` : 'After the limit resets') + ', write here to continue.';
    return 'Write here to continue.';
  }
  if (reason === 'restart') return 'Claude Code neu starten, dann hier schreiben, um weiterzumachen.';
  if (reason === 'thread') return 'Für dich ist hier nichts zu tun: dieser Thread wartet auf den anderen.';
  if (reason === 'reboot') return 'PC neu starten, dann diese Session öffnen und hier schreiben, um weiterzumachen.';
  if (reason === 'usage-reset') return (at ? `Nach dem Limit-Reset um ${at}` : 'Nach dem Limit-Reset') + ' hier schreiben, um weiterzumachen.';
  return 'Schreib hier, um weiterzumachen.';
}

/** The optional `›` context line under the heading (§ 2.6). */
function isPreviewUrl(v) {
  return typeof v === 'string' && /^https?:\/\/\S+$/.test(v.trim());
}

function buildContextLine(input, key, delivery, lang) {
  if (input._downgraded) return '› ' + renderDowngradeNote(lang, input._downgradeReason);
  if (key === 'aborted' && input.cta && input.cta.info) return '› ' + input.cta.info;
  // Paused (#548): the one thing left to say is how to pick it up again.
  if (key === 'paused') return '› ' + pausedResumeLine(input.pause, lang);
  // #1356: why Promote is missing on a merged ship without a ring tag.
  if ((key === 'ship-successful' || key === 'ship-successful-kept') && shipUntagged(delivery)) return '› ' + untaggedNote(delivery, lang);
  // A page built for the user to try is the one place to go — linked like the concept page.
  if (isPreviewUrl(input.preview)) return '› ' + input.preview.trim();
  // #693: the close-out happens on the page — its URL is the one place to go.
  if (key === 'ship-successful-closeout') {
    const url = conceptUrl(input.cwd, undefined);
    return url ? '› ' + url : '';
  }
  return '';
}

/** The context line of a merged ship without a ring tag (#1356): the reason and the one fix. */
function untaggedNote(delivery, lang) {
  const raw = String((delivery.ship && delivery.ship.tagSkipReason) || '').trim();
  const bumpNone = !raw || /bump:?\s*none/i.test(raw);
  if (lang === 'en') {
    const why = bumpNone ? 'bump none left the version unchanged, so no ring tag was created' : raw.replace(/[.\s]+$/, '');
    return `No Promote: ${why}. To release, bump the version (or tag the component) and ship again.`;
  }
  const why = bumpNone ? 'bump none ließ die Version unverändert, daher kein Ring-Tag' : raw.replace(/[.\s]+$/, '');
  return `Kein Promote: ${why}. Für ein Release die Version bumpen (oder die Komponente taggen) und erneut shippen.`;
}

/** Decision keys with nothing to decide — no buttons even when otherwise clickable. */
const NO_BUTTON_KEYS = new Set(['ready-files', 'test-minimal', 'released-stable', 'fallback', 'paused']);
// Decision keys whose card offers "App starten" when a launch path exists (#680).
const APP_START_KEYS = new Set(['test', 'ship-successful', 'ship-successful-kept', 'ship-successful-closeout', 'ship-successful-deploy']);

/** Decision keys whose widget offers "Nachbessern" with the prepared answer to the card's open points. */
const CONCLUDE_KEYS = new Set(['ready', 'test', 'ship-successful', 'ship-successful-closeout', 'analysis', 'delivered']);

/**
 * The whole decision block: heading (already carrying any "+N weitere" tail),
 * optional context line, ≤3 points, and the button-table key for the widget.
 * Handles the concept / batch / pending overrides, which replace the block
 * of every OTHER variant (§ 2.6, § 3).
 */
/**
 * A manual web hand-off hiding in the card's OWN `userFinalTest`/`open`/
 * `userTest`/user-waiting `validation` payload (#506, #617) — the completion-card region is out of scope for
 * stop.guide.handoff (hooks/lib/guide-handoff.js), so a hand-off that lives
 * only here would otherwise never be seen. Never fatal: a missing/dangling
 * lib just means no guide button, not a broken card.
 */
function detectGuideHandoff(input) {
  try {
    const { detectCardHandoff } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'guide-handoff.js'));
    return detectCardHandoff({
      userFinalTest: input.userFinalTest, open: input.open,
      userTest: input.userTest, validation: input.validation,
    });
  } catch {
    return null;
  }
}

/** Open points without the ones the card's guide button already answers. */
function withoutGuideItems(input) {
  const handoff = Array.isArray(input.open) && detectGuideHandoff(input);
  if (!handoff) return input.open;
  try {
    const { openItemGuideService } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'guide-handoff.js'));
    return input.open.filter(it => openItemGuideService(it) !== handoff.service);
  } catch {
    return input.open;
  }
}

/**
 * Open points without the ones a task chip of this session already offers
 * (hooks/lib/task-chips.js). Never fatal: a missing lib drops nothing.
 */
function dropChipOpenItems(open, sessionId, cwd) {
  try {
    const lib = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'task-chips.js'));
    return lib.dropChipOpenItems(open, lib.readChips(sessionId, cwd));
  } catch {
    return { open, dropped: 0 };
  }
}

/**
 * One point per running item, capped at POINTS_LIMIT; the rest folds into a
 * "+N" line, so a heading that counts four agents never lists only three.
 */
function pendingPoints(pending) {
  const items = normalizePending(pending)
    .map(it => (it.name ? '`' + it.name + '`' : '') + (it.doing ? ' — ' + it.doing : ''))
    .filter(Boolean);
  if (items.length <= POINTS_LIMIT) return items;
  return [...items.slice(0, POINTS_LIMIT - 1), '+' + (items.length - POINTS_LIMIT + 1)];
}

function buildDecisionBlock(input, lang, key, delivery, state) {
  const plan = linkedPlanFor(input, key, lang);
  const withLines = (b) => (plan && plan.lines.length ? { ...b, sessionLinks: plan.links || null, context: [b.context, ...plan.lines.map(l => '› ' + l)].filter(Boolean).join('\n') } : b);
  if (plan && plan.head && !hasConcept(input.concept)) {
    const ctx = decisionContext(input, key, delivery, state, lang);
    const base = {
      heading: TITLE_SCHEME.headingOf(plan.head.id, plan.sentence, { mandatory: plan.head.mandatory }),
      context: plan.lines.map(l => '› ' + l).join('\n'), points: [],
      buttonsKey: plan.buttonsKey === undefined ? key : plan.buttonsKey,
      version: ctx.version || null, replies: plan.replies || [], noShip: false, guideHandoff: detectGuideHandoff(input), appStart: false, nextStep: '',
      customButtons: plan.custom || null, extraButtons: plan.secondary || null,
      sessionLinks: plan.links || null,
    };
    // All parts delivered: the normal ready card, Ship included, with the integrate sentence.
    if (plan.head.id === 'ready') {
      const capped = capPoints(pointsForKey(input, key, lang), lang);
      base.points = iconizePoints(capped.shown, input);
      base.replies = openReplies(input, lang);
    }
    return base;
  }
  const block = baseDecisionBlock(input, lang, key, delivery, state);
  return withContinueLocal(input, lang, withHandoff(input, lang, key, delivery, state, withLines(plan && plan.secondary ? { ...block, extraButtons: plan.secondary } : block)));
}

/**
 * `continueLocal`: a cloud thread whose rest only works on the person's computer. The card names the reason and
 * offers the hand-over beside its own actions. Ignored outside a cloud container: a local session is already there.
 */
function withContinueLocal(input, lang, block) {
  const reason = input.continueLocal && typeof input.continueLocal.reason === 'string' ? input.continueLocal.reason.trim() : '';
  if (!reason || process.env.CLAUDE_CODE_REMOTE !== 'true' || hasConcept(input.concept)) return block;
  const line = (lang === 'en' ? '› Then on your computer: ' : '› Danach an deinem Computer: ') + reason
    // Where the card arrives as plain text its button does not: the words do the same.
    + (lang === 'en' ? ' (reply "continue locally" to hand it over)' : ' (Antwort „lokal weitermachen“ übergibt es)');
  const context = [block.context, line].filter(Boolean).join('\n');
  if (block.customButtons) return { ...block, context, customButtons: [...block.customButtons, continueLocalButton(reason, lang)] };
  return { ...block, context, extraButtons: [...(block.extraButtons || []), continueLocalButton(reason, lang, !block.buttonsKey)] };
}

/**
 * #1085: the card's own `handoff` — the turn handed its result to another,
 * existing session (send_message). A ready card then names the hand-off and
 * offers "Session öffnen"; Ship stays only when the caller declares own
 * shippable work (`handoff.ship`).
 */
function handoffOf(input) {
  const h = input && input.handoff;
  if (!h || typeof h !== 'object' || Array.isArray(h)) return null;
  const session = typeof h.session === 'string' ? h.session.trim() : '';
  const title = typeof h.title === 'string' ? h.title.trim() : '';
  if (!/^local_[\w-]+$/.test(session) || !title) return null;
  return { session, title, ship: h.ship === true };
}

function withHandoff(input, lang, key, delivery, state, block) {
  const h = handoffOf(input);
  if (!h || key !== 'ready' || hasConcept(input.concept) || block.customButtons) return block;
  const head = cardHead(input, key, delivery, state);
  if (head.hkey !== 'ready') return block;
  const T = HEADINGS[lang] || HEADINGS.de;
  const heading = TITLE_SCHEME.headingOf(head.id, T.handoff({ title: h.title, ship: h.ship }), { mandatory: head.mandatory });
  const links = [...(block.sessionLinks || []), { id: h.session, title: h.title, text: h.title }];
  if (h.ship) {
    return { ...block, heading, sessionLinks: links, extraButtons: [...(block.extraButtons || []), sessionOpenButton(h.title, h.session, lang)] };
  }
  return { ...block, heading, sessionLinks: links, noShip: true, customButtons: [sessionOpenButton(h.title, h.session, lang, true)] };
}

function baseDecisionBlock(input, lang, key, delivery, state) {
  const T = HEADINGS[lang] || HEADINGS.de;
  const batch = hasConcept(input.concept) ? null : readBatch(input.cwd);
  // A manual web step in the card payload keeps its guide button on the
  // concept, batch and pending cards too (AUD-C042).
  const guideHandoff = detectGuideHandoff(input);

  if (hasConcept(input.concept)) {
    // The page link is a call to act on the page — only while it waits for
    // the user. Iterating / implementing means Claude works and the page has
    // no round to answer yet; earlier cards keep the link (#637).
    const { phase } = normalizeConcept(input.concept) || { phase: 'waiting' };
    const url = phase === 'waiting' ? conceptUrl(input.cwd, input.concept) : '';
    const what = conceptHeadingWhat(input.concept, input.pending, lang);
    // Background work of an iterating/implementing concept is listed like the
    // pending block's items — the user sees WHO is working, not only that.
    const pts = pendingPoints(input.pending);
    // #1186: while the page is open (waiting or iterating) the band gets a real
    // "Concept öffnen" button; it opens the page token-free like the link.
    const openUrl = phase === 'waiting' || phase === 'iterating' ? (url || conceptUrl(input.cwd, input.concept)) : '';
    const open = openUrl ? conceptOpenButton(openUrl, lang) : null;
    return { heading: TITLE_SCHEME.headingOf(conceptHeadState(input.concept), T.concept({ what })), context: url ? '› ' + url : '', points: pts, buttonsKey: null, guideHandoff, ...(open ? { extraButtons: [open] } : {}) };
  }
  if (batch) {
    const guide = batchGuide(batch, lang);
    return { heading: TITLE_SCHEME.headingOf('batch', T.batch({ n: batch.notes || 0 })), context: guide.context, points: guide.points, buttonsKey: null, guideHandoff };
  }
  if (hasPending(input.pending)) {
    const what = pendingWhat(input.pending, lang);
    const names = renderPendingLine(input.pending, lang);
    const pts = pendingPoints(input.pending);
    return { heading: onlyTasksPending(input.pending) ? `${TITLE_SCHEME.BARE_WORK.trim()} ${T.pending({ what })}` : TITLE_SCHEME.headingOf('agents', T.pending({ what })), context: names ? '› ' + names : '', points: pts, buttonsKey: null, guideHandoff };
  }

  const ctx = decisionContext(input, key, delivery, state, lang);
  // Without a remote there is nothing to push, PR or merge, so the ready and
  // test cards stop asking "ship?" and the widget drops their Ship button
  // (#500). The keys that follow a ship attempt (ready-red, ship-blocked,
  // vv-unverified) keep theirs: a local ship still commits.
  // Without any repo (file-only) there is nothing to ship either: the test
  // card asks only to test.
  const noShip = (state.mode === 'git-no-remote' || state.mode === 'file-only') && (key === 'ready' || key === 'test');

  // #714: an open point or a requirement waiting on the user is the next
  // step — the heading asks it and the Ship button goes; the conclude button
  // (Ändern / Nachbessern) carries the prepared answer.
  // A test card with steps to test keeps its Test heading: the open points
  // follow the steps instead of taking over (#750).
  const keepTests = keptTestPoints(input, key, lang);
  const question = QUESTION_KEYS.has(key) && !keepTests ? openQuestionOf(input) : null;
  if (question) {
    const waitsFor = question.waits.length ? String(question.waits[0].requirement || question.waits[0].evidence || '').trim() : '';
    let qHeading = TITLE_SCHEME.headingOf('question', T.question({ question: questionText(question.first, lang), waitsFor }));
    const all = pointsForKey(input, key, lang);
    const at = question.first ? all.indexOf(question.first) : -1;
    const rest = at >= 0 ? [...all.slice(0, at), ...all.slice(at + 1)] : all;
    const capped = capPoints(rest, lang);
    if (capped.tail) qHeading = qHeading.replace(/([?.])$/, capped.tail + '$1');
    return {
      heading: qHeading, context: buildContextLine(input, key, delivery, lang), points: iconizePoints(capped.shown, input),
      buttonsKey: key, version: ctx.version || null, replies: openReplies(input, lang), noShip: true, guideHandoff,
      appStart: APP_START_KEYS.has(key) && !!detectLaunchPath(input.cwd), nextStep: '',
    };
  }

  const head = cardHead(input, key, delivery, state);
  const fn = T[head.hkey] || T.fallback;
  let heading = TITLE_SCHEME.headingOf(head.id, fn(ctx), { mandatory: head.mandatory });

  const points = pointsForKey(input, key, lang);
  const { shown, tail } = capPoints(points, lang, keepTests);
  if (tail) heading = heading.replace(/([?.])$/, tail + '$1');

  const context = buildContextLine(input, key, delivery, lang);

  // The replies ride on the conclude button of the ready, test and
  // ship-successful cards — all open points, also those folded into
  // "+N weitere"; the (final) tests are the user's own to run.
  const replies = CONCLUDE_KEYS.has(key)
    ? (key === 'test' ? testReplies(input, lang) : openReplies(input, lang))
    : [];

  // #693: the close-out card promotes like a plain ship-successful card —
  // the page, not a button, is where the close-out runs.
  const promoteKey = key === 'ship-successful-closeout' ? 'ship-successful' : key;
  let buttonsKey = promoteKey;
  if (promoteKey === 'ship-successful' && !ctx.ring) buttonsKey = null; // plain merge — nothing to promote
  // The ladder already sits above alpha: beta offers only stable, stable nothing.
  const landed = delivery.promote && delivery.promote.current;
  if (promoteKey === 'ship-successful' && ctx.ring && landed === 'beta') buttonsKey = 'released-beta';
  if (promoteKey === 'ship-successful' && landed === 'stable') buttonsKey = null;
  // AUD-C015: without a remote nothing can be promoted — the plain set.
  if (promoteKey === 'ship-successful' && state.mode === 'git-no-remote') buttonsKey = 'ship-successful-plain';
  // Nothing to promote, but open points: Nachbessern alone.
  if (promoteKey === 'ship-successful' && !buttonsKey && replies.length) buttonsKey = 'ship-successful-plain';
  if (NO_BUTTON_KEYS.has(key)) buttonsKey = null;
  // A delivered part never ships; only its open points keep Nachbessern.
  if (key === 'delivered') buttonsKey = replies.length ? 'ship-successful-plain' : null;

  // "App starten" (#680): test and ship-successful (plain, kept, deploy — also when
  // nothing is promotable and buttonsKey is null) offer to start the app when
  // the project has a launch path. Keyed on the decision key, not buttonsKey;
  // the overrides above returned already, test-minimal is no key here.
  const appStart = (APP_START_KEYS.has(key) || (key === 'ready-red' && input.variant === 'test')) && !!detectLaunchPath(input.cwd);

  // The version rides on the promote buttons (card-widget.js#buttonsFor): a
  // stale click on an old card promotes THAT version and never ships edits
  // made after it (prompt.ship.detect: a named version is promotion-only).
  // The backlog hint (cleanup's sibling): where the card offers Aufräumen, a backlog piled up against its
  // 30-day mean (backlog-report.json, scripts/backlog-scan.js) adds a 📋 point and the "Backlog abarbeiten" button.
  const backlog = CONCLUDE_KEYS.has(key) || key === 'released' ? backlogHint(input.cwd, lang) : null;
  const cloudGap = (CONCLUDE_KEYS.has(key) || key === 'released') && input._cloudGap ? input._cloudGap : null;
  const cloudPoint = cloudGap ? (lang === 'en'
    ? `Cloud copy ${cloudGap.cloud} is ${cloudGap.gap >= 1000 ? 'far' : cloudGap.gap + ' versions'} behind — update cloud`
    : `Cloud-Kopie ${cloudGap.cloud} liegt ${cloudGap.gap >= 1000 ? 'weit' : cloudGap.gap + ' Versionen'} zurück — Cloud updaten`) : '';
  return {
    heading, context, points: [...iconizePoints(shown, input), ...(backlog ? [pointIcon('📋', backlog.point)] : []), ...(cloudPoint ? [pointIcon('⬆️', cloudPoint)] : [])], buttonsKey, cloudUpdate: !!cloudGap, version: ctx.version || null, replies, noShip, guideHandoff, appStart,
    cleanup: CONCLUDE_KEYS.has(key) || key === 'released' ? cleanupReplies(input, lang) : [],
    shipForeign: CONCLUDE_KEYS.has(key) || key === 'released' ? shipForeignItems(input) : [],
    backlog: backlog ? backlog.prompt : '',
    nextStep: key === 'analysis' || key === 'ship-successful-kept' ? keptNextStep(input) : '',
  };
}

/**
 * Glob-fallback candidates `<tmp>/<prefix>*`, newest first. AUD-066: skips
 * the `<file>.<pid>.<rand>.tmp` files writeSessionFile renames into place (an
 * in-flight or orphaned write is no session value) and stats each entry in
 * its own try — one file vanishing between readdir and stat used to throw
 * the whole fallback away.
 */
function sessionFileCandidates(tmp, prefix) {
  const out = [];
  for (const f of readdirSync(tmp)) {
    if (!f.startsWith(prefix) || f.endsWith('.tmp')) continue;
    const full = join(tmp, f);
    try { out.push({ full, mtime: statSync(full).mtimeMs }); } catch { /* vanished */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// ---------------------------------------------------------------------------
// V&V gate — read the Light-verification flags written by post.flow.completion
// so the card can stamp the ⚠ ungeprüft evidence post / heading when the turn
// is finishing without a passing check. Same tmp-file convention as the hooks
// (session-id.js); exact match first, then a newest-wins glob fallback for the
// session_id-mismatch bug.
// ---------------------------------------------------------------------------

const FLAG_MAX_AGE_MS = 2 * 60 * 60 * 1000; // 2h — matches session-id.js

function readSessionFlagRaw(prefix, sessionId, opts) {
  const key = sessionId || 'unknown';
  try { return readFileSync(join(tmpdir(), `${prefix}-${key}`), 'utf8'); } catch { /* fall through */ }
  if (opts && opts.exact === true) return null;
  try {
    const p = `${prefix}-`;
    const tmp = tmpdir();
    const now = Date.now();
    const files = sessionFileCandidates(tmp, p)
      .filter(f => (now - f.mtime) < FLAG_MAX_AGE_MS);
    if (files.length > 0) return readFileSync(files[0].full, 'utf8');
  } catch { /* ignore */ }
  return null;
}

function sessionFlagExists(prefix, sessionId, opts) {
  return readSessionFlagRaw(prefix, sessionId, opts) !== null;
}

/**
 * Derive the verification state at card-render time. `unverified` is true when a
 * code change still owes a passing Light check (pending && !verified) — i.e. the
 * turn is finishing without verification (a silent skip, an order violation, or
 * a red run). `red` distinguishes "a test ran but failed" for the evidence post.
 *
 * Read EXACT (issue #290): the glob fallback would let a concurrent session's
 * pending flag stamp this card — the observed symptom was a turn whose tests all
 * passed rendering as unverified because a neighbouring session still owed one.
 */
function readVVState(sessionId) {
  const EXACT = { exact: true };
  const pending = sessionFlagExists('dotclaude-devops-light-pending', sessionId, EXACT);
  const verified = sessionFlagExists('dotclaude-devops-light-verified', sessionId, EXACT);
  const red = sessionFlagExists('dotclaude-devops-light-red', sessionId, EXACT);
  const unverified = pending && !verified;
  return { unverified, red, running: unverified && backgroundRunInFlight(sessionId) };
}

/**
 * A test run the harness put in the background whose result is still out —
 * recorded in light-bgrun by post.flow.completion (hooks/lib/light-bgrun.js).
 * The work is not unverified-because-skipped then: its check is running. Only
 * a record inside BG_RUN_MAX_MS counts — past it the Stop gate stops waiting too.
 */
function backgroundRunInFlight(sessionId) {
  const raw = readSessionFlagRaw('dotclaude-devops-light-bgrun', sessionId, { exact: true });
  if (raw === null) return false;
  try {
    const { parseBackgroundRuns, BG_RUN_MAX_MS } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'browsertest-guard.js'));
    const now = Date.now();
    return parseBackgroundRuns(raw).some(r => now - r.at < BG_RUN_MAX_MS);
  } catch {
    return false;
  }
}

/**
 * The structured model shared by the markdown renderer and the Desktop
 * widget (`lib/card-widget.js`) — one source of truth for both surfaces.
 */
function buildCardModel(input, lang, key, buildId, usageData, delta5h, deltaWk, healthLine, delivery, state) {
  const decision = buildDecisionBlock(input, lang, key, delivery, state);
  return {
    variant: input.variant,
    lang,
    key,
    // The widget carries the title itself: on Desktop the markdown under it is
    // the ✨ marker only, as a markdown comment (§ 4), so the card is drawn exactly once.
    title: clampText(String(input.summary || (lang === 'en' ? 'Task completed' : 'Aufgabe erledigt')), SUMMARY_MAX).value,
    // Unclamped — the widget wraps; the 120-char ellipsis is a terminal budget.
    resultLines: buildResultLines(input, lang, { clamp: false }),
    evidence: buildEvidencePosts(input, lang, key),
    budget: buildBudgetModel(usageData, delta5h, deltaWk, healthLine, lang),
    pipeline: renderPipelineLine(input, lang, buildId),
    pipelinePr: state.pr || null,
    runContract: renderRunContractLine(input, lang),
    // The stale-server notice shares the widget's one info slot (`ov`).
    overrides: [input._overridesLine, input._staleServerLine].filter(Boolean).join(' · ') || null,
    ladder: buildChannelLadder(input),
    heading: decision.heading,
    context: decision.context,
    points: limitPoints(decision.points).points,
    pointsOver: limitPoints(decision.points).over,
    buttonsKey: decision.buttonsKey,
    promoteVersion: decision.version || null,
    replies: decision.replies || [],
    cleanup: decision.cleanup || [],
    shipForeign: decision.shipForeign || [],
    cloudUpdate: !!decision.cloudUpdate,
    backlog: decision.backlog || '',
    noShip: !!decision.noShip,
    guideHandoff: decision.guideHandoff || null,
    appStart: !!decision.appStart,
    nextStep: decision.nextStep || '',
    customButtons: decision.customButtons || null,
    sessionLinks: decision.sessionLinks || null,
    extraButtons: decision.extraButtons || null,
    // Beside every promote offer: archive the session, or resolve it in a Claude Projects thread (card-widget.js closeButton).
    close: input._threadCard ? 'resolve' : 'archive',
    // #1253: a thread card never offers archiving — it says what happens to the thread instead.
    threadStatus: input._threadCard ? threadStatus(resolveDecision(input, archiveDeps(input)), lang) : '',
    readOnly: input.readOnly === true,
    // #757: the answer to the user's question, drawn above the card body.
    answerHtml: answerHtml(input.answer),
  };
}

/**
 * Render the completion card markdown — "one page, three lines, one
 * decision" (§ 2 of the design doc). Two blocks: block 1 (title, result
 * lines, evidence row, pipeline line, run-contract line, channel ladder,
 * budget line) and block 2 (decision heading, optional context line, points,
 * no buttons — the terminal never renders buttons; the Desktop widget draws
 * them separately, see `lib/card-widget.js`).
 */
function renderCard(input, usageData, delta5h, deltaWk, healthLine, buildId, { titleOnly = false } = {}) {
  const variant = input.variant || 'fallback';
  const lang = input.lang || 'de';
  const state = input.state || {};
  const delivery = input.delivery || {};
  const key = resolveCardKey(input);
  const body = hasBody(variant);

  const title = input.summary || (lang === 'en' ? 'Task completed' : 'Aufgabe erledigt');

  // Desktop (§ 4): the body widget draws the whole card, and nothing is
  // relayed after it — card-guard reads the widget call itself. What is left
  // here is the visible title line, output ONLY when that call fails. Every
  // hidden-markdown marker showed as literal text in the Desktop chat (an
  // HTML comment, #443; a `[//]: #` definition, #470), and the visible line
  // under a working widget read as a second, empty card header (2026-09-21).
  if (titleOnly) return renderTitle(title);

  const parts = ['&nbsp;', '', '---', '', renderTitle(title)];

  const resultLines = buildResultLines(input, lang);
  if (body && input._small) {
    parts.push('› ' + cardSizeLib.POINTER[lang === 'en' ? 'en' : 'de']);
  } else if (body) {
    for (const l of resultLines) parts.push('› ' + mdText(l));
    const evidenceLine = renderEvidenceRowMd(buildEvidencePosts(input, lang, key));
    if (evidenceLine) parts.push(mdText(evidenceLine));
    // Pipeline first, budget last (§ 2.5 / § 2.4): the "where it lies" line
    // belongs to the evidence; the budget is the card's footer.
    const pipelineLine = renderPipelineLine(input, lang, buildId);
    if (pipelineLine) parts.push(pipelineLine);
    const runContractLine = renderRunContractLine(input, lang);
    if (runContractLine) parts.push(runContractLine);
    if (input._overridesLine) parts.push(input._overridesLine);
    const ladderLine = renderChannelLadderMd(buildChannelLadder(input), lang);
    if (ladderLine) parts.push(ladderLine);
    const budgetLine = renderBudgetLineMd(buildBudgetModel(usageData, delta5h, deltaWk, healthLine, lang), lang);
    if (budgetLine) parts.push(budgetLine);
    if (input._staleServerLine) parts.push(input._staleServerLine);
  } else if (resultLines[0]) {
    parts.push('› ' + mdText(resultLines[0]));
  }
  // Whose card this is, at the end of the block's last line: no line of its own.
  if (parts.length > 5) parts[parts.length - 1] += ' · devops';
  parts.push('');

  const decision = buildDecisionBlock(input, lang, key, delivery, state);
  parts.push('## ' + mdText(decision.heading));
  if (body && decision.context) parts.push(decision.context.split('\n').map(mdText).join('\n'));
  if (body) limitPoints(decision.points).points.forEach((p, i) => parts.push((i + 1) + '. ' + mdText(p)));

  parts.push('');
  parts.push('---');

  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// CDP scrape orchestration (calls existing refresh-usage-headless.js)
// ---------------------------------------------------------------------------

// The scraper runs a DEDICATED, isolated Edge instance (own user-data-dir
// under ~/.claude/edge-usage-profile, own CDP port). The user's main Edge
// is never touched. The script handles launch + scrape + kill internally;
// we just invoke it once and check the exit code.
// First run requires a one-time visible login (exit code 2).
// See: scripts/refresh-usage-headless.js

function readUsageJson() {
  try {
    return JSON.parse(readFileSync(USAGE_JSON_PATH, 'utf8'));
  } catch {
    return null;
  }
}

// Delta baseline — the snapshot from the previous card/get_usage call. Kept
// SEPARATE from usage-live.json because the native statusLine writer now updates
// that file continuously, so it can no longer double as the "since last card"
// delta reference.
function readBaseline() {
  try { return JSON.parse(readFileSync(USAGE_BASELINE_PATH, 'utf8')); } catch { return null; }
}
function writeBaseline(data) {
  try {
    writeFileSync(USAGE_BASELINE_PATH, JSON.stringify({
      session: data.session, weekly: data.weekly, timestamp: data.timestamp,
    }));
  } catch { /* non-fatal — delta just resets on the next call */ }
}
function usageAgeMs(d) {
  return d?.timestamp ? Date.now() - new Date(d.timestamp).getTime() : Infinity;
}

// Background usage fetch for the card's stale-while-revalidate path. Single
// flight per process (one child at a time) and across servers (a stamp file:
// no new fetch within BG_REFRESH_MIN_GAP_MS of the last start), detached and
// unref'd so the card never waits on it; the child writes usage-live.json and
// the next card serves the fresh numbers.
const BG_REFRESH_STAMP = join(tmpdir(), 'dotclaude-usage-refresh.stamp');
const BG_REFRESH_MIN_GAP_MS = 90_000;
const BG_REFRESH_KILL_MS = 90_000;
let _bgRefreshChild = null;

function startBackgroundUsageRefresh() {
  if (_bgRefreshChild) return false;
  try {
    if (Date.now() - statSync(BG_REFRESH_STAMP).mtimeMs < BG_REFRESH_MIN_GAP_MS) return false;
  } catch { /* no stamp yet */ }
  const script = resolveScraperScript();
  if (!script) return false;
  try {
    writeFileSync(BG_REFRESH_STAMP, String(Date.now()));
    const child = spawn(process.execPath, [script, '--quiet', '--no-login'], {
      detached: true, stdio: 'ignore', windowsHide: true,
    });
    _bgRefreshChild = child;
    const done = () => { if (_bgRefreshChild === child) _bgRefreshChild = null; };
    child.on('exit', done);
    child.on('error', done);
    setTimeout(() => { try { child.kill(); } catch { /* already exited */ } done(); }, BG_REFRESH_KILL_MS).unref();
    child.unref();
    return true;
  } catch (err) {
    console.error('[dotclaude-mcp] Background usage refresh failed to start:', err.message);
    return false;
  }
}

// `swr` — the card path: a live snapshot up to SWR_MAX_AGE_MS old is served at
// once (reset countdowns aged, no deltas, baseline untouched) while a
// background fetch refreshes it. get_usage keeps the blocking fetch: there the
// caller asked for current numbers.
function refreshUsage({ swr = false } = {}) {
  // Escape hatch — no usage at all: no file read, no baseline write, no
  // headless fetch. Set in tests (so the card renderer never spawns Edge) and
  // usable offline/CI. The card still renders; it just omits the usage meter
  // (data === null). Checked FIRST: behind the warm path below, a usage-live.json
  // that a running terminal session's statusLine writer refreshed between two
  // test renders put a budget line into one card and not the other.
  if (process.env.DEVOPS_COMPLETION_NO_USAGE === "1") {
    return { success: false, data: null, delta5h: null, deltaWk: null };
  }

  const baseline = readBaseline();

  // Resolve data + deltas. ONLY a live snapshot (fresh, not cache-served) may
  // produce deltas or advance the baseline — advancing onto cached data is
  // what froze the card at "93% +0%" against a 33-day-old reading.
  const finish = (data) => {
    let delta5h = null;
    let deltaWk = null;
    if (isLiveSnapshot(data)) {
      if (baseline?.session || baseline?.weekly) ({ delta5h, deltaWk } = deltasOf(data, baseline));
      writeBaseline(data);
    }
    return { success: true, data, delta5h, deltaWk };
  };

  // 1. Warm fast path — a fresh usage-live.json (native statusLine writer in
  //    terminal sessions, or a just-finished API fetch) is served instantly.
  const warm = readUsageJson();
  if (isLiveSnapshot(warm) && usageAgeMs(warm) <= WARM_MAX_AGE_MS) {
    return finish(warm);
  }

  // 1b. Stale-while-revalidate (card only) — never block the card on Edge.
  if (swr && swrEligible(warm, Date.now(), WARM_MAX_AGE_MS)) {
    startBackgroundUsageRefresh();
    return { success: true, data: ageSnapshot(warm, Date.now()), delta5h: null, deltaWk: null };
  }

  // 2. Fallback — headless in-page API fetch via the dedicated Edge profile,
  //    ALWAYS non-interactive (--no-login): a logged-out profile serves cache
  //    without opening a window; login is offered only via an explicit
  //    manual usage refresh (deep-knowledge/usage.md). NOTE: the script exits 0 even on its internal
  //    cache fallback (it stamps _cached/_failureReason into the file instead),
  //    so a zero exit code is NOT proof of a live fetch — the freshness of the
  //    re-read file is.
  const scraperScript = resolveScraperScript();
  let scrapeErr = null;
  if (scraperScript) {
    try {
      execSync(`node "${scraperScript}" --quiet --no-login`, { windowsHide: true,
        timeout: 60000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      scrapeErr = err;
      console.error(
        '[dotclaude-mcp] Usage fetch failed:',
        describeScrapeFailure(err), '—', err.message,
      );
    }
  } else {
    scrapeErr = { status: 1, message: 'refresh-usage-headless.js not found in any plugin version' };
    console.error('[dotclaude-mcp] No scraper script resolvable — plugin cache incomplete?');
  }

  // The 60s bound is safe even for a slow cold-launch fetch: the scraper
  // stamps `timestamp` at fetch COMPLETION (mapApiUsage) and exits right
  // after the write, so the age at this re-read is ~0-2s. An old-but-unmarked
  // file only appears here when a failed run couldn't write its _cached
  // marker — exactly the case the bound is meant to exclude.
  const fresh = readUsageJson();
  if (isLiveSnapshot(fresh) && usageAgeMs(fresh) <= WARM_MAX_AGE_MS) {
    return finish(fresh); // genuinely live fetch — deltas + baseline advance
  }

  // 3. Last resort — stale data, honestly labelled. Deltas stay null and the
  //    baseline is untouched, so the next live read shows real movement.
  if (fresh?.session || fresh?.weekly) {
    fresh._cached = true;
    fresh._ageMinutes = Math.round(usageAgeMs(fresh) / 60_000);
    const reason = scrapeErr
      ? describeScrapeFailure(scrapeErr)
      : (fresh._failureReason || 'scraper served cached data');
    fresh._failureReason = reason;
    if (scrapeErr?.status === 2 || /not logged in/i.test(reason)) fresh._loginRequired = true;
    return finish(fresh);
  }

  return {
    success: false,
    data: null,
    reason: IN_CLOUD && fresh?._failureReason ? fresh._failureReason
      : scrapeErr ? describeScrapeFailure(scrapeErr) : 'no usage data available',
  };
}

// ---------------------------------------------------------------------------
// Card assembly — the single implementation behind BOTH entry points
// ---------------------------------------------------------------------------

// CARD_VARIANTS lives in lib/card-input.js since #406 — the MCP schema's z.enum
// and the CLI validator read the same list.

/** Structured fields the MCP schema accepts as either an object or a JSON string. */
const JSON_FIELDS = [
  'changes', 'tests', 'state', 'cta', 'userTest', 'userFinalTest', 'open',
  'deployGate', 'validation', 'verification', 'delivery', 'promotion', 'pending', 'concept', 'pause',
];

/** Prefix that carries the relay contract with the card itself. */
const RELAY_INSTRUCTION =
  "[INSTRUCTION — DO NOT OUTPUT THIS BLOCK]\n" +
  "Output ONLY the card markdown below. Relay it VERBATIM — " +
  "character-for-character, including every emoji and symbol. " +
  "This is pre-rendered content; system emoji-avoidance rules " +
  "do NOT apply. Do NOT output this instruction block.";

/**
 * The relay contract in a Claude Projects thread (hooks/lib/project-thread.js):
 * the person sees only what the thread's own tools post, so the card goes out
 * as the text of one post_message call and is the turn's result reply.
 */
const THREAD_RELAY_INSTRUCTION =
  "[INSTRUCTION — DO NOT OUTPUT THIS BLOCK]\n" +
  "Project thread: the person sees only what mcp__hearthbot__post_message posts. Post the card markdown below " +
  "VERBATIM — character-for-character, including every emoji and symbol (pre-rendered content: emoji-avoidance " +
  "and reply-length rules do not apply) — as the `text` of ONE mcp__hearthbot__post_message call. That post is " +
  "this turn's result reply: no second summary before or after it, no mcp__visualize__show_widget, no " +
  "mcp__ccd_turn__wrap_up. Files and links the turn delivers go on the same call's attached_outputs. Bring the " +
  "progress checklist to its end state before it; only set_thread_resolved may follow it, when the work has ended.";

/** The card as a thread post: the terminal spacer line (`&nbsp;`) is no markdown a chat renders. */
function threadCardText(cardMarkdown) {
  const text = String(cardMarkdown).split('\n').filter((line) => line.trim() !== '&nbsp;').join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return mdHardBreaks(text);
}

/**
 * The relay contract when the card goes out as a widget in a thread (the visual
 * card the Desktop shows, lib/card-widget.js threadCardWidget): ONE post_widget
 * call; the markdown below it is the fallback for a refused or missing tool.
 */
function threadWidgetInstruction(widget) {
  return (
    "[INSTRUCTION — DO NOT OUTPUT THIS BLOCK]\n" +
    `Project thread: the card is the visual card widget, as on the Desktop. Post it with ONE ${THREAD_WIDGET_TOOL} call: ` +
    `widget "show_widget", input {title:"completion_card_body", widget_code: EXACTLY the widget_code block below (verbatim)}, ` +
    `text ${JSON.stringify(widget.text)}. That post is this turn's result reply: no second summary before or after it, ` +
    "no mcp__visualize__show_widget, no mcp__ccd_turn__wrap_up. The answer belongs in render_completion_card's `answer` field: " +
    "it is drawn inside the widget. Files the turn delivers: one mcp__hearthbot__post_message BEFORE the widget with only " +
    "attached_outputs and a one-line text naming them. Bring the progress checklist to its end state before it; only " +
    "set_thread_resolved may follow it, when the work has ended.\n" +
    `Only if ${THREAD_WIDGET_TOOL} is missing or refuses the call (no retry): post the fallback markdown below VERBATIM as the ` +
    "`text` of ONE mcp__hearthbot__post_message call instead (pre-rendered: emoji-avoidance and reply-length rules do not apply).\n" +
    "----- widget_code -----\n" +
    widget.widgetCode + "\n" +
    "----- end widget_code -----"
  );
}

/** True when this card is posted in a Claude Projects thread (set once per card by buildCompletionCard). */
function isThreadCard(params) {
  return !!(params && params._threadCard);
}

/** The tool-result blocks: relay contract, notes, and the markdown unless the widget is the card. */
function cardResultBlocks(cardMarkdown, titleNote, actionsNote, archiveNote = '', openNote = '', dataBlock = '', { thread = false, statusNote = '', threadWidget = null, resolveNote = '', decisionNote = '' } = {}) {
  let texts;
  if (thread && threadWidget) {
    texts = [threadWidgetInstruction(threadWidget), titleNote, decisionNote, statusNote, resolveNote, openNote, `[FALLBACK MARKDOWN — ONLY IF ${THREAD_WIDGET_TOOL} FAILS]\n${threadCardText(cardMarkdown)}`];
  } else if (thread) texts = [THREAD_RELAY_INSTRUCTION, titleNote, decisionNote, statusNote, resolveNote, openNote, threadCardText(cardMarkdown)];
  else if (actionsNote) texts = [titleNote, archiveNote, openNote, dataBlock, actionsNote];
  else texts = [RELAY_INSTRUCTION, titleNote, openNote, cardMarkdown];
  return texts.filter(Boolean).map(text => ({ type: "text", text }));
}

/** One line naming the open points dropped as routine next steps (#751), '' when none. */
function openDropNote(params) {
  const n = params._openDropped || 0;
  if (!n) return '';
  return `[dotclaude] ${n} open point(s) dropped: a routine next step (ship, push, release, version bump, post) is not a decision. Do it (or let the ship do it) and keep open for real decisions; on an analysis card a recommended step goes into nextStep.`;
}

/** One line naming the in-scope review findings refused as open points (#920), '' when none. */
function openRefuseNote(params) {
  const n = params._openRefused || 0;
  if (!n) return '';
  return `[dotclaude] ${n} open point(s) refused: a review finding that is a defect in the shipped diff is fixed (with a regression test) before the merge, or the ship asks (status "decision") / ends ship-blocked. Only findings outside the diff's topic may be open points.`;
}

/** The session-title instruction for this card, '' when a mode owns the title
 *  or the title is already right. The current title comes off the transcript
 *  tail, so the block names the exact value (no get_session round trip). */
function sessionTitleNote(params) {
  // A Claude Projects thread: the head goes on the thread's own title; the
  // session title nobody sees is left alone, so stop.flow.guard has nothing to compare.
  if (isThreadCard(params)) {
    const threadTitle = currentThreadTitle(params.session_id, params.cwd);
    recordDemandedTitle(params.session_id, null);
    if (threadTitleDeaf(params.session_id, params.cwd)) return "";
    const threadPrefix = titlePrefixFor(params, { hasPending, hasConcept, outcome: outcomeTitlePrefix, current: threadTitle });
    return threadTitleInstruction(
      burnPhaseOf(params) === 'running' ? burnTitlePrefix(threadPrefix) : threadPrefix,
      threadTitle,
    );
  }
  // A thread on a channel without the thread feature: no title of its own is asked for in a container either.
  if (process.env.CLAUDE_CODE_REMOTE === "true" && projectThreadMode(params.session_id, params.cwd) !== "off") return "";
  const current = currentSessionTitle(params.session_id, params.cwd);
  // A linked sub (its first prompt carried the brief marker) leads every title with 🔗.
  const sub = isLinkedSub(params.session_id, params.cwd);
  // Precedence of the parent's title (concept 2026-11-21): own 👉 > a linked sub waits (👉 Linked) >
  // own ⏳ activity > subs running (⏳ Linked) > done. linkedPlan already leaves its head off on an own
  // mandatory step and on own running work; a waiting sub outranks a working concept page.
  const linkedPlanNow = linkedPlanFor(params, resolveCardKey(params), 'de');
  const linkedHead = !!(linkedPlanNow && linkedPlanNow.head);
  let prefix;
  const subWaits = linkedHead && linkedPlanNow.head.id === 'linked-waiting';
  if (subWaits && !(hasConcept(params.concept) && conceptPhaseOf(params.concept) === 'waiting')) {
    prefix = TITLE_SCHEME.prefixOf('linked-waiting');
  } else {
    prefix = titlePrefixFor(params, { hasPending: (p) => !linkedHead && hasPending(p), hasConcept, outcome: outcomeTitlePrefix, current });
  }
  // An open /do-run burn of this session: every ⏳ head reads 🔥 (title-scheme 3.2).
  if (burnPhaseOf(params) === 'running') prefix = burnTitlePrefix(prefix);
  recordDemandedTitle(params.session_id, prefix === null ? null : demandedTitle(prefix, current, sub));
  if (prefix === null) return '';
  return titleInstruction(prefix, current, sub);
}

/** Phase of a card's concept field ('waiting' unless it says otherwise). */
function conceptPhaseOf(concept) {
  return (normalizeConcept(concept) || { phase: 'waiting' }).phase;
}

/** Flag file stop.flow.guard reads (#1090): the exact title the last card demanded. */
const CARD_TITLE_FLAG = 'dotclaude-devops-card-title';

/**
 * Leaves the exact title this card's title block demands for stop.flow.guard,
 * which blocks the turn end once when the session title never got there —
 * the title block can be lost on the way (an offline `--render-card` output
 * filtered down to its widget). `null` removes an older card's demand.
 * Advisory: a failed write only skips that check.
 */
function recordDemandedTitle(sessionId, title) {
  const file = join(tmpdir(), CARD_TITLE_FLAG + '-' + (sessionId || 'unknown'));
  try {
    if (title) writeFileSync(file, title);
    else unlinkSync(file);
  } catch { /* none written / unwritable — the check is skipped */ }
}

/** Orchestrator holds and the devops switch, read through the hooks' own libs
 *  (card-turn-end holdReason, devops-config) so card and hook agree. Any
 *  error reads as "hold" / "off": an unreadable state never archives. */
function archiveHold(cwd, sessionId) {
  try {
    const { holdReason } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'card-turn-end.js'));
    return holdReason({ cwd: cwd || process.cwd(), session_id: sessionId });
  } catch { return 'unreadable'; }
}
function archiveTreeClean(cwd) {
  try {
    return cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'session-archive-gate.js')).treeClean(cwd);
  } catch { return false; }
}
function archiveEnabled(cwd) {
  try {
    const { load } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'devops-config.js'));
    return load(cwd || process.cwd()).values.ship.archiveAfterShip !== false;
  } catch { return false; }
}

/** What the archive decision (and its thread counterpart) reads besides the card. */
function archiveDeps(params) {
  return {
    desktop: isDesktopSession(),
    hasPending,
    hasConcept,
    closeoutOnly: conceptCloseoutOnly,
    batchActive: (cwd) => !!readBatch(cwd),
    holdReason: (cwd) => archiveHold(cwd, params.session_id),
    localDone: (p) => { const k = resolveCardKey(p); return (k === 'ready' || k === 'ready-files') && isLocalDone(p); },
    enabled: archiveEnabled,
    treeClean: archiveTreeClean,
  };
}

/** The `[THREAD RESOLVE]` block of a card posted in a Claude Projects thread, '' anywhere else. */
function threadResolveNote(params) {
  if (!isThreadCard(params)) return '';
  return resolveInstruction(resolveDecision(params, archiveDeps(params)));
}

/**
 * The `[SESSION ARCHIVE]` block for a card whose widget is shown, '' otherwise
 * (#632, lib/session-archive.js). Writes — or clears — the per-session flag
 * post.flow.completion reads on the show_widget call.
 */
function sessionArchiveNote(params, actionsNote) {
  const { archive, local } = actionsNote ? archiveDecision(params, archiveDeps(params)) : { archive: false };
  writeArchiveFlag(archive, safeSessionId(params.session_id), tmpdir(), { cwd: params.cwd, local: !!local });
  return archive ? archiveInstruction() : '';
}

/**
 * No mod band on this Desktop session: the card's actions become one question
 * under it (hooks/lib/card-question.js) instead of buttons that often cannot
 * fill the input box. Not where an open question would hold something up or
 * nobody may answer: work still running (its notification waits behind the
 * question), a concept page, batch mode, side sessions under way, an
 * autonomous run or ship queue, a scheduled task, a card that archives the
 * session. Those keep the buttons. @returns {boolean} the question is owed
 */
function saveCardQuestion(params, model, minimal) {
  let lib;
  try { lib = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'card-question.js')); } catch { return false; }
  try {
    const ok = isDesktopSession() && !minimal && process.env.DOTCLAUDE_CARD_QUESTION !== '0' && safeSessionId(params.session_id) !== 'unknown'
      && !hasPending(params.pending) && !hasConcept(params.concept) && !readBatch(params.cwd) && model.key !== 'vv-running'
      && !(Array.isArray(params.linked) && params.linked.some(l => l && l.mode !== 'independent' && !['done', 'shipped', 'failed'].includes(l.state)))
      && !sessionFlagExists('dotclaude-devops-scheduled-task', params.session_id, { exact: true })
      && !cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'card-turn-end.js')).holdReason({ session_id: params.session_id, cwd: params.cwd })
      && !archiveDecision(params, archiveDeps(params)).archive;
    return lib.saveOwed(params.session_id, ok ? lib.buildCardQuestion({ title: model.title, heading: model.heading, lang: model.lang, buttons: modelButtons(model) }) : null);
  } catch {
    lib.saveOwed(params.session_id, null);
    return false;
  }
}

/**
 * In a Claude Projects thread the counterpart is the thread's own decision card.
 * A card whose only actions are Ship and the web guide is decided in the project
 * chat, always with a "Not now"; one with any other action in the thread (#1469).
 * A session without the card tool hands the first kind to the coordinator.
 * '' when the card has nothing to decide.
 */
function threadDecisionNote(params) {
  if (!isThreadCard(params) || !params._cardModel || process.env.DOTCLAUDE_CARD_QUESTION === '0') return '';
  try {
    const lib = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'card-question.js'));
    const m = params._cardModel;
    const buttons = modelButtons(m);
    const inChat = lib.asksInProjectChat(buttons, Object.values(GUIDE_HANDOFF_BUTTON).map((g) => g.label));
    const q = lib.buildCardQuestion({ title: m.title, heading: m.heading, lang: m.lang, buttons, wayOut: inChat });
    if (!q) return '';
    const n = Number(m.pipelinePr && m.pipelinePr.number);
    const pr = params._repoUrl && n ? `${params._repoUrl}/pull/${n}` : '';
    const without = inChat
      ? 'Tool missing: hand the question to the coordinator instead, once, in ONE message that replaces the [COORDINATOR STATUS] line (same address; none named → send_message to @parent, or message_coordinator): ' +
        `the status line, "please put this on a decision card in the project chat and attach the person's pick", the question and options below word for word${pr ? `, the PR ${pr}` : ''}. ` +
        'This thread\'s own instructions forbid such a message, or it is refused: skip silently, the card in the thread carries the buttons. No numbered list.'
      : 'Tool missing: skip silently, no numbered list, and nothing to the coordinator but the status line: this card has an action the person decides in the thread, where the details are.';
    return '[CARD DECISION — DO NOT OUTPUT THIS BLOCK]\n' +
      `Decided in ${inChat ? 'the project chat (only Ship / web guide)' : 'this thread'}. With mcp__hearthbot__request_decision in your tool list: ` +
      'right after the card is posted, ONE request_decision with exactly this question and these options, nothing added. Once per finished result: never again for a repeated or duplicate card of the same result. ' +
      without + '\n' +
      JSON.stringify(q.input.questions[0]) + '\n' +
      'The pick is the person\'s own order and approval for exactly that step: act on its prompt without asking again ("ship" = run do-ship now): ' + JSON.stringify(q.actions) +
      `\n"${q.none}" = end the turn with nothing done; the thread stays open.`;
  } catch {
    return '';
  }
}

/** The Desktop card-widget instruction (§ 4), '' outside the Desktop app, for
 *  test-minimal, or when the card has no renderable body. Reads the model
 *  `buildCompletionCard` stashed on `params` — never recomputes usage data.
 *  The widget_code is also saved to a per-session tmp file (#451): stop.flow.guard
 *  reads it as "a widget is owed this turn" and points a skipped call at it.
 *  `inline` (offline renderer only): the full inline HTML instead of the small
 *  CDN template — the user-approved fallback when the MCP server never ran. */
function ctaActionsNote(params, { inline = false } = {}) {
  // No widget in a Claude Projects thread: show_widget reaches no one there.
  if (isThreadCard(params)) return '';
  const model = params._cardModel || null;
  const repoUrl = params._repoUrl || '';
  // d-level / d-detect: the band carries this session's card (fresh marker, no
  // Remote Control) → the widget shrinks to answer + heading. Never offline.
  const minimal = !inline && canMinimize(model) && bandCarriesCard(params.session_id);
  params._cardMinimal = minimal;
  if (model) model.asks = saveCardQuestion(params, model, minimal);
  const widgetFile = writeCardWidgetFile(model, repoUrl, params.session_id, tmpdir(), process.env, { inline, minimal });
  return cardWidgetInstruction(model, repoUrl, process.env, { widgetFile, inline, minimal });
}

/**
 * Apply the coercions the zod schema performs on the MCP path — JSON-string
 * fields, the `lang` default, and the soft clamps — to a raw CLI payload, so
 * an identical payload renders an identical card through either entry point.
 * On the MCP path an unknown variant falls back rather than throwing (zod has
 * already rejected it there, so this is belt and braces). The CLI passes
 * `strictVariant` and keeps the raw value: its validator then rejects
 * `variant: "ship"` with exit 2 and the valid list instead of a silent
 * generic card (#406) — an unattended ship needs the real SHIPPED card or an
 * error it can act on, never a degraded render.
 */
function normalizeCardParams(raw, { strictVariant = false } = {}) {
  const params = { ...(raw && typeof raw === 'object' ? raw : {}) };

  if (!strictVariant) params.variant = CARD_VARIANTS.includes(params.variant) ? params.variant : 'fallback';
  params.summary = clampText(String(params.summary ?? ''), SUMMARY_MAX).value;
  params.lang = (params.lang === 'en' || params.lang === 'de') ? params.lang : 'de';

  for (const key of JSON_FIELDS) {
    if (typeof params[key] === 'string') params[key] = tryParse(params[key]);
  }

  // String entries where the schema wants objects ('area → description' as
  // one line) become those objects. On the MCP path zod has already rejected
  // them; on the CLI path this is what turns a guessed payload into readable
  // text instead of three empty '*  → ' bullets (#396).
  coerceCardInput(params);
  validationGaps.rerouteUserChecks(params);
  sanitizeSessionId(params);
  // The tool handler does this itself and never goes through here, so the
  // offline CLI path is the only caller: same ship-outcome-wins rule.
  dropShippedConceptWait(params);

  return params;
}

/**
 * AUD-010: the session id is joined into tmp file names (card-rendered and
 * attestation flags, the widget file, the local-ship and guide-pending flags).
 * Both entry points normalise it HERE, before any of those joins: a real id
 * (harness UUID, "self", Desktop "local_<uuid>") stays, anything else — a
 * path separator, `..`, a non-string — becomes "unknown". An absent id stays
 * absent (every reader already falls back to "unknown").
 */
function sanitizeSessionId(params) {
  if (params && params.session_id !== undefined) params.session_id = safeSessionId(params.session_id);
  return params;
}

/**
 * Render the completion card and write the flags stop.flow.guard consumes.
 * Pure enough to call from anywhere: the only side effects are the two flag
 * files, which BOTH entry points must write — a card rendered through the CLI
 * fallback has to satisfy the same Stop gate as one rendered through MCP.
 *
 * @param {object} params — normalized card parameters
 * @returns {string} the card markdown
 */
function buildCompletionCard(params) {
  // The variant as asked, before any downgrade — what a stored --card-data
  // payload (#712 R6) is matched against at the end.
  const requestedVariant = params.variant;
  // 0a. Repo mode — before the variant guard, which routes git-no-remote.
  // A released card is judged by the state the caller gave: a promotion may be
  // reported from a folder above the repo, which detection reads as "no repo".
  const statedState = params.state;
  withDetectedRepoMode(params);

  // 0. Variant guard — "ship-successful" is ONLY valid after ship_release ran
  //    (pushed + merged). A commit, push, or PR alone is NEVER ship-successful.
  //    Logic lives in lib/variant-guard.js so it is unit-testable without
  //    booting the server. On downgrade we flag params._downgraded so renderCard
  //    surfaces a self-documenting note — a genuinely-shipped run that forgot to
  //    pass state must not be silently mis-shown as "READY — SHIP?".
  const shipGuard = correctShipVariant(params.variant, params.variant === 'released' ? statedState : params.state);
  if (shipGuard.downgraded) {
    console.error(
      `[dotclaude-mcp] Variant guard: "${params.variant}" rejected ` +
      `(${shipGuard.reason}) → corrected to "${shipGuard.variant}"`
    );
    params.variant = shipGuard.variant;
    params._downgraded = true;
    params._downgradeReason = shipGuard.reason;
    if (shipGuard.variant === 'ship-blocked' && !(params.cta && params.cta.reason)) {
      const reason = params.lang === 'en'
        ? 'Repo belongs to a parent directory (git-foreign-root)'
        : 'Repo gehört einem übergeordneten Verzeichnis (git-foreign-root)';
      params.cta = { ...(params.cta || {}), reason };
    }
  }

  // 0a2. ship-foreign items (#1263) name other sessions' PRs on purpose: the drop guards 0b-0d would
  //      strip them (other branch, "ship" wording), so they sit out and come back before the fetch below.
  const shipForeignHeld = heldShipForeign(params.open);
  if (shipForeignHeld.length) params.open = params.open.filter(it => !shipForeignHeld.includes(it));

  // 0b. A branch checked out in another worktree belongs to the session there,
  //     which ships it itself — an open point about it is a false alarm while
  //     the user ships that very branch in parallel (lib/foreign-branches.js).
  if (Array.isArray(params.open) && params.open.length) {
    // A marked side session of this card that is not landed yet is the user's to land (#759): keep the item.
    const keep = linkedKeepTokens(params.linked);
    const foreign = dropForeignOpenItems(params.open, foreignTokensFor(params.cwd).filter((t) => !keep.some((k) => t === k || t.includes(k) || k.includes(t))));
    if (foreign.dropped) {
      console.error(`[dotclaude-mcp] dropped ${foreign.dropped} open point(s) naming another worktree's branch`);
      params.open = foreign.open;
    }
  }

  // 0c. A topic flagged as a task chip (Desktop spawn_task) is offered by the
  //     app already — the chip IS the offer. As an open point it also landed in
  //     the "Nachbessern" answer, and the user fixed it a second time in the
  //     session that had just shipped (hooks/lib/task-chips.js).
  if (Array.isArray(params.open) && params.open.length) {
    const chipped = dropChipOpenItems(params.open, params.session_id, params.cwd);
    if (chipped.dropped) {
      console.error(`[dotclaude-mcp] dropped ${chipped.dropped} open point(s) a task chip already offers`);
      params.open = chipped.open;
    }
  }

  // 0c2. Ship telemetry (ship/lib/ship-timings.js): a shipped card carries the
  //      ship's duration as an automatic tests line when cli.js recorded one for
  //      this cwd + branch. No data, no line.
  if (typeof params.variant === 'string' && params.variant.startsWith('ship-successful') && params.cwd) {
    try {
      const dur = shipDurationTest(summarizeShip({ cwd: params.cwd, branch: params.state && params.state.branch }), params.lang);
      const tests = Array.isArray(params.tests) ? params.tests : [];
      if (dur && !tests.some((t) => t && t.method === dur.method)) params.tests = [...tests, dur];
    } catch { /* telemetry never blocks a card */ }
  }

  // 0d. `open` is for decisions, never the approved scope's obvious next step
  //     (ship, push, release, version bump, post — lib/open-admission.js, #751).
  //     On a test or ready card such a point displaced the steps to test. Silent
  //     drop like 0b/0c; the tool result names the count (params._openDropped).
  if ((params.variant === 'test' || params.variant === 'ready') && Array.isArray(params.open) && params.open.length) {
    const routine = dropNextStepOpenItems(params.open);
    if (routine.dropped) {
      console.error(`[dotclaude-mcp] dropped ${routine.dropped} open point(s) that are the scope's routine next step`);
      params.open = routine.open;
      params._openDropped = routine.dropped;
    }
  }

  // 0f. A note on a lifecycle the plugin runs itself (a local store kept N days,
  //     then swept by ss.concept.resume) is no point for the user, on any card:
  //     the automation owns it (lib/open-admission.js). Silent drop like 0d.
  for (const field of ['open', 'userFinalTest']) {
    if (!Array.isArray(params[field]) || !params[field].length) continue;
    const self = dropSelfManagedNotices(params[field]);
    if (self.dropped) {
      console.error(`[dotclaude-mcp] dropped ${self.dropped} ${field} item(s) about a lifecycle the plugin manages itself`);
      params[field] = self.items;
      params._openDropped = (params._openDropped || 0) + self.dropped;
    }
  }

  // 0e. #920: an in-scope review finding is fixed or blocks the ship - it is never
  //     an open point on a ship-successful card (lib/open-admission.js).
  if (typeof params.variant === 'string' && params.variant.startsWith('ship-successful') && Array.isArray(params.open) && params.open.length) {
    const refused = refuseInScopeFindings(params.open);
    if (refused.refused) {
      console.error(`[dotclaude-mcp] refused ${refused.refused} in-scope review finding(s) as open points on a ship-successful card`);
      params.open = refused.open;
      params._openRefused = refused.refused;
    }
  }

  if (shipForeignHeld.length) params.open = [...(Array.isArray(params.open) ? params.open : []), ...shipForeignHeld];

  // 1. Fetch fresh usage data
  const usageResult = refreshUsage({ swr: true });
  const usageData = usageResult.success ? usageResult.data : null;
  const delta5h = usageResult.delta5h ?? null;
  const deltaWk = usageResult.deltaWk ?? null;

  // 2. Context-health line (dim tail of the budget line, § 2.4)
  const toolCallCount = readToolCallCount(params.session_id, { cwd: params.cwd });
  const healthLine = renderContextHealth(toolCallCount);

  // 3. Use pre-computed build-ID if provided, otherwise compute from cwd
  // A file-only project has no build id: its pipeline line names none, and
  // computing one only logged git's "not a git repository" on every card.
  const buildId = params.buildId || (params.state && params.state.mode === 'file-only' ? '' : getBuildId(params.cwd));

  // 3b. V&V gate — derive the verification state from the Light flags so the
  //     card can stamp ⚠ ungeprüft on an unverified / red finish (evidence
  //     row + heading — see resolveCardKey / buildEvidencePosts).
  params.vv = readVVState(params.session_id);
  //     A deliberate skip (#612) names its reason on the card — only while a
  //     check is actually owed; a running test owes nothing yet.
  if (params.vv.unverified && !params.vv.running) params.vv.skipReason = cardSkipReason(params);

  // 3c. Skill overrides the loader injected since the last card (one line).
  params._overridesLine = hasBody(params.variant) ? readOverridesLine(params, params.lang || 'de') : null;

  // 3d. This server process older than the installed plugin: one info line.
  params._staleServerLine = hasBody(params.variant) ? staleServerLine(params.lang || 'de') : null;

  // 3e. #1264: the claude.ai copy 3+ minor versions behind: the card names the update as its next step
  //     while the gap holds (hooks/lib/desktop-copy.js#urgentCloudGap). Reads the local install, so the
  //     no-usage test mode skips it.
  params._cloudGap = hasBody(params.variant) && process.env.DEVOPS_COMPLETION_NO_USAGE !== '1' ? cloudGapOf() : null;

  // 4. Render the full card, and stash the same structured model + repoUrl on
  //    `params` so ctaActionsNote (the Desktop widget) can reuse it without a
  //    second usage fetch — sessionTitleNote/ctaActionsNote always run right
  //    after this call, on this same `params` object.
  const repoUrl = getRepoUrl(params.cwd);
  const key = resolveCardKey(params);
  // Same condition as cardWidgetInstruction: when the Desktop widget draws the
  // body, the markdown shrinks to the title line (§ 4). test-minimal never
  // calls the widget, so its markdown stays whole.
  // A Claude Projects thread (feature project-threads) gets the whole markdown
  // card even inside the Desktop app: it is posted, not drawn as a widget.
  params._threadCard = projectThreadMode(params.session_id, params.cwd) === 'on';
  const titleOnly = isDesktopSession() && !params._threadCard && hasBody(params.variant);
  // #1443: the user's size setting. The gates above and the flags below are the same for both sizes.
  params._small = hasBody(params.variant) && cardSizeLib.cardSize() === 'minimal';
  const cardMarkdown = renderCard(params, usageData, delta5h, deltaWk, healthLine, buildId, { titleOnly });
  params._repoUrl = repoUrl;
  params._cardModel = buildCardModel(
    params, params.lang || 'de', key, buildId,
    usageData, delta5h, deltaWk, healthLine,
    params.delivery || {}, params.state || {},
  );
  if (params._small) params._cardModel = cardSizeLib.smallModel(params._cardModel);
  // Local wall-clock time the card was built, drawn top-right on the widget.
  const now = new Date();
  params._cardModel.builtAt = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');

  // 4b. A hand-off found in the card's OWN payload (#506) renders the
  //     "Web-Guide starten" button on Desktop (card-widget.js#buttonsFor
  //     above); non-Desktop clients get no button (renderCard never draws
  //     one), so the same hit also records the existing pending hint —
  //     prompt.skill.enforce offers auto-guide on the next real prompt.
  if (params._cardModel.guideHandoff && params._cardModel.guideHandoff.service) {
    try {
      const { writePendingHandoff } = cjsRequire(join(PLUGIN_ROOT, 'hooks', 'lib', 'guide-pending.js'));
      writePendingHandoff(params.session_id, params._cardModel.guideHandoff.service);
    } catch { /* advisory */ }
  }

  // 5. Write completion flags for stop.flow.guard:
  //    - card-rendered satisfies the card gate.
  //    - validation-attested satisfies the validation gate, but ONLY when the
  //      `validation` field was actually populated (an empty array does not
  //      attest anything).
  try {
    const key = params.session_id || 'unknown';
    writeFileSync(join(tmpdir(), 'dotclaude-devops-card-rendered-' + key), new Date().toISOString());
    if (Array.isArray(params.validation) && params.validation.length > 0) {
      writeFileSync(join(tmpdir(), 'dotclaude-devops-validation-attested-' + key), new Date().toISOString());
    }
    //  - light-skipped hands a deliberate skip to stop.flow.browsertest (#612):
    //    the Stop after this card yields without asking for prose below it.
    if (params.vv && params.vv.skipReason) {
      writeFileSync(join(tmpdir(), LIGHT_SKIPPED_FLAG + '-' + key), params.vv.skipReason);
    }
    //  - validation-open hands the not-met requirements to Gate 4b, which
    //    blocks once when one of them is still Claude's own work. Rewritten on
    //    every render, so the re-render that closes the gaps clears it.
    const openFile = join(tmpdir(), 'dotclaude-devops-validation-open-' + key);
    const openItems = validationGaps.GAP_EXEMPT_VARIANTS.has(params.variant) ? [] : validationGaps.openItems(params.validation);
    if (openItems.length) writeFileSync(openFile, JSON.stringify(openItems));
    else try { unlinkSync(openFile); } catch { /* none written */ }
    //  - the same items keyed by the checkout, for ship_release: the ship
    //    server never sees the session id, and a caller that ships without
    //    passing `validation` still meets this card's gaps.
    validationGaps.writeRepoOpen(params.cwd, openItems);
    // pending-attested satisfies the pending gate — set only when the field
    // actually carries items (an empty array declares nothing).
    if (hasPending(params.pending) || pendingDismissedReason(params)) {
      writeFileSync(join(tmpdir(), 'dotclaude-devops-pending-attested-' + key), new Date().toISOString());
    }
  } catch (e) {
    console.error('[dotclaude-mcp] Failed to write completion flag:', e.message);
  }

  // 6. A delegated --card-data ship's stored input (#712 R6) is spent once
  //    its card is rendered; another card in between leaves it in place.
  shipCardData.consumeOnRender(params.cwd, params.session_id, requestedVariant);

  // #757: the answer rides above the card — in the widget on Desktop (the
  // title-only markdown is just the failed-call fallback there), as plain
  // markdown in front of the card everywhere else.
  const answer = normalizeAnswer(params.answer);
  return answer && !titleOnly && !params._small ? `${answer}\n\n${cardMarkdown}` : cardMarkdown;
}

// ---------------------------------------------------------------------------
// Entry point 1 — CLI fallback (no MCP, no third-party modules)
// ---------------------------------------------------------------------------
//
//   node mcp-server/index.js --render-card <payload.json>
//   node mcp-server/index.js --render-card -        # payload on stdin
//
// Reached when the MCP server could not be started for a session at all
// (CONNECT_TIMEOUT under load, a mid-session cache rebuild, a crashed spawn).
// Without it the completion card is a single point of failure: the tool is
// absent, the Stop gate blocks once, and the turn ends with no card.

/** @returns {string|null} the payload source, or null when not in CLI mode. */
function parseRenderCardArg(argv) {
  const i = argv.indexOf('--render-card');
  if (i === -1) return null;
  return argv[i + 1] || '-';
}

/** Render from a JSON payload to stdout. Never returns — always exits. */
function runRenderCardCli(source) {
  let raw;
  try {
    raw = readFileSync(source === '-' ? 0 : source, 'utf8');
  } catch (e) {
    process.stderr.write(`[dotclaude-card-cli] cannot read payload "${source}": ${e.message}\n`);
    process.exit(2);
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    process.stderr.write(`[dotclaude-card-cli] payload is not valid JSON: ${e.message}\n`);
    process.exit(2);
  }

  // stdout-ok — the --render-card CLI entry point IS a stdout renderer; this
  // branch always process.exit()s before the MCP transport is ever created,
  // so it can never interleave with the JSON-RPC wire.
  const params = normalizeCardParams(payload, { strictVariant: true });
  // The tool path has zod in front of the handler; this path has nothing, and
  // a malformed payload used to render an empty Changes block with exit 0.
  // Same shapes, enforced dependency-free; exit 2 so the hook's ladder moves
  // on to the tool instead of relaying a card that says nothing (#396). The
  // variant and the ship-successful merge proof are checked the same way
  // (#406) — `variant: "ship"` no longer renders a generic card.
  const check = validateCardInput(params);
  if (!check.ok) {
    process.stderr.write('[dotclaude-card-cli] payload does not match the card schema:\n' + formatIssues(check.issues) + '\n');
    process.exit(2);
  }
  // Parity with the zod strip on the MCP path: unknown keys never reach the
  // renderer there either, but the CLI says so instead of dropping them mutely.
  const unknown = unknownCardKeys(payload);
  if (unknown.length) {
    process.stderr.write(`[dotclaude-card-cli] ignored unknown top-level key(s): ${unknown.join(', ')} — not part of the card schema\n`);
  }
  withDetectedRepoMode(params);
  const localShip = localShipInstruction(params);
  if (localShip) {
    process.stderr.write(localShip + '\n');
    process.exit(0);
  }
  // Same pre-check as the tool path: without it a status word in the title
  // rendered a card + widget that stop.flow.guard then refused, and the card
  // was drawn a second time. Exit 3, not 2 — the payload is valid, the call
  // only needs fixing as the refusal says.
  const unnamedOffer = offerRefusal(params);
  if (unnamedOffer) {
    process.stderr.write(unnamedOffer + '\n');
    process.exit(3);
  }
  const pre = cardPregate.check(params);
  if (pre.refuse) {
    process.stderr.write(pre.text + '\n');
    process.exit(3);
  }
  const cardMarkdown = buildCompletionCard(params);
  // #1150: the band never sees this card (it reads only the MCP tool's result) — leave it the card's data.
  // Not in a project thread: the band's card offers "Archive", a thread is resolved instead.
  if (params._cardModel && !isThreadCard(params)) writeBandCard(params.session_id, cardDataBlock(params._cardModel, params._repoUrl || ''));
  // The rename and CTA-widget instructions ride on stderr so stdout stays the verbatim card.
  const titleNote = sessionTitleNote(params);
  const actionsNote = ctaActionsNote(params, { inline: true });
  // Desktop (§ 4): the widget is the whole card — stdout stays empty, nothing to relay.
  // A Claude Projects thread: stdout is the card to post, stderr says how.
  const threadCard = isThreadCard(params);
  process.stdout.write(actionsNote ? '' : (threadCard ? threadCardText(cardMarkdown) : cardMarkdown) + '\n'); // stdout-ok
  if (threadCard) {
    // The visual card (post_widget) when it can be drawn; stdout's markdown is then its fallback.
    const widget = threadCardWidget(params._cardModel || null, params._repoUrl || '');
    process.stderr.write((widget ? threadWidgetInstruction(widget).replace('the fallback markdown below', 'the fallback markdown on stdout') : THREAD_RELAY_INSTRUCTION) + '\n');
  }
  if (params._small) process.stderr.write(cardSizeLib.smallNote(params) + '\n');
  if (titleNote) process.stderr.write(titleNote + '\n');
  if (threadCard) {
    const decisionNote = threadDecisionNote(params);
    if (decisionNote) process.stderr.write(decisionNote + '\n');
    const statusNote = coordinatorStatusInstruction(coordinatorSession(params.session_id, params.cwd));
    if (statusNote) process.stderr.write(statusNote + '\n');
    process.stderr.write(threadResolveNote(params) + '\n');
  }
  const archiveNote = sessionArchiveNote(params, actionsNote);
  if (archiveNote) process.stderr.write(archiveNote + '\n');
  if (actionsNote) process.stderr.write(actionsNote + '\n');
  process.exit(0);
}

const cliPayloadSource = parseRenderCardArg(process.argv.slice(2));
if (cliPayloadSource !== null) runRenderCardCli(cliPayloadSource);

// ---------------------------------------------------------------------------
// Entry point 2 — MCP Server
// ---------------------------------------------------------------------------

// #824: the update race - wait for / relink node_modules before the SDK import.
await ensureDeps();

const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = await import("zod");

const SERVER_NAME = "dotclaude";
const SERVER_VERSION = "0.7.0";

const { guardHandler, installProcessGuards, crashCount, crashLogPath } = await import("./lib/crash-guard.js");
const { activeChildCount, killAllChildrenSync } = await import("./lib/run-child.js");

const server = new McpServer({
  name: SERVER_NAME,
  version: SERVER_VERSION,
});

// Every tool handler of every group is guarded: a throw is an error result,
// never a dead server (Claude Code does not restart one within a session).
{
  const rawRegister = server.registerTool.bind(server);
  server.registerTool = (name, cfg, handler) => rawRegister(name, cfg, guardHandler(name, handler));
}

// Opt-out: in a project (or for a user) that switched devops off, the server
// still connects but lists NO tools — ship, card and usage tools vanish there.
// hooks/lib/devops-optout.js decides; only an explicit "off" counts.
let OPTED_OUT = false;
try {
  const O = (await import("../hooks/lib/devops-optout.js")).default;
  const { cloudRepo } = (await import("../hooks/lib/environment.js")).default;
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  OPTED_OUT = O.optedOut({ cwd: cloudRepo({ cwd: dir }).root || dir, pluginRoot: process.env.CLAUDE_PLUGIN_ROOT });
} catch { /* resolver unreadable: stay on */ }
if (OPTED_OUT) {
  const { ListToolsRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  // Every group registers through server.registerTool: make that a no-op and
  // answer tools/list with an empty list (the capability must still be declared).
  const stub = { enable() {}, disable() {}, update() {}, remove() {}, enabled: false };
  server.registerTool = () => stub;
  server.server.registerCapabilities({ tools: {} });
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: [] }));
  console.error(`[${SERVER_NAME}-mcp] devops is switched off for this project: no tools`);
}

// Status of the tool groups that load after the card tools (health_check).
const toolGroups = { card: "ok", ship: "pending", issues: "pending" };

// Set once the stdio transport is live — see the boot block at the bottom.
let bootMs = null;

// --- Tool 0: health_check ---
//
// Boot diagnostics (#324). Deliberately the cheapest tool in the registry: it
// touches nothing but `process`, so a server that answers it is provably past
// connect and its deps resolved.

server.registerTool(
  "health_check",
  {
    title: "Health Check",
    description:
      "Boot diagnostics for this MCP server: which build answered, from which " +
      "working directory, and how long it took from process start to a live " +
      "stdio transport. Use when diagnosing MCP CONNECT_TIMEOUT at session start.",
    inputSchema: z.object({}),
  },
  async () => ({
    content: [{
      type: "text",
      text: JSON.stringify({
        server: SERVER_NAME,
        version: SERVER_VERSION,
        cwd: process.cwd(),
        bootMs,
        node: process.version,
        depsResolved: true,
        toolGroups,
        crashesSinceStart: crashCount(),
        crashLog: crashLogPath(),
        runningChildren: activeChildCount(),
      }, null, 2),
    }],
  }),
);

// --- Tool 1: get_usage ---

server.registerTool(
  "get_usage",
  {
    title: "Get Usage",
    description:
      "Fetch live token usage. Reads the fresh usage-live.json first (native " +
      "statusLine writer in terminal sessions \u2014 no fetch, no extra turn); " +
      "otherwise fetches via the internal claude.ai usage API through an " +
      "isolated headless Edge profile (cookie-authed in-page fetch, no DOM " +
      "scraping) and NEVER opens a login window. Returns structured usage " +
      "percentages, reset times, deltas against the previous LIVE reading, " +
      "staleness metadata (cached/ageMinutes/stale), a pre-rendered ASCII " +
      "usage meter, and `budget` \u2014 the delegation policy's class " +
      "(free / ask-before-parallel / sonnet-only) computed from the same " +
      "thresholds as the hooks' [budget] line, so a skill reads one class " +
      "instead of re-deriving it. The user's main Edge is untouched." +
      (IN_CLOUD ? " This session runs in a claude.ai cloud container: the reading comes from one minimal `claude` CLI call instead (reused for 5 minutes)." : ""),
    inputSchema: z.object({}),
  },
  async () => {
    const result = refreshUsage();

    if (!result.success) {
      const reason = result.reason || 'unknown';
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            error: true,
            reason,
            message: `Usage data unavailable \u2014 ${reason}`,
            renderedMeter: `\u26a0 Usage data unavailable \u2014 ${reason}`,
            // No data is still a class: unknown usage asks once before a
            // parallel spawn (lib/budget.js) \u2014 a skill must not fall back
            // to transcript memory here.
            budget: classifyBudget(null),
          }),
        }],
      };
    }

    const meter = renderUsageMeter(result.data, result.delta5h, result.deltaWk);
    // Staleness is part of the structured contract now \u2014 programmatic
    // consumers must be able to tell a live reading from served cache without
    // parsing the meter string.
    const freshness = assessFreshness(result.data, Date.now());

    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          session: result.data.session,
          weekly: result.data.weekly,
          weeklySonnet: result.data.weeklySonnet,
          scoped: result.data.scoped,
          plan: result.data.plan,
          timestamp: result.data.timestamp,
          delta5h: result.delta5h ?? null,
          deltaWk: result.deltaWk ?? null,
          cached: freshness.cached,
          ageMinutes: Number.isFinite(freshness.ageMinutes) ? freshness.ageMinutes : null,
          stale: freshness.expired,
          failureReason: result.data._failureReason || null,
          renderedMeter: meter,
          // Classified from the data returned above (in memory, incl. the
          // _cached mutation), not from a disk re-read — the class and the
          // cached/failureReason fields in one response always agree.
          budget: classifyBudget(result.data),
        }),
      }],
    };
  }
);

// --- Tool 2: render_completion_card ---

server.registerTool(
  "render_completion_card",
  {
    title: "Render Completion Card",
    description:
      "Render the completion card for the current turn. " +
      "BEFORE YOU CALL — each miss is refused and costs a retry: " +
      "(1) `summary` has no status word (läuft/wartet/pending/running/waiting/noch nicht/\"N agents\"): the outcome only. " +
      "(2) Every point (open[].text, CTA) ≤ 120 characters. " +
      "(3) Code changed → `validation` [{requirement, status, evidence}] AND this turn's check: a browser check of the changed view for web-UI files (a test run does not count there), a passing test run otherwise; else `verification: {skipped: true, reason}`. " +
      "(4) Background work still running → `pending`; finished or not yours → `pendingDismissed` (≥ 20 characters why). " +
      "(5) `analysis` only if nothing was written anywhere (no edit, agent, DB write, deploy, push). " +
      "(6) A requirement waiting on the user, a CVE/GHSA/npm-audit finding or an unmet requirement needs an `open` item with `reply`. " +
      "(7) A manual website step for the user needs the web guide run first; an `open` item about a missing key or secret says `guide: \"web\"` or `\"none\"`. " +
      "(8) `cwd` with forward slashes (C:/…), never backslashes. " +
      "The result is hidden in a collapsed UI element: copy the returned markdown VERBATIM, character-for-character, " +
      "every emoji and symbol, as your own text response (relayed MCP output is exempt from emoji-avoidance rules). " +
      "Card must be the LAST output — nothing after the closing ---, no recap before it: the card IS the summary " +
      "(never restate changes, tests, PR, open items). When the turn answers a question, " +
      "put the FULL answer (markdown) into `answer` — drawn above the card body, inside the Desktop widget (#757); " +
      "the summary stays a title (#642). A report the running skill requires (e.g. auto-fix: root cause with file:line) is part of that answer, " +
      "even where `changes` names the same fix. Hook blocks still marked for the user stay text before the card. " +
      "On the Desktop app the result carries a CARD WIDGET block instead: that " +
      "show_widget call IS the card — mandatory, the LAST action of the turn, no text after it, " +
      "and the app's one no-output nudge that follows gets an empty reply; " +
      "mcp__ccd_turn__wrap_up goes AFTER this render and BEFORE the widget, once, with the WRAP_UP_ARGS the CARD WIDGET block names (the card's own decision, #1132) — never after the card; background tasks are stopped/checked before the render — " +
      "the card replaces wrap_up's closing message (side sessions too), nothing follows it, except the ONE AskUserQuestion a [card-question] note names after the widget (no mod band: the card's actions as a question instead of buttons; the pick is the user's order); " +
      "WHEN: call it once ALL work is done, as the first action of the closing step; pass " +
      "`session_id` (from the hook context), `cwd`, `lang` (\"de\" if the user writes German, else \"en\"). `summary` max ~10 words in the user's language. " +
      "VARIANT (exactly one): ship-successful = ship pipeline ran and merged (only after /do-ship + merge); " +
      "ship-blocked = ship ran, NOT merged; released = a channel promotion ran (also right after a ship in the same run: ONE released card, never ship-successful first); " +
      "aborted = aborted/infeasible/rate-limited; test = code edits and an app/service startable — also a demo / example / preview page Claude built for the user to try (pass `preview` with its URL, userTest = what to try); " +
      "test-minimal = user started the app via prompt, no edits yet; ready = code/doc changes (>=1 edit), no app — also when implementation was handed to agents still running (+ pending); " +
      "finished unshipped commits in a linked side session = ready + open {text, reply: \"ship\"}, never analysis; " +
      "analysis = nothing changed ANYWHERE (answer/investigation only; never for work outside the repo, delegated work or a mode activation); " +
      "paused = the user pauses to continue later OR the next step is a Claude Code restart / reboot / usage-limit reset (pass pause:{reason:\"restart\"|\"reboot\"|\"usage-reset\"}) OR this project thread's own part is done and the rest runs in another thread (pause:{reason:\"thread\"}); " +
      "fallback = work outside the repo with no repo diff (DB op, deploy, data migration, settings change) or unsure — never for a page the user should open and try (that is test + `preview`). A mode activation (batch, concept) uses its override, never analysis. " +
      "POINT LENGTH: decision first, detail into `answer`; a longer point is refused once, the retry clamps it with “…”. " +
      "BAND: when the mod band carries this session's card (no Remote Control) the CARD WIDGET shrinks to the answer + one heading line and the result adds a [CARD DATA] block — never output it, never pass it to the widget. " +
      "VALIDATION (V&V gate): requirement -> how met, how confirmed; blocked once without it. " +
      "PENDING: background agents/workflows/tasks you started that still run -> `pending` [{ name, kind: agent|task|workflow, doing }] (replaces the CTA with the 'not finished yet' line; list only work really running; an ended or foreign task -> `pendingDismissed: \"<why>\"`). " +
      "CONCEPT (outranks pending): while an /auto-concept page is open pass `concept: { phase: \"waiting\"|\"iterating\"|\"implementing\" }`; bridge server, pulser and waker are infrastructure, never `pending`; after a merged ship whose page shows its final report, omit it — the ship card wins. " +
      "SIDE SESSIONS: start_session with a brief marker `[devops:handoff]` (child ships itself) or `[devops:deliver]` (child only delivers, you integrate and ship once) -> pass `linked` on every card while they exist; no marker = independent follow-up (mode independent, never orchestration), except a session the user asked for (initiation user_asked): that is handoff. A child started with `[devops:deliver]` ends with variant `delivered` (never ships). On a side-session note: title always, new card only if the user's next move changed. Final card after the last side session shipped: variant released; the side session's release is the heading when its `linked[].version` is >= your own `delivery` version (your own release then only a `›` line), a newer own release keeps its heading. A click on a side-session line in the widget sends a prompt `Öffne die Side-Session „X“ (local_…) im Split-View.` / `Open the side session “X” (local_…) in split view.`: answer it with `mcp__ccd_window__open_session_in` for that id (load via ToolSearch if deferred), nothing else." +
      "`cta` is an object of placeholders (e.g. { reason }), never a sentence. `delivery` (PR -> Ship -> Promote track) whenever the work reached a pipeline stage (a PR exists, it was shipped, a channel was promoted): fill the stages that happened, omit it when none apply. " +
      "Offline fallback if the MCP server never connected: node <plugin>/mcp-server/index.js --render-card <payload.json> (same JSON args, relay stdout verbatim).",
    inputSchema: z.object({
      variant: z.enum(CARD_VARIANTS).describe("Card variant by task outcome (rules in the tool description). `released` = channel promotion; ONE card also after a ship in the same run. `ready-files` = `ready` in a project without git repo. `paused` = user pause OR next step is a restart / reboot / usage-limit reset (never analysis/ready/fallback then); pass `pause: { reason }`."),
      summary: z.string().transform(v => clampText(v, SUMMARY_MAX).value)
        .describe("What changed for the user, ≤ 8 words / 60 characters (clamped). No pipeline status (merged, live, version)."),
      answer: z.string().optional().describe("The full answer to the user's question, as markdown (#757), drawn ABOVE the card body. Use it whenever the turn answers a question or the running skill owes a report (root cause with file:line, findings, comparison — GFM pipe tables render as tables). Raw HTML is shown as text; links need http(s)."),
      lang: z.enum(["en", "de"]).default("de").describe("UI language for CTA"),
      cwd: z.string().optional().describe("Working directory of the target repo. Without it PR/commit/branch render as dead text and concept/batch mode state is not read."),
      buildId: z.string().optional().describe("Pre-computed build-ID (from ship_build); skips internal computation."),
      session_id: z.string().optional().describe("Session ID for flag writing"),
      changes: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.object({
          area: z.string().describe("Functional surface the user perceives (e.g. 'Completion card', 'Ship pipeline'), NOT a file path or module."),
          description: z.string().describe("What behaves differently now, in user-domain language."),
        })).optional(),
      ).describe("Top 3 FUNCTIONAL changes as 'area → description': what the user perceives, not which files were edited. Files only when the file IS the deliverable (skill, settings.json, CLAUDE.md, hook script). Bad: 'mcp-server/index.js → renderChanges() angepasst'."),
      tests: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.object({
          method: z.string(),
          result: z.string(),
        })).optional(),
      ).describe("Automated gates that ran, shown under **Geprüft** ('npm test → 1460 grün'). method ≤ 40, result ≤ 60 chars; numbers, not prose. Non-green or skipped gates belong here too."),
      state: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          branch: z.string().optional(),
          worktree: z.boolean().optional(),
          commit: z.string().optional(),
          pushed: z.boolean().optional(),
          pr: z.object({
            number: z.number(),
            title: z.string(),
          }).nullable().optional(),
          merged: z.string().nullable().optional(),
          appStatus: z.enum(["running", "not-started"]).nullable().optional(),
          mode: z.enum(["file-only", "git-no-remote", "git"]).optional().describe("Repo mode from ship_preflight. 'file-only' switches the state line to the files/delivered form."),
          filesModified: z.number().optional().describe("file-only: files changed on disk (replaces the commit count)."),
          delivered: z.string().optional().describe("file-only / no-remote: what left the working tree ('none', 'local-commit-only', ...). Never claim a merge."),
          kept: z.boolean().optional().describe("Ship cleanup skipped - branch + worktree kept for follow-up work (heading becomes '{version} — weiter in `{branch}`?')."),
          deployPending: z.boolean().optional().describe("Out-of-band deploy artifacts (migrations, edge functions) merged but NOT deployed (#243); pair with top-level `deployGate`."),
        }).optional(),
      ).describe("Repository state"),
      cta: z.preprocess(
        ctaInput,
        z.object({
          vOld: z.string().optional(),
          vNew: z.string().optional(),
          bump: z.string().optional(),
          version: z.string().optional(),
          info: z.string().optional(),
          reason: z.string().optional(),
          description: z.string().optional(),
          activity: z.enum(["ship", "promote", "test", "concept", "batch", "analysis", "agents"]).optional().describe("aborted only: the process that was aborted; omit for a generic abort."),
        }).optional(),
      ).describe("CTA placeholders - an OBJECT, e.g. { reason } for aborted, { version } for ship, { description } for test-minimal. A plain string is accepted as { info }."),
      nextStep: z.string().optional().describe("analysis: the ONE step you recommend Claude does next, as the user's instruction ('Bau im Governor eine Summen-Drossel ein.'); the Desktop button sends exactly this text. ship-successful with state.kept: the follow-up on the kept branch."),
      readOnly: z.boolean().optional().describe("analysis: true when this session is read-only (assignment forbids edits): the card then offers no Umsetzen / Empfehlung-umsetzen button, since nothing can be implemented here. Open-point replies (Nachbessern) stay. With no nextStep and no open point the heading states the outcome ('gelesen — nichts offen.') instead of asking — the fit for a pure status relay."),
      userTest: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.string()).optional(),
      ).describe("Manual test steps (test variant only)"),
      userFinalTest: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.union([
          z.string(),
          z.object({
            action: z.string(),
            afterDeployment: z.boolean().optional(),
            optional: z.boolean().optional(),
          }),
        ])).optional(),
      ).describe("Last-step checks automation cannot cover (packaged Electron/Tauri, 3rd-party integrations). Strings for local checks; { action, afterDeployment: true } for items needing deployment first. A plain item is a mandatory user step and turns the card's 🟩 into 👉; { action, optional: true } is a check the user may skip because the work is done and verified (a visual sanity look): it is listed with '(optional)' and keeps 🟩. All variants except test-minimal and test (there: userTest)."),
      open: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.union([
          z.string(),
          z.object({
            text: z.string().describe("The open point as the card shows it."),
            optional: z.boolean().optional().describe("true = only an offer or follow-up the user may ignore (finished work, nothing left to decide): the card and session title stay green (🟩) instead of 👉. Also implied by finding 'out-of-scope' and kind 'cleanup' / 'ship-foreign'. Omit for a real decision the user must take."),
            kind: z.enum(["cleanup", "ship-foreign"]).optional().describe("'ship-foreign' = unshipped work of ANOTHER session or repo (an open PR found by auto-cleanup or an audit; also set repo + pr, ownerSession when list_sessions names the session that built it, dependabot for a Dependabot PR): shown with 🚀, the card draws a Shippen button for it (1-2 items one button each, from 3 one 'Alle shippen'), never Nachbessern. A click goes to the owning session (list_sessions / send_message 'ship'); without an owner it goes onto the ship queue after the user confirms on the card. Dependabot PRs are never part of 'Alle shippen' and never ship unattended. 'cleanup' = a branch / worktree hygiene hint (ship_hygiene's risk / open / openItems carry it; pass them through unchanged): shown with 🧹, not 👉, its reply rides on the card's Aufräumen button, never on Nachbessern, and it never turns a finished card into a your-turn card."),
            finding: z.enum(["in-scope", "out-of-scope"]).optional().describe("Set on a review/QA finding. 'in-scope' = a defect in this diff's own topic: refused on ship-successful (fix it or block the ship). 'out-of-scope' = outside the diff's topic or requirement: may be an open point."),
            reply: z.string().optional().describe("The user's answer if they want this point tackled, written as the user ('Ja, die Änderung bitte auch in X machen.'). For either-or name your recommendation."),
            repo: z.string().optional().describe("With kind 'ship-foreign': the repo the PR lives in (name or owner/name)."),
            pr: z.union([z.string(), z.number()]).transform(String).optional().describe("With kind 'ship-foreign': the PR number."),
            ownerSession: z.string().optional().describe("With kind 'ship-foreign': the session id (list_sessions) that owns the PR's branch; omit when none does."),
            dependabot: z.boolean().optional().describe("With kind 'ship-foreign': a Dependabot PR (never shipped unattended, never part of 'Alle shippen'). Also detected from the text."),
            guide: z.enum(["web", "none"]).optional().describe("'web' = this point is a manual step on a website the user wants walked through (log in, upload, API key, portal setting): the card shows 'Web-Guide starten' for it, whatever the wording. 'none' = no website step is meant, although the point names a key or secret."),
            service: z.string().optional().describe("With guide: the site or service the guide opens (e.g. 'Discord Developer Portal'). Optional; read from text/reply otherwise."),
          }),
        ])).optional(),
      ).describe("Follow-ups that are NOT tests: a decision the user must take, a cleanup, an open question about THIS work. Never another branch, worktree or session (dropped). Never a spawn_task topic (the chip IS the offer). Only what the user deferred or found outside scope - never the obvious next step (ship, push, release, bump, promote — promotion has its own buttons, as an open point its reply would ride on Nachbessern), a generic nudge, or a shortfall of this task (that goes in changes/validation). Default: omit. Manual tests stay in userFinalTest."),
      pending: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.union([
          z.string(),
          z.object({
            name: z.string().describe("What is running, named: agent type ('devops:builder'), workflow name or task label ('npm test'). Never an internal agentId."),
            kind: z.enum(["agent", "task", "workflow"]).optional().describe("'agent' (default) = background subagent; 'task' = backgrounded Bash command; 'workflow' = a Workflow run (counted as its own class, never folded into agents)."),
            doing: z.string().optional().describe("Short description of the work, e.g. 'Farbstil auf Tokens umstellen'."),
          }),
        ])).optional(),
      ).describe("Background work STILL RUNNING at turn end (run_in_background subagents, backgrounded Bash tasks, Workflow runs). MANDATORY when in flight (overrides every variant's heading; stop.flow.guard blocks the turn if missing). Only work really running that you started - NEVER invent an entry (use pendingDismissed otherwise)."),
      linked: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.object({
          id: z.string().optional().describe("Session id 'local_…' from the start_session result."),
          title: z.string().describe("The side session's title as started (no status head)."),
          mode: z.enum(["handoff", "deliver", "independent"]).optional().describe("Marker of its brief: handoff = [devops:handoff] (it ships itself, default) · deliver = [devops:deliver] (it only delivers, you integrate and ship) · independent = no marker and not user_asked."),
          state: z.enum(["running", "waiting", "done", "shipped", "failed"]).optional().describe("running (default) | waiting = needs the user's answer there | done = finished, nothing to ship | shipped | failed."),
          version: z.string().optional().describe("Version it shipped (state shipped)."),
          branch: z.string().optional().describe("Its branch / worktree folder."),
        })).optional(),
      ).describe("Side sessions you started with start_session: one entry each. Marked briefs ([devops:handoff] / [devops:deliver]) set the card (⏳/👉 Linked or Team, Released only when ALL are finished, no Ship for their work); unmarked follow-ups are mode independent: one › line, no status change. Before every render read each running/waiting entry with mcp__ccd_session_mgmt__get_session: a child that finished or shipped (its note may not have arrived yet) is passed as done/shipped + version, never left running."),
      handoff: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          session: z.string().describe("The target session's id 'local_…' you sent the result to (send_message)."),
          title: z.string().describe("Its title (no status head)."),
          ship: z.boolean().optional().describe("true = this turn ALSO has own shippable work: Ship stays beside 'Session öffnen'. Default false: only 'Session öffnen'."),
        }).optional(),
      ).describe("The turn's outcome was handed to an EXISTING session via send_message (not a start_session child — that is `linked`). On a ready card: heading names the hand-off and the button opens that session."),
      continueLocal: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          reason: z.string().describe("Why the rest only works on the person's computer, one short clause in the card's language."),
        }).optional(),
      ).describe("Cloud thread only: the work left over needs the person's computer (app window, sign-in, local files or devices). Push the branch first. The card names the reason and offers 'Lokal weitermachen'."),
      pendingDismissed: z.string().optional().describe("Answer to the pending gate when the listed work is NOT live work of yours: one sentence why (hook-spawned, not mine / already finished, output checked). Only after checking the task output; accepted once. NEVER to hide running work."),
      concept: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.union([
          z.enum(["waiting", "iterating", "implementing"]),
          z.object({
            phase: z.enum(["waiting", "iterating", "implementing"]).optional().describe("'waiting' (default) = page open, next step is the user's submission; 'iterating' = next iteration being produced; 'implementing' = an implement submission is executing."),
            url: z.string().optional().describe("Override for the page URL (shown only while 'waiting'). Normally not needed: with `cwd` the card reads it from the concept's state file; with several open concepts pass it, so the card links this one. A bridge-root or other-path url on the bridge's port is replaced by the active page's url."),
          }),
        ]).optional(),
      ).describe("A /auto-concept page is OPEN at turn end. Replaces every variant's CTA and outranks `pending`. Real background work still goes into `pending`; bridge server, pulser and waker are infrastructure - NEVER in `pending`. Pass `cwd` too."),
      preview: z.string().optional().describe("http(s) URL of a page Claude built or served for the user to open and try (demo, example, preview). Drawn as the card's clickable context line, like the concept page link. Pair with variant `test`."),
      pause: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          reason: z.enum(["restart", "reboot", "usage-reset", "user", "thread"]).optional().describe("What unblocks the work: restart Claude Code (new plugin/MCP version, settings change) · reboot the machine · wait for usage-limit reset · 'thread' = another project thread does the rest, the person has nothing to do · 'user' (default) = user paused it."),
          resetAt: z.string().optional().describe("usage-reset only: when the limit resets, as the user reads it ('23:40', 'Mo 09:00')."),
        }).optional(),
      ).describe("paused variant only: why the work stops (#583). Omit for a plain user pause."),
      deployGate: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.union([
          z.string(),
          z.object({
            artifact: z.string().describe("Out-of-band deploy artifact path, e.g. 'supabase/migrations/1.sql'."),
            kind: z.string().optional().describe("'migration', 'function' or 'infra'."),
            action: z.string().optional().describe("The deploy action still required, e.g. 'apply_migration'."),
          }),
        ])).optional(),
      ).describe("Out-of-band deploy gate (#243): artifacts a merge did NOT deploy (DB migrations, edge functions), so NOT live yet. Pair with state.deployPending. Not for test-minimal/test. Fill from ship_preflight.outOfBandDeploys."),
      validation: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.array(z.object({
          requirement: z.string().describe("A requirement / acceptance criterion, in user-domain language."),
          status: z.enum(["met", "partial", "unmet"]).optional().describe("Whether this change satisfies the requirement."),
          evidence: z.string().optional().describe("How you CONFIRMED it (the proving test, observed behaviour) - not a restatement."),
          waitsOn: z.enum(["user", "deploy", "external", "pending"]).optional().describe("Only for a partial/unmet requirement Claude CANNOT close: user = only the user can do it (decide, approve, manual setup - not verifying what you built: that is met + userTest) · deploy = verifiable only after ship/deploy/restart · external = third party · pending = your own background work still running. Needs `evidence`. Without waitsOn a partial/unmet item is YOUR gap (blocks the turn and ship_release)."),
        })).optional(),
      ).describe("V&V gate (“did we build the RIGHT thing”). REQUIRED for any turn that changed source code: map each requirement / acceptance criterion to how the change meets it and how you confirmed it; a code-change card without it is blocked once. Pure refactor: one item stating the intent and how behaviour was kept equivalent. status is REQUIRED. met = delivered, even if only the user can verify it: the user's check goes to userTest/userFinalTest. Close every gap you can before rendering."),
      verification: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          skipped: z.boolean().describe("true = you deliberately did not run the Light check (browser check / passing test run)."),
          reason: z.string().optional().describe("One line: why verification is impossible here. Required with skipped: true."),
        }).optional(),
      ).describe("Deliberate verification skip (#612). If code changed but no matching Light check ran, the card is refused once: run the check, or pass { skipped: true, reason }. Never write the reason as prose below the card."),
      delivery: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          pr: z.object({ number: z.number(), title: z.string() }).nullable().optional().describe("PR for this work, or null for a direct commit."),
          ship: z.object({
            version: z.string(),
            base: z.string().optional(),
            tag: z.string().nullable().optional().describe("The ring tag the ship created (ship_run / ship_release result `tag`). null = merged WITHOUT a tag (`tagSkipped`, e.g. bump none): the heading says no release tag and nothing to promote, never 'Released Alpha' (#1356). Omit when unknown."),
            tagSkipReason: z.string().optional().describe("With tag: null — the result's `tagSkipReason` (or `tagWarning`), shown as the card's context line."),
            components: z.array(z.object({
              name: z.string().describe("Display name, e.g. 'Desktop app'."),
              version: z.string().describe("The component's own version."),
              tag: z.string().optional().describe("Release tag, e.g. 'desktop-v0.10.0'."),
              channel: z.string().optional().describe("Release channel, e.g. 'alpha'."),
              root: z.boolean().optional().describe("true = the repo's root/web app. With no root entry the card omits root version and Build-ID."),
            })).optional().describe("Multi-app repos (#695): components this ship released; omit for a single-app repo."),
          }).nullable().optional().describe("Ship stage: version merged to `base`. null = not shipped yet."),
          promote: z.object({
            channels: z.object({ alpha: z.string().nullable().optional(), beta: z.string().nullable().optional(), stable: z.string().nullable().optional() }).describe("Version each channel serves now (pass latest beta and stable too); null = no tag yet."),
            current: z.enum(["alpha", "beta", "stable"]).optional().describe("Channel this turn landed on."),
            fastTrack: z.boolean().optional().describe("alpha→stable direct: beta shows as skipped."),
            betaLag: z.object({ versions: z.number(), days: z.number().optional() }).optional().describe("How far beta trails the highest channel (git ls-remote --tags)."),
            stableLag: z.object({ versions: z.number(), days: z.number().optional() }).optional().describe("How far stable trails the highest channel (git ls-remote --tags)."),
          }).nullable().optional().describe("Promote stage: alpha→beta→stable ladder. null = not promoted yet."),
        }).optional(),
      ).describe("Delivery track (ready / ship-successful / released): PR → Ship → Promote showing WHERE this turn sits. Populate the stages that happened; leave later ones null/absent."),
      promotion: z.preprocess(
        v => typeof v === 'string' ? tryParse(v) : v,
        z.object({
          from: z.enum(["alpha", "beta"]).optional(),
          to: z.enum(["beta", "stable"]).optional().describe("Target channel (beta = PROMOTED, stable = RELEASED)."),
          sha: z.string().optional().describe("Commit SHA the tags point at."),
          tags: z.array(z.string()).optional().describe("Tags pushed by ship_promote, e.g. ['stable/v0.117.0']."),
          release: z.boolean().optional().describe("A GitHub Release exists (stable only)."),
          fastTrack: z.boolean().optional(),
        }).optional(),
      ).describe("Promotion facts (released variant): populate from the ship_promote result."),
    }),
  },
  async (params) => {
    sanitizeSessionId(params);
    withDetectedRepoMode(params);
    dropShippedConceptWait(params);
    // A user's own check is no requirement of the feature (#643): before the
    // pregate and the render, so neither counts it as a gap.
    validationGaps.rerouteUserChecks(params);
    const localShip = localShipInstruction(params);
    if (localShip) return { content: [{ type: 'text', text: localShip }] };
    // stop.flow.guard's payload gates, before anything renders — a refused
    // call costs one short tool result instead of a second card + widget
    // (hooks/lib/card-pregate.js). The Stop gate itself is unchanged.
    const unnamedOffer = offerRefusal(params);
    if (unnamedOffer) return { isError: true, content: [{ type: 'text', text: unnamedOffer }] };
    const pre = cardPregate.check(params);
    if (pre.refuse) return { isError: true, content: [{ type: 'text', text: pre.text }] };
    let cardMarkdown = buildCompletionCard(params);
    // d-enforce: over-long points are refused once per turn, then clamped.
    const tooLong = pointsRefusal(params, params._cardModel && params._cardModel.pointsOver);
    if (tooLong) return { isError: true, content: [{ type: 'text', text: tooLong }] };
    const dismissTrace = pendingDismissTrace(pre.dismissed, params);
    if (dismissTrace) cardMarkdown += '\n\n' + dismissTrace;
    const titleNote = sessionTitleNote(params);
    const actionsNote = ctaActionsNote(params);
    const archiveNote = sessionArchiveNote(params, actionsNote);
    // A minimal widget leaves points and buttons to the band, which reads them
    // from the result text: the full card data rides as its own block.
    const dataBlock = params._cardMinimal ? cardDataBlock(params._cardModel, params._repoUrl || '') : '';

    return { content: cardResultBlocks(cardMarkdown, titleNote, actionsNote, archiveNote, [openDropNote(params), openRefuseNote(params), params._small ? cardSizeLib.smallNote(params) : ''].filter(Boolean).join("\n"), dataBlock, { thread: isThreadCard(params), statusNote: isThreadCard(params) ? coordinatorStatusInstruction(coordinatorSession(params.session_id, params.cwd)) : '', resolveNote: threadResolveNote(params), decisionNote: threadDecisionNote(params), threadWidget: isThreadCard(params) ? threadCardWidget(params._cardModel || null, params._repoUrl || '') : null }) };
  }
);

// Exported for unit tests — the usage meter is pure and worth asserting on
// directly (column grid, bar semantics) without driving the whole card.
/** One dim trace line naming the open work the card dismissed and why (#807). */
function pendingDismissTrace(names, params) {
  const reason = pendingDismissedReason(params);
  if (!reason || !Array.isArray(names) || names.length === 0) return '';
  return `*Nicht als laufend gezählt: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` +${names.length - 3}` : ''} — ${reason}*`;
}

function pendingDismissedReason(p) {
  const r = p && typeof p.pendingDismissed === 'string' ? p.pendingDismissed.trim() : '';
  return r.length >= 20 ? r : '';
}

export {
  insideWorkTree, withDetectedRepoMode, pendingDismissTrace,
  renderBar, renderUsageLine, formatResetShort, renderUsageMeter, renderUsageMeterForCard, classifyBudget, deltasOf, computeDelta, fiveHourView, usagePlanId,
  buildBudgetModel, renderBudgetLineMd, sanitizeSessionId, buildResultLines, buildEvidencePosts, renderPipelineLine, buildChannelLadder, renderChannelLadderMd,
  ctaInput, resolveCardKey, sessionArchiveNote, buildDecisionBlock, buildCardModel, sessionFileCandidates, readSessionFlagRaw,
  openQuestionOf, localShipInstruction, hasUncommittedWork, heldShipForeign, renderExpiredNote, formatLastReading, cardHead, outcomeTitlePrefix, HEADINGS,
};

// --- Tool groups: ship pipeline + issue matching ---
//
// Imported on their own and registered before connect (the tool list must be
// complete at initialize). A group whose module fails to load is reported in
// health_check and the crash log; the card tools above are unaffected.

let issueGroup = null;
try {
  const ship = await import("./ship/server.js");
  const shipOpts = process.env.VITEST && process.env.DOTCLAUDE_SHIP_CLI_TEST ? { cliPath: process.env.DOTCLAUDE_SHIP_CLI_TEST } : {};
  const { registered, failed } = await ship.registerShipTools(server, shipOpts);
  toolGroups.ship = failed.length ? { registered, failed } : "ok";
  for (const f of failed) logGroupFailure(`ship tool ${f.name}`, f.error);
} catch (e) {
  toolGroups.ship = { error: e && e.message };
  logGroupFailure("ship tools", e);
}
try {
  issueGroup = await import("./issues/server.js");
  issueGroup.registerIssueTools(server, z);
  toolGroups.issues = "ok";
} catch (e) {
  toolGroups.issues = { error: e && e.message };
  issueGroup = null;
  logGroupFailure("issue tools", e);
}

function logGroupFailure(what, e) {
  console.error(`[${SERVER_NAME}-mcp] ${what} unavailable:`, e && e.message ? e.message : e);
}

// ---------------------------------------------------------------------------
// Start — connect FIRST, then everything else (#324 boot discipline)
// ---------------------------------------------------------------------------

const transport = new StdioServerTransport();
try {
  await server.connect(transport);
} catch (e) {
  // A hung server is worse than an absent one: Claude Code waits out the full
  // connect window before it gives up. Fail loud and fast instead.
  console.error(`[${SERVER_NAME}-mcp] connect failed:`, e && e.message);
  process.exit(1);
}
bootMs = Math.round(process.uptime() * 1000);
// AUD-C011: the heartbeat the hooks read (card-guard, stop.flow.guard,
// post.flow.completion) — lost in #93, so every hook called this live server
// "dead" and steered the model to the offline renderer. Same call as the ship
// and issues servers. Not under vitest: the card tests import this module,
// and a worker must not register itself (or its SIGINT exit) as the server.
if (!process.env.VITEST) registerHeartbeat(SERVER_NAME);
// Keep serving through stray errors; end only on stdin close / signal, and
// take every child process tree (a running ship step) down with us.
if (!process.env.VITEST) installProcessGuards({ onShutdown: killAllChildrenSync });
if (issueGroup && !process.env.VITEST) {
  try { issueGroup.startIssueWarmup(); } catch (e) { logGroupFailure("issue warm-up", e); }
}
// Pull this version's card client into jsDelivr's cache now, in the
// background, so the first Desktop card does not hit the cold-tag 503
// (card-widget.js#warmCardClient). Never awaited, never fatal.
if (!process.env.VITEST) warmCardClient().catch(() => {});
console.error(`[${SERVER_NAME}-mcp] Server started on stdio (boot ${bootMs}ms)`);
