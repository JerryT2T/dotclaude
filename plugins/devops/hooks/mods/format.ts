/**
 * Pure, deterministic text for the devops mods: no `$`, no clock, no model.
 * Every number shown comes from the arguments (engine events or files the
 * plugin's scripts already write), never from memory.
 */
import type { AgentRow, Benefit, Budget, CardButton, CardView, CleanupHistory, Echo, Health, Hygiene, InfoData, Overhead, PcSide, PcUsage, PlanStep, Progress, RunMarker, Ships, ShipView, TokenShare } from '../../types/index'

export const LONG_RUN_MS = 120_000

/** "42 s", "3 m 05 s", "1 h 02 m". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} m ${String(s % 60).padStart(2, '0')} s`
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} m`
}

/**
 * A background task's notification as the engine delivers it
 * (`<task-notification>` with `<tool-use-id>`, `<status>`, `<summary>`).
 * Null for any other text. Pure parsing, nothing inferred.
 */
export function taskNotice(text: string): { toolUseId: string; status: string; summary: string } | null {
  if (typeof text !== 'string' || !text.includes('<task-notification>')) return null
  const tag = (name: string) => {
    const m = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))
    return m ? m[1].trim() : ''
  }
  const toolUseId = tag('tool-use-id')
  if (!toolUseId) return null
  return { toolUseId, status: tag('status'), summary: tag('summary') }
}

/** One pane row: status, type, model, elapsed, description; `count` = an optional "×n" column. */
export function agentRow(a: AgentRow, now: number, count = ''): string {
  const end = typeof a.endedAt === 'number' ? a.endedAt : now
  const model = a.model ? ` · ${a.model}` : ''
  return `${a.status.padEnd(9)} ${count}${a.type}${model} · ${elapsed(end - a.startedAt)} · ${a.description}`
}

/**
 * Pane rows with content-equal rows (same status, type, model and description) merged into
 * one, which carries the latest run's elapsed time and a "×n" marker. The marker is its own
 * fixed-width column after the status, present on every row once any row is merged, so the
 * columns stay aligned. Order: where each group first appeared.
 */
export function agentRows(list: readonly AgentRow[], now: number): Array<{ text: string; isDone: boolean }> {
  const groups: Array<{ key: string; row: AgentRow; count: number }> = []
  for (const a of list) {
    const key = [a.status, a.type, a.model, a.description].join('\u0000')
    const g = groups.find(x => x.key === key)
    if (g) {
      g.count++
      g.row = a
    } else groups.push({ key, row: a, count: 1 })
  }
  const width = Math.max(...groups.map(g => (g.count > 1 ? `×${g.count}`.length : 0)), 0)
  return groups.map(g => {
    const mark = width ? `${g.count > 1 ? `×${g.count}` : ''}`.padEnd(width) + ' ' : ''
    return { text: agentRow(g.row, now, mark), isDone: typeof g.row.endedAt === 'number' }
  })
}

/** A background Bash run that is one of the concept page's own watchers (waker, pulser, bridge server). */
export function isWatcherCommand(command: unknown): boolean {
  return typeof command === 'string' && /concept-(watch|tick)\.js|concept-server\.py/.test(command)
}

/** A task notification's status that means the run failed (a watcher toasts only then). */
export function isFailedStatus(status: string): boolean {
  return /fail|error|kill|crash/i.test(status || '')
}

/** Passive Spike 1: a main turn that starts after this long without one is measured. */
export const SPIKE_PAUSE_MS = 50 * 60_000

/**
 * One row of ~/.claude/devops-mods-spike.jsonl for the first request of a main turn that
 * followed a pause of `gapMs`: the share of its prompt the cache served (read / all input).
 * Pass = ≥ 0.95 (docs/dev/mods.md § Spike 1). No model call: the usage is the turn's own.
 */
export function passiveSpikeRow(
  gapMs: number,
  usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number; model?: string },
  budget: Budget | null,
  ts: number,
): Record<string, unknown> {
  const read = usage.cache_read_input_tokens || 0
  const write = usage.cache_creation_input_tokens || 0
  const input = usage.input_tokens || 0
  const all = read + write + input
  const share = all ? Math.round((read / all) * 1000) / 1000 : null
  return {
    ts: new Date(ts).toISOString(),
    mode: 'passive',
    pause_min: Math.round(gapMs / 60_000),
    model: usage.model || null,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    input_tokens: input,
    output_tokens: usage.output_tokens || 0,
    cache_read_share: share,
    pass: share === null ? null : share >= 0.95,
    five_hour: budget ? budget.fiveHour : null,
    weekly: budget ? budget.weekly : null,
  }
}

/** The budget from one `session.measure` (or `$.session.usage()`) reading. */
export function budgetFrom(m: {
  context?: { percent?: number; tokens?: number; window?: number }
  rateLimits?: ReadonlyArray<{ kind: string; percentUsed: number; resetsAt?: string }>
}): Budget {
  const limits = Array.isArray(m.rateLimits) ? m.rateLimits : []
  const find = (kind: string) => limits.find(l => l && l.kind === kind)
  const pct = (kind: string) => {
    const r = find(kind)
    return r && Number.isFinite(r.percentUsed) ? Math.round(r.percentUsed) : null
  }
  const reset = (kind: string) => {
    const r = find(kind)
    const t = r && r.resetsAt ? Date.parse(r.resetsAt) : NaN
    return Number.isFinite(t) ? t : null
  }
  const ctx = m.context && Number.isFinite(m.context.percent) ? Math.round(m.context.percent as number) : null
  // A Fable kind in the engine's rate limits, should one ever be reported (none is known today: usage-live.json carries it).
  const fableKind = limits.map(l => (l && typeof l.kind === 'string' ? l.kind : '')).find(k => /fable/i.test(k)) || ''
  return {
    fiveHour: pct('five_hour'),
    weekly: pct('seven_day'),
    context: ctx,
    fiveHourResetsAt: reset('five_hour'),
    weeklyResetsAt: reset('seven_day'),
    fable: fableKind ? pct(fableKind) : null,
    fableResetsAt: fableKind ? reset(fableKind) : null,
    contextTokens: m.context && Number.isFinite(m.context.tokens) ? (m.context.tokens as number) : null,
    contextWindow: m.context && Number.isFinite(m.context.window) ? (m.context.window as number) : null,
  }
}

const LIVE_STALE_MS = 3 * 60 * 60 * 1000

/**
 * The scoped Fable share from the parsed `~/.claude/usage-live.json` (hooks/lib/budget.js: `scoped[]`, name `Fable`).
 * Robust like the other windows: anything missing, malformed, expired (its reset passed) or an old unreset reading
 * is no reading (null), never a wrong one; never throws.
 */
export function fableFromLive(live: unknown, nowMs: number): { pct: number; resetsAt: number | null } | null {
  try {
    const o = live as { timestamp?: unknown; scoped?: unknown } | null
    if (!o || typeof o !== 'object' || !Array.isArray(o.scoped)) return null
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
    if (!Number.isFinite(ts)) return null
    const l = (o.scoped as Array<{ name?: unknown; pct?: unknown; resetInMinutes?: unknown } | null>).find(x => x && x.name === 'Fable' && typeof x.pct === 'number' && Number.isFinite(x.pct))
    if (!l) return null
    const pct = Math.round(l.pct as number)
    if (pct <= 0 || pct > 100) return null
    const reset = typeof l.resetInMinutes === 'number' && Number.isFinite(l.resetInMinutes) ? l.resetInMinutes : null
    if (reset == null) return nowMs - ts > LIVE_STALE_MS ? null : { pct, resetsAt: null }
    const resetsAt = ts + reset * 60_000
    return nowMs > resetsAt ? null : { pct, resetsAt }
  } catch {
    return null
  }
}

const LIVE_WINDOW_FRESH_MS = 15 * 60 * 1000
const WK_MS = 7 * 24 * 60 * 60 * 1000

/**
 * #1204: a window past its reset is 0 % used, not "no data". The weekly window rolls on by whole weeks, so its new
 * reset is known; the 5-hour window starts only with the next request, so its reset stays unknown.
 */
export function rollBudget(b: Budget | null, nowMs: number): Budget | null {
  if (!b) return b
  const out: Budget = { ...b }
  if (typeof out.weekly === 'number' && typeof out.weeklyResetsAt === 'number' && out.weeklyResetsAt <= nowMs) {
    let t = out.weeklyResetsAt
    while (t <= nowMs) t += WK_MS
    out.weekly = 0
    out.weeklyResetsAt = t
  }
  if (typeof out.fiveHour === 'number' && typeof out.fiveHourResetsAt === 'number' && out.fiveHourResetsAt <= nowMs) {
    out.fiveHour = 0
    out.fiveHourResetsAt = null
  }
  return out
}

/**
 * plan.js `sessionDelivered`, mirrored: a usage-live `session` is a real 5-hour window only with a percent AND a reset
 * or usage above 0. The usage mapper writes an absent window as `{ pct: 0, resetInMinutes: null }`.
 */
function liveSessionDelivered(session: unknown): boolean {
  const s = session as { pct?: unknown; resetInMinutes?: unknown } | null
  if (!s || typeof s !== 'object' || typeof s.pct !== 'number' || !Number.isFinite(s.pct)) return false
  return (typeof s.resetInMinutes === 'number' && Number.isFinite(s.resetInMinutes)) || s.pct > 0
}

/**
 * plan.js `fiveHourWindow` state 'none', mirrored: usage-live.json holds a `session` that is no delivered window and the
 * account never had one (`fiveHourSeen` not true), so no 5-hour limit exists (a verified Ultra plan). The data decides,
 * never the plan name. A missing file or `session` is unknown (false): the band keeps its "–" bar. Never throws.
 */
export function fiveHourNoneFromLive(live: unknown): boolean {
  try {
    const o = live as { session?: unknown; fiveHourSeen?: unknown } | null
    if (!o || typeof o !== 'object' || !('session' in o)) return false
    return !liveSessionDelivered(o.session) && o.fiveHourSeen !== true
  } catch {
    return false
  }
}

/**
 * #1204: the Wk / 5h windows from the parsed `~/.claude/usage-live.json` (`weekly`, `session` = 5 h).
 * #1310: the weekly reading counts until its known reset, like Fable (`fableFromLive`): a weekly percentage only grows
 * inside its window, so an older reading is a lower bound, never a wrong one; without a reset it counts for 3 h. On
 * Desktop no statusLine rewrites the file regularly, so a 15-min rule left the Wk bar empty while Fable showed. The
 * 5-hour window keeps the short freshness rule (≤ 15 min). Anything missing or malformed is no reading (null); never
 * throws.
 */
export function windowsFromLive(live: unknown, nowMs: number): Pick<Budget, 'weekly' | 'weeklyResetsAt' | 'fiveHour' | 'fiveHourResetsAt'> | null {
  try {
    const o = live as { timestamp?: unknown; weekly?: unknown; session?: unknown; fiveHourSeen?: unknown } | null
    if (!o || typeof o !== 'object') return null
    const ts = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
    if (!Number.isFinite(ts) || ts - nowMs > LIVE_WINDOW_FRESH_MS) return null
    const fresh = nowMs - ts <= LIVE_WINDOW_FRESH_MS
    const none = { pct: null, resetsAt: null }
    const win = (w: unknown): { pct: number | null; resetsAt: number | null } => {
      const x = w as { pct?: unknown; resetInMinutes?: unknown } | null
      if (!x || typeof x !== 'object' || typeof x.pct !== 'number' || !Number.isFinite(x.pct)) return none
      const r = typeof x.resetInMinutes === 'number' && Number.isFinite(x.resetInMinutes) ? ts + x.resetInMinutes * 60_000 : null
      return { pct: Math.max(0, Math.min(100, Math.round(x.pct))), resetsAt: r }
    }
    let wk = win(o.weekly)
    // A fresh file may roll a passed reset to 0 % (budgetFromLive → rollBudget); an older one only counts before it.
    if (!fresh && wk.pct != null && (wk.resetsAt == null ? nowMs - ts > LIVE_STALE_MS : nowMs >= wk.resetsAt)) wk = none
    // plan.js fiveHourWindow: a delivered window is used, an idle one (seen before) reads 0 %, none is no reading.
    const fh = !fresh ? none : liveSessionDelivered(o.session) ? win(o.session) : o.fiveHourSeen === true ? { pct: 0, resetsAt: null } : none
    if (wk.pct == null && fh.pct == null) return null
    return { weekly: wk.pct, weeklyResetsAt: wk.resetsAt, fiveHour: fh.pct, fiveHourResetsAt: fh.resetsAt }
  } catch {
    return null
  }
}

/** #1204: the stored windows the band can draw as they are: a number whose reset has not passed. */
export function bandWindowsCurrent(b: Budget | null, nowMs: number): { weekly: boolean; fiveHour: boolean } {
  const cur = (pct: number | null | undefined, r: number | null | undefined) => typeof pct === 'number' && Number.isFinite(pct) && !(typeof r === 'number' && r <= nowMs)
  return { weekly: !!b && cur(b.weekly, b.weeklyResetsAt), fiveHour: !!b && cur(b.fiveHour, b.fiveHourResetsAt) }
}

/**
 * #1204: the budget the band draws. A current stored window stays; a missing one or one past its reset comes from a
 * usage-live.json reading (`windowsFromLive`; right after a resume `$.session.usage()` is empty until the first API answer), else a window
 * past its reset reads 0 % (rolled over) and a missing one stays empty (the "–" bar).
 */
export function budgetForBand(b: Budget | null, live: unknown, nowMs: number): Budget | null {
  // A reading of usage-live.json taken after this session's last own measure is the newer truth: the session's stored
  // budget freezes while it idles (an idle session's Home showed 16 % / 11 % while the app said 17 % / 14 %, after an
  // out-of-cycle reset, 2026-12-12), and the file is refreshed machine-wide (scraper, other sessions).
  const newer = liveIsNewer(b, live)
  const cur = newer ? { weekly: false, fiveHour: false } : bandWindowsCurrent(b, nowMs)
  if (cur.weekly && cur.fiveHour) return rollBudget(b, nowMs)
  let out = budgetFromLive(b, cur, live, nowMs)
  if (newer && out) {
    const f = fableFromLive(live, nowMs)
    out = { ...out, fable: f ? f.pct : null, fableResetsAt: f ? f.resetsAt : null }
  }
  // No 5-hour window on this account (plan.js 'none'): the band draws no 5h bar instead of an empty "–" one.
  if (typeof (out ? out.fiveHour : null) !== 'number' && fiveHourNoneFromLive(live)) return { ...(out || { fiveHour: null, weekly: null, context: null }), fiveHourNone: true }
  return out
}

/** The usage-live.json reading was taken after the stored budget's own measure (`measuredAt`); unknown either way → false. */
export function liveIsNewer(b: Budget | null, live: unknown): boolean {
  const at = b && typeof b.measuredAt === 'number' && Number.isFinite(b.measuredAt) ? b.measuredAt : null
  if (at == null || !live || typeof live !== 'object') return false
  const ts = Date.parse(String((live as { timestamp?: unknown }).timestamp || ''))
  return Number.isFinite(ts) && ts > at
}

function budgetFromLive(b: Budget | null, cur: { weekly: boolean; fiveHour: boolean }, live: unknown, nowMs: number): Budget | null {
  const rolled = rollBudget(b, nowMs)
  const l = windowsFromLive(live, nowMs)
  if (!l) return rolled
  const base: Budget = rolled || { fiveHour: null, weekly: null, context: null }
  const lr = rollBudget({ ...base, ...l }, nowMs) as Budget
  const out: Budget = { ...base }
  if (!cur.weekly && typeof lr.weekly === 'number') {
    out.weekly = lr.weekly
    out.weeklyResetsAt = lr.weeklyResetsAt
  }
  if (!cur.fiveHour && typeof lr.fiveHour === 'number') {
    out.fiveHour = lr.fiveHour
    out.fiveHourResetsAt = lr.fiveHourResetsAt
  }
  return out
}

// --- Budget bars: the completion card's rules (mcp-server/index.js § 2.4), mirrored. ---
// Bar = time elapsed in the window, marker = usage, marker colour = usage ahead of time.
// 5h shows from 50 % used or 1 h before reset; Wk once usage is > 10 pp ahead of time
// or in the last 24 h before reset; context sits dim at the end from CONTEXT_SHOW_PERCENT.

const WINDOW_5H_MIN = 300
const WINDOW_WK_MIN = 7 * 1440
const WEEKLY_SHOW_BEFORE_RESET_MIN = 1440
export const CONTEXT_SHOW_PERCENT = 50
export const BUDGET_BAR_WIDTH = 14

export type BudgetBar = {
  label: '5h' | 'Wk' | 'Fb'
  pct: number
  elapsedPct: number
  /** Pace verdict: yellow / red = ahead of time, mint / green = clearly behind it (budget left unused). */
  level: 'white' | 'yellow' | 'red' | 'mint' | 'green'
  watermark: string
  /** Hours-only reset text for the narrow band bar ("19 h", "45 m"); the full text stays in `watermark` / the alt. */
  short?: string
  /** No data for this window: the bar is drawn empty with a "–" watermark and no usage marker. */
  empty?: boolean
}

function clampPct(v: number): number {
  return Math.max(0, Math.min(100, Number(v) || 0))
}

function elapsedOf(resetMinutes: number | null, windowMin: number): number {
  return resetMinutes != null ? ((windowMin - resetMinutes) / windowMin) * 100 : 0
}

/**
 * A used-up window (≥ 100 %) is red whatever the pace, unless its reset is this close: the tolerance logic only applies
 * there (and below 100 %). Weekly windows: 3 h; the 5-hour window: 1 h (its own "near reset").
 */
export const EXHAUSTED_NEAR_RESET_MIN = { week: 180, fiveHour: 60 } as const

export function markerLevel(pct: number, elapsedPct: number, resetMinutes?: number | null, windowMin: number = WINDOW_WK_MIN): BudgetBar['level'] {
  if (resetMinutes !== undefined && pct >= 100) {
    const near = windowMin <= WINDOW_5H_MIN ? EXHAUSTED_NEAR_RESET_MIN.fiveHour : EXHAUSTED_NEAR_RESET_MIN.week
    if (resetMinutes == null || resetMinutes > near) return 'red'
  }
  if (resetMinutes === null) return 'white' // no reset known: no pace verdict
  const diff = pct - elapsedPct
  if (diff > 25) return 'red'
  if (diff > 10) return 'yellow'
  // Behind the pace counts the same, but only from the window's second half: early in the week a low usage says nothing.
  if (resetMinutes != null && resetMinutes <= windowMin / 2) {
    if (-diff > 25) return 'green'
    if (-diff > 10) return 'mint'
  }
  return 'white'
}

/** "3 h 39 m" / "6 d 20 h" — the watermark inside a bar. */
export function formatResetSpaced(minutes: number | null): string {
  if (minutes == null || !Number.isFinite(minutes)) return '—'
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h`
  return `${Math.floor(minutes / 60)} h ${minutes % 60} m`
}

/** "6 d" / "19 h" / "45 m" / "–": the reset watermark of the half-width band bar (the largest unit only). */
export function formatResetShort(minutes: number | null): string {
  if (minutes == null || !Number.isFinite(minutes)) return '–'
  if (minutes >= 1440) return `${Math.floor(minutes / 1440)} d`
  if (minutes >= 60) return `${Math.floor(minutes / 60)} h`
  return `${Math.max(0, Math.floor(minutes))} m`
}

/**
 * The status row's bars (Desktop band): Wk, Fb (only while the Fable counter exists), 5h (only on an account that has a
 * 5-hour window), no due-rules. A window without data is an empty bar with a "–" watermark, drawn in the same style.
 */
export function bandBars(b: Budget | null, now: number): BudgetBar[] {
  const minsTo = (t: number | null | undefined) => (typeof t === 'number' ? Math.max(0, Math.round((t - now) / 60_000)) : null)
  const make = (label: BudgetBar['label'], pct: number | null | undefined, resetsAt: number | null | undefined, windowMin: number): BudgetBar => {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return { label, pct: 0, elapsedPct: 0, level: 'white', watermark: '–', short: '–', empty: true }
    const r = minsTo(resetsAt)
    const e = elapsedOf(r, windowMin)
    return { label, pct, elapsedPct: e, level: markerLevel(pct, e, r, windowMin), watermark: formatResetSpaced(r), short: formatResetShort(r) }
  }
  const bars = [make('Wk', b?.weekly, b?.weeklyResetsAt, WINDOW_WK_MIN)]
  if (b && typeof b.fable === 'number' && b.fable > 0) bars.push(make('Fb', b.fable, b.fableResetsAt, WINDOW_WK_MIN))
  // An account without a 5-hour window (plan.js 'none', e.g. a verified Ultra plan) gets no 5h bar at all.
  if (!(b && b.fiveHourNone === true && typeof b.fiveHour !== 'number')) bars.push(make('5h', b?.fiveHour, b?.fiveHourResetsAt, WINDOW_5H_MIN))
  return bars
}

/** The bars the card would draw for this budget at `now`; empty when every window is omitted. */
export function budgetBars(b: Budget | null, now: number): BudgetBar[] {
  if (!b) return []
  const minsTo = (t: number | null | undefined) => (typeof t === 'number' ? Math.max(0, Math.round((t - now) / 60_000)) : null)
  const bars: BudgetBar[] = []
  // Order everywhere: Wk, Fable, 5h (the Fable share is a scoped counter inside the week).
  const weekly = (label: 'Wk' | 'Fb', pct: number | null | undefined, resetsAt: number | null | undefined) => {
    if (typeof pct !== 'number' || !Number.isFinite(pct)) return
    const r = minsTo(resetsAt)
    const e = elapsedOf(r, WINDOW_WK_MIN)
    const level = markerLevel(pct, e, r, WINDOW_WK_MIN)
    if (r != null && (level !== 'white' || r <= WEEKLY_SHOW_BEFORE_RESET_MIN)) {
      bars.push({ label, pct, elapsedPct: e, level, watermark: formatResetSpaced(r) })
    }
  }
  weekly('Wk', b.weekly, b.weeklyResetsAt)
  if (typeof b.fable === 'number' && b.fable > 0) weekly('Fb', b.fable, b.fableResetsAt)
  if (b.fiveHour !== null) {
    const r = minsTo(b.fiveHourResetsAt)
    const e = elapsedOf(r, WINDOW_5H_MIN)
    if (!(b.fiveHour < 50 && (r == null || r > 60))) {
      bars.push({ label: '5h', pct: b.fiveHour, elapsedPct: e, level: markerLevel(b.fiveHour, e, r, WINDOW_5H_MIN), watermark: formatResetSpaced(r) })
    }
  }
  return bars
}

/**
 * The Desktop band's bars: the compact bandBars drawing, but only the windows budgetBars finds relevant right now (the
 * completion card's rule: Wk/Fb when the marker is not white or the reset is near, 5h from 50 % or within 60 min of its
 * reset). None relevant: none drawn. Home keeps bandBars (all bars, always).
 */
export function bandBarsRelevant(b: Budget | null, now: number): BudgetBar[] {
  const keep = new Set(budgetBars(b, now).map(x => x.label))
  return bandBars(b, now).filter(x => keep.has(x.label))
}

/**
 * Terminal glyph bar: ▰ time elapsed · │ usage marker with its number right behind it · ▱ time left (the card's terminal
 * fallback). "│45% ▱▱": no space before the sign, one after it (owner, concept 20261222-1145-nutzungsbalken-lesbar).
 */
export function budgetGlyphBar(pct: number, elapsedPct: number, width = BUDGET_BAR_WIDTH): string {
  const usagePos = Math.min(width - 1, Math.round((clampPct(pct) / 100) * width))
  const elapsedEnd = Math.round((clampPct(elapsedPct) / 100) * width)
  let bar = ''
  for (let i = 0; i < width; i++) bar += i === usagePos ? `│${Math.round(pct)}% ` : i < elapsedEnd ? '▰' : '▱'
  return bar.trimEnd()
}

// fill: the elapsed-time lilac, kept dark so the usage marker and its glow stay the loudest part (owner, 2026-12-22).
const BAR = { w: 220, h: 12, track: '#2b2d3a', fill: '#2f3558', clock: '#8089b8', outline: '#1c1d26', white: '#ffffff', yellow: '#e6c36a', red: '#e07a7a', mint: '#b8e6c4', green: '#7bc98f' }

/**
 * The pace signal of one bar ("Schimmer"): the gap between the usage marker and the time edge glows in the level's colour,
 * strongest at the marker, and breathes; a halo pulses around the marker. Clearly off pace (yellow / mint) every 2.4 s,
 * strongly off (red / green) every 1.2 s. White: nothing.
 */
function paceSignalSvg(bar: BudgetBar, W: number, x: number, fillW: number, y: number, bh: number, h: number, rx: number): string {
  if (bar.empty || bar.level === 'white') return ''
  const c = BAR[bar.level]
  const dur = bar.level === 'red' || bar.level === 'green' ? '1.2s' : '2.4s'
  const under = bar.level === 'mint' || bar.level === 'green'
  const from = under ? x + 3 : fillW
  const to = under ? fillW : x
  // Ids unique per bar: several bars inline in one document share one id space (a shared "pg" painted every gap in
  // the first bar's colour).
  const id = `${bar.label}-${W}-${bh}-${Math.round(bar.pct)}-${bar.level}`
  // CSS animation, not SMIL: only CSS honours prefers-reduced-motion, which leaves the signal static (gap full, halo faint).
  const style =
    `<style>@keyframes pace-gap{0%,100%{opacity:.4}50%{opacity:1}}@keyframes pace-halo{0%,100%{opacity:0}50%{opacity:.45}}` +
    `.pace-gap{animation:pace-gap var(--pace-dur) ease-in-out infinite}.pace-halo{opacity:0;animation:pace-halo var(--pace-dur) ease-in-out infinite}` +
    `@media (prefers-reduced-motion:reduce){.pace-gap,.pace-halo{animation:none}.pace-halo{opacity:.3}}</style>`
  // Ahead of time: the time colour runs straight into the signal colour, no dark dip between the two.
  const blend = !under && to - from > 0
    ? `<linearGradient id="pt-${id}" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${BAR.fill}"/><stop offset="1" stop-color="${c}" stop-opacity="0.33"/></linearGradient>` +
      `<rect x="${from}" y="${y}" width="${to - from}" height="${bh}" fill="url(#pt-${id})"/>`
    : ''
  const gap = to - from > 0
    ? `<linearGradient id="pg-${id}" x1="${under ? 0 : 1}" x2="${under ? 1 : 0}" y1="0" y2="0"><stop offset="0" stop-color="${c}" stop-opacity="0.7"/><stop offset="1" stop-color="${c}" stop-opacity="0"/></linearGradient>` +
      `<clipPath id="pb-${id}"><rect x="0" y="${y}" width="${W}" height="${bh}" rx="${rx}"/></clipPath>` +
      `<rect class="pace-gap" style="--pace-dur:${dur}" x="${from}" y="${y}" width="${to - from}" height="${bh}" fill="url(#pg-${id})" clip-path="url(#pb-${id})"/>`
    : ''
  const halo = `<rect class="pace-halo" style="--pace-dur:${dur}" x="${x - 3}" y="0" width="9" height="${h}" rx="4" fill="${c}"/>`
  return style + blend + gap + halo
}

/**
 * Where the number stands: right behind the marker; before it when the marker is behind the time (the glow lies behind it)
 * or too close to the end. The resting clock never sits under the number.
 */
export function barLayout(pct: number, elapsedPct: number, level: BudgetBar['level'], W: number, big = false): { x: number; fillW: number; numX: number; clockX: number } {
  const fillW = Math.round((clampPct(elapsedPct) / 100) * W)
  const x = Math.min(W - 3, Math.round((clampPct(pct) / 100) * W))
  const numW = (big ? 34 : 29) + (pct >= 99.5 ? 8 : 0)
  const behind = level === 'mint' || level === 'green'
  const before = (behind && x > numW + 20) || x + 8 + numW > W
  const numX = before ? x - numW - 4 : x + 8
  let clockX = fillW - 14
  if (clockX + 12 > numX && clockX < numX + numW) clockX = numX - 14
  return { x, fillW, numX, clockX }
}

/**
 * The card's bar as SVG: dark lilac time fill with a clock that rolls to "now" and rests there, usage marker with its
 * number in the marker's colour. The reset time stands beside the bar (`resetText`), not in it. `off`: devops is off, the
 * bar is faint and still.
 */
export function budgetBarSvg(bar: BudgetBar, opts: { width?: number; thick?: boolean; off?: boolean } = {}): string {
  const W = opts.width ?? BAR.w
  const { x, fillW, numX, clockX } = barLayout(bar.pct, bar.elapsedPct, bar.level, W, opts.thick)
  const y = 6
  // `thick`: the Home pane's bar, a notch taller with a larger number; the band keeps the card's 12 px.
  const bh = opts.thick ? BAR_THICK_H : BAR.h
  const rx = opts.thick ? 7 : 5
  const h = bh + 12
  const px = opts.thick ? 14 : 12
  const ahead = !bar.empty && (bar.level === 'yellow' || bar.level === 'red') && x > fillW
  const roll = clockX - 4
  // One turn per circumference (10 px clock), so it rolls instead of sliding. CSS only: it honours prefers-reduced-motion.
  const clock = !bar.empty && roll > 0
    ? `<style>@keyframes bar-roll{0%{transform:translateX(0) rotate(0);opacity:0}5%{opacity:1}45%,92%{transform:translateX(var(--d)) rotate(var(--r));opacity:1}100%{transform:translateX(var(--d)) rotate(var(--r));opacity:0}}` +
      `.bar-clock{transform-box:fill-box;transform-origin:center;transform:translateX(var(--d));animation:bar-roll 9s cubic-bezier(.45,.05,.35,1) infinite}` +
      `@media (prefers-reduced-motion:reduce){.bar-clock{animation:none}}</style>` +
      `<g transform="translate(4 ${y + (bh - 10) / 2})"><g class="bar-clock" style="--d:${roll}px;--r:${Math.round((roll / 31.4) * 360)}deg" fill="none" stroke="${BAR.clock}" stroke-width="1.2" stroke-linecap="round"><circle cx="5" cy="5" r="4"/><path d="M5 2.7V5l1.6 1"/></g></g>`
    : ''
  const c = BAR[bar.level]
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${h}" viewBox="0 0 ${W} ${h}">` +
    (opts.off ? '<style>.bar-off *{animation:none!important}</style><g class="bar-off" opacity="0.45">' : '') +
    `<rect x="0" y="${y}" width="${W}" height="${bh}" rx="${rx}" fill="${BAR.track}"/>` +
    `<rect x="0" y="${y}" width="${fillW}" height="${bh}" rx="${rx}" fill="${BAR.fill}"/>` +
    // Ahead of time the fill's right end is straight: it continues as the blend.
    (ahead && fillW > rx ? `<rect x="${fillW - rx}" y="${y}" width="${rx}" height="${bh}" fill="${BAR.fill}"/>` : '') +
    paceSignalSvg(bar, W, x, fillW, y, bh, h, rx) +
    clock +
    (bar.empty
      ? ''
      : `<rect x="${x}" y="0" width="3" height="${h}" rx="2" fill="${c}"/>` +
        `<text x="${numX}" y="${y + bh / 2 + px * 0.36}" font-size="${px}" font-weight="600" font-family="system-ui,sans-serif" fill="${c}" stroke="${BAR.outline}" stroke-width="2.5" stroke-linejoin="round" paint-order="stroke" style="font-variant-numeric:tabular-nums">${Math.round(bar.pct)} %</text>`) +
    (opts.off ? '</g>' : '') +
    `</svg>`
  )
}

/** The colour of the reset time beside a bar: the time's own lilac, readable on dark. */
export const TIME_COLOR = '#a9b1dc'

/** "noch 4 d 20 h" beside a bar; an empty window has only its "–". */
export function resetText(bar: BudgetBar, loc: Locale = 'en'): string {
  return bar.empty || !/\d/.test(bar.watermark) ? bar.watermark : tr(loc, 'timeLeft', { w: bar.watermark })
}

/** A bar's short name: the total weekly limit, the weekly limit of Fable alone, the 5-hour window. */
export function barName(label: BudgetBar['label'], loc: Locale = 'en'): string {
  return label === 'Wk' ? tr(loc, 'barTotal') : label === 'Fb' ? 'Fable' : '5h'
}

const BAR_THICK_H = 16

/** The bar's drawn size in CSS px: an interactive Svg sits in a frame that takes no size from the markup. */
export const BUDGET_BAR_SIZE = { width: BAR.w, height: BAR.h + 12 } as const

/** The Home pane's taller bar (`budgetBarSvg` with `thick`). */
export const HOME_BAR_SIZE = { width: BAR.w, height: BAR_THICK_H + 12 } as const

/** The half-width bar of the Desktop status row (~110 px, same height, same animation). */
export const BAND_BAR_SIZE = { width: 110, height: BAR.h + 12 } as const

/** Screen-reader text of one bar, as the card's tooltip. */
export function budgetBarAlt(bar: BudgetBar, loc: Locale = 'en'): string {
  const label = tr(loc, bar.label === 'Wk' ? 'limitWk' : bar.label === 'Fb' ? 'limitFb' : 'limit5h')
  if (bar.empty) return `${label}: –`
  return tr(loc, 'barAlt', { label, p: Math.round(bar.pct), w: bar.watermark })
}

/** One terminal line for the band's budget bars (the card's markdown line); null when no bar shows. The context has its own ring. */
export function budgetLine(b: Budget | null, now: number, loc: Locale = 'en'): string | null {
  if (!b) return null
  const bars = budgetBars(b, now)
  if (!bars.length) return null
  return (bars.some(x => x.level !== 'white') ? '⚠ ' : '') + bars.map(x => `${tr(loc, x.label === 'Wk' ? 'weekTotal' : x.label === 'Fb' ? 'weekFable' : 'hours5')} ${budgetGlyphBar(x.pct, x.elapsedPct)}  ${resetText(x, loc)}`).join('   ')
}

// --- Completion card mirror: the card tool's own result, never rebuilt. ---

const CARD_POINTS_MAX = 3
const STATUS_HEAD = /^(?:🟩|👉|⏳|🧘|🔥|🟥|🟦)\s/u

function plain(s: unknown): string {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''
}

/**
 * The band's ≤3 points. Over the cap, the points a button acts on (❓ a question, 👉 a step) win over 🧪 checks:
 * cutting the open point while Nachbessern still carries its reply shows a button with nothing to answer.
 * The kept points stay in card order.
 */
export function capCardPoints(points: string[], max = CARD_POINTS_MAX): string[] {
  if (points.length <= max) return points
  const actionable = (p: string) => p.startsWith('❓') || p.startsWith('👉')
  const keep = new Set<number>()
  points.forEach((p, i) => { if (keep.size < max && actionable(p)) keep.add(i) })
  points.forEach((_, i) => { if (keep.size < max) keep.add(i) })
  return points.filter((_, i) => keep.has(i))
}

/**
 * The card's template part from the text render_completion_card returned.
 * Desktop: the `#dc-card-data` JSON the widget mounts (title, heading, points,
 * buttons). Terminal: the markdown card's title and status heading, no buttons
 * (the markdown card has none either). Never the `answer`: it stays inline.
 * Null when the text holds no card (a refusal, a failed render).
 */
export function cardFromResult(text: unknown): CardView | null {
  if (typeof text !== 'string' || !text) return null
  const m = text.match(/<script type="application\/json" id="dc-card-data">([\s\S]*?)<\/script>/)
  if (m) {
    try {
      const d = JSON.parse(m[1] ?? '') as { ti?: string; at?: string; h?: string; pt?: unknown[]; bt?: Array<{ l?: string; p?: string; pr?: number; i?: string }> }
      const heading = plain(d.h)
      if (!heading) return null
      const buttons: CardButton[] = (Array.isArray(d.bt) ? d.bt : [])
        // The band's own cleanup block (Altlasten) covers the card's cleanup hints and their Aufräumen button,
        // its backlog block (📋) the card's Backlog abarbeiten button.
        .filter(b => b && plain(b.l) && typeof b.p === 'string' && b.p.trim() && b.i !== 'trash' && b.i !== 'list-check')
        .map(b => ({ label: plain(b.l), prompt: String(b.p), primary: b.pr === 1 }))
      return {
        title: plain(d.ti),
        at: plain(d.at),
        heading,
        points: capCardPoints((Array.isArray(d.pt) ? d.pt : []).map(plain).filter(p => p && !p.startsWith('🧹'))),
        buttons,
      }
    } catch {
      return null
    }
  }
  const lines = text.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim())
  const heading = lines.find(l => STATUS_HEAD.test(l) && l.includes(' — '))
  if (!heading) return null
  const titleLine = lines.find(l => l.startsWith('✨✨✨'))
  const title = titleLine ? titleLine.replace(/✨/g, '').trim() : ''
  const points = lines.filter(l => l.startsWith('› ')).map(l => l.slice(2).trim()).slice(0, CARD_POINTS_MAX)
  return { title, at: '', heading, points, buttons: [] }
}

/** A tool call is the card tool, whatever the server key the install gave it. */
export function isCardTool(tool: unknown): boolean {
  return typeof tool === 'string' && tool.startsWith('mcp__') && tool.endsWith('__render_completion_card')
}

type PlanInput = {
  items?: Array<{ content?: unknown; status?: unknown }>
  advance?: unknown
  done?: unknown
  start?: unknown
}

function stepStatus(s: unknown): PlanStep['status'] {
  return s === 'completed' || s === 'in_progress' ? s : 'pending'
}

/**
 * The task list after one `update_plan` call (the Desktop app's list):
 * `items` replaces it, `advance` completes the running step and starts the
 * next pending one, `done` / `start` (1-based) set steps out of order.
 */
export function applyPlan(steps: readonly PlanStep[], input: PlanInput): PlanStep[] {
  let next: PlanStep[] = Array.isArray(input.items)
    ? input.items.map(i => ({ text: plain(i && i.content), status: stepStatus(i && i.status) })).filter(s => s.text)
    : steps.map(s => ({ ...s }))
  const set = (i: number, status: PlanStep['status']) => {
    next = next.map((s, j) => (j === i ? { ...s, status } : s))
  }
  if (input.advance === true) {
    const cur = next.findIndex(s => s.status === 'in_progress')
    if (cur >= 0) set(cur, 'completed')
    const after = next.findIndex((s, i) => i > cur && s.status === 'pending')
    if (after >= 0) set(after, 'in_progress')
  }
  if (Array.isArray(input.done)) {
    for (const n of input.done) if (typeof n === 'number' && n >= 1 && n <= next.length) set(n - 1, 'completed')
  }
  const start = input.start
  if (typeof start === 'number' && start >= 1 && start <= next.length) {
    next = next.map(s => (s.status === 'in_progress' ? { ...s, status: 'pending' } : s))
    set(start - 1, 'in_progress')
  }
  return next
}

/** TodoWrite's list: the running step reads in its present-continuous form. */
export function todoSteps(todos: unknown): PlanStep[] {
  if (!Array.isArray(todos)) return []
  return todos
    .map((t: { content?: unknown; activeForm?: unknown; status?: unknown }) => {
      const status = stepStatus(t && t.status)
      const text = plain(status === 'in_progress' && t.activeForm ? t.activeForm : t && t.content)
      return { text, status }
    })
    .filter(s => s.text)
}

function baseName(p: unknown): string {
  const s = plain(p)
  return s ? s.replace(/\\/g, '/').split('/').filter(Boolean).pop() || s : ''
}

/** One short line for the tool call running now ("Bash · Run the tests"); '' for the task-list tools. */
export function activityOf(tool: string, input: Record<string, unknown>): string {
  if (tool.endsWith('__update_plan') || tool === 'TodoWrite' || isCardTool(tool)) return ''
  const name = tool.startsWith('mcp__') ? tool.split('__').slice(2).join('__') : tool
  const detail =
    plain(input.description) ||
    baseName(input.file_path) ||
    plain(input.pattern) ||
    plain(input.query) ||
    plain(input.url) ||
    plain(input.title)
  return (detail ? `${name} · ${detail}` : name).slice(0, 120)
}

/** "3/6 · Band neu layouten": the running step and where it stands; null without a list. */
export function stepLine(steps: readonly PlanStep[]): string | null {
  if (!steps.length) return null
  let i = steps.findIndex(s => s.status === 'in_progress')
  if (i < 0) {
    const done = steps.filter(s => s.status === 'completed').length
    if (done === steps.length) return `${done}/${steps.length} ✓`
    i = steps.findIndex(s => s.status === 'pending')
  }
  const step = steps[i]
  return step ? `${i + 1}/${steps.length} · ${step.text}` : null
}

/** The band's working line: the step, else the running tool, else a bare marker. */
export function workingLine(p: Progress | null): { head: string; detail: string } {
  const step = p ? stepLine(p.steps) : null
  const act = p ? p.activity : ''
  if (step) return { head: step, detail: act }
  return { head: act || '…', detail: '' }
}

/**
 * The hourglass that turns while Claude works: the ⏳ emoji of the card and its titles, drawn in
 * the interactive frame (SMIL does not run in a plain image) and turning all the time, one full
 * turn per 8 s (slower than a flip, so it reads as "something is happening", not as a nervous tic).
 */
export const HOURGLASS_SIZE = 18
export const HOURGLASS_TURN_SECONDS = 8
export function hourglassSvg(): string {
  const n = HOURGLASS_SIZE
  const c = n / 2
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">` +
    `<g><text x="${c}" y="${n - 4}" text-anchor="middle" font-size="${n - 4}" font-family="'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji',sans-serif">⏳</text>` +
    `<animateTransform attributeName="transform" type="rotate" from="0 ${c} ${c}" to="360 ${c} ${c}" dur="${HOURGLASS_TURN_SECONDS}s" repeatCount="indefinite"/>` +
    `</g></svg>`
  )
}

export const HELP_SIZE = 16
/**
 * The batch / mode hints' trigger: a round "?" in the card's secondary text colour (dark / light by the
 * frame's colour scheme). Hovering the keyed Box around it reveals the hints as an overlay (round-4 review).
 */
export function helpSvg(): string {
  const n = HELP_SIZE
  const c = n / 2
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">` +
    `<style>circle{stroke:#a9a9a9}text{fill:#a9a9a9}@media (prefers-color-scheme: light){circle{stroke:#6b6b6b}text{fill:#6b6b6b}}</style>` +
    `<circle cx="${c}" cy="${c}" r="${c - 1}" fill="none" stroke-width="1.4"/>` +
    `<text x="${c}" y="${c + 4}" text-anchor="middle" font-size="11" font-weight="600" font-family=${JSON.stringify(CARD_FONT)}>?</text></svg>`
  )
}

/** The line stays this long after the daily report (dimmed with its age from 24 h on), then it goes. */
const ORPHAN_MAX_AGE_MS = 72 * 3_600_000
const ORPHAN_FRESH_MS = 24 * 3_600_000
/** Safety copies count once they are this old, as ss.orphan.nudge.js does (a fresh one is the live session's net). */
const UNDECIDED_AFTER_DAYS = 3

function norm(p: string): string {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** park-register.js isUndecided, mirrored: an autosave copy, or a legacy / covered / nudged one not marked ARCHIVED. */
export function isUndecidedCopy(p: { branch?: string; reason?: string; legacy?: boolean; coveredBy?: unknown; nudge?: unknown }): boolean {
  const name = String((p && p.branch) || '').replace(/^origin\//, '')
  if (name.startsWith('parked/autosave/')) return true
  if (/ARCHIVED/.test(String((p && p.reason) || '')) && !(p && p.nudge)) return false
  return Boolean(p && (p.legacy || p.coveredBy || p.nudge))
}

const INACTIVE_AFTER_DAYS = 1
// scripts/lib/cleanup-rule.js isAgentLeftover, mirrored: a hex id, so `feat/agent-cache` stays a person's branch.
const AGENT_PATH = /\/worktrees\/agent-/i
const AGENT_BRANCH = /(^|\/)(?:worktree-)?agent-[0-9a-f]{6,}$/i

type RiskEntry = {
  kind?: string
  branch?: string | null
  path?: string | null
  state?: string
  dirty?: number
  live?: boolean
  idleDays?: number
  broken?: boolean
}

function isBroken(x: RiskEntry): boolean {
  return x.broken === true || x.state === 'broken' || x.state === 'prunable'
}

function isAgentUnit(x: RiskEntry): boolean {
  return AGENT_PATH.test(String(x.path || '').replace(/[\\]/g, '/')) || AGENT_BRANCH.test(x.branch || '')
}

/** What kind of leftover an inactive unmerged entry is: the cause the learn offer counts. */
export function causeOf(x: RiskEntry): string {
  if (isAgentUnit(x)) return 'agent worktree'
  return x.kind === 'worktree' || x.path ? 'session worktree' : 'branch'
}

/**
 * B12: unlanded or uncommitted work that no live session uses and that has been idle for a day
 * or more (`idleDays` missing = inactive). Merged leftovers never count here.
 */
export function isInactiveUnmerged(x: RiskEntry): boolean {
  if (!x || x.live === true) return false
  const unmerged = x.state === 'unlanded' || x.state === 'partial' || (x.dirty || 0) > 0
  if (!unmerged) return false
  return typeof x.idleDays !== 'number' || x.idleDays >= INACTIVE_AFTER_DAYS
}

/**
 * Open branches, dirty worktrees and undecided safety copies of the current repo from
 * ~/.claude/orphan-report.json, counted as ss.orphan.nudge.js `counts` does
 * (unlanded = atRisk − dirty + remoteOnly; copies = parked ≥ 3 days and undecided), so
 * band, status line and nudge name the same numbers. null for a missing report, one older
 * than 72 h, or an unknown repo; from 24 h on `ageHours` makes the line say how old it is.
 * Also carries what the band needs: agent / broken carve-outs, landed leftovers, the inactive
 * unmerged entries and their causes, the report's time and the repo's path.
 */
export function hygieneFrom(report: unknown, cwd: string, now: number): Hygiene | null {
  const r = report as { generatedAt?: string; repos?: unknown[] } | null
  if (!r || !Array.isArray(r.repos)) return null
  const t = Date.parse(r.generatedAt || '')
  if (!Number.isFinite(t) || now - t > ORPHAN_MAX_AGE_MS) return null
  const here = norm(cwd)
  const entry = (r.repos as Array<{ path?: string; atRisk?: RiskEntry[]; remoteOnly?: unknown[]; parked?: Array<{ ageDays?: number }>; landedLeftovers?: number }>)
    .filter(e => e && e.path && (here === norm(e.path) || here.startsWith(`${norm(e.path)}/`)))
    .sort((a, b) => norm(b.path as string).length - norm(a.path as string).length)[0]
  if (!entry) return null
  // The worktree this session works in is never "open work" to clean up: it is in use.
  const risk = (Array.isArray(entry.atRisk) ? entry.atRisk : []).filter(
    x => x && x.live !== true && !(x.path && (here === norm(x.path) || here.startsWith(`${norm(x.path)}/`))),
  )
  const dirty = risk.filter(x => (x.dirty || 0) > 0).length
  const remote = Array.isArray(entry.remoteOnly) ? entry.remoteOnly.length : 0
  const parked = Array.isArray(entry.parked) ? entry.parked : []
  const copies = parked.filter(p => p && (p.ageDays || 0) >= UNDECIDED_AFTER_DAYS && isUndecidedCopy(p as never)).length
  const idle = risk.filter(isInactiveUnmerged)
  const causes: Record<string, number> = {}
  for (const x of idle) causes[causeOf(x)] = (causes[causeOf(x)] || 0) + 1
  const broken = risk.filter(isBroken).length
  return {
    branches: risk.length - dirty + remote,
    worktrees: dirty,
    copies,
    ageHours: Math.floor((now - t) / 3_600_000),
    agent: risk.filter(x => !isBroken(x) && isAgentUnit(x)).length,
    broken,
    landed: Number.isFinite(entry.landedLeftovers) ? Math.max(0, Math.floor(entry.landedLeftovers as number)) : 0,
    inactive: idle.length,
    causes,
    reportAt: t,
    repo: entry.path as string,
  }
}

/**
 * Status-line text, "devops: …"; prefix false for the band, which carries its own mark.
 * A report 24 h or older adds "as of N h". Null when nothing is open.
 */
export function hygieneLine(h: Hygiene | null, prefix = true, loc: Locale = 'en'): string | null {
  const copies = (h && h.copies) || 0
  if (!h || h.branches + h.worktrees + copies === 0) return null
  const parts: string[] = []
  const pick = (n: number, one: StrKey, many: StrKey) => tr(loc, n === 1 ? one : many, { n })
  if (h.branches > 0) parts.push(pick(h.branches, 'stBranch1', 'stBranchN'))
  if (h.worktrees > 0) parts.push(pick(h.worktrees, 'stDirty1', 'stDirtyN'))
  if (copies > 0) parts.push(pick(copies, 'stCopy1', 'stCopyN'))
  const aged = h.ageHours * 3_600_000 >= ORPHAN_FRESH_MS ? ` · ${tr(loc, 'asOf', { h: h.ageHours })}` : ''
  return `${prefix ? 'devops: ' : ''}${parts.join(' · ')}${aged}`
}

/** The plan subagent's brief: read only, a numbered plan, nothing changed. */
export function cleanupPlanPrompt(root: string, cwd: string): string {
  return [
    `You plan the branch and worktree cleanup of the git repository at ${root}. This run is READ-ONLY:`,
    'run only read commands (git status, git worktree list --porcelain, git branch -vv, git log, git cherry, gh pr list,',
    'git diff --stat, git merge-tree --write-tree). git merge-tree --write-tree writes objects only, never a ref or the working tree.',
    'Do not commit, delete, prune, push or change any file.',
    'Run every command in the foreground: never use run_in_background, never wait for or poll background tasks.',
    'Your answer is the finished plan and nothing else: no interim status line such as "waiting for …".',
    'Rules of the devops cleanup flow: a branch or worktree may go only when its work is landed in the default branch',
    '(merged, or the same tree) and it has no uncommitted or unpushed changes. Uncommitted changes are never discarded:',
    'list them for the user. Never touch the worktree ' + cwd + ' (this session) nor a worktree another running Claude',
    'session uses (its folder has a recent .claude/ session marker or is the cwd of a running claude process).',
    'A branch that is NOT landed (unmerged commits, no proof in the default branch) gets a content triage, never a bare delete:',
    'its intention (what the work was for, from the commits and diff --stat), its date, the proof of landing (or why none),',
    'the churn on the default branch in the same area since that date, the git merge-tree --write-tree result against the',
    'default branch (clean, or the conflicting paths), and one verdict: Integrieren (still wanted, merges clean or small',
    'conflicts), Neu umsetzen (idea counts, code does not: heavy conflicts or main rebuilt the area), Entfernen (superseded',
    'or abandoned) or Behalten (unclear or in progress).',
    'Answer in German markdown, no preamble:',
    '## Plan — numbered actions, each: what, the exact command(s), and why it is safe.',
    '## Unlanded branches — one list item per unlanded branch, grouped by verdict (Integrieren, Neu umsetzen, Entfernen, Behalten):',
    'branch, verdict, intention, date, landing proof, main churn, merge-tree result. Nothing here is a plan action.',
    '## Braucht deine Entscheidung — everything that is not safe, with the evidence (uncommitted files, unmerged commits).',
    'An unlanded branch the user must choose for is listed here too, with the verdict as the recommendation.',
    'If nothing is safe to remove, say so in one line under Plan.',
  ].join('\n')
}

/** Whether a plan run's answer is a plan at all: it carries the `## Plan` heading the brief asks for (#1160).
 *  An interim line ("Waiting for the ancestor check to finish.") is not, and must never offer Apply. */
export function planComplete(answer: string): boolean {
  return /^##\s+Plan\b/m.test(answer || '')
}

/** The band's one-line summary of a plan (#1161): numbered actions under `## Plan`, listed items under
 *  `## Braucht deine Entscheidung`. Other sections and prose lines are not counted. */
export function planSummary(report: string): { actions: number; decisions: number; unlanded: number } {
  let actions = 0
  let decisions = 0
  let unlanded = 0
  let section: 'plan' | 'decide' | 'unlanded' | null = null
  for (const line of (report || '').split(/\r?\n/)) {
    const h = /^##\s+(.*)$/.exec(line)
    if (h) {
      section = /^Plan\b/.test(h[1]) ? 'plan' : /Entscheidung|decision/i.test(h[1]) ? 'decide' : /Unlanded|Nicht gelandet/i.test(h[1]) ? 'unlanded' : null
      continue
    }
    if (section === 'plan' && /^\s*\d+[.)]\s/.test(line)) actions++
    else if (section === 'decide' && /^\s*(\d+[.)]|[-*])\s/.test(line)) decisions++
    else if (section === 'unlanded' && /^\s*(\d+[.)]|[-*])\s/.test(line)) unlanded++
  }
  return { actions, decisions, unlanded }
}

/** The apply subagent's brief: exactly the approved plan, re-verified per action. */
export function cleanupApplyPrompt(root: string, cwd: string, plan: string): string {
  return [
    `Execute the approved cleanup plan below for the git repository at ${root}, action by action, in order.`,
    'Before each removing command re-check its safety condition (landed in the default branch, no uncommitted or',
    'unpushed changes); if it no longer holds, skip that action and say why. Run no command that is not in the plan,',
    'never force-delete an unmerged branch, never discard uncommitted changes, never touch ' + cwd + '.',
    'Items under "Braucht deine Entscheidung" and "Unlanded branches" are NOT approved: skip them, unless the plan text marks',
    'one with an explicit choice line (`Entscheidung: <branch> → Integrieren` or `→ Neu umsetzen`); only such an item acts.',
    'Integrieren: re-run git merge-tree --write-tree against the default branch first. Conflicts now → skip with',
    '"Konflikte mit main: <paths>" and suggest Neu umsetzen. Clean → you do not ship it yourself: end your answer with',
    'the ship hand-over for the main session (skill devops:do-ship, args "--cwd=<path> --keep --queued", per the',
    'auto-cleanup execution.md § Integrieren), one line per branch, marked as handed over.',
    'Neu umsetzen: file one issue (Skill("devops:auto-issue")) with the intention, date and spec; the branch is kept.',
    'If you cannot call Skill(), do not improvise: end your answer with the exact auto-issue commands',
    'for the main session to run, one per branch, and mark those lines as handed over.',
    // The apply runs as a plugin subagent: an Agent prompt that invokes the ship skill without `--delegated`
    // is refused by pre.ship.delegate (#892), so the brief names the ship as a hand-over, never as a call.
    'Answer in German markdown, no preamble: one line per action, ✓ done or ⏭ skipped with the reason.',
    '',
    'APPROVED PLAN:',
    plan,
  ].join('\n')
}

/** Toast text when a cleanup subagent ends. */
export function cleanupToast(phase: 'planned' | 'done' | 'failed', loc: Locale = 'en'): string {
  return tr(loc, phase === 'planned' ? 'toastPlanned' : phase === 'done' ? 'toastDone' : 'toastFailed')
}

const SHIP_STEPS = ['preflight', 'build', 'bump', 'release'] as const

/** Ship checkpoint (`<root>/.claude/.ship-checkpoint.json`) → done steps and the next one, for this branch only. */
export function shipFrom(cp: unknown, branch: string): Pick<ShipView, 'steps' | 'next'> | null {
  const c = cp as { branch?: string; steps?: Record<string, { merged?: boolean; tagVerified?: boolean } | undefined> } | null
  if (!c || !c.steps || typeof c.steps !== 'object') return null
  if (branch && c.branch && c.branch !== branch) return null
  const steps = c.steps
  const done = SHIP_STEPS.filter(s => (s === 'release' ? !!(steps.release && steps.release.merged) : !!steps[s]))
  let next: string = SHIP_STEPS.find(s => !done.includes(s)) || 'cleanup'
  if (steps.release && steps.release.merged && steps.release.tagVerified === false) next = 'release (tag)'
  return { steps: done.slice(), next }
}

/** `gh pr view --json number,state,statusCheckRollup` stdout → a summary; null when unparsable. */
export function checksFrom(stdout: string): ShipView['pr'] {
  try {
    const j = JSON.parse(stdout) as { number?: number; state?: string; statusCheckRollup?: Array<{ conclusion?: string; status?: string; state?: string }> }
    if (!j || typeof j.number !== 'number') return null
    const rollup = Array.isArray(j.statusCheckRollup) ? j.statusCheckRollup : []
    let pass = 0
    let fail = 0
    let pending = 0
    for (const c of rollup) {
      const v = String(c.conclusion || c.state || '').toUpperCase()
      if (v === 'SUCCESS' || v === 'NEUTRAL' || v === 'SKIPPED') pass++
      else if (v === 'FAILURE' || v === 'ERROR' || v === 'CANCELLED' || v === 'TIMED_OUT' || v === 'STARTUP_FAILURE' || v === 'ACTION_REQUIRED') fail++
      else pending++
    }
    return { number: j.number, state: String(j.state || ''), pass, fail, pending }
  } catch {
    return null
  }
}

/**
 * The lines a devops SessionStart hook asked Claude to show verbatim, as
 * toast texts: the ss.orphan.nudge line (the line after its
 * "[ss.orphan.nudge] … verbatim" header), each ss.plugin.update upgrade row
 * (`- **name**: a → b (…)`) of a notice that asks for verbatim display, and a
 * one-line notice whose "… verbatim, once." instruction follows it. The hook
 * text itself stays untouched (red team #10): these only feed a toast.
 */
export function verbatimNotices(contexts: readonly string[] | undefined): string[] {
  const out: string[] = []
  for (const c of contexts || []) {
    if (typeof c !== 'string' || !/verbatim/i.test(c)) continue
    const lines = c.split(/\r?\n/).map(l => l.trim())
    lines.forEach((l, i) => {
      // Header format: "[ss.orphan.nudge] … verbatim …", "[ss.version.notice] … verbatim …, once:" — the line after it.
      if (/^\[[a-z0-9_.-]+\].*verbatim/i.test(l)) {
        const next = lines.slice(i + 1).find(Boolean)
        if (next && !next.startsWith('[')) out.push(next)
        return
      }
      const up = /^- \*\*([^*]+)\*\*: (\S+) → (\S+) \(/.exec(l)
      if (up) {
        out.push(`${up[1]} ${up[2]} → ${up[3]}: restart Claude to activate`)
        return
      }
      if (/verbatim/i.test(l) && /(once|einmal)/i.test(l) && !l.startsWith('[')) {
        const prev = lines.slice(0, i).reverse().find(Boolean)
        if (prev && !/verbatim/i.test(prev)) out.push(prev)
      }
    })
  }
  return [...new Set(out)].map(t => t.slice(0, 200))
}

/**
 * The sender mark of hooks/lib/devops-mark.js for the mods' own toasts and rows: "devops: " behind the leading icon,
 * a text that already opens with the word stays. Same rule in both files (devops-mark.test.js pins them).
 */
export function marked(text: string): string {
  const icon = (/^(?:[\p{Extended_Pictographic}✓✗◷ℹ][\uFE0F\u200D]*)+\s+/u.exec(text) || [''])[0]
  const rest = text.slice(icon.length).replace(/^\[devops\]\s*/i, 'devops: ')
  return !rest.trim() || /^\**devops(?!\w)/i.test(rest) ? icon + rest : `${icon}devops: ${rest}`
}

/** The mark in a corner or at the end of a row of the band. */
export const BAND_MARK = 'devops'

/**
 * Does the rail's last row reach the right edge, where the band's mark sits? Only the folded cleanup row with its button
 * does (nothing of the backlog under it, the ring above it); the mark then takes the free line under the card's time.
 */
export function railCornerTaken(r: { cleanupButton: boolean; folded: boolean; backlog: boolean; ring: boolean }): boolean {
  return r.cleanupButton && !r.folded && !r.backlog && r.ring
}

// --- Locales (B15): one string table, seven languages, picked from the Claude Code `language` setting. ---

export const LOCALES = ['en', 'de', 'es', 'fr', 'pt', 'ja', 'zh'] as const
export type Locale = (typeof LOCALES)[number]

// Order: en, de, es, fr, pt, ja, zh. `{n}` etc. are filled by tr().
const TABLE = {
  ctx: ['Context', 'Kontext', 'Contexto', 'Contexte', 'Contexto', 'コンテキスト', '上下文'],
  compact: ['Compact', 'Kompaktieren', 'Compactar', 'Compacter', 'Compactar', 'コンパクト化', '压缩'],
  cleanupBtn: ['Clean up', 'Aufräumen', 'Limpiar', 'Nettoyer', 'Limpar', '整理する', '清理'],
  archiveBtn: ['🗄 Archive', '🗄 Archivieren', '🗄 Archivar', '🗄 Archiver', '🗄 Arquivar', '🗄 アーカイブ', '🗄 归档'],
  archiveRefused: ['Not archived: {why}', 'Nicht archiviert: {why}', 'No archivado: {why}', 'Non archivée : {why}', 'Não arquivada: {why}', 'アーカイブされませんでした: {why}', '未归档：{why}'],
  versionSkew: [
    'devops updated {from} → {to}: this band still runs {from} — restart the session',
    'devops aktualisiert {from} → {to}: Diese Leiste läuft noch mit {from} — Session neu starten',
    'devops actualizado {from} → {to}: esta barra sigue con {from} — reinicia la sesión',
    'devops mis à jour {from} → {to} : cette barre tourne encore en {from} — redémarre la session',
    'devops atualizado {from} → {to}: esta barra ainda roda {from} — reinicie a sessão',
    'devops を {from} → {to} に更新: このバーはまだ {from} で動作中 — セッションを再起動してください',
    'devops 已更新 {from} → {to}：此栏仍运行 {from} — 请重启会话',
  ],
  archivePrompt: ['Archive this session.', 'Archiviere diese Session.', 'Archiva esta sesión.', 'Archive cette session.', 'Arquive esta sessão.', 'このセッションをアーカイブして。', '归档此会话。'],
  junk: ['{n} leftovers', '{n} Altlasten', '{n} restos', '{n} restes', '{n} restos', '残り {n} 件', '{n} 项遗留'],
  last: ['Last:', 'Zuletzt:', 'Último:', 'Dernier :', 'Último:', '直近:', '最近：'],
  stopped: ['⏸ Stopped — waiting for you', '⏸ Gestoppt — wartet auf dich', '⏸ Detenido — te espera', '⏸ Arrêté — vous attend', '⏸ Parado — aguardando você', '⏸ 停止中 — 入力待ち', '⏸ 已停止 — 等待你'],
  rowAgent: ['Agent worktrees', 'Agent-Worktrees', 'Worktrees de agentes', "Worktrees d'agents", 'Worktrees de agentes', 'エージェントの worktree', '代理 worktree'],
  rowCopies: ['Safety copies', 'Sicherungskopien', 'Copias de seguridad', 'Copies de sauvegarde', 'Cópias de segurança', 'バックアップ', '备份副本'],
  rowBranches: ['Branches', 'Branches', 'Ramas', 'Branches', 'Branches', 'ブランチ', '分支'],
  rowBroken: ['Broken worktrees', 'defekte Worktrees', 'Worktrees dañados', 'Worktrees défectueux', 'Worktrees quebrados', '壊れた worktree', '损坏的 worktree'],
  ruleInactive: [
    'Trigger: {n} unmerged, inactive for over a day',
    'Auslöser: {n} ungemergt und seit über einem Tag inaktiv',
    'Motivo: {n} sin fusionar e inactivos desde hace más de un día',
    "Déclencheur : {n} non fusionnés, inactifs depuis plus d'un jour",
    'Motivo: {n} sem merge e inativos há mais de um dia',
    '理由: 未マージで1日以上動いていないもの {n} 件',
    '触发：{n} 项未合并且超过一天无活动',
  ],
  ruleCount: [
    'Trigger: {n} leftovers, more than {t}',
    'Auslöser: {n} Altlasten, mehr als {t}',
    'Motivo: {n} restos, más de {t}',
    'Déclencheur : {n} restes, plus de {t}',
    'Motivo: {n} restos, mais de {t}',
    '理由: 残骸 {n} 件（しきい値 {t} 超）',
    '触发：{n} 项遗留，超过 {t}',
  ],
  hints: ['Hints', 'Hinweise', 'Indicaciones', 'Conseils', 'Dicas', 'ヒント', '提示'],
  working: ['Claude is working', 'Claude arbeitet', 'Claude está trabajando', 'Claude travaille', 'Claude está trabalhando', 'Claude が作業中', 'Claude 正在工作'],
  ringAlt: [
    'Context: {p} % of the auto-compact limit',
    'Kontext: {p} % des Auto-Compact-Limits',
    'Contexto: {p} % del límite de compactación automática',
    'Contexte : {p} % de la limite de compactage automatique',
    'Contexto: {p} % do limite de compactação automática',
    'コンテキスト: 自動コンパクト上限の {p} %',
    '上下文：自动压缩上限的 {p} %',
  ],
  stBranch1: ['{n} open branch', '{n} offener Branch', '{n} rama abierta', '{n} branche ouverte', '{n} branch aberto', '未完了ブランチ {n}', '{n} 个未完成分支'],
  stBranchN: ['{n} open branches', '{n} offene Branches', '{n} ramas abiertas', '{n} branches ouvertes', '{n} branches abertos', '未完了ブランチ {n}', '{n} 个未完成分支'],
  stDirty1: ['{n} dirty worktree', '{n} unsauberer Worktree', '{n} worktree con cambios', '{n} worktree modifié', '{n} worktree sujo', '未コミット worktree {n}', '{n} 个有改动的 worktree'],
  stDirtyN: ['{n} dirty worktrees', '{n} unsaubere Worktrees', '{n} worktrees con cambios', '{n} worktrees modifiés', '{n} worktrees sujos', '未コミット worktree {n}', '{n} 个有改动的 worktree'],
  stCopy1: ['{n} undecided safety copy', '{n} offene Sicherungskopie', '{n} copia de seguridad sin decidir', '{n} copie de sauvegarde en attente', '{n} cópia de segurança pendente', '未判断のバックアップ {n}', '{n} 个待定备份副本'],
  stCopyN: ['{n} undecided safety copies', '{n} offene Sicherungskopien', '{n} copias de seguridad sin decidir', '{n} copies de sauvegarde en attente', '{n} cópias de segurança pendentes', '未判断のバックアップ {n}', '{n} 个待定备份副本'],
  asOf: ['as of {h} h', 'Stand vor {h} h', 'de hace {h} h', 'il y a {h} h', 'de {h} h atrás', '{h} 時間前の状態', '截至 {h} 小时前'],
  toastPlanned: [
    'devops cleanup: plan ready — review it in the band',
    'devops Aufräumen: Plan fertig — im Band prüfen',
    'devops limpieza: plan listo — revísalo en la banda',
    'devops nettoyage : plan prêt — à vérifier dans la bande',
    'devops limpeza: plano pronto — revise na faixa',
    'devops 整理: プランができました — バンドで確認してください',
    'devops 清理：计划已就绪 — 请在横栏中查看',
  ],
  toastDone: [
    'devops cleanup: done — result in the band',
    'devops Aufräumen: erledigt — Ergebnis im Band',
    'devops limpieza: hecho — resultado en la banda',
    'devops nettoyage : terminé — résultat dans la bande',
    'devops limpeza: concluída — resultado na faixa',
    'devops 整理: 完了 — 結果はバンドにあります',
    'devops 清理：完成 — 结果见横栏',
  ],
  toastFailed: [
    'devops cleanup: the subagent stopped without a result',
    'devops Aufräumen: der Subagent hat ohne Ergebnis gestoppt',
    'devops limpieza: el subagente se detuvo sin resultado',
    "devops nettoyage : le sous-agent s'est arrêté sans résultat",
    'devops limpeza: o subagente parou sem resultado',
    'devops 整理: サブエージェントが結果なしで停止しました',
    'devops 清理：子代理未给出结果就停止了',
  ],
  toastLearn: [
    'devops learn: unmerged work keeps being left behind — offer in the band',
    'devops learn: ungemergte Arbeit bleibt wiederholt liegen — Angebot im Band',
    'devops learn: el trabajo sin fusionar se queda atrás con frecuencia — oferta en la banda',
    'devops learn : du travail non fusionné reste souvent en plan — proposition dans la bande',
    'devops learn: trabalho sem merge fica para trás com frequência — oferta na faixa',
    'devops learn: 未マージの作業が繰り返し残っています — バンドに提案があります',
    'devops learn：未合并的工作反复被遗留 — 横栏中有建议',
  ],
  permission: ['Permission request waiting', 'Berechtigungsanfrage wartet', 'Solicitud de permiso en espera', "Demande d'autorisation en attente", 'Pedido de permissão aguardando', '権限リクエストが待機中', '权限请求等待中'],
  finishedAfter: ['{what} finished after {t}', '{what} nach {t} fertig', '{what} terminó tras {t}', '{what} terminé après {t}', '{what} terminou após {t}', '{what} が {t} で完了', '{what} 用时 {t} 完成'],
  bgCommand: ['Background command {s}', 'Hintergrundbefehl {s}', 'Comando en segundo plano {s}', 'Commande en arrière-plan {s}', 'Comando em segundo plano {s}', 'バックグラウンドコマンド {s}', '后台命令 {s}'],
  paneIdle: ['No cleanup run yet.', 'Noch kein Aufräumlauf.', 'Aún no hay limpieza.', 'Aucun nettoyage pour le moment.', 'Nenhuma limpeza ainda.', '整理はまだ実行されていません。', '尚未运行清理。'],
  panePlanning: ['Opus is planning the cleanup (read-only)…', 'Opus plant das Aufräumen (nur lesend) …', 'Opus planifica la limpieza (solo lectura)…', 'Opus planifie le nettoyage (lecture seule)…', 'Opus planeja a limpeza (somente leitura)…', 'Opus が整理を計画中（読み取りのみ）…', 'Opus 正在规划清理（只读）…'],
  paneApplying: ['Opus is applying the approved plan…', 'Opus führt den freigegebenen Plan aus …', 'Opus aplica el plan aprobado…', 'Opus applique le plan approuvé…', 'Opus aplica o plano aprovado…', 'Opus が承認済みプランを実行中…', 'Opus 正在执行已批准的计划…'],
  panePlanned: ['Plan ready. Nothing has changed yet.', 'Plan fertig. Noch nichts verändert.', 'Plan listo. Aún no se ha cambiado nada.', "Plan prêt. Rien n'a encore changé.", 'Plano pronto. Nada foi alterado ainda.', 'プランができました。まだ何も変更していません。', '计划已就绪，尚未更改任何内容。'],
  paneDone: ['Cleanup applied.', 'Aufgeräumt.', 'Limpieza aplicada.', 'Nettoyage appliqué.', 'Limpeza aplicada.', '整理を実行しました。', '清理已完成。'],
  paneFailed: ['The cleanup stopped.', 'Das Aufräumen wurde abgebrochen.', 'La limpieza se detuvo.', "Le nettoyage s'est arrêté.", 'A limpeza parou.', '整理が停止しました。', '清理已停止。'],
  btnApply: ['Apply plan (deletes)', 'Plan ausführen (löscht)', 'Aplicar plan (borra)', 'Appliquer le plan (supprime)', 'Aplicar plano (apaga)', 'プランを実行（削除あり）', '执行计划（会删除）'],
  btnDiscard: ['Discard plan', 'Plan verwerfen', 'Descartar plan', 'Abandonner le plan', 'Descartar plano', 'プランを破棄', '放弃计划'],
  btnClose: ['Close', 'Schließen', 'Cerrar', 'Fermer', 'Fechar', '閉じる', '关闭'],
  btnPlan: ['Plan cleanup', 'Aufräumen planen', 'Planificar limpieza', 'Planifier le nettoyage', 'Planejar limpeza', '整理を計画', '规划清理'],
  planSummary: ['{n} actions · {d} need your decision', '{n} Aktionen · {d} brauchen deine Entscheidung', '{n} acciones · {d} requieren tu decisión', '{n} actions · {d} demandent ta décision', '{n} ações · {d} precisam da sua decisão', '{n} 件のアクション · {d} 件は判断が必要', '{n} 项操作 · {d} 项需要你决定'],
  planUnlanded: ['{u} unlanded', '{u} nicht gelandet', '{u} sin integrar', '{u} non intégrées', '{u} não integradas', '{u} 件が未統合', '{u} 项未合并'],
  cleanupDetails: ['Details', 'Details', 'Detalles', 'Détails', 'Detalhes', '詳細', '详情'],
  btnExpand: ['Open in pane', 'Im Bereich öffnen', 'Abrir en el panel', 'Ouvrir dans le volet', 'Abrir no painel', 'ペインで開く', '在面板中打开'],
  runPlanning: ['planning…', 'plant …', 'planificando…', 'planification…', 'planejando…', '計画中…', '规划中…'],
  runApplying: ['applying…', 'führt aus …', 'aplicando…', 'application…', 'aplicando…', '実行中…', '执行中…'],
  learnOffer: [
    'The same kind of unmerged work was left behind in {runs} cleanups: {cause}.',
    'Dieselbe Art ungemergter Arbeit blieb in {runs} Aufräumläufen liegen: {cause}.',
    'El mismo tipo de trabajo sin fusionar quedó atrás en {runs} limpiezas: {cause}.',
    'Le même type de travail non fusionné est resté en plan lors de {runs} nettoyages : {cause}.',
    'O mesmo tipo de trabalho sem merge ficou para trás em {runs} limpezas: {cause}.',
    '同じ種類の未マージ作業が {runs} 回の整理で残りました: {cause}。',
    '同一类未合并工作在 {runs} 次清理中被遗留：{cause}。',
  ],
  runBusy: [
    'A cleanup is already running in another session',
    'In einer anderen Session läuft schon ein Aufräumen',
    'Ya hay una limpieza en curso en otra sesión',
    'Un nettoyage est déjà en cours dans une autre session',
    'Já há uma limpeza em andamento em outra sessão',
    '別のセッションで整理がすでに実行中です',
    '另一个会话中已有清理在运行',
  ],
  barTotal: ['Total', 'Gesamt', 'Total', 'Total', 'Total', '合計', '总计'],
  weekTotal: ['Week total', 'Woche gesamt', 'Semana total', 'Semaine totale', 'Semana total', '週合計', '本周总计'],
  weekFable: ['Week Fable', 'Woche Fable', 'Semana Fable', 'Semaine Fable', 'Semana Fable', '週 Fable', '本周 Fable'],
  hours5: ['5 hours', '5 Stunden', '5 horas', '5 heures', '5 horas', '5 時間', '5 小时'],
  limitWk: ['Weekly limit, all models', 'Wochenlimit gesamt', 'Límite semanal total', 'Limite hebdomadaire totale', 'Limite semanal total', '週間上限（合計）', '每周总限额'],
  limitFb: ['Weekly limit, Fable only', 'Wochenlimit nur Fable', 'Límite semanal solo Fable', 'Limite hebdomadaire Fable seul', 'Limite semanal só Fable', '週間上限（Fable のみ）', '每周限额（仅 Fable）'],
  limit5h: ['5-hour limit', '5-Stunden-Limit', 'Límite de 5 horas', 'Limite de 5 heures', 'Limite de 5 horas', '5 時間上限', '5 小时限额'],
  timeLeft: ['{w} left', 'noch {w}', 'quedan {w}', 'reste {w}', 'faltam {w}', '残り {w}', '剩余 {w}'],
  barAlt: [
    '{label}: {p} % used · resets in {w}',
    '{label}: {p} % verbraucht · Reset in {w}',
    '{label}: {p} % usado · se restablece en {w}',
    '{label} : {p} % utilisé · réinitialisation dans {w}',
    '{label}: {p} % usado · reinicia em {w}',
    '{label}: {p} % 使用済み · {w} 後にリセット',
    '{label}：已用 {p} % · {w} 后重置',
  ],
  dropSaved: [
    '💾 Note #{n} saved · "go" runs it',
    '💾 Notiz #{n} gemerkt · „go“ setzt um',
    '💾 Nota #{n} guardada · "go" la ejecuta',
    '💾 Note #{n} enregistrée · « go » l’exécute',
    '💾 Nota #{n} guardada · "go" executa',
    '💾 メモ #{n} を保存 · 「go」で実行',
    '💾 笔记 #{n} 已保存 · 发送“go”执行',
  ],
  titleCleanup: ['Cleanup', 'Aufräumen', 'Limpieza', 'Nettoyage', 'Limpeza', '整理', '清理'],
  titleAgents: ['Agents', 'Agenten', 'Agentes', 'Agents', 'Agentes', 'エージェント', '代理'],
  titleShip: ['Ship / CI', 'Ship / CI', 'Ship / CI', 'Ship / CI', 'Ship / CI', 'Ship / CI', 'Ship / CI'],
  noAgents: ['No subagents in this session yet.', 'Noch keine Subagenten in dieser Session.', 'Aún no hay subagentes en esta sesión.', "Aucun sous-agent dans cette session pour l'instant.", 'Ainda não há subagentes nesta sessão.', 'このセッションにはまだサブエージェントがありません。', '此会话中还没有子代理。'],
  noShip: ['No ship data read yet.', 'Noch keine Ship-Daten gelesen.', 'Aún no se han leído datos de ship.', 'Aucune donnée de ship lue pour le moment.', 'Ainda não foram lidos dados de ship.', 'Ship のデータはまだ読み込まれていません。', '尚未读取 ship 数据。'],
  shipBranch: ['Branch: {b}', 'Branch: {b}', 'Rama: {b}', 'Branche : {b}', 'Branch: {b}', 'ブランチ: {b}', '分支：{b}'],
  unknown: ['unknown', 'unbekannt', 'desconocida', 'inconnue', 'desconhecido', '不明', '未知'],
  shipDone: ['Ship: {steps} done', 'Ship: {steps} erledigt', 'Ship: {steps} hecho', 'Ship : {steps} terminé', 'Ship: {steps} concluído', 'Ship: {steps} 完了', 'Ship：{steps} 已完成'],
  shipNone: ['Ship: no checkpoint', 'Ship: kein Checkpoint', 'Ship: sin punto de control', 'Ship : aucun point de contrôle', 'Ship: sem checkpoint', 'Ship: チェックポイントなし', 'Ship：无检查点'],
  shipNext: [' · next: {next}', ' · als Nächstes: {next}', ' · siguiente: {next}', ' · ensuite : {next}', ' · próximo: {next}', ' · 次: {next}', ' · 下一步：{next}'],
  prLine: [
    'PR #{n} {state}: {pass} passed, {fail} failed, {pending} pending',
    'PR #{n} {state}: {pass} bestanden, {fail} fehlgeschlagen, {pending} offen',
    'PR #{n} {state}: {pass} correctos, {fail} fallidos, {pending} pendientes',
    'PR #{n} {state} : {pass} réussis, {fail} échoués, {pending} en attente',
    'PR #{n} {state}: {pass} aprovados, {fail} falharam, {pending} pendentes',
    'PR #{n} {state}: 成功 {pass}、失敗 {fail}、保留 {pending}',
    'PR #{n} {state}：通过 {pass}，失败 {fail}，待定 {pending}',
  ],
  prNone: ['PR: none found (or gh unavailable)', 'PR: keiner gefunden (oder gh nicht verfügbar)', 'PR: ninguno (o gh no disponible)', 'PR : aucune trouvée (ou gh indisponible)', 'PR: nenhum encontrado (ou gh indisponível)', 'PR: 見つかりません（または gh が使えません）', 'PR：未找到（或 gh 不可用）'],
  refresh: ['Refresh', 'Aktualisieren', 'Actualizar', 'Actualiser', 'Atualizar', '更新', '刷新'],
  spawnFailed: ['Subagent not started: {why}', 'Subagent nicht gestartet: {why}', 'Subagente no iniciado: {why}', 'Sous-agent non démarré : {why}', 'Subagente não iniciado: {why}', 'サブエージェントを起動できませんでした: {why}', '子代理未启动：{why}'],
  finishedWord: ['finished', 'beendet', 'terminado', 'terminé', 'concluído', '完了', '已结束'],
  noAnswer: ['No answer.', 'Keine Antwort.', 'Sin respuesta.', 'Pas de réponse.', 'Sem resposta.', '回答がありません。', '没有回答。'],
  planIncomplete: [
    'Plan incomplete: the planner ended without a plan. Nothing was changed; start the plan again.',
    'Plan unvollständig: Der Planer hat ohne Plan geendet. Nichts wurde geändert; Plan neu starten.',
    'Plan incompleto: el planificador terminó sin plan. No se cambió nada; vuelve a iniciar el plan.',
    "Plan incomplet : le planificateur s'est arrêté sans plan. Rien n'a été modifié ; relancez le plan.",
    'Plano incompleto: o planejador terminou sem plano. Nada foi alterado; inicie o plano novamente.',
    '計画が不完全です: プランナーが計画なしで終了しました。何も変更されていません。計画をやり直してください。',
    '计划不完整：规划器未给出计划就结束了。未做任何更改；请重新开始计划。',
  ],
  toastNote: ['💾 Note #{n} saved', '💾 Notiz #{n} gespeichert', '💾 Nota #{n} guardada', '💾 Note #{n} enregistrée', '💾 Nota #{n} salva', '💾 メモ #{n} を保存しました', '💾 笔记 #{n} 已保存'],
  bandBatch: ['📚 Batch · {n}', '📚 Batch · {n}', '📚 Batch · {n}', '📚 Batch · {n}', '📚 Batch · {n}', '📚 Batch · {n}', '📚 Batch · {n}'],
  batchGo: ['Go', 'Go', 'Go', 'Go', 'Go', 'Go', 'Go'],
  // A collection that ended on its own (expiry or note cap): the row stays with Go and "keep collecting".
  batchEnded: ['Collecting ended · {n} notes waiting', 'Sammeln beendet · {n} Notizen warten', 'Recopilación terminada · {n} notas esperan', 'Collecte terminée · {n} notes en attente', 'Coleta encerrada · {n} notas aguardam', '収集は終了しました · メモ {n} 件が待機中', '收集已结束 · {n} 条笔记待处理'],
  batchEnded1: ['Collecting ended · 1 note waiting', 'Sammeln beendet · 1 Notiz wartet', 'Recopilación terminada · 1 nota espera', 'Collecte terminée · 1 note en attente', 'Coleta encerrada · 1 nota aguarda', '収集は終了しました · メモ 1 件が待機中', '收集已结束 · 1 条笔记待处理'],
  batchResuming: ['continuing …', 'setze fort …', 'continuando …', 'reprise …', 'continuando …', '再開中 …', '正在继续 …'],
  batchResume: ['Keep collecting', 'Weiter sammeln', 'Seguir recopilando', 'Continuer à collecter', 'Continuar coletando', '収集を続ける', '继续收集'],
  toastBatchResume: ['📚 Collecting again · {n} notes so far', '📚 Sammeln läuft wieder · {n} Notizen bisher', '📚 Recopilando de nuevo · {n} notas hasta ahora', '📚 Collecte reprise · {n} notes jusqu’ici', '📚 Coletando de novo · {n} notas até agora', '📚 収集を再開しました · ここまでメモ {n} 件', '📚 已继续收集 · 目前 {n} 条笔记'],
  toastBatchResumeFailed: ['📚 Could not continue collecting here — type "/do-batch on"', '📚 Weiter sammeln ging hier nicht — „/do-batch on“ tippen', '📚 No se pudo seguir aquí — escribe "/do-batch on"', '📚 Impossible de continuer ici — tapez « /do-batch on »', '📚 Não foi possível continuar aqui — digite "/do-batch on"', '📚 ここでは続けられません — 「/do-batch on」と入力', '📚 无法在此继续 — 输入 “/do-batch on”'],
  batchList: ['Notes', 'Notizen', 'Notas', 'Notes', 'Notas', 'メモ', '笔记'],
  batchOff: ['Off', 'Aus', 'Apagar', 'Arrêter', 'Desligar', '終了', '关闭'],
  batchQueued: ['go queued', 'go eingereiht', 'go en cola', 'go en file', 'go na fila', 'go を予約済み', 'go 已排队'],
  batchMerging: ['go running …', 'go läuft …', 'go en curso …', 'go en cours …', 'go em andamento …', 'go 実行中 …', 'go 运行中 …'],
  batchStopping: ['ending …', 'beende …', 'terminando …', 'arrêt …', 'encerrando …', '終了中 …', '正在关闭 …'],
  batchMore: ['+{n} more', '+{n} weitere', '+{n} más', '+{n} autres', '+{n} outras', '他 {n} 件', '另有 {n} 条'],
  toastBatchOff: ['📚 Batch off · {n} notes stay in .claude/batch.md', '📚 Batch aus · {n} Notizen bleiben in .claude/batch.md', '📚 Batch apagado · {n} notas quedan en .claude/batch.md', '📚 Batch arrêté · {n} notes restent dans .claude/batch.md', '📚 Batch desligado · {n} notas ficam em .claude/batch.md', '📚 Batch 終了 · {n} 件のメモは .claude/batch.md に残ります', '📚 Batch 已关闭 · {n} 条笔记保留在 .claude/batch.md'],
  toastBatchOffFailed: ['📚 Batch could not be ended here — type "aus"', '📚 Batch ließ sich hier nicht beenden — „aus“ tippen', '📚 No se pudo terminar el batch aquí — escribe "aus"', '📚 Impossible d\'arrêter le batch ici — tapez « aus »', '📚 Não foi possível encerrar o batch aqui — digite "aus"', '📚 ここでは終了できません — 「aus」と入力', '📚 无法在此关闭 — 输入 “aus”'],
  learnBtn: ['devops learn', 'devops learn', 'devops learn', 'devops learn', 'devops learn', 'devops learn', 'devops learn'],
  // Status display (concept 20261115-2350-devops-status): the state under the prompt, the last benefit, the info card.
  stActive: ['active', 'aktiv', 'activo', 'actif', 'ativo', '稼働中', '运行中'],
  stInactive: ['not active', 'nicht aktiv', 'inactivo', 'inactif', 'inativo', '停止中', '未运行'],
  stNoHooks: ['hooks are not running', 'Hooks laufen nicht', 'los hooks no se ejecutan', 'les hooks ne tournent pas', 'os hooks não estão rodando', 'フックが動いていません', '钩子未运行'],
  stNoMcp: ['MCP server not connected', 'MCP-Server nicht verbunden', 'servidor MCP sin conexión', 'serveur MCP non connecté', 'servidor MCP desconectado', 'MCP サーバー未接続', 'MCP 服务器未连接'],
  echoNarrow1: ['Boom: up to {t} tokens saved, search narrowed.', 'Zack: bis zu {t} Tokens gespart, Suche eingegrenzt.', '¡Zas! Hasta {t} tokens ahorrados, búsqueda acotada.', 'Et hop : jusqu’à {t} tokens économisés, recherche ciblée.', 'Pronto: até {t} tokens poupados, busca afunilada.', 'やった: 最大 {t} トークン節約、検索を絞りました。', '搞定：最多省下 {t} 个 token，搜索已收窄。'],
  echoNarrow2: ['Up to {t} tokens never loaded. You are welcome.', 'Bis zu {t} Tokens gar nicht erst geladen. Gern geschehen.', 'Hasta {t} tokens que ni se cargaron. De nada.', 'Jusqu’à {t} tokens jamais chargés. De rien.', 'Até {t} tokens que nem foram carregados. De nada.', '最大 {t} トークンを読み込まずに済みました。どういたしまして。', '最多 {t} 个 token 根本没加载。不客气。'],
  echoLocal: ['{t} tokens written by the local model, not on your plan.', '{t} Tokens hat das lokale Modell geschrieben, nicht dein Abo.', '{t} tokens escritos por el modelo local, no por tu plan.', '{t} tokens écrits par le modèle local, pas par ton forfait.', '{t} tokens escritos pelo modelo local, não pelo seu plano.', '{t} トークンはローカルモデルが書きました。プランは無傷です。', '{t} 个 token 由本地模型写出，没花你的套餐。'],
  infoHead: ['tokens kept out of your context', 'Tokens aus deinem Kontext ferngehalten', 'tokens fuera de tu contexto', 'tokens gardés hors de ton contexte', 'tokens fora do seu contexto', 'トークンをコンテキストに入れずに済みました', '个 token 没进入你的上下文'],
  infoHeadNote: ['estimate · net · 7 days', 'geschätzt · netto · 7 Tage', 'estimación · neto · 7 días', 'estimation · net · 7 jours', 'estimativa · líquido · 7 dias', '推定 · 差し引き · 7 日間', '估算 · 净值 · 7 天'],
  infoNarrowed: ['searches narrowed · up to {t} tokens', 'Suchen eingegrenzt · bis zu {t} Tokens', 'búsquedas acotadas · hasta {t} tokens', 'recherches ciblées · jusqu’à {t} tokens', 'buscas afuniladas · até {t} tokens', '件の検索を絞り込み · 最大 {t} トークン', '次搜索已收窄 · 最多 {t} 个 token'],
  infoShipped: ['branches shipped · {n} test runs reused', 'Branches ausgeliefert · {n} Testläufe wiederverwendet', 'ramas entregadas · {n} pruebas reutilizadas', 'branches livrées · {n} tests réutilisés', 'branches entregues · {n} testes reaproveitados', 'ブランチを出荷 · テスト再利用 {n} 回', '个分支已发布 · 复用 {n} 次测试'],
  infoApi: ['on API credit instead of your plan · {n} runs', 'aufs API-Guthaben statt aufs Abo · {n} Läufe', 'con crédito de API en vez del plan · {n} ejecuciones', 'sur le crédit API au lieu du forfait · {n} exécutions', 'no crédito de API em vez do plano · {n} execuções', 'を API クレジットで処理（プラン外）· {n} 回', '走 API 额度而非套餐 · {n} 次'],
  infoGuards: ['guard interventions', 'Eingriffe der Schutz-Hooks', 'intervenciones de los guardas', 'interventions des garde-fous', 'intervenções dos guardas', '回のガード介入', '次防护拦截'],
  infoOwn: ['tokens the hooks themselves used', 'Tokens Eigenverbrauch der Hooks', 'tokens que usaron los propios hooks', 'tokens consommés par les hooks', 'tokens gastos pelos próprios hooks', 'トークンをフック自身が使用', '个 token 为钩子自身消耗'],
  noteMeasuredSince: ['measured · since {s}', 'gemessen · seit {s}', 'medido · desde {s}', 'mesuré · depuis {s}', 'medido · desde {s}', '実測 · {s} から', '实测 · 自 {s} 起'],
  noteMeasured7: ['measured · 7 days', 'gemessen · 7 Tage', 'medido · 7 días', 'mesuré · 7 jours', 'medido · 7 dias', '実測 · 7 日間', '实测 · 7 天'],
  noteCounted7: ['counted · 7 days', 'gezählt · 7 Tage', 'contado · 7 días', 'compté · 7 jours', 'contado · 7 dias', '集計 · 7 日間', '计数 · 7 天'],
  infoFoot: ['From local logs · no model call', 'Aus lokalen Protokollen · kein Modellaufruf', 'De registros locales · sin llamada al modelo', 'Depuis les journaux locaux · aucun appel au modèle', 'De registros locais · sem chamada ao modelo', 'ローカルのログから · モデル呼び出しなし', '来自本地日志 · 不调用模型'],
  infoEmpty: ['No savings logged yet.', 'Noch keine Ersparnis protokolliert.', 'Aún no hay ahorros registrados.', 'Aucune économie enregistrée pour l’instant.', 'Nenhuma economia registrada ainda.', 'まだ節約の記録がありません。', '尚无节省记录。'],
  optOffBtn: ['Switch devops off …', 'devops ausschalten …', 'Apagar devops …', 'Désactiver devops …', 'Desligar devops …', 'devops をオフにする …', '关闭 devops …'],
  optOffTitle: ['Switch devops off', 'devops ausschalten', 'Apagar devops', 'Désactiver devops', 'Desligar devops', 'devops をオフにする', '关闭 devops'],
  optOnTitle: ['Switch devops on', 'devops einschalten', 'Encender devops', 'Activer devops', 'Ligar devops', 'devops をオンにする', '开启 devops'],
  optSession: ['Only this session', 'Nur diese Session', 'Solo esta sesión', 'Seulement cette session', 'Só esta sessão', 'このセッションのみ', '仅本次会话'],
  optProject: ['For this project (permanent)', 'Für dieses Projekt (dauerhaft)', 'Para este proyecto (permanente)', 'Pour ce projet (permanent)', 'Para este projeto (permanente)', 'このプロジェクト（恒久）', '此项目（永久）'],
  optCancel: ['Cancel', 'Abbrechen', 'Cancelar', 'Annuler', 'Cancelar', 'キャンセル', '取消'],
  optOnSession: ['On for this session', 'Für diese Session einschalten', 'Encender en esta sesión', 'Activer pour cette session', 'Ligar nesta sessão', 'このセッションでオン', '本次会话开启'],
  optOnProject: ['On for this project', 'Für dieses Projekt einschalten', 'Encender en este proyecto', 'Activer pour ce projet', 'Ligar neste projeto', 'このプロジェクトでオン', '此项目开启'],
  optChipSession: ['devops · off (session)', 'devops · aus (Session)', 'devops · apagado (sesión)', 'devops · désactivé (session)', 'devops · desligado (sessão)', 'devops · オフ（セッション）', 'devops · 已关（会话）'],
  optChipProject: ['devops · off (project)', 'devops · aus (Projekt)', 'devops · apagado (proyecto)', 'devops · désactivé (projet)', 'devops · desligado (projeto)', 'devops · オフ（プロジェクト）', 'devops · 已关（项目）'],
  optEnable: ['switch on', 'einschalten', 'encender', 'activer', 'ligar', 'オンにする', '开启'],
  toastOptOffSession: ['devops is off for this session — hooks stay silent from the next event', 'devops ist für diese Session aus — Hooks schweigen ab dem nächsten Ereignis', 'devops está apagado en esta sesión — los hooks callan desde el próximo evento', 'devops est désactivé pour cette session — les hooks se taisent dès le prochain événement', 'devops está desligado nesta sessão — os hooks se calam a partir do próximo evento', 'このセッションの devops はオフ — 次のイベントからフックは沈黙します', '本次会话已关闭 devops — 从下一个事件起钩子静默'],
  toastOptOffGlobal: ['devops is off in all projects; the Home pane switches it back on', 'devops ist in allen Projekten aus; im Home schaltest du es wieder ein', 'devops está apagado en todos los proyectos; Home lo vuelve a encender', 'devops est désactivé dans tous les projets ; Home le réactive', 'devops está desligado em todos os projetos; o Home o religa', 'すべてのプロジェクトで devops はオフ。Home から再びオンにできます', '所有项目已关闭 devops；可在 Home 中重新开启'],
  toastOptOffProject: ['devops is off for this project (.claude/settings.local.json)', 'devops ist für dieses Projekt aus (.claude/settings.local.json)', 'devops está apagado en este proyecto (.claude/settings.local.json)', 'devops est désactivé pour ce projet (.claude/settings.local.json)', 'devops está desligado neste projeto (.claude/settings.local.json)', 'このプロジェクトの devops はオフ (.claude/settings.local.json)', '此项目已关闭 devops (.claude/settings.local.json)'],
  toastOptOn: ['devops is on again', 'devops ist wieder an', 'devops vuelve a estar encendido', 'devops est de nouveau actif', 'devops está ligado de novo', 'devops が再びオンになりました', 'devops 已重新开启'],
  // #1239: an unfinished concept after a restart, one band row with three buttons.
  conceptOpen: ['Concept {t} is still open{r}{w}. Continue?', 'Konzept {t} ist noch offen{r}{w}. Fortsetzen?', 'El concepto {t} sigue abierto{r}{w}. ¿Continuar?', 'Le concept {t} est encore ouvert{r}{w}. Continuer ?', 'O conceito {t} ainda está aberto{r}{w}. Continuar?', 'コンセプト {t} はまだ開いています{r}{w}。続けますか？', '概念 {t} 仍未完成{r}{w}。继续吗？'],
  conceptRound: [' (round {n}', ' (Runde {n}', ' (ronda {n}', ' (tour {n}', ' (rodada {n}', '（ラウンド {n}', '（第 {n} 轮'],
  conceptLast: ['last {t}', 'zuletzt {t}', 'último {t}', 'dernier {t}', 'último {t}', '最終 {t}', '最近 {t}'],
  backlogChip: ['{n} open issues', '{n} offene Issues', '{n} issues abiertos', '{n} issues ouverts', '{n} issues abertos', '未解決の issue {n} 件', '{n} 个未关闭 issue'],
  backlogRule: [
    'Trigger: {n} open issues, 30-day mean {a} (+{p} %)',
    'Auslöser: {n} offene Issues, Ø der letzten 30 Tage {a} (+{p} %)',
    'Motivo: {n} issues abiertos, media de 30 días {a} (+{p} %)',
    'Déclencheur : {n} issues ouverts, moyenne sur 30 jours {a} (+{p} %)',
    'Motivo: {n} issues abertos, média de 30 dias {a} (+{p} %)',
    '理由: 未解決 {n} 件、30日平均 {a}（+{p} %）',
    '触发：{n} 个未关闭 issue，30 天均值 {a}（+{p} %）',
  ],
  backlogBtn: ['Run the backlog', 'Backlog abarbeiten', 'Procesar el backlog', 'Traiter le backlog', 'Processar o backlog', 'バックログを処理', '处理待办'],
  backlogPrompt: ['run the backlog', 'Backlog abarbeiten', 'run the backlog', 'run the backlog', 'run the backlog', 'run the backlog', 'run the backlog'],
  conceptResume: ['Continue', 'Fortsetzen', 'Continuar', 'Continuer', 'Continuar', '続ける', '继续'],
  conceptLater: ['Later', 'Später', 'Más tarde', 'Plus tard', 'Depois', '後で', '稍后'],
  conceptClose: ['Close out', 'Abschließen', 'Cerrar', 'Clôturer', 'Encerrar', '完了する', '结束'],
  toastOptFailed: ['devops could not be switched here — use /plugin', 'devops ließ sich hier nicht umschalten — /plugin nutzen', 'No se pudo cambiar devops aquí — usa /plugin', 'Impossible de basculer devops ici — utilisez /plugin', 'Não foi possível alternar o devops aqui — use /plugin', 'ここでは切り替えできません — /plugin を使用', '无法在此切换 devops — 请用 /plugin'],
} as const

export type StrKey = keyof typeof TABLE

/** The string `key` in `loc`, `{name}` placeholders filled; an unknown key or a gap falls back to English. */
export function tr(loc: Locale, key: StrKey, vars: Record<string, string | number> = {}): string {
  const row = TABLE[key] as readonly string[]
  const idx = LOCALES.indexOf(loc)
  const text = (idx >= 0 ? row[idx] : undefined) || row[0] || ''
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m))
}

const LOCALE_NAMES: Array<[Locale, RegExp]> = [
  ['de', /^(de\b|de[-_]|german|deutsch)/i],
  ['es', /^(es\b|es[-_]|spanish|espa[nñ]ol|castellano)/i],
  ['fr', /^(fr\b|fr[-_]|french|fran[cç]ais)/i],
  ['pt', /^(pt\b|pt[-_]|portuguese|portugu[eê]s)/i],
  ['ja', /^(ja\b|ja[-_]|japanese|日本語)/i],
  ['zh', /^(zh\b|zh[-_]|chinese|中文|简体|繁體|繁体)/i],
]

/** The band's language from the Claude Code `language` setting ("german", "de", "日本語" …); anything else is English. */
export function localeFrom(setting: unknown): Locale {
  const v = typeof setting === 'string' ? setting.trim() : ''
  if (!v) return 'en'
  const hit = LOCALE_NAMES.find(([, re]) => re.test(v))
  return hit ? hit[0] : 'en'
}

// --- Context ring (B5–B7): share of the effective auto-compact threshold. ---

/** Tokens Claude Code keeps free for the compaction summary below the window; only the default threshold uses it. */
export const COMPACT_BUFFER_TOKENS = 13_000
export const RING_AMBER_FROM = 80
export const RING_SIZE = 32
export const RING_CHIP_SIZE = 14

export type CompactEnv = {
  /** CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: compact at this share of the window. */
  pctOverride?: number | null
  /** The user's own auto-compact window in tokens (settings `autoCompactWindow` / CLAUDE_CODE_AUTO_COMPACT_WINDOW). */
  windowCap?: number | null
}

/** The token count where the session compacts, from the measured `window` and the user's own settings — never a model constant. */
export function compactThreshold(window: number, env: CompactEnv = {}): number {
  const cap = env.windowCap && env.windowCap > 0 ? Math.min(window, env.windowCap) : window
  const buffer = Math.min(COMPACT_BUFFER_TOKENS, cap * 0.1)
  let threshold = cap - buffer
  const pct = env.pctOverride
  if (typeof pct === 'number' && pct > 0 && pct <= 100) threshold = Math.min(threshold, (cap * pct) / 100)
  return Math.max(1, threshold)
}

/**
 * Ring percent: tokens in use ÷ the effective auto-compact threshold (100 = compacts now), capped at 100.
 * Without a measured window the plain context share stands in. Null when nothing was measured.
 */
export function ringPercent(b: Budget | null, env: CompactEnv = {}): number | null {
  if (!b) return null
  const window = typeof b.contextWindow === 'number' && b.contextWindow > 0 ? b.contextWindow : null
  const tokens =
    typeof b.contextTokens === 'number' ? b.contextTokens : window && b.context !== null ? (b.context / 100) * window : null
  if (window && tokens !== null) return Math.max(0, Math.min(100, Math.round((tokens / compactThreshold(window, env)) * 100)))
  return b.context === null ? null : Math.max(0, Math.min(100, b.context))
}

export type WorkState = { concept: boolean; changes: boolean; steps: boolean; settled?: boolean }

/**
 * B7: amber ring + Compact button from 80 % — only while work is open (an open concept page, unshipped
 * changes, open plan steps) and not right after a ship / released / finished card (🟩 heading), where a
 * compaction would only burn tokens.
 */
export function compactAdvised(pct: number | null, work: WorkState, card: CardView | null): boolean {
  if (pct === null || pct < RING_AMBER_FROM) return false
  if (card && /^🟩/u.test(card.heading)) return false
  // After a ship the branch stays "ahead" of main (squash merge) and the plan is done: only an open concept page still counts.
  if (work.settled) return work.concept
  return work.concept || work.changes || work.steps
}

const RING = { track: '#3a3a3a', neutral: '#9a9a9a', amber: '#e6c36a' }

/** The ring as SVG: grey track, arc from 12 o'clock; amber when advised. `size` in CSS px. */
export function ringSvg(pct: number, amber: boolean, size = RING_SIZE): string {
  const stroke = Math.max(2, Math.round(size / 7))
  const r = (size - stroke) / 2
  const c = size / 2
  const len = 2 * Math.PI * r
  const arc = (Math.max(0, Math.min(100, pct)) / 100) * len
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${RING.track}" stroke-width="${stroke}"/>` +
    `<circle cx="${c}" cy="${c}" r="${r}" fill="none" stroke="${amber ? RING.amber : RING.neutral}" stroke-width="${stroke}" stroke-linecap="round" ` +
    `stroke-dasharray="${arc.toFixed(2)} ${len.toFixed(2)}" transform="rotate(-90 ${c} ${c})"/>` +
    `</svg>`
  )
}

// --- Cleanup block (B11, B12): what shows, and why. ---

/** `cleanup.nudgeThreshold` default of devops-config.js. */
export const NUDGE_THRESHOLD_DEFAULT = 50

/** The nudge threshold from config files in order project > global; default 50. Same validity as devops-config.js (integer 1..100000). */
export function nudgeThresholdFrom(...layers: unknown[]): number {
  for (const l of layers) {
    const sec = l && typeof l === 'object' ? (l as { cleanup?: { nudgeThreshold?: unknown } }).cleanup : undefined
    const v = sec && typeof sec === 'object' ? sec.nudgeThreshold : undefined
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 100000) return v
  }
  return NUDGE_THRESHOLD_DEFAULT
}

export type CleanupView = {
  /** The number the band, the status line and ss.orphan.nudge.js name. */
  n: number
  rows: Array<{ key: 'rowAgent' | 'rowCopies' | 'rowBranches' | 'rowBroken'; n: number }>
  rule: { kind: 'inactive' | 'count'; n: number; t: number }
}

/**
 * B12: the cleanup block shows when inactive unmerged work exists (always), or when all leftovers
 * (open work, copies and landed leftovers hygiene would remove) exceed `threshold`; otherwise null.
 */
export function cleanupView(h: Hygiene | null, threshold: number): CleanupView | null {
  if (!h) return null
  const copies = h.copies || 0
  const n = h.branches + h.worktrees + copies
  const total = n + (h.landed || 0)
  const inactive = h.inactive || 0
  if (n === 0 && inactive === 0) return null
  if (inactive === 0 && total <= threshold) return null
  const agent = h.agent || 0
  const broken = h.broken || 0
  const rows = [
    { key: 'rowAgent' as const, n: agent },
    { key: 'rowCopies' as const, n: copies },
    { key: 'rowBranches' as const, n: Math.max(0, h.branches + h.worktrees - agent - broken) },
    { key: 'rowBroken' as const, n: broken },
  ].filter(r => r.n > 0)
  return { n, rows, rule: inactive > 0 ? { kind: 'inactive', n: inactive, t: threshold } : { kind: 'count', n: total, t: threshold } }
}

// --- Backlog block: the cleanup block's sibling for issues that pile up (scripts/backlog-scan.js). ---

/** The report line stays this long after the scan, as the orphan report does. */
const BACKLOG_MAX_AGE_MS = 72 * 3_600_000

export type BacklogView = { open: number; avg: number; pct: number; slug: string }

/**
 * This repo's entry of ~/.claude/backlog-report.json when it is due (open issues clearly above the
 * 30-day mean, decided by scripts/lib/backlog-metric.js) and at most 72 h old; else null. Matched by
 * the longest path prefix, so a worktree under the main checkout finds it.
 */
export function backlogFrom(report: unknown, cwd: string, now: number): BacklogView | null {
  const repos = report && typeof report === 'object' ? (report as { repos?: unknown }).repos : null
  if (!Array.isArray(repos) || !cwd) return null
  const here = norm(cwd)
  const e = (repos as Array<{ path?: string; at?: string; open?: number; avg30?: number; due?: boolean; slug?: string }>)
    .filter(r => r && r.path && (here === norm(r.path) || here.startsWith(`${norm(r.path)}/`)))
    .sort((a, b) => norm(b.path as string).length - norm(a.path as string).length)[0]
  const t = Date.parse((e && e.at) || '')
  if (!e || e.due !== true || !Number.isFinite(t) || now - t > BACKLOG_MAX_AGE_MS) return null
  const open = Number(e.open) || 0
  const avg = Math.round(Number(e.avg30) || 0)
  return { open, avg, pct: avg > 0 ? Math.round(((open - avg) / avg) * 100) : 100, slug: String(e.slug || '') }
}

export function backlogRuleText(v: BacklogView, loc: Locale): string {
  return tr(loc, 'backlogRule', { n: v.open, a: v.avg, p: v.pct })
}

export function ruleText(v: CleanupView, loc: Locale): string {
  return tr(loc, v.rule.kind === 'inactive' ? 'ruleInactive' : 'ruleCount', { n: v.rule.n, t: v.rule.t })
}

// --- Cross-session run marker (B13) and learn history (B14). ---

export const RUN_STALE_MS = 2 * 3_600_000

export function sameRepo(a: string, b: string): boolean {
  return !!a && !!b && norm(a) === norm(b)
}

/** Parses ~/.claude/devops-cleanup-run.json; null for anything that is not a marker. */
export function markerFrom(raw: unknown): RunMarker | null {
  const m = raw as Partial<RunMarker> | null
  if (!m || typeof m.repo !== 'string' || typeof m.session !== 'string' || !Number.isFinite(m.startedAt)) return null
  return { repo: m.repo, session: m.session, startedAt: m.startedAt as number, ...(Number.isFinite(m.endedAt) ? { endedAt: m.endedAt as number } : {}) }
}

/** A run is on right now: not ended, not older than 2 h (a crashed session never blocks for good). */
export function markerActive(m: RunMarker | null, repo: string, now: number): boolean {
  return !!m && sameRepo(m.repo, repo) && m.endedAt === undefined && now - m.startedAt < RUN_STALE_MS
}

/**
 * Whether this session's band hides the cleanup block: a run of another session is on for this repo,
 * or a finished run's end is not yet followed by a newer orphan report. Stale after 2 h. The session
 * that started the run keeps its own run state visible while it runs.
 */
export function markerHides(m: RunMarker | null, repo: string, sid: string, reportAt: number, now: number): boolean {
  if (!m || !sameRepo(m.repo, repo) || now - m.startedAt >= RUN_STALE_MS) return false
  if (m.endedAt === undefined) return m.session !== sid
  return reportAt <= m.endedAt
}

export const HISTORY_KEEP = 40
export const LEARN_MIN_LEFTOVERS = 3
export const LEARN_MIN_RUNS = 2

export function historyFrom(raw: unknown): CleanupHistory {
  const runs = raw && typeof raw === 'object' ? (raw as { runs?: unknown }).runs : null
  return {
    runs: (Array.isArray(runs) ? runs : [])
      .filter(r => r && typeof r.repo === 'string' && Number.isFinite(r.at) && r.causes && typeof r.causes === 'object')
      .slice(-HISTORY_KEEP),
  }
}

export function addRun(h: CleanupHistory, run: { repo: string; at: number; causes: Record<string, number> }): CleanupHistory {
  return { runs: [...h.runs, run].slice(-HISTORY_KEEP) }
}

/**
 * B14: the cause the latest run of `repo` left ≥ 3 inactive UNMERGED leftovers of, when an earlier run
 * did too (≥ 2 runs). Merged leftovers and removals for age or count never reach `causes`, so they never count.
 */
export function learnCause(h: CleanupHistory, repo: string): { cause: string; runs: number } | null {
  const mine = h.runs.filter(r => sameRepo(r.repo, repo))
  const last = mine[mine.length - 1]
  if (!last) return null
  const hits = (c: string) => mine.filter(r => (r.causes[c] || 0) >= LEARN_MIN_LEFTOVERS).length
  const cause = Object.keys(last.causes)
    .filter(c => (last.causes[c] || 0) >= LEARN_MIN_LEFTOVERS && hits(c) >= LEARN_MIN_RUNS)
    .sort((a, b) => (last.causes[b] || 0) - (last.causes[a] || 0))[0]
  return cause ? { cause, runs: hits(cause) } : null
}

/** The prompt of the learn offer: the cause named, the trigger phrase the router knows. */
export function learnPrompt(cause: string, runs: number): string {
  return [
    'devops learn',
    `Cleanup runs keep finding unmerged work that nobody continues: ${runs} runs each left at least ${LEARN_MIN_LEFTOVERS} inactive, unmerged leftovers of the same cause: "${cause}".`,
    'Find out why this work is not landed (what the sessions skip or forget) and propose a rule or workflow fix that stops it.',
  ].join('\n')
}

/**
 * #1150: how the last main turn ended when it brought no card. `aborted` = stopped (interrupt, a rejected call
 * the turn could not recover from); else `text` = the first line of the turn's answer. `at` = HH:MM.
 */
export type Halted = { aborted: boolean; text: string; at: string }

/** #1150: the first line of a card-less turn's answer, clamped for the idle row; '' when there is none. */
export function answerHead(answer: unknown, max = 80): string {
  if (typeof answer !== 'string') return ''
  const line = answer.split(/\r?\n/).map(l => l.replace(/^#+\s*/, '').replace(/\*\*/g, '').trim()).find(Boolean) || ''
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line
}

/** Claude Code's own "limit hit" line — the phrases of LIMIT_TEXT_RX in hooks/lib/burn-state.js; keep both in step. */
const LIMIT_TEXT_RX = /hit your (?:session|weekly|usage|opus|sonnet)?\s*limit|usage limit reached|(?:5-hour|weekly|session|opus) limit reached|limit reached\s*[∙·•|]/i

/**
 * True when a main turn ended on the usage limit: its whole answer is that one short line, which always names the
 * reset (or the engine names the limit as the reason). An answer that merely talks about a limit is not one.
 */
export function isLimitStop(answer: unknown, reason?: unknown): boolean {
  if (typeof reason === 'string' && /rate.?limit|usage.?limit/i.test(reason)) return true
  if (typeof answer !== 'string') return false
  const t = answer.trim()
  return t.length > 0 && t.length <= 200 && !t.includes('\n') && LIMIT_TEXT_RX.test(t) && /\breset/i.test(t)
}

/**
 * The sidebar title after a limit stop: `👉 ➜ 🔋 <topic>` (head: hooks/lib/title-scheme.js `paused-usage-reset`),
 * a 🔗 sub marker kept. Only a ⏳ (or 🧘 load-wait, 🔥 burn) title changes — a card's outcome says more than "Limit". Read: the 3.0 head
 * (`⏳ ➜ 🤖 X`, `⏳ ➜ 🤖🤖🤖 X`), the worded one up to 2.8 (`⏳ ➜ 🤖 Team ┃ X`) and a bare `⏳ X`.
 * Null = leave the title.
 */
export function limitTitle(title: unknown): string | null {
  if (typeof title !== 'string') return null
  const m = /^(🔗\s+)?(?:⏳|🧘|🔥)\s*(?:➜\s*\S+\s+)?(?:[^┃]{1,30}┃\s*)?(.*)$/u.exec(title.trim())
  const topic = m ? m[2]!.trim() : ''
  return topic ? `${m![1] ? '🔗 ' : ''}👉 ➜ 🔋 ${topic}` : null
}

/** #1150: the idle row's status after a card-less turn: "⏸ Stopped — waiting for you · 14:02" or "Last: {answer} · 14:02". */
export function haltedLine(h: Halted | null, loc: Locale): string {
  if (!h) return ''
  const at = h.at ? ` · ${h.at}` : ''
  if (h.aborted) return `${tr(loc, 'stopped')}${at}`
  return h.text ? `${tr(loc, 'last')} ${h.text}${at}` : ''
}

/** HH:MM of `ms` in local time — the card's own `at` format. */
export function clockAt(ms: number): string {
  const d = new Date(ms)
  return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : ''
}

/** #1150: the offline card renderer's command line (`node ".../mcp-server/index.js" --render-card …`), as card-guard.js reads it. */
const OFFLINE_RENDER_RE = /mcp-server[\\/]index\.js["']?\s+--render-card\b/

/** #1150: a shell call that ran the offline card renderer. */
export function isOfflineCardRender(tool: unknown, command: unknown): boolean {
  return (tool === 'Bash' || tool === 'PowerShell') && typeof command === 'string' && OFFLINE_RENDER_RE.test(command)
}

/** #1150: where the offline renderer leaves the card's band data for the session (under the home dir). */
export function bandCardFile(home: string, sid: string): string {
  return `${home}/.claude/devops-band/card-${String(sid).replace(/[^\w.-]/g, '_')}.json`
}

/**
 * #1203: the session's last card as the band last drew it (any render path: MCP or offline), so a resumed process
 * can draw it again. `text: null` = the card was spent (a typed prompt, a button press): nothing to restore.
 */
export function bandLastCardFile(home: string, sid: string): string {
  return `${home}/.claude/devops-band/last-${String(sid).replace(/[^\w.-]/g, '_')}.json`
}

/** #1203: the stored last card's text when it belongs to `sid` and was not spent; else null. Never throws. */
export function restoredCardText(j: unknown, sid: string): string | null {
  if (!j || typeof j !== 'object' || !sid) return null
  const { text, sid: owner } = j as { text?: unknown; sid?: unknown }
  if (owner !== sid || typeof text !== 'string' || !text) return null
  return text
}

/**
 * #1150: the stored card's text when this Bash call wrote it — `writtenAt` not before the call started
 * (`since`, with a small clock skew allowed) and not in the future — else null. A render that wrote nothing
 * (refused, local-ship exit, a hidden exit code) never brings back the session's previous card.
 */
export function bandCardText(j: unknown, since: number, now: number, skewMs = 2_000): string | null {
  if (!j || typeof j !== 'object') return null
  const { text, writtenAt } = j as { text?: unknown; writtenAt?: unknown }
  const at = typeof writtenAt === 'string' ? Date.parse(writtenAt) : NaN
  if (typeof text !== 'string' || !text || !Number.isFinite(at) || at < since - skewMs || at > now + 60_000) return null
  return text
}

/** B10: "Last: {title} · {time}", dim, left of the idle row; '' without a last card. */
export function lastLine(last: { title: string; at: string } | null, loc: Locale): string {
  if (!last || !last.title) return ''
  return `${tr(loc, 'last')} ${last.title}${last.at ? ` · ${last.at}` : ''}`
}

/** The cleanup-count label "42 Altlasten" in `loc`. */
export function junkLabel(n: number, loc: Locale): string {
  return tr(loc, 'junk', { n })
}

/**
 * B17: a pure mode-activation card (batch collect mode `👉 📚 Batch — sammelt …`) whose points are usage
 * hints, not decisions: the band folds them behind a `?`. Ship / decision / concept / test cards (their steps are the CTA) keep their CTA points open.
 */
export function isHintCard(c: { heading: string; points: readonly string[] } | null): boolean {
  return !!c && c.points.length > 0 && /^(?:👉|🟦)\s*📚\s*Batch/u.test(c.heading)
}

/**
 * The batch hint card's heading with the live note count: the card froze "0 Einträge" at render time, the
 * count source is batchView(). null when the heading names no count (another wording): the caller keeps
 * the band's own batch chip then.
 */
export function liveBatchHeading(heading: string, n: number): string | null {
  const m = heading.match(/\d+(\s+)(Eintrag|Einträge|entry|entries)/u)
  if (!m) return null
  const de = m[2] === 'Eintrag' || m[2] === 'Einträge'
  const word = de ? (n === 1 ? 'Eintrag' : 'Einträge') : n === 1 ? 'entry' : 'entries'
  return heading.replace(m[0], `${n}${m[1]}${word}`)
}

/** hooks/lib/project-thread.js afterHarness, mirrored: a thread prompt without the harness blocks in front of its envelope. */
function afterHarness(text: string): string {
  let rest = text
  for (let m = /^\s*<(system-reminder|task-notification)\b[^>]*>/.exec(rest); m; m = /^\s*<(system-reminder|task-notification)\b[^>]*>/.exec(rest)) {
    const end = rest.indexOf(`</${m[1]}>`, m[0].length)
    if (end < 0) return text
    rest = rest.slice(end + String(m[1]).length + 3)
  }
  return /^\s*(?:@"[^"\n]*"\s*)*<(?:wake|relay|coordinator-relay|project_claude_message)\b/.test(rest) ? rest : text
}

/** The app's own no-output nudge and other meta / machine turns: text that is not a typed prompt. */
export function startsTypedTurn(e: { text?: string; isMeta?: unknown; origin?: { kind?: string } | null }): boolean {
  const t = afterHarness(e.text || '').trim()
  if (!t || e.isMeta === true) return false
  if (e.origin && e.origin.kind === 'plugin') return false
  return !/^(?:\[Your previous response had no visible output|<task-notification>|<system-reminder>)/i.test(t)
}

/**
 * The person's own move in THIS chat: typed, or a press on a band button (a plugin submit). Not a note from the app,
 * another session or agent, and not a prompt of the app, a hook or a timer (`BURN_TICK: …`, `Read-back check …`). The
 * openings follow INJECTED_PROMPT in hooks/lib/locale.js by hand: the mod bundle cannot require the CommonJS lib.
 */
export function isPersonPrompt(e: { text?: string; isMeta?: unknown }): boolean {
  const t = afterHarness(e.text || '').trim()
  return !!t && e.isMeta !== true && !/^(?:<|\[(?:Your previous response|Request interrupted|governor\b)|Another Claude session sent|Continue from where you left off|The app was quit while you were working|This session is being continued|Stop hook feedback:|Silently |Read-back check\b|Base directory for this skill:|Skill \/|(?:Background|Task) \(from the session\b|[A-Z]+(?:_[A-Z]+)+:)/.test(t)
}

/**
 * A Claude Projects thread prompt: the wake envelope or a coordinator / thread relay, also with uploads in front
 * (`@"C:\…\image.png" <wake …>`). The same envelope rules as hooks/lib/project-thread.js (WAKE_PATTERN, RELAY_PATTERN),
 * kept in step by hand: the mod bundle cannot require the CommonJS lib.
 */
export function isThreadPrompt(text: string | undefined): boolean {
  const t = afterHarness(text || '').replace(/^\s*(?:@"[^"\n]*"\s*)+(?=<(?:wake|relay|coordinator-relay|project_claude_message)\b)/, '')
  return /^\s*<wake\b[^>]*>\s*<project\b[^>]*\bid="chan_/.test(t) || /^\s*<(?:coordinator-relay\b|relay\s+from=|project_claude_message\b)/.test(t)
}

/** A thread tool call (`mcp__hearthbot__*`): only a Projects thread session has them. */
export function isThreadTool(tool: string): boolean {
  return tool.startsWith('mcp__hearthbot__')
}

/** The band's clamps (#3, c120): a CTA point shows at most this many characters (2 lines at normal width), a title one line. */
// The renderer's 120-character limit counts the point text without its leading status icon + space.
export const POINT_CLAMP = 123
export const TITLE_CLAMP = 60

/** `text` cut to `max` characters with "…" (word end where one is near); unchanged when it fits. */
export function clampText(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max - 1)
  const sp = cut.lastIndexOf(' ')
  return `${(sp > max * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

/** A ship / released / finished card (🟩 heading): the work it reports is shipped. */
export function isShippedCard(c: { heading: string } | null): boolean {
  return !!c && /^🟩/u.test(c.heading)
}

/**
 * #1157: a landed ship / release card — green, or 👉 asking to promote, with a 🚀 and a version in its heading.
 * A failed (🟥) or running (⏳) release is no release to remember.
 */
export function isReleaseCard(c: { heading: string } | null): boolean {
  return !!c && /^(?:🟩|👉)\s*🚀/u.test(c.heading) && /\bv?\d+\.\d+\.\d+\b/.test(c.heading)
}

/**
 * #1157: the release line a later card keeps beside its own status — the release heading without its status
 * icon and its trailing question ("🟩 🚀 Released Alpha — v0.270.1 — nach Beta promoten?" → "🚀 Released Alpha — v0.270.1").
 */
export function releaseLine(heading: string): string {
  return heading.replace(/^(?:🟩|👉|⏳|🧘|🔥|🟥|🟦)\s*/u, '').replace(/\s+—\s+[^—]*\?\s*$/u, '').trim()
}

/**
 * The band offers "Archive" for a green card (shipped, released, finished analysis) while nothing runs,
 * and for a landed release card whose only open point is the promote question (👉 🚀 … vX.Y.Z, #1200).
 * The press calls the Desktop app's own archive_session through $.mcp.call — no model turn.
 */
export function archiveOffered(c: { heading: string } | null, working: boolean): boolean {
  return !working && (isShippedCard(c) || isReleaseCard(c) || isPromotedCard(c))
}

/** A promotion card (🎊, "👉 🎊 Beta — v0.411.1 — nach Stable?"): the work is shipped, the band offers to archive beside it. */
export function isPromotedCard(c: { heading: string } | null): boolean {
  return !!c && /^(?:🟩|👉)\s*🎊/u.test(c.heading) && /\bv?\d+\.\d+\.\d+\b/.test(c.heading)
}

/**
 * The band's code is the plugin version loaded at session start; an in-place plugin update leaves it running while
 * the offline card renderer, new hooks and scripts already run the new version — the two then disagree (2026-11-28:
 * a 0.411.2 card carried its own Archivieren, the 0.411.1 band did not know to hide it, so it showed twice).
 * Null when nothing is known or both match; else the two versions for the "restart the session" toast.
 */
export function versionSkew(loaded: string, onDisk: string): { from: string; to: string } | null {
  const a = String(loaded || '').trim()
  const b = String(onDisk || '').trim()
  return a && b && a !== b ? { from: a, to: b } : null
}

/** The card's own close buttons (card-widget.js CLOSE_BUTTONS, archive prompt): the band draws its direct archive button instead. */
export function isCardClosePrompt(prompt: string): boolean {
  const p = String(prompt || '')
  return (TABLE.archivePrompt as readonly string[]).includes(p)
}

/** archive_session's answer: null = archived; else the app's reason (pinned, still working, …), one line. */
export function archiveRefusal(res: { isError?: boolean; content?: unknown } | null | undefined): string | null {
  if (!res || !res.isError) return null
  const blocks = Array.isArray(res.content) ? res.content : []
  const text = blocks
    .map(b => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  return (text || 'archive_session failed').slice(0, 160)
}

// --- The card's type scale as an image (B2): the mod API's Text has size names but no pixel values. ---

export const CARD_FONT = "system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,'Apple Color Emoji','Segoe UI Emoji','Noto Color Emoji',sans-serif"
/** Longer text falls back to the wrapping Text element: an image cannot wrap. */
export const CARD_SVG_MAX_WIDTH = 560

export type CardRole = 'title' | 'heading' | 'time'
/** card-widget.js: title and heading 16 px / 500 in the primary colour, the time 12 px tabular in the secondary colour. */
export const CARD_TYPE: Record<CardRole, { px: number; weight: number; secondary: boolean; tabular: boolean }> = {
  title: { px: 16, weight: 500, secondary: false, tabular: false },
  heading: { px: 16, weight: 500, secondary: false, tabular: false },
  time: { px: 12, weight: 400, secondary: true, tabular: true },
}

/** Width of `text` at `px` in a system sans: a per-character estimate (the engine cannot measure text), padded a little so nothing clips. */
export function estimateTextWidth(text: string, px: number, tabular = false): number {
  let em = 0
  for (const ch of Array.from(text)) {
    const cp = ch.codePointAt(0) || 0
    if (cp > 0x2e80 || cp >= 0x1f000) em += 1.05 // CJK, kana, emoji
    else if (cp >= 0x2190 && cp <= 0x2bff) em += 1.0 // arrows, symbols (› — ✓)
    else if (tabular && /\d/.test(ch)) em += 0.62
    else if (/[iIl.,:;'|!]/.test(ch)) em += 0.32
    else if (/[ ()\[\]\-/]/.test(ch)) em += 0.38
    else if (/[mwMW@]/.test(ch)) em += 0.9
    else if (/[A-Z]/.test(ch)) em += 0.68
    else em += 0.57
  }
  return Math.ceil(em * px * 1.06) + 2
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * One line of card text as an SVG image at the card's exact size, weight and colours (dark / light by the
 * frame's colour scheme). Null when it would not fit CARD_SVG_MAX_WIDTH: the caller falls back to Text.
 */
export function cardTextSvg(text: string, role: CardRole): { source: string; width: number; height: number; alt: string } | null {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (!t) return null
  const { px, weight, secondary, tabular } = CARD_TYPE[role]
  const width = estimateTextWidth(t, px, tabular)
  if (width > CARD_SVG_MAX_WIDTH) return null
  const height = Math.round(px * 1.5)
  const dark = secondary ? '#a9a9a9' : '#ececec'
  const light = secondary ? '#6b6b6b' : '#1f1f1f'
  const source =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<style>text{fill:${dark};font-family:${CARD_FONT};font-size:${px}px;font-weight:${weight};${tabular ? 'font-variant-numeric:tabular-nums;' : ''}}` +
    `@media (prefers-color-scheme: light){text{fill:${light}}}</style>` +
    `<text x="0" y="${Math.round(px * 1.12)}" xml:space="preserve">${xmlEscape(t)}</text></svg>`
  return { source, width, height, alt: t }
}

// --- Batch collect (docs/dev/mods.md § Batch collect): the mod files a note, the hook stays the fallback. ---

/** Upper bound for the writer process: it takes milliseconds, a hang must fall back to the hook. */
export const BATCH_WRITER_TIMEOUT_MS = 20_000
/** One attached item above this (decoded bytes) is left to the classic hook. */
export const BATCH_MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024

/** The drop reason, in the session's language: the note number and what "go" does (the hook's one visible line). */
export function batchDropReason(n: number, loc: Locale = 'en'): string {
  return marked(tr(loc, 'dropSaved', { n }))
}

/**
 * Cheap pre-filter before a process is spawned: a prompt that can never be a note (machine / meta text, a slash command,
 * nothing typed) is passed on without asking the writer. The writer stays the authority (`classify` in batch-state.js).
 */
export function batchMaybeCollectable(e: { text: string; isMeta?: boolean; command?: unknown; attachments?: readonly unknown[] }): boolean {
  if (e.isMeta === true || e.command) return false
  const t = typeof e.text === 'string' ? e.text.trim() : ''
  if (!t && !(e.attachments && e.attachments.length)) return false
  return !t.startsWith('/')
}

/** `ended`: the mode is still on file but ran out (expiry or note cap) with notes waiting — the band keeps Go and offers "keep collecting". */
export type BatchView = { count: number; notes: string[]; ended?: 'expired' | 'full' }

/** The band's wording for a collection that ended on its own, with the live count. */
export function batchEndedLine(loc: Locale, n: number): string {
  return n === 1 ? tr(loc, 'batchEnded1') : tr(loc, 'batchEnded', { n })
}

/** Longest preview line of one note in the band's list. */
export const BATCH_PREVIEW_CHARS = 80

/** The notes of batch.md with the session that wrote each one ('' for a note without that mark). */
function batchNotes(notesText: unknown): { session: string; text: string }[] {
  const raw = typeof notesText === 'string' ? notesText.replace(/\r\n?/g, '\n') : ''
  const parts = raw.split(/^<!--\s*\d{4}-\d{2}-\d{2}T[^\s>]*?(?:\s+s:([\w-]+))?\s*-->$/m)
  const out: { session: string; text: string }[] = []
  for (let i = 1; i < parts.length; i += 2) out.push({ session: parts[i] || '', text: parts[i + 1] || '' })
  return out
}

/** Each note's first non-empty line, clipped: the band's zero-token stand-in for `/do-batch status`. */
export function batchNotePreviews(notesText: unknown): string[] {
  return batchNotes(notesText).map(n => batchPreviewLine(n.text))
}

/** One note's preview: its first non-empty line, clipped to BATCH_PREVIEW_CHARS. */
export function batchPreviewLine(text: unknown): string {
  const line = (typeof text === 'string' ? text.replace(/\r\n?/g, '\n') : '').split('\n').map(l => l.trim()).find(Boolean) || '…'
  return line.length > BATCH_PREVIEW_CHARS ? `${line.slice(0, BATCH_PREVIEW_CHARS - 1)}…` : line
}

/**
 * The mode file as the band reads it: this session's collection with the note count and previews; else null.
 * Armed → plain view. Ran out on its own (expired or full) with notes waiting → the view carries `ended`; without notes, or
 * another session's, null. Two sessions can collect in one folder (#1492): the other one's notes are not counted here.
 */
export function batchViewFrom(modeText: unknown, notesText: unknown, sessionId: string, now: number): BatchView | null {
  let mode: { active?: unknown; expiresAt?: unknown; maxNotes?: unknown; sessionId?: unknown; sessions?: unknown } | null = null
  try {
    mode = typeof modeText === 'string' ? JSON.parse(modeText) : null
  } catch {
    mode = null
  }
  if (!mode || typeof mode !== 'object' || mode.active !== true) return null
  const names = (Array.isArray(mode.sessions) ? mode.sessions : [mode.sessionId]).filter(s => typeof s === 'string' && s)
  if (names.length && sessionId && !names.includes(sessionId)) return null
  const all = batchNotes(notesText)
  const mine = all.filter(n => !n.session || !sessionId || n.session === sessionId || !names.includes(n.session))
  const count = mine.length
  const previews = mine.map(n => batchPreviewLine(n.text))
  const ended: 'expired' | 'full' | null =
    typeof mode.expiresAt === 'string' && now >= Date.parse(mode.expiresAt) ? 'expired' : typeof mode.maxNotes === 'number' && mode.maxNotes > 0 && all.length >= mode.maxNotes ? 'full' : null
  if (ended) return count > 0 ? { count, notes: previews, ended } : null
  return { count, notes: previews }
}

/** The writer's stdout as a confirmed note number, or null for anything else (no JSON, `ok` not true, no positive integer). */
export function parseWriterOutput(stdout: unknown): { n: number; images: number } | null {
  if (typeof stdout !== 'string') return null
  const line = stdout.trim().split('\n').filter(Boolean).pop() || ''
  try {
    const j = JSON.parse(line) as { ok?: unknown; n?: unknown; images?: unknown }
    if (j && j.ok === true && typeof j.n === 'number' && Number.isInteger(j.n) && j.n > 0) {
      return { n: j.n, images: typeof j.images === 'number' ? j.images : 0 }
    }
  } catch {
    /* not JSON */
  }
  return null
}

// --- Status display (concept 20261115-2350-devops-status): what the plugin did, read from its own local logs. ---
// No model call anywhere: ~/.claude/devops-savings.jsonl (token guard, local-llm), devops-hook-telemetry-daily.json
// (hook runs and their output), api-credit-usage.jsonl, ship-timings.jsonl.

export const WEEK_MS = 7 * 86_400_000
/** How long the last benefit stays next to the dot before the line goes quiet again. */
export const ECHO_MS = 90_000
/** Main tool calls in a row without a fresh hook-telemetry record before the hooks count as not running. */
export const HOOK_MISS_LIMIT = 5
/** A telemetry record this much older than the tool call's start still counts as that call's. */
export const HOOK_FRESH_SLACK_MS = 2_000
export const STATUS_GREEN = '#7bc98f'
export const STATUS_RED = '#e07a7a'

/** JSONL text → its object rows; broken lines are left out. */
export function parseJsonl(text: unknown): Array<Record<string, unknown>> {
  if (typeof text !== 'string') return []
  const out: Array<Record<string, unknown>> = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const row = JSON.parse(line) as unknown
      if (row && typeof row === 'object' && !Array.isArray(row)) out.push(row as Record<string, unknown>)
    } catch {
      /* a cut or broken line */
    }
  }
  return out
}

function timeOf(row: Record<string, unknown>): number {
  const t = typeof row.ts === 'number' ? row.ts : Date.parse(String(row.ts || ''))
  return Number.isFinite(t) ? t : NaN
}

function numberOf(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/**
 * The savings log, netted: `net7` = blocked minus released estimates of the last 7 days (a block whose
 * identical call went ahead saved nothing), never below 0 — an ESTIMATE. `narrowed` rows are the measured
 * ones (an upper bound each) and count over the whole log, `since` its first row. `last` = the newest
 * observed benefit: a search that came back narrower, or text the local model wrote.
 * The 7 days are the same UTC days as overheadFrom's (`weekStart`), so the two can be set against each other.
 * `logFrom` = the token log's first row: that log is capped by size and can hold hours instead of 7 days.
 * `keptLog` / `blocksLog` count its window only; statModel needs them when the rollup of the week is missing.
 */
export function benefitFrom(rows: ReadonlyArray<Record<string, unknown>>, now: number, logFrom?: number): Benefit {
  let blocked = 0
  let released = 0
  let blockedCapped = 0
  let releasedCapped = 0
  let logNet = 0
  let logBlocks = 0
  const from7 = weekStart(now)
  const b: Benefit = { net7: 0, kept7: 0, blocks7: 0, released7: 0, narrowed: 0, narrowedTokens: 0, since: null, last: null }
  for (const row of rows) {
    const at = timeOf(row)
    if (!Number.isFinite(at)) continue
    if (b.since === null || at < b.since) b.since = at
    const tokens = Math.max(0, numberOf(row.estTokens))
    const recent = at >= from7
    const inLog = recent && logFrom !== undefined && at >= logFrom
    if (row.source === 'token-guard' && row.op === 'blocked' && recent) {
      blocked += tokens
      blockedCapped += cappedEstimate(row, tokens)
      b.blocks7++
      if (inLog) { logNet += cappedEstimate(row, tokens); logBlocks++ }
    } else if (row.source === 'token-guard' && row.op === 'released' && recent) {
      released += tokens
      releasedCapped += cappedEstimate(row, tokens)
      b.released7++
      if (inLog) logNet -= cappedEstimate(row, tokens)
    } else if (row.source === 'token-guard' && row.op === 'narrowed') {
      b.narrowed++
      b.narrowedTokens += tokens
      if (!b.last || at >= b.last.at) b.last = { kind: 'narrowed', tokens, at }
    } else if (row.source === 'local-llm' && row.op === 'delegated') {
      if (!b.last || at >= b.last.at) b.last = { kind: 'delegated', tokens, at }
    }
  }
  b.net7 = Math.max(0, blocked - released)
  b.kept7 = Math.max(0, blockedCapped - releasedCapped)
  if (logFrom !== undefined) {
    b.keptLog = Math.max(0, logNet)
    b.blocksLog = logBlocks
  }
  return b
}

/**
 * What one call the token guard held back can have kept out of the context, in tokens. Read: the tool returns at
 * most one page (25,000 tokens, READ_PAGE_TOKENS in pre.tokens.guard), while the guard logs the whole file's size;
 * one 15 MB file counted as 3.8 M saved tokens (2026-12-30). Grep/Glob: the guard once
 * logged its THRESHOLD as the cost, a placeholder; the tool's own cap (Grep 250 lines, Glob 100 paths) was
 * the next guess, an upper bound. Measured 2026-12-06: the 24 broad searches retried unchanged returned
 * Ø ~180 tokens each. Since pre.tokens.guard 0.19.0 these searches are no longer blocked at all; the value
 * only prices the blocks still inside the 7-day window.
 */
export const CALL_CAP_TOKENS: Readonly<Record<string, number>> = { Grep: 200, Glob: 200, Read: 25_000 }

function cappedEstimate(row: Record<string, unknown>, tokens: number): number {
  const cap = typeof row.tool === 'string' ? CALL_CAP_TOKENS[row.tool] : undefined
  return cap === undefined ? tokens : Math.min(tokens, cap)
}

/** 00:00 UTC six days before today: the first moment of "the last 7 UTC days", today included. */
export function weekStart(now: number): number {
  return Date.parse(new Date(now - WEEK_MS + 86_400_000).toISOString().slice(0, 10))
}

/** What the plugin itself cost and how often a guard stepped in, last 7 UTC days of the hook-telemetry rollup. */
export function overheadFrom(daily: unknown, now: number): Overhead | null {
  const days = daily && typeof daily === 'object' ? (daily as { days?: unknown }).days : null
  if (!days || typeof days !== 'object') return null
  const from = new Date(weekStart(now)).toISOString().slice(0, 10)
  let chars = 0
  let blocks = 0
  const blocksBy: Record<string, number> = {}
  for (const [day, hooks] of Object.entries(days as Record<string, unknown>)) {
    if (day < from || !hooks || typeof hooks !== 'object') continue
    for (const [key, v] of Object.entries(hooks as Record<string, { chars?: unknown; out?: { block?: unknown } }>)) {
      // The dispatcher's own rows repeat what its modules already counted.
      if (key.startsWith('dispatch:') || !v) continue
      chars += numberOf(v.chars)
      const n = numberOf(v.out && v.out.block)
      blocks += n
      if (n > 0) {
        const hook = key.split('|')[0] || key
        blocksBy[hook] = (blocksBy[hook] || 0) + n
      }
    }
  }
  // Characters are measured; ÷ 4 is the report's own conversion (hook-telemetry-report.js).
  return { ownTokens7: Math.round(chars / 4), guardBlocks7: blocks, blocksBy }
}

/**
 * The token log (alpha `token-log`), last 7 days: what the hooks handed the model against what was spent.
 * Main thread and subagents apart: a row from a subagent (`agent: true`) or a SubagentStart goes to `subCtx`,
 * a SubagentStop's `subUsage` to the subagent side. A session with no usage row at all (no Stop or
 * SubagentStop that measured it) has no denominator: its hook text is left out and counted in `skipped`.
 * Null without any usage: no denominator, no share.
 */
export function tokenShareFrom(rows: ReadonlyArray<Record<string, unknown>>, now: number): TokenShare | null {
  type Acc = { main: number; sub: number; measured: boolean }
  const bySid = new Map<string, Acc>()
  const t = { fresh: 0, read: 0, out: 0, subFresh: 0, subRead: 0, subOut: 0 }
  let from = Infinity
  const usage = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' ? (v as Record<string, unknown>) : null)
  for (const row of rows) {
    const at = timeOf(row)
    if (!Number.isFinite(at) || now - at >= WEEK_MS) continue
    if (at < from) from = at
    const sid = typeof row.sid === 'string' ? row.sid : ''
    const acc = bySid.get(sid) || { main: 0, sub: 0, measured: false }
    const chars = Math.max(0, numberOf(row.ctx))
    if (row.agent === true || row.event === 'SubagentStart') acc.sub += chars
    else acc.main += chars
    const u = usage(row.usage)
    if (u) {
      acc.measured = true
      t.fresh += Math.max(0, numberOf(u.input)) + Math.max(0, numberOf(u.cacheWrite))
      t.read += Math.max(0, numberOf(u.cacheRead))
      t.out += Math.max(0, numberOf(u.output))
    }
    const su = usage(row.subUsage)
    if (su) {
      acc.measured = true
      t.subFresh += Math.max(0, numberOf(su.input)) + Math.max(0, numberOf(su.cacheWrite))
      t.subRead += Math.max(0, numberOf(su.cacheRead))
      t.subOut += Math.max(0, numberOf(su.output))
    }
    bySid.set(sid, acc)
  }
  if (!(t.fresh > 0)) return null
  let main = 0
  let sub = 0
  let skipped = 0
  for (const a of bySid.values()) {
    if (a.measured) { main += a.main; sub += a.sub } else skipped += a.main + a.sub
  }
  // Rows written before token-log 0.2.0 carry no subagent usage: their subagent hook text joins the main side.
  if (!(t.subFresh > 0)) { main += sub; sub = 0 }
  const tok = (c: number) => Math.round(c / 4)
  return { ctx: tok(main + sub), mainCtx: tok(main), subCtx: tok(sub), skipped: tok(skipped), ...t, from }
}

/** Side runs that went to the API credit instead of the plan, last 7 days (rc 0 only). */
export function apiFrom(rows: ReadonlyArray<Record<string, unknown>>, now: number): { usd7: number; runs7: number } {
  let usd7 = 0
  let runs7 = 0
  for (const row of rows) {
    const at = timeOf(row)
    if (!Number.isFinite(at) || now - at >= WEEK_MS || row.rc !== 0) continue
    usd7 += numberOf(row.usd)
    runs7++
  }
  return { usd7, runs7 }
}

/**
 * Branches a ship released (distinct repo + branch) and their repos, full test runs it reused, and builds that
 * stopped a ship (build, lint or tests red), last 7 days.
 */
export function shipsFrom(rows: ReadonlyArray<Record<string, unknown>>, now: number): Ships {
  const shipped = new Set<string>()
  const repos = new Set<string>()
  let reused7 = 0
  let stopped7 = 0
  for (const row of rows) {
    const at = timeOf(row)
    if (!Number.isFinite(at) || now - at >= WEEK_MS) continue
    if (row.tool === 'ship_release' && row.outcome === 'success') {
      shipped.add(`${String(row.repo)}|${String(row.branch)}`)
      repos.add(String(row.repo))
    }
    if (row.tool === 'ship_build' && row.testsReused === true) reused7++
    if (row.tool === 'ship_build' && row.outcome === 'blocked') stopped7++
  }
  return { branches7: shipped.size, reused7, repos7: repos.size, stopped7 }
}

/**
 * What devops itself takes of this PC, last 7 UTC days (written by scripts/governor/usage.js: per day and state,
 * `cpu` = % × ms, `ram` = MB × ms). null = nothing measured: not Windows, governor off, or a first start.
 */
export function pcUsageFrom(json: unknown, now: number): PcUsage | null {
  const j = json as { v?: unknown; cores?: unknown; totalMB?: unknown; days?: Record<string, Record<string, any>> } | null
  if (!j || j.v !== 1 || !j.days || typeof j.days !== 'object') return null
  const from = new Date(now - 6 * 86_400_000).toISOString().slice(0, 10)
  const side = (state: 'open' | 'closed'): PcSide | null => {
    const s: PcSide = { ms: 0, runs: 0, cpu: 0, cpuMax: 0, cpuBy: '', ramMB: 0, ramMaxMB: 0, ramBy: '', groups: [] }
    const groups: Record<string, { cpu: number; ramMB: number }> = {}
    for (const [day, sides] of Object.entries(j.days!)) {
      const d = day >= from && sides ? sides[state] : null
      if (!d || !(numberOf(d.ms) > 0)) continue
      s.ms += numberOf(d.ms)
      s.runs += numberOf(d.runs)
      s.cpu += numberOf(d.cpu)
      s.ramMB += numberOf(d.ram)
      if (numberOf(d.cpuMax) > s.cpuMax) { s.cpuMax = numberOf(d.cpuMax); s.cpuBy = String(d.cpuBy || '') }
      if (numberOf(d.ramMax) > s.ramMaxMB) { s.ramMaxMB = numberOf(d.ramMax); s.ramBy = String(d.ramBy || '') }
      for (const [g, v] of Object.entries((d.groups || {}) as Record<string, { cpu?: unknown; ram?: unknown }>)) {
        const t = groups[g] || (groups[g] = { cpu: 0, ramMB: 0 })
        t.cpu += numberOf(v.cpu)
        t.ramMB += numberOf(v.ram)
      }
    }
    if (!(s.ms > 0)) return null
    s.cpu /= s.ms
    s.ramMB /= s.ms
    s.groups = Object.entries(groups).map(([id, v]) => ({ id, cpu: v.cpu / s.ms, ramMB: v.ramMB / s.ms })).sort((a, b) => b.cpu - a.cpu)
    return s
  }
  const open = side('open')
  const closed = side('closed')
  return open || closed ? { cores: numberOf(j.cores), totalMB: numberOf(j.totalMB), open, closed } : null
}

const COMMA_LOCALES: readonly Locale[] = ['de', 'es', 'fr', 'pt']

/** "541 k", "5,0 M" (de) / "5.0 M" (en): a dimension, not a count. */
export function compactTokens(n: number, loc: Locale = 'en'): string {
  const v = Math.max(0, Math.round(Number(n) || 0))
  if (v >= 1_000_000) {
    const m = (v / 1_000_000).toFixed(1)
    return `${COMMA_LOCALES.includes(loc) ? m.replace('.', ',') : m} M`
  }
  if (v >= 1000) return `${Math.round(v / 1000)} k`
  return String(v)
}

function usdText(n: number, loc: Locale): string {
  const s = (Number(n) || 0).toFixed(2)
  return `${COMMA_LOCALES.includes(loc) ? s.replace('.', ',') : s} $`
}

/** Day and month of a time (UTC), in the order the language reads them. */
function dayMonth(t: number, loc: Locale): string {
  const d = new Date(t)
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  if (loc === 'de') return `${dd}.${mm}.`
  return loc === 'en' || loc === 'ja' || loc === 'zh' ? `${mm}/${dd}` : `${dd}/${mm}`
}

/** Active = the plugin's hooks run and its MCP server is connected: the only two things "not active" means. */
export function isActive(h: Health | null): boolean {
  return !h || (h.hooks !== false && h.mcp !== false)
}

/** Why it is not active, '' while it is. */
export function inactiveReason(h: Health | null, loc: Locale = 'en'): string {
  if (isActive(h)) return ''
  const parts: string[] = []
  if (h && h.hooks === false) parts.push(tr(loc, 'stNoHooks'))
  if (h && h.mcp === false) parts.push(tr(loc, 'stNoMcp'))
  return parts.join(' · ')
}

/**
 * One hook-telemetry check after a main tool call: a fresh record proves the hooks write telemetry and clears
 * the misses; HOOK_MISS_LIMIT misses in a row after such proof mean "not running". Without proof a stale file
 * says nothing (telemetry switched off, file not writable): the state stays as it is.
 */
export function hooksSeen(h: Health, fresh: boolean): Health {
  if (fresh) return h.hooks && h.misses === 0 && h.proven === true ? h : { ...h, hooks: true, misses: 0, proven: true }
  if (h.proven !== true) return h
  const misses = h.misses + 1
  return { ...h, misses, hooks: misses < HOOK_MISS_LIMIT }
}

/** `$.mcp.connect` refusals that say the server is not running; `unlisted` only says the session does not know that name. */
export function mcpDown(reason: unknown): boolean {
  return reason !== 'unlisted'
}

/** A benefit is announced only when its log line was written during the tool call that just ended (not an old or foreign line found late). */
export function benefitIsOfCall(at: number, callStartedAt: number): boolean {
  return at >= callStartedAt - HOOK_FRESH_SLACK_MS
}

/** The last benefit, short and a little cheeky, while it is fresh (ECHO_MS); '' afterwards or without one. */
export function echoText(e: Echo | null, now: number, loc: Locale = 'en'): string {
  if (!e || now - e.shownAt >= ECHO_MS || now < e.shownAt) return ''
  const t = compactTokens(e.tokens, loc)
  if (e.kind === 'delegated') return tr(loc, 'echoLocal', { t })
  // Two wordings, picked by the event itself so the same event always reads the same.
  return tr(loc, Math.floor(e.at / 1000) % 2 === 0 ? 'echoNarrow1' : 'echoNarrow2', { t })
}

/** The plain status-line text for surfaces without a drawable line under the prompt: "🟢 active", the fresh benefit, or why not. */
export function statusText(h: Health | null, e: Echo | null, now: number, loc: Locale = 'en'): string {
  if (!isActive(h)) return `🔴 ${tr(loc, 'stInactive')} · ${inactiveReason(h, loc)}`
  return `🟢 ${echoText(e, now, loc) || tr(loc, 'stActive')}`
}

/**
 * The usage of a Claude Projects thread's status line: every window with data, not only the due ones. In a thread the
 * status line is the only place usage shows (no rail, no bars row, no SessionMode footer), so a calm week must still
 * read "Gesamt 3 % · Fable 3 %" instead of a bare "aktiv" (owner, 2026-12-20). A 5h window that is not open (0 %, no reset) is left out.
 */
export function threadBars(b: Budget | null, now: number): BudgetBar[] {
  return bandBars(b, now).filter(x => !x.empty && !(x.label === '5h' && x.pct === 0 && x.short === '–'))
}

/**
 * The status line of a Claude Projects thread, its only bottom-bar slot (the thread panel raises no SessionMode row):
 * the fresh benefit note, then the usage as numbers ("Gesamt 58 % · Fable 24 %", ▲ / ▼ when off pace), no
 * green dot and no "aktiv" while there is something to say; inactive keeps the red state with its reason.
 */
export function threadStatusText(h: Health | null, bars: BudgetBar[], e: Echo | null, now: number, loc: Locale = 'en'): string {
  if (!isActive(h)) return statusText(h, e, now, loc)
  const dir = (b: BudgetBar) => (b.level === 'red' || b.level === 'yellow' ? ' ▲' : b.level === 'green' || b.level === 'mint' ? ' ▼' : '')
  const parts = [echoText(e, now, loc), ...bars.map(b => `${barName(b.label, loc)} ${Math.round(b.pct)} %${dir(b)}`)].filter(Boolean)
  return parts.length ? parts.join(' · ') : tr(loc, 'stActive')
}

export type InfoRow = { key: string; value: string; label: string; note: string }

/** The card's headline: the estimated net tokens of the last 7 days, labelled as an estimate. */
export function infoHeadline(d: InfoData, loc: Locale = 'en'): InfoRow {
  return { key: 'info-head', value: `≈ ${compactTokens(d.benefit.kept7 ?? d.benefit.net7, loc)}`, label: tr(loc, 'infoHead'), note: tr(loc, 'infoHeadNote') }
}

/** The card's rows, each only when its log has something to say. */
export function infoRows(d: InfoData, loc: Locale = 'en'): InfoRow[] {
  const rows: InfoRow[] = []
  const b = d.benefit
  if (b.narrowed > 0) {
    rows.push({
      key: 'info-narrowed',
      value: String(b.narrowed),
      label: tr(loc, 'infoNarrowed', { t: compactTokens(b.narrowedTokens, loc) }),
      note: tr(loc, 'noteMeasuredSince', { s: b.since === null ? '' : dayMonth(b.since, loc) }),
    })
  }
  if (d.ships && d.ships.branches7 > 0) {
    rows.push({ key: 'info-shipped', value: String(d.ships.branches7), label: tr(loc, 'infoShipped', { n: d.ships.reused7 }), note: tr(loc, 'noteMeasured7') })
  }
  if (d.api && d.api.runs7 > 0) {
    rows.push({ key: 'info-api', value: usdText(d.api.usd7, loc), label: tr(loc, 'infoApi', { n: d.api.runs7 }), note: tr(loc, 'noteMeasured7') })
  }
  if (d.overhead) {
    if (d.overhead.guardBlocks7 > 0) {
      rows.push({ key: 'info-guards', value: String(d.overhead.guardBlocks7), label: tr(loc, 'infoGuards'), note: tr(loc, 'noteCounted7') })
    }
    rows.push({ key: 'info-own', value: `≈ ${compactTokens(d.overhead.ownTokens7, loc)}`, label: tr(loc, 'infoOwn'), note: tr(loc, 'noteMeasured7') })
  }
  return rows
}

/** Nothing logged at all: the card says so instead of showing "≈ 0". */
export function infoIsEmpty(d: InfoData): boolean {
  return d.benefit.since === null && !d.overhead && !(d.api && d.api.runs7 > 0) && !(d.ships && d.ships.branches7 > 0)
}

// ── #1106 6b / 6c: deterministic paste and tool-output redirect ─────────────────────────────────────────────────────
// The writer (scripts/paste-redirect-write.js, decisions in hooks/lib/paste-redirect.js) is the authority; these are the
// cheap pre-filters before a process is spawned and the strict reading of its answer.

/** ≈ 8 000 tokens at 4 characters per token: the writer's own threshold, so smaller text never spawns it. */
export const REDIRECT_MIN_CHARS = 32_000
export const REDIRECT_TIMEOUT_MS = 10_000

/** A typed (or bridged) prompt big enough to be a paste worth redirecting; machine, meta and slash-command text never. */
export function pasteMaybeRedirect(e: { text: string; isMeta?: boolean; command?: unknown; origin?: { kind?: string } }): boolean {
  if (e.isMeta === true || e.command) return false
  if (e.origin && e.origin.kind !== 'composer' && e.origin.kind !== 'bridge') return false
  const text = typeof e.text === 'string' ? e.text : ''
  if (text.trimStart().startsWith('/')) return false
  return text.length >= REDIRECT_MIN_CHARS
}

/**
 * A finished Bash call whose stdout is big enough to redirect: answered (no error), in the foreground, not already cut
 * down by the engine (persisted output, an end-only stdout) and no image.
 */
export function outputMaybeRedirect(tool: string, result: unknown): string | null {
  if (tool !== 'Bash' || !result || typeof result !== 'object') return null
  const r = result as { isError?: unknown; deny?: unknown; result?: Record<string, unknown> }
  if (r.isError || r.deny || !r.result || typeof r.result !== 'object') return null
  const rec = r.result
  if (rec.isImage || rec.backgroundTaskId || rec.persistedOutputPath || rec.stdoutHoldsOutputEnd || rec.interrupted) return null
  return typeof rec.stdout === 'string' && rec.stdout.length >= REDIRECT_MIN_CHARS ? rec.stdout : null
}

/** The writer's answer, strictly: only `ok` + `redirect` with an excerpt that names the stored path counts. */
export function parseRedirectOutput(stdout: unknown): { path: string; excerpt: string } | null {
  if (typeof stdout !== 'string') return null
  const line = stdout.trim().split('\n').filter(Boolean).pop() || ''
  try {
    const j = JSON.parse(line) as { ok?: unknown; redirect?: unknown; path?: unknown; excerpt?: unknown }
    if (j && j.ok === true && j.redirect === true && typeof j.path === 'string' && j.path && typeof j.excerpt === 'string' && j.excerpt.includes(j.path)) {
      return { path: j.path, excerpt: j.excerpt }
    }
  } catch {
    /* not JSON */
  }
  return null
}

// ── #1105: recap on return ──────────────────────────────────────────────────────────────────────────────────────────
// Trigger (owner decision 2026-11-16): a session start after a gap; the mod API has no focus or idle event. A warm cache
// (gap under the 1-h TTL, with margin) pays one fork that reads the prefix from cache; a cold one would pay a full write,
// so it shows the last completion card's own text instead, no model call.

/** A start this long after the last main turn counts as a return. */
export const RECAP_MIN_GAP_MS = 15 * 60 * 1000
/** Below this the 1-h prompt cache is still warm (same margin as the keep-alive ping). */
export const RECAP_WARM_MS = 55 * 60 * 1000
export const RECAP_PROMPT =
  'In at most three short lines, in the language of this conversation: where did this session stand when it paused, and what is the next step? No preamble, no tool calls.'
export const RECAP_MAX_CHARS = 600

export type RecapSource = 'fork' | 'card'

/** What a return shows: nothing (no gap, or cold with no card), one fork, or the stored card text. */
export function recapPlan(gapMs: number | null, hasCard: boolean): 'none' | RecapSource {
  if (gapMs === null || !Number.isFinite(gapMs) || gapMs < RECAP_MIN_GAP_MS) return 'none'
  if (gapMs < RECAP_WARM_MS) return 'fork'
  return hasCard ? 'card' : 'none'
}

/** The card's template part as plain lines: title, heading, up to three points. */
export function recapCardText(view: { title?: string; heading?: string; points?: readonly string[] } | null): string {
  if (!view) return ''
  const lines = [view.title || '', view.heading || '', ...(view.points || []).slice(0, 3).map(p => `› ${p}`)]
  return clampRecap(lines.map(l => l.trim()).filter(Boolean).join('\n'))
}

export function clampRecap(text: string): string {
  const t = String(text || '').trim()
  return t.length > RECAP_MAX_CHARS ? `${t.slice(0, RECAP_MAX_CHARS - 1)}…` : t
}

/** The gap of this start: the engine's own figure on resume / fork, else the time since the last main turn ended. */
export function recapGap(secondsSinceLastResponse: unknown, lastMainEnd: number, now: number): number | null {
  if (typeof secondsSinceLastResponse === 'number' && Number.isFinite(secondsSinceLastResponse) && secondsSinceLastResponse >= 0) {
    return secondsSinceLastResponse * 1000
  }
  return lastMainEnd > 0 && now >= lastMainEnd ? now - lastMainEnd : null
}

// ── #1103: mod timers instead of watcher processes — due times, reload-safe and idempotent ──────────────────────────
// A reload runs `register` again and drops every `$.clock` timer, but `$.state` stays: the due times live there, a
// reload re-arms what is still open, and a due entry fires at most once (`fired` is written before the prompt goes).

export type WakeDue = { id: string; at: number; tag: string; fired: boolean }

export const WAKE_MAX_MS = 6 * 60 * 60 * 1000
export const WAKE_KEEP = 20

/** Adds or replaces the entry of `id` (same id = the same wake: never a second one), keeps the last WAKE_KEEP. */
export function scheduleWake(list: readonly WakeDue[], id: string, at: number, tag: string): WakeDue[] {
  const rest = list.filter(d => d.id !== id)
  return [...rest, { id, at, tag, fired: false }].slice(-WAKE_KEEP)
}

/** Open entries and how long until each is due (0 when overdue): what a (re)load arms. */
export function pendingWakes(list: readonly WakeDue[], now: number): Array<{ id: string; delayMs: number }> {
  return list.filter(d => !d.fired).map(d => ({ id: d.id, delayMs: Math.max(0, d.at - now) }))
}

/** Marks `id` fired; `fire: false` when it was already fired or is unknown (a second timer after a reload). */
export function claimWake(list: readonly WakeDue[], id: string): { list: WakeDue[]; fire: boolean } {
  const hit = list.find(d => d.id === id)
  if (!hit || hit.fired) return { list: [...list], fire: false }
  return { list: list.map(d => (d.id === id ? { ...d, fired: true } : d)), fire: true }
}

/** `/mods-spike-wake <minutes>`: 0.1 … 360 minutes, default 1.5. Null for anything else. */
export function wakeDelayMs(args: string): number | null {
  const t = String(args || '').trim()
  if (!t) return 90_000
  const m = Number(t.replace(',', '.'))
  if (!Number.isFinite(m) || m < 0.1) return null
  const ms = Math.round(m * 60_000)
  return ms > WAKE_MAX_MS ? null : ms
}

// ── #1101: cache keep-alive policy (pure; wired only after Spike 1 passes) ──────────────────────────────────────────
// One ping = one `$.model.fork` without `effort` while the session is idle, so the 1-h cache entry is read (0.05×) and
// refreshed instead of lapsing (a cold return writes it again at 2×). docs/dev/mods.md § Cache keep-alive math.

export const KEEPALIVE = {
  pingEveryMs: 55 * 60 * 1000,
  minContextTokens: 80_000,
  pauseCapMs: 2 * 60 * 60 * 1000,
  maxSessions: 2,
  minReadShare: 0.95,
} as const

export type KeepaliveInput = {
  now: number
  /** End of the last main request (a ping counts too): the cache entry's last refresh. */
  lastRequestAt: number
  /** When the pause began (the last main turn's end). */
  pauseStartedAt: number
  /** Any input since the pause began (prompt, press, tool) cancels the pause's pings. */
  inputSincePause: boolean
  contextTokens: number | null
  /** The 1-h TTL is active (false in usage overage: the 5-min TTL never pays off). */
  ttl1h: boolean
  /** The session is finished: shipped / released card, archived, green title. */
  finished: boolean
  /** Other sessions pinging machine-wide right now (not this one). */
  otherPingers: number
  /** A 5-h window is open now: a ping must never open a new one. */
  fiveHourWindowOpen: boolean
  /** Learned share of pauses of about this length the person came back from; null = not learned yet. */
  returnRate: number | null
  /** Set after the first ping that read < 95 % from cache. */
  disabled: boolean
}

export type KeepaliveDecision = { ping: boolean; reason: string; dueInMs: number }

/** Break-even return probability for keeping a pause of `hours` warm: H / 39 (0.05 H / 1.95). */
export function breakEvenRate(hours: number): number {
  return Math.max(0, hours) / 39
}

/** Ping now, later (`dueInMs`) or not at all — every limit of #1101, first match wins. */
export function keepalivePolicy(i: KeepaliveInput): KeepaliveDecision {
  const no = (reason: string): KeepaliveDecision => ({ ping: false, reason, dueInMs: -1 })
  if (i.disabled) return no('disabled-after-miss')
  if (i.finished) return no('session-finished')
  if (i.inputSincePause) return no('input-cancels')
  if (!i.ttl1h) return no('no-1h-ttl')
  if (i.contextTokens === null || i.contextTokens < KEEPALIVE.minContextTokens) return no('context-small')
  if (i.otherPingers >= KEEPALIVE.maxSessions) return no('machine-cap')
  if (!i.fiveHourWindowOpen) return no('would-open-5h-window')
  const pauseMs = i.now - i.pauseStartedAt
  if (pauseMs >= KEEPALIVE.pauseCapMs) return no('pause-cap')
  const nextPauseHours = Math.min(KEEPALIVE.pauseCapMs, pauseMs + KEEPALIVE.pingEveryMs) / 3_600_000
  if (i.returnRate === null || i.returnRate <= breakEvenRate(nextPauseHours)) return no('return-rate-below-break-even')
  const due = i.lastRequestAt + KEEPALIVE.pingEveryMs - i.now
  if (due > 0) return { ping: false, reason: 'not-due', dueInMs: due }
  return { ping: true, reason: 'due', dueInMs: 0 }
}

/** The share of a fork's prompt read from cache: read / (read + write + uncached input); null without usage. */
export function readShare(u: { cache_read_input_tokens?: number; cache_creation_input_tokens?: number; input_tokens?: number } | null): number | null {
  if (!u || typeof u.cache_read_input_tokens !== 'number') return null
  const total = u.cache_read_input_tokens + (u.cache_creation_input_tokens || 0) + (u.input_tokens || 0)
  return total > 0 ? Math.round((u.cache_read_input_tokens / total) * 1000) / 1000 : null
}

/** After a ping: disable for good on a miss (Spike 1's gate, red-team finding 4). */
export function disablesAfter(share: number | null): boolean {
  return share === null || share < KEEPALIVE.minReadShare
}

/** #1239: the resume offer ss.concept.resume writes to `.claude/concept-resume-offer.json`. */
export type ConceptOffer = { slug: string; title: string; round: number | null; lastAt: number | null; paused: boolean }

const OFFER_SLUG_RE = /^[a-zA-Z0-9._-]{1,80}$/

/** The offer file's text → the band's offer, or null when it is missing, malformed or older than a day. Pure. */
export function conceptOfferFrom(text: unknown, now: number): ConceptOffer | null {
  if (typeof text !== 'string' || !text.trim()) return null
  let o: any
  try {
    o = JSON.parse(text)
  } catch {
    return null
  }
  if (!o || typeof o !== 'object' || typeof o.slug !== 'string' || !OFFER_SLUG_RE.test(o.slug)) return null
  const written = Date.parse(String(o.written_at || ''))
  if (!Number.isFinite(written) || now - written > 24 * 60 * 60 * 1000 || written - now > 5 * 60 * 1000) return null
  const title = typeof o.title === 'string' && o.title.trim() ? clampText(o.title.trim().replace(/\s+/g, ' '), 80) : o.slug
  const round = Number.isInteger(o.round) && o.round > 0 && o.round < 10000 ? o.round : null
  const last = Date.parse(String(o.last_at || ''))
  return { slug: o.slug, title, round, lastAt: Number.isFinite(last) ? last : null, paused: o.paused === true }
}

/** "Konzept *X* ist noch offen (Runde 3, zuletzt 21:40). Fortsetzen?" — the time with a date when not today. */
export function conceptOfferLine(o: ConceptOffer, loc: Locale, now: number): string {
  const sameDay = o.lastAt !== null && new Date(o.lastAt).toDateString() === new Date(now).toDateString()
  const when = o.lastAt === null ? '' : sameDay ? clockAt(o.lastAt) : `${String(new Date(o.lastAt).getDate()).padStart(2, '0')}.${String(new Date(o.lastAt).getMonth() + 1).padStart(2, '0')}. ${clockAt(o.lastAt)}`
  const r = o.round !== null ? tr(loc, 'conceptRound', { n: o.round }) : ''
  const w = when ? `${r ? ', ' : ' ('}${tr(loc, 'conceptLast', { t: when })}` : ''
  const close = r || w ? (loc === 'ja' || loc === 'zh' ? '）' : ')') : ''
  return tr(loc, 'conceptOpen', { t: `*${o.title}*`, r, w: `${w}${close}` })
}

/** The prompt each button sends as the person's own (ss.concept.resume names exactly these). */
export function conceptOfferPrompt(o: ConceptOffer, choice: 'resume' | 'close'): string {
  return choice === 'resume' ? `Konzept ${o.slug} fortsetzen` : `Konzept ${o.slug} abschließen`
}
