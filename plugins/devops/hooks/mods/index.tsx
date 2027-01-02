/**
 * devops mods, stage 1 (feature `claude-mods`, alpha): display only.
 *
 * Draws what the plugin already knows, changes nothing it does: every shell
 * hook in hooks.json runs exactly as without this module, the completion card
 * stays with stop.flow.guard, and every hook here passes its event on
 * unchanged (`return next(e)` / the result of `next(e)` as it came).
 *
 * Gate: each hook first asks `featureAllowed($)` (gate.ts, the same rules as
 * hooks/lib/features.js). Closed → the hook passes through and draws nothing;
 * the slash commands are only registered when open. A failing hook is skipped
 * by the engine, so the plugin works fully without this module.
 *
 * Surfaces:
 *   Pane `devops-agents`  /devops-agents   this session's subagents (type, model, elapsed, status)
 *   Pane `devops-ship`    /devops-ship     ship checkpoint of this branch + PR checks (gh, on open/refresh, 8 s cap)
 *   AbovePrompt band                       working: turning hourglass + running step (update_plan / TodoWrite) + tool;
 *                                          after a card: its template part (title, heading, points, buttons that
 *                                          send the card's own prompts) — copied from render_completion_card's
 *                                          result, the answer stays inline; context fill; Desktop: the last row is the status word + Wk / Fb / 5h bars
 *                                          (session.measure); branch-hygiene count with a cleanup button
 *                                          (opus subagent: plan, then apply); on a green (🟩) card "Archivieren":
 *                                          the app's archive_session on this session via $.mcp.call, no model turn
 *                                          #1239: an unfinished concept after a restart (ss.concept.resume's offer file) as
 *                                          the band's first row: Fortsetzen / Abschließen send the hook's own prompt, Später hides it
 *   Pane `devops-cleanup`                 the cleanup plan / result, Apply and Discard buttons
 *   PromptHint (under the prompt)          the word "devops": green while the hooks run and the MCP server is connected, grey
 *                                          (reason in an overlay) otherwise; the last benefit next to it for 90 s; a press
 *                                          opens the devops Home pane. Terminal: "● devops" as the hint's tail
 *   /devops                                toggles the devops Home pane
 *   Status line                            the same state as plain text, only until the line under the prompt was drawn
 *   Toasts                                 permission request waiting, long subagent / background Bash finished, SessionStart notices
 *   /mods-spike-fork                       Spike 1: one $.model.fork, usage logged to ~/.claude/devops-mods-spike.jsonl
 *
 * Deterministic: no model call except the explicit, user-run spike command.
 * The only prompts it sends are a card button's own prompt, on the person's press.
 */
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgentRow, Budget, CardView, CleanupHistory, CleanupRun, EchoState, Health, Hygiene, InfoData, InfoState, Progress, RecapState, WakeDue, RunMarker, SessionFlags, ShipView, SpikeWatch } from '../../types/index'
import type { BacklogView, BatchView, CompactEnv, ConceptOffer, Locale, WorkState } from './format'
import {
  activityOf,
  addRun,
  agentRows,
  applyPlan,
  BATCH_MAX_ATTACHMENT_BYTES,
  BATCH_WRITER_TIMEOUT_MS,
  REDIRECT_TIMEOUT_MS,
  claimWake,
  pendingWakes,
  scheduleWake,
  wakeDelayMs,
  RECAP_PROMPT,
  clampRecap,
  recapCardText,
  recapGap,
  recapPlan,
  outputMaybeRedirect,
  parseRedirectOutput,
  pasteMaybeRedirect,
  batchDropReason,
  batchMaybeCollectable,
  batchPreviewLine,
  batchViewFrom,
  batchEndedLine,
  type BudgetBar,
  budgetBarAlt,
  cardTextSvg,
  isShippedCard,
  isReleaseCard,
  isCardClosePrompt,
  releaseLine,
  isOfflineCardRender,
  bandCardFile,
  bandCardText,
  answerHead,
  haltedLine,
  clockAt,
  conceptOfferFrom,
  conceptOfferLine,
  conceptOfferPrompt,
  type Halted,
  archiveOffered,
  archiveRefusal,
  versionSkew,
  BAND_BAR_SIZE,
  bandBarsRelevant,
  BUDGET_BAR_SIZE,
  budgetBars,
  budgetBarSvg,
  barName,
  TIME_COLOR,
  budgetFrom,
  fableFromLive,
  budgetForBand,
  bandLastCardFile,
  restoredCardText,
  budgetLine,
  cardFromResult,
  checksFrom,
  cleanupApplyPrompt,
  cleanupPlanPrompt,
  planComplete,
  planSummary,
  cleanupToast,
  cleanupView,
  backlogFrom,
  backlogRuleText,
  compactAdvised,
  elapsed,
  historyFrom,
  hourglassSvg,
  HOURGLASS_SIZE,
  helpSvg,
  HELP_SIZE,
  hygieneFrom,
  isLimitStop,
  limitTitle,
  apiFrom,
  benefitFrom,
  benefitIsOfCall,
  mcpDown,
  ECHO_MS,
  echoText,
  HOOK_FRESH_SLACK_MS,
  hooksSeen,
  inactiveReason,
  infoHeadline,
  infoIsEmpty,
  infoRows,
  isActive,
  overheadFrom,
  parseJsonl,
  pcUsageFrom,
  shipsFrom,
  tokenShareFrom,
  STATUS_GREEN,
  STATUS_RED,
  statusText,
  isCardTool,
  clampText,
  POINT_CLAMP,
  TITLE_CLAMP,
  liveBatchHeading,
  startsTypedTurn,
  isPersonPrompt,
  isThreadPrompt,
  isThreadTool,
  threadBars,
  threadStatusText,
  isHintCard,
  isFailedStatus,
  isWatcherCommand,
  junkLabel,
  lastLine,
  learnCause,
  learnPrompt,
  localeFrom,
  LONG_RUN_MS,
  markerActive,
  markerFrom,
  markerHides,
  nudgeThresholdFrom,
  parseWriterOutput,
  passiveSpikeRow,
  RING_CHIP_SIZE,
  RING_SIZE,
  ringPercent,
  ringSvg,
  ruleText,
  shipFrom,
  SPIKE_PAUSE_MS,
  taskNotice,
  todoSteps,
  tr,
  verbatimNotices,
  marked,
  BAND_MARK,
  railCornerTaken,
  workingLine,
  CONTEXT_SHOW_PERCENT,
} from './format'
import { featureAllowed, homeDir } from './gate'
import { HOME_PANE, homeClosed, renderHome, toggleHome } from './home'
import type { HomeCtx } from './home'
import { readOptState, switchOff, switchOn } from './optout'
import { SESSION_LIST_DENY, SESSION_LIST_TOOL, sessionListUnbounded } from './checks'
import { backgroundTaskId, hasOpenStep, pausedTitle, resumedTitle, postedCardResult, unconfirmedCardResult, postThreadCard, recordThreadTitle, renameThread, statusOf, threadCardFrom, threadTitle, titleRequest, waitsForThread, withStatus, withText } from './thread'
import type { OptScope, OptState } from './optout'

/** The switch popup: OFF form while devops is on (session / project / cancel), ON form while it is off. */
function optPopupEl($: EngineInterface, e: any, loc: Locale, opt: OptState): any {
  const { Box, Button, Text } = $.ui.resolve(e)
  const desktop = e.surface !== 'terminal'
  const mode = opt.on ? 'off' : 'on'
  return (
    <Box key="optout-row" flexDirection="row">
      <Box key="optout-popup" flexDirection="column" rowGap={1} paddingX={1} borderStyle="round" borderColor={DIVIDER} {...(desktop && e.surface !== 'mobile' ? { width: INFO_WIDTH } : {})}>
        <Text key="optout-title" bold>{tr(loc, mode === 'off' ? 'optOffTitle' : 'optOnTitle')}</Text>
        <Box key="optout-choices" flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap">
          {mode === 'off' ? (
            [
              <Button key="optout-session" label={tr(loc, 'optSession')} onPress={() => pressOpt($, 'off', 'session')} />,
              <Button key="optout-project" label={tr(loc, 'optProject')} onPress={() => pressOpt($, 'off', 'project')} />,
            ]
          ) : (
            [
              opt.sessionOff ? <Button key="optout-session" label={tr(loc, 'optOnSession')} onPress={() => pressOpt($, 'on', 'session')} /> : null,
              opt.projectOff ? <Button key="optout-project" label={tr(loc, 'optOnProject')} onPress={() => pressOpt($, 'on', 'project')} /> : null,
            ]
          )}
          <Button key="optout-cancel" plain label={tr(loc, 'optCancel')} onPress={() => toggleOptPopup($, false)} />
        </Box>
      </Box>
    </Box>
  )
}

export const AGENTS_PANE = 'devops-agents'
export const SHIP_PANE = 'devops-ship'
export const CLEANUP_PANE = 'devops-cleanup'
export const SPIKE_COMMAND = 'mods-spike-fork'
export const SPIKE_PROMPT = 'Reply with the single word: ok'
const SPIKE_LOG = '/.claude/devops-mods-spike.jsonl'
const SPIKE_LOG_MAX_LINES = 500
const CHECK_LOG = '/.claude/devops-mods-checks.jsonl'
const THREAD_LOG = '/.claude/devops-mods-thread-calls.jsonl'
const RUN_MARKER = '/.claude/devops-cleanup-run.json'
const HISTORY_FILE = '/.claude/devops-cleanup-history.json'
const LOAD_MARKER = '/.claude/devops-mods-loaded.json'
const LOAD_MARKER_MAX = 30
// #1176: `hint` = the line under the prompt was drawn in this session (load is not render: the Desktop host may never draw it).
type LoadMark = { sid: string; surface: string | null; interactive: boolean; ts: string; hint?: boolean }

const agents = atom({ plugin: 'devops', key: 'agents' } as const, [] as AgentRow[], { shape: 'agents-1' })
const budget = atom({ plugin: 'devops', key: 'budget' } as const, null as Budget | null, { shape: 'budget-1' })
const hygiene = atom({ plugin: 'devops', key: 'hygiene' } as const, null as Hygiene | null, { shape: 'hygiene-1' })
const ship = atom({ plugin: 'devops', key: 'ship' } as const, null as ShipView | null, { shape: 'ship-1' })
// Background Bash runs by tool_use_id → start time, so their notification can say how long they ran.
const shells = atom({ plugin: 'devops', key: 'shells' } as const, {} as Record<string, number>, { shape: 'shells-1' })
// Their task ids → tool_use_id: TaskStop names the task id, and a stopped run sends no notification.
const shellTasks = atom({ plugin: 'devops', key: 'shellTasks' } as const, {} as Record<string, string>, { shape: 'shell-tasks-1' })
// The cleanup run: plan subagent → pane with Apply → apply subagent. Survives a reload ($.state).
const IDLE: CleanupRun = { phase: 'idle', agentId: null, report: '', at: 0 }
const cleanup = atom({ plugin: 'devops', key: 'cleanup' } as const, IDLE, { shape: 'cleanup-2' })
// Background Bash runs that are the concept page's own watchers: a toast only when one fails.
const watchers = atom({ plugin: 'devops', key: 'watchers' } as const, {} as Record<string, true>, { shape: 'watchers-1' })
// Once per session: SessionStart notices as toasts (never again after a compaction or resume), the Agents pane opening itself.
const flags = atom({ plugin: 'devops', key: 'flags' } as const, { noticesShown: false, agentsPaneOpened: false } as SessionFlags, { shape: 'flags-1' })
// Redraw clock of the Agents pane while a subagent runs.
const tick = atom({ plugin: 'devops', key: 'tick' } as const, 0, { shape: 'tick-1' })
// Passive Spike 1 (docs/dev/mods.md): the first request of a main turn after a long pause.
// #1343: the finished-card heading this session last reported to its parent — one note per outcome, not per re-render.
const parentNoted = atom({ plugin: 'devops', key: 'parentNoted' } as const, '' as string, { shape: 'parent-noted-1' })
const spike = atom({ plugin: 'devops', key: 'spike' } as const, { lastMainEnd: 0, armed: null } as SpikeWatch, { shape: 'spike-1' })
const TICK_MS = 5000
// Band look: the card's lilac › and amber, the divider and rail of the concept (rounds/02.html).
const AMBER = '#e6c36a'
/** The light green of a bar clearly behind its time (budget left unused); STATUS_GREEN is the strong step. */
const MINT = '#b8e6c4'
const VIOLET = '#9d8cd6'
const DIVIDER = '#353535'
const RAIL_WIDTH = 30
// The hover overlay of the batch / mode hints: cells wide, opaque so it covers the buttons under it.
const HINTS_WIDTH = 56
// The batch row's unfolded list shows this many notes, then "+N more".
const BATCH_LIST_MAX = 12
const POPOVER_BG = '#262626'
/** The compact (thread) band: the running step shows at most this many characters, the row stays one line in ~450 px. */
const SLIM_STEP_CLAMP = 48
let ticker: { cancel: () => void } | null = null
// #1103 / Spike 4: the armed wake timers of this module instance; the due times themselves live in $.state.
const wakeTimers = new Map<string, { cancel: () => void }>()
let wakeSeq = 0
const wake = atom({ plugin: 'devops', key: 'wake' } as const, [] as WakeDue[], { shape: 'wake-1' })

/** Keeps the Agents pane's elapsed times live: a timer that bumps `tick` while any subagent runs, and stops itself after. */
function startTicker($: EngineInterface): void {
  if (ticker) return
  try {
    ticker = $.clock.every(TICK_MS, () => {
      void (async () => {
        let live: Record<string, string> = {}
        try {
          live = Object.fromEntries((await $.agent.list()).map(a => [a.id, a.status]))
        } catch {
          /* the recorded status stands */
        }
        const running = (await read($, agents)).some(a => typeof a.endedAt !== 'number' && (!live[a.id] || live[a.id] === 'running'))
        if (!running && ticker) {
          ticker.cancel()
          ticker = null
          return
        }
        await update($, tick, n => n + 1)
      })().catch(() => undefined)
    })
  } catch {
    ticker = null
  }
}
// The band's cleanup block is expanded (per session; B11).
const fold = atom({ plugin: 'devops', key: 'fold' } as const, false, { shape: 'fold-1' })
// #1161: the band's cleanup row shows the full plan / result text (folded by default, reset on every new result).
// The band's backlog block is expanded (per session): the trigger line and the "Backlog abarbeiten" button.
const backlogFold = atom({ plugin: 'devops', key: 'backlogFold' } as const, false, { shape: 'backlog-fold-1' })
const cleanupOpen = atom({ plugin: 'devops', key: 'cleanupOpen' } as const, false, { shape: 'cleanup-open-1' })
// A ship / released / finished card is on record: no open work until a new edit or an open plan (B7).
const settled = atom({ plugin: 'devops', key: 'settled' } as const, false, { shape: 'settled-1' })
// Terminal: the card points the reader expanded past the clamp (indices; spent with the card).
const pointsOpen = atom({ plugin: 'devops', key: 'pointsOpen' } as const, [] as number[], { shape: 'points-open-1' })
const hintsOpen = atom({ plugin: 'devops', key: 'hintsOpen' } as const, false, { shape: 'hints-open-1' })
// The batch row's note list is expanded (the zero-token stand-in for `/do-batch status`).
const batchOpen = atom({ plugin: 'devops', key: 'batchOpen' } as const, false, { shape: 'batch-open-1' })
// A batch button was pressed and its effect is not visible yet: 'go' waits for its turn, 'off' for the script.
// 'go' = queued behind the running turn; 'going' = the merge turn runs (the mode is still armed until it retires it).
const batchPress = atom({ plugin: 'devops', key: 'batchPress' } as const, null as 'go' | 'going' | 'off' | 'resume' | null, { shape: 'batch-press-3' })
// The last card's title and time, kept after the card is spent: the idle row's "Last:".
const lastCard = atom({ plugin: 'devops', key: 'lastCard' } as const, null as { title: string; at: string } | null, { shape: 'last-card-1' })
// #1157: the session's last release (ship card heading + time). A typed prompt never spends it; a later ship replaces it,
// and a later non-ship card shows it beside its own status instead of erasing it.
const released = atom({ plugin: 'devops', key: 'released' } as const, null as { line: string; at: string } | null, { shape: 'released-1' })
// #1150: how the last main turn ended when it brought no card (stopped, or its answer's first line); a card clears it.
const halted = atom({ plugin: 'devops', key: 'halted' } as const, null as Halted | null, { shape: 'halted-1' })
// #1105: the last card's text for a cold return, and the recap on screen (shown once, dismissible).
const NO_RECAP: RecapState = { card: null, shown: null }
const recap = atom({ plugin: 'devops', key: 'recap' } as const, NO_RECAP, { shape: 'recap-1' })
// The last completion card of this prompt's turn (its template part, no answer) and what the turn is doing now.
const card = atom({ plugin: 'devops', key: 'card' } as const, null as CardView | null, { shape: 'card-1' })
// This session is a Claude Projects thread (a wake / relay prompt or a thread tool call was seen): the band draws its
// compact form, the thread side panel is narrow and the thread's own card widget already carries the card.
const inThread = atom({ plugin: 'devops', key: 'inThread' } as const, false, { shape: 'in-thread-1' })
const NO_PROGRESS: Progress = { steps: [], activity: '', startedAt: 0 }
const progress = atom({ plugin: 'devops', key: 'progress' } as const, NO_PROGRESS, { shape: 'progress-1' })

// --- Status element under the prompt (concept 20261115-2350-devops-status) ---
// Active = hooks running + MCP server connected, nothing else. Both start as true: unknown is never "not active".
const health = atom({ plugin: 'devops', key: 'health' } as const, { hooks: true, mcp: true, misses: 0 } as Health, { shape: 'health-1' })
// The last benefit of the savings log: what was already accounted for, and what is on screen for ECHO_MS.
const echo = atom({ plugin: 'devops', key: 'echo' } as const, { seenAt: 0, last: null } as EchoState, { shape: 'echo-1' })
// The info card a press on the status element opens; its figures are read once per opening.
const info = atom({ plugin: 'devops', key: 'info' } as const, { open: false, data: null } as InfoState, { shape: 'info-1' })
const SAVINGS_LOG = '/.claude/devops-savings.jsonl'
const API_LOG = '/.claude/api-credit-usage.jsonl'
const SHIP_LOG = '/.claude/ship-timings.jsonl'
const TELEMETRY_LOG = '/.claude/devops-hook-telemetry.jsonl'
const TELEMETRY_DAILY = '/.claude/devops-hook-telemetry-daily.json'
const TOKEN_LOG = '/.claude/devops-token-log.jsonl'
const PC_USAGE = '/.claude/governor/usage.json'
const GLOBAL_CONFIG = '/.claude/devops-config.json'
const GRADER_JOB = '/.claude/devops-jobs/session-grader.js'
/** The plugin's own MCP server, by its key in .mcp.json. */
const MCP_SERVER = 'dotclaude'
/** A green dot is re-checked against the MCP server this often (at a turn's start); a red one after every tool call. */
const MCP_RECHECK_MS = 5 * 60_000
/**
 * Right after a session start the server is usually still booting (3–4 s), so its first answer is `not connected`
 * whatever the reason says (#1364). A negative answer at start is asked again after these gaps before the line turns
 * red; a session that sits idle after start has no turn or tool call that would ask again.
 */
const MCP_BOOT_RETRY_MS = [5_000, 15_000, 30_000]
const INFO_WIDTH = 64
// Thread title: what it was before this turn's ⏳ (null = nothing to give back), and before a wait on the person.
let titleBefore: string | null = null
let titleBeforeWait: string | null = null
// The thread's last progress checklist still has open steps; a posted card settles it.
let stepsOpen = false
/** The paused title the mod set itself: the next turn takes it back to ⏳. */
let pausedByMod: string | null = null
// The line under the prompt was drawn on this surface: the plain status line would only repeat it.
let hintDrawn = false
// The footer row (SessionMode) was drawn on a graphical surface: it carries the word and the usage, the band and PromptHint rely on it.
let footerDrawn = false
// A Claude Projects thread drew the BesidePrompt slot: the word and the usage live there, the band drops its copy.
let besideDrawn = false
// The plain status line was cleared after the line under the prompt appeared (a render hook cannot clear it itself).
let statusCleared = false
let savingsMtime = -1
let mcpCheckedAt = 0
let echoTimer: { cancel: () => void } | null = null
let mcpBootTimer: { cancel: () => void } | null = null

/** A file's text, or null when it is missing or over the engine's read limit (4 MiB): its row is then left out. */
async function readText($: EngineInterface, path: string): Promise<string | null> {
  try {
    const t = await $.fs.read(path)
    return typeof t === 'string' ? t : null
  } catch {
    return null
  }
}

/** The plain status line: the state as text while no line under the prompt carries it, cleared once one does. */
async function refreshStatus($: EngineInterface): Promise<void> {
  if (hintDrawn) {
    $.ui.status(undefined)
    statusCleared = true
    return
  }
  statusCleared = false
  const loc = (await sharedNow($)).loc
  const now = await $.clock.now()
  // A Projects thread has no footer row for mods: the status line IS its bottom bar, so it carries the live usage too.
  if (await read($, inThread)) {
    const b = await bandBudget($, await read($, budget), now).catch(() => null)
    $.ui.status(threadStatusText(await read($, health), threadBars(b, now), (await read($, echo)).last, now, loc))
    return
  }
  $.ui.status(statusText(await read($, health), (await read($, echo)).last, now, loc))
}

/**
 * Is the plugin's MCP server connected? A call that cannot answer, or that does not know the server's name
 * (`unlisted`), leaves the state as it was: unknown is never "not active".
 */
async function checkMcp($: EngineInterface, boot = MCP_BOOT_RETRY_MS.length): Promise<void> {
  let connected: boolean
  try {
    mcpCheckedAt = await $.clock.now()
    const r = await $.mcp.connect(MCP_SERVER)
    if (r.isConnected !== true && !mcpDown((r as { reason?: unknown }).reason)) return
    connected = r.isConnected === true
  } catch {
    return
  }
  if (connected) cancelMcpBoot()
  else if (boot < MCP_BOOT_RETRY_MS.length) {
    // Still in the boot window: ask again later, the state stays unknown (never red) until the retries are used up.
    cancelMcpBoot()
    mcpBootTimer = $.clock.after(MCP_BOOT_RETRY_MS[boot], () => {
      mcpBootTimer = null
      void checkMcp($, boot + 1).catch(() => undefined)
    })
    return
  } else if (mcpBootTimer) return // a turn or tool check inside the boot window gives no verdict either: the retry decides
  if ((await read($, health)).mcp !== connected) {
    await update($, health, h => ({ ...h, mcp: connected }))
    await refreshStatus($)
  }
}

function cancelMcpBoot(): void {
  mcpBootTimer?.cancel()
  mcpBootTimer = null
}

/** After a main tool call: did the hooks leave a telemetry record for it? HOOK_MISS_LIMIT misses in a row = not running. */
async function checkHooks($: EngineInterface, home: string, startedAt: number): Promise<void> {
  let mtime: number
  try {
    mtime = (await $.fs.stat(`${home}${TELEMETRY_LOG}`)).mtimeMs
  } catch {
    return // no telemetry file to judge by
  }
  const before = await read($, health)
  const after = hooksSeen(before, mtime >= startedAt - HOOK_FRESH_SLACK_MS)
  if (after === before) return
  await update($, health, () => after)
  if (after.hooks !== before.hooks) await refreshStatus($)
}

/**
 * The savings log grew: a benefit newer than the last one seen, written during the tool call that just ended
 * (`callStartedAt`), goes next to the dot for ECHO_MS. An older or foreign line found late is noted, never
 * announced. `callStartedAt` null = session start: only note what is there.
 */
async function checkSavings($: EngineInterface, home: string, callStartedAt: number | null): Promise<void> {
  const file = `${home}${SAVINGS_LOG}`
  const baseline = callStartedAt === null
  if (!baseline) {
    try {
      const mtime = (await $.fs.stat(file)).mtimeMs
      if (mtime === savingsMtime) return
      savingsMtime = mtime
    } catch {
      return
    }
  }
  const text = await readText($, file)
  if (text === null) return
  const now = await $.clock.now()
  const last = benefitFrom(parseJsonl(text), now).last
  const state = await read($, echo)
  if (!last || last.at <= state.seenAt) return
  if (callStartedAt === null || !benefitIsOfCall(last.at, callStartedAt)) {
    await update($, echo, s => ({ ...s, seenAt: last.at }))
    return
  }
  await update($, echo, () => ({ seenAt: last.at, last: { ...last, shownAt: now } }))
  await refreshStatus($)
  try {
    if (echoTimer) echoTimer.cancel()
    echoTimer = $.clock.after(ECHO_MS + 500, () => {
      echoTimer = null
      void expireEcho($).catch(() => undefined)
    })
  } catch {
    echoTimer = null // no timer here: the next tool call or turn clears it
  }
}

/** The benefit had its 90 s: the line goes quiet again. */
async function expireEcho($: EngineInterface): Promise<void> {
  const state = await read($, echo)
  if (!state.last || (await $.clock.now()) - state.last.shownAt < ECHO_MS) return
  await update($, echo, s => ({ ...s, last: null }))
  await refreshStatus($)
}

/** Everything the info card shows, from the local logs. No model call, nothing sent anywhere. */
async function loadInfo($: EngineInterface): Promise<InfoData> {
  const home = await homeDir($)
  const now = await $.clock.now()
  const savings = await readText($, `${home}${SAVINGS_LOG}`)
  const api = await readText($, `${home}${API_LOG}`)
  const ships = await readText($, `${home}${SHIP_LOG}`)
  const daily = await readJson($, `${home}${TELEMETRY_DAILY}`)
  const tokenLog = await readText($, `${home}${TOKEN_LOG}`)
  const manifest = (await readJson($, `${String($.plugin.root || '').replace(/[\\]/g, '/')}/.claude-plugin/plugin.json`)) as { version?: unknown } | null
  const tokens = tokenLog === null ? null : tokenShareFrom(parseJsonl(tokenLog), now)
  return {
    benefit: benefitFrom(parseJsonl(savings), now, tokens ? tokens.from : undefined),
    overhead: overheadFrom(daily, now),
    api: api === null ? null : apiFrom(parseJsonl(api), now),
    ships: ships === null ? null : shipsFrom(parseJsonl(ships), now),
    tokens,
    pc: pcUsageFrom(await readJson($, `${home}${PC_USAGE}`), now),
    pcJobs: await hasJobs($, home),
    version: manifest && typeof manifest.version === 'string' ? manifest.version : '',
    at: now,
  }
}

/** Is a scheduled devops job set up? The two switches are global only; the grader has none, its launcher file tells. */
async function hasJobs($: EngineInterface, home: string): Promise<boolean> {
  const c = (await readJson($, `${home}${GLOBAL_CONFIG}`)) as Record<string, { enabled?: unknown } | undefined> | null
  if (c?.homeBackup?.enabled === true || c?.wipWatch?.enabled === true) return true
  return Boolean(await readText($, `${home}${GRADER_JOB}`))
}

// --- devops off / on (concept 20261120-1805-devops-optout, decision d-band = popup, d-back = chip) ---
// The engine has no modal: the "popup" is a bordered box in the band (same family as the info card) with the three
// choices as Buttons. State is read from the same files the hooks' resolver reads (optout.ts), cached for two seconds.
let optPopup = false
let optCache: { at: number; v: OptState } | null = null

async function optNow($: EngineInterface): Promise<OptState> {
  const now = await $.clock.now()
  if (optCache && now - optCache.at < 2000) return optCache.v
  const v = await readOptState($, await homeDir($), await repoRoot($), await $.session.id().catch(() => ''))
  optCache = { at: now, v }
  return v
}

/** The three off levels of the Home ⏻ menu (decision d-levels); 'global' is the devops-own user-level flag (keephome). */

async function pressOpt($: EngineInterface, mode: 'off' | 'on', scope: OptScope): Promise<void> {
  const loc = (await sharedNow($)).loc
  const root = await repoRoot($)
  const sid = await $.session.id().catch(() => '')
  const ok = mode === 'off' ? await switchOff($, scope, { home: await homeDir($), root, sid, now: await $.clock.now() }) : await switchOn($, scope, { root, sid })
  optPopup = false
  optCache = null
  const text = !ok ? tr(loc, 'toastOptFailed') : mode === 'on' ? tr(loc, 'toastOptOn') : tr(loc, scope === 'session' ? 'toastOptOffSession' : scope === 'global' ? 'toastOptOffGlobal' : 'toastOptOffProject')
  $.ui.toast(marked(text), { timeoutMs: 6000 })
  $.ui.invalidate('ui.render')
}

function toggleOptPopup($: EngineInterface, openIt: boolean): void {
  optPopup = openIt
  $.ui.invalidate('ui.render')
}

/**
 * A press on the status element (or /devops): open the devops Home pane, or close it (concept 20261121-1400-devops-home).
 * The pane took over the info card that used to open above the prompt; a card still open from before closes here.
 */
/**
 * The status word: "devops" itself is the state (green while active, grey while not, no dot, no "active" text).
 * The reason of an inactive state sits in a hover overlay next to the word; the press opens the devops Home pane.
 */
function statusWordEl($: EngineInterface, c: { Box: any; Button: any; Text: any }, ok: boolean, reason: string, key: string, footer = false) {
  const { Box, Button, Text } = c
  // The app's footer line (SessionMode) draws every Button as a grey chip whatever its Text says, and an absolute Box
  // there is no overlay but a chip of its own: a pressable word cannot glow, a glowing word cannot be pressed. So the
  // word is free Text (bold with a colour is the one bright form, medium weight stays grey) and a mini chip after it
  // takes the press (verified on a real Desktop 2026-11-29, chosen by the owner). No hover overlay in that line: the
  // reason of an inactive state is written after the chip, dim (the slot cuts it with an ellipsis when it is long).
  if (footer) {
    return (
      <Box key={key} flexDirection="row" alignItems="center" columnGap={1}>
        <Text key="devops-word" {...(ok ? { bold: true, color: FOOTER_WORD } : { dimColor: true })}>{'devops'}</Text>
        <Button key="devops-status" plain label="›" onPress={() => toggleInfo($)} />
        {!ok && reason && <Text key="devops-reason-text" dimColor size="caption">{reason}</Text>}
      </Box>
    )
  }
  return (
    <Box key={key} position="relative" flexDirection="row" alignItems="center">
      <Button key="devops-status" plain onPress={() => toggleInfo($)}>
        {/* Active: the app's own bright text at medium weight (the look of the model name beside it), no colour; inactive: dim. */}
        <Text key="devops-word" size="body" {...(ok ? { weight: 'medium' as const } : { dimColor: true })}>{'devops'}</Text>
      </Button>
      {!ok && reason && (
        <Box position="absolute" bottom={1} left={0} display="none" hover={{ display: 'flex' }} paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
          <Text key="devops-reason-text" size="caption">{reason}</Text>
        </Box>
      )}
    </Box>
  )
}

/**
 * One usage item of the footer (SessionMode row or the line under the input). The ONE place that decides how a bar is
 * drawn there: only Text shows in that slot (Svg and Box-drawn bars are not drawn, verified on a real Desktop 2026-11-29),
 * the owner chose the number form "Gesamt 83%" (no bar, no reset time); the marker level is the text colour (yellow / red as
 * on the card, white = dim). No space before "%": the Desktop slot cut "Fb 100 %" to "Fb 100…" with two items inline
 * (owner, 2026-12-04); the slot's width is the app's, the mod can only stop its own parts from shrinking and stay narrow.
 */
function footerBarEl(bar: BudgetBar, c: { Text: any }, loc: Locale) {
  const { Text } = c
  const tone = bar.level === 'red' ? { color: STATUS_RED } : bar.level === 'yellow' ? { color: AMBER }
    : bar.level === 'green' ? { color: STATUS_GREEN } : bar.level === 'mint' ? { color: MINT } : { dimColor: true }
  return (
    <Text key={`footer-bar-${bar.label}`} {...tone}>
      {footerBarText(bar, loc)}
    </Text>
  )
}

/** The item's text. The slot draws no animation: an arrow names the direction instead (▲ ahead of time, ▼ behind it). */
function footerBarText(bar: BudgetBar, loc: Locale): string {
  const dir = bar.level === 'red' || bar.level === 'yellow' ? '▲' : bar.level === 'green' || bar.level === 'mint' ? '▼' : ''
  return `${barName(bar.label, loc)} ${Math.round(bar.pct)}%${dir}`
}

/**
 * Up to this many relevant usage items stay inline in the SessionMode row after the word; more move, as ONE group, to the line
 * under the input. The slot cuts what does not fit instead of wrapping and the mod cannot measure width, so the rule is fixed.
 * Two: the slot holds roughly 170 to 200 px (three short words fit, three chips of 60 px do not; seen on a real Desktop
 * 2026-11-29). "devops" with its mini chip plus "Wk 76%" and "Fb 100%" are three short words at the tight gap (about 175 px;
 * every two-item pair is at most 16 characters), the owner asked for them in that row (2026-12-03). A fresh benefit note or an
 * engine mode label already takes that room: then the group moves under the input (footerUsageInline).
 */
const FOOTER_USAGE_INLINE_MAX = 2
/**
 * ... and only while their text fits that measured room (16 characters). The spelled-out names ("Gesamt 45%▲ Fable 48%▲",
 * owner 2026-12-22) are longer, so two weekly items go to the line under the input instead of being cut.
 */
const FOOTER_USAGE_INLINE_CHARS = 16
/** The engine's mode labels the SessionMode row drew last (focus, memory paused): the PromptHint hook reads them for the same decision. */
let footerModes = 0
/** Whether the usage group sits in the footer row (true) or on the line under the input (false). One rule for both hooks. */
function footerUsageInline(bars: BudgetBar[], note: string, modes: number, loc: Locale): boolean {
  const chars = bars.map(b => footerBarText(b, loc)).join(' ').length
  return bars.length > 0 && bars.length <= FOOTER_USAGE_INLINE_MAX && chars <= FOOTER_USAGE_INLINE_CHARS && !note && modes === 0
}
/** The word in the footer line while devops is active: the bright text of the model name beside it (dark theme, as the band's other colours). */
const FOOTER_WORD = '#f3f1ee'

/** The usage group (never split across the two lines). */
function footerUsageEl(bars: BudgetBar[], c: { Box: any; Text: any }, key: string, loc: Locale) {
  const { Box, Text } = c
  return (
    <Box key={key} flexDirection="row" alignItems="center" columnGap={1} flexShrink={0}>
      {bars.map(bar => footerBarEl(bar, { Text }, loc))}
    </Box>
  )
}

/**
 * A Claude Projects thread's stand-in for the footer row: the same "devops ›" word (bright, the chip opens Home) and the
 * usage as coloured numbers (footerBarEl), every window with data (threadBars) since nothing else in a thread shows it.
 * Without a Button (BesidePrompt draws only Box, Text and Client, engine 2.1.332) the word is plain text: /devops opens Home.
 */
async function threadWordRow($: EngineInterface, c: { Box: any; Button?: any; Text: any }, key: string) {
  const { Box, Button, Text } = c
  const loc = (await sharedNow($)).loc
  const now = await $.clock.now()
  const state = await read($, health)
  const ok = isActive(state)
  const note = ok ? echoText((await read($, echo)).last, now, loc) : ''
  const bars = threadBars(await bandBudget($, await read($, budget), now).catch(() => null), now)
  return (
    <Box key={key} flexDirection="row" alignItems="center" columnGap={1} flexShrink={0}>
      {Button
        ? statusWordEl($, { Box, Button, Text }, ok, inactiveReason(state, loc), `${key}-word`, true)
        : <Text key={`${key}-word`} {...(ok ? { bold: true, color: FOOTER_WORD } : { dimColor: true })}>{'devops'}</Text>}
      {note && <Text key={`${key}-note`} dimColor>{note}</Text>}
      {bars.length > 0 && footerUsageEl(bars, { Box, Text }, `${key}-usage`)}
    </Box>
  )
}

/** The usage items due now (bandBarsRelevant rule); the same list feeds the footer row and the line under the input. */
async function footerBars($: EngineInterface): Promise<BudgetBar[]> {
  const now = await $.clock.now()
  return bandBarsRelevant(await bandBudget($, await read($, budget), now).catch(() => null), now)
}

/**
 * The first time the word is drawn on a surface: render evidence for the load marker (#1176), and the band drops its
 * fallback status element and the plain status line (a render hook cannot clear it itself, so a timer does).
 */
function noteWordDrawn($: EngineInterface): void {
  if (hintDrawn) return
  hintDrawn = true
  void markHintDrawn($).catch(() => undefined)
  try {
    $.ui.invalidate('ui.render')
  } catch {
    /* the next draw drops it */
  }
  try {
    $.clock.after(0, () => void refreshStatus($).catch(() => undefined))
  } catch {
    /* cleared at the next turn start */
  }
}

async function toggleInfo($: EngineInterface): Promise<void> {
  if ((await read($, info)).open) await update($, info, i => ({ ...i, open: false }))
  await checkMcp($)
  await toggleHome($, await homeCtx($))
}

/** What the Home pane needs from this module, resolved for one call. */
async function homeCtx($: EngineInterface): Promise<HomeCtx> {
  const opt = await optNow($)
  const now = await $.clock.now()
  return {
    loc: (await sharedNow($)).loc,
    opt: { on: opt.on, sessionOff: opt.sessionOff, projectOff: opt.projectOff, globalOff: opt.globalOff === true },
    budget: await bandBudget($, await read($, budget), now).catch(() => null),
    root: await repoRoot($),
    cwd: sessionCwd,
    loadInfo: () => loadInfo($),
    switchOpt: async (mode, scope) => {
      if (mode === 'off') return pressOpt($, 'off', scope)
      // "Einschalten" lifts every level that is off, so one press brings devops back here.
      const cur = await optNow($)
      const off: OptScope[] = scope ? [scope] : [...(cur.sessionOff ? ['session' as const] : []), ...(cur.projectOff ? ['project' as const] : []), ...(cur.globalOff ? ['global' as const] : [])]
      for (const sc of off.length ? off : ['session' as const]) await pressOpt($, 'on', sc)
    },
    // Home's Aufräumen runs straight through: the plan applies without the Apply confirmation.
    startCleanup: () => startCleanup($, 'plan', true),
  }
}

/** #1203: keep the band's card for a resumed process (text) or mark it spent (null). Display only: never throws. */
async function persistCard($: EngineInterface, text: string | null): Promise<void> {
  try {
    const home = await homeDir($)
    const sid = await $.session.id().catch(() => '')
    if (!home || !sid) return
    const at = new Date(await $.clock.now()).toISOString()
    await $.fs.write(bandLastCardFile(home, sid), `${JSON.stringify({ sid, text, writtenAt: at })}\n`)
  } catch {
    /* display only */
  }
}

/**
 * #1203: a resume starts a new process with an empty card atom; the session's last card comes back from its file, so
 * its points and buttons are on screen again (the transcript widget was minimised because the band carried them).
 */
async function restoreCard($: EngineInterface): Promise<void> {
  try {
    if ((await read($, card)) !== null) return
    const home = await homeDir($)
    const sid = await $.session.id().catch(() => '')
    if (!home || !sid) return
    const text = restoredCardText(await readJson($, bandLastCardFile(home, sid)), sid)
    const view = text ? cardFromResult(text) : null
    if (!view) return
    await update($, card, c => c ?? view)
    if (isShippedCard(view)) await update($, settled, () => true)
    if (isReleaseCard(view)) await update($, released, r => r ?? { line: releaseLine(view.heading), at: view.at })
    if (view.title) await update($, lastCard, l => l ?? { title: view.title, at: view.at })
  } catch {
    /* display only */
  }
}

/** A card button: its prompt goes out as the person's own turn; the card leaves the band at once (one press = one prompt). */
async function pressCardButton($: EngineInterface, prompt: string): Promise<void> {
  let shown = false
  await update($, card, c => {
    shown = c !== null
    return null
  })
  if (shown) await persistCard($, null)
  if (shown) await $.prompt.submit({ text: prompt, asUser: true })
}

/**
 * "Archive" on a green card: the Desktop app's own archive_session on this session, called by the mod — no model
 * turn. The app keeps its own guards (still working, pinned, side session busy) and answers isError with the reason,
 * shown as a toast. The press is the person's request, the same one pre.session.archive lets through for a prompt.
 * Server unreachable (terminal, older app) → the request goes out as the person's prompt instead.
 */
async function pressArchive($: EngineInterface, loc: Locale): Promise<void> {
  // Probe BEFORE archiving: once archived the session may be torn down and get_session on it fails.
  const parent = await probeParentOfSelf($)
  let res: Awaited<ReturnType<EngineInterface['mcp']['call']>> | null = null
  try {
    res = await $.mcp.call('ccd_session_mgmt', 'archive_session', { session_id: 'self', reason: 'devops band: Archive pressed' })
  } catch {
    await pressCardButton($, tr(loc, 'archivePrompt'))
    return
  }
  const why = archiveRefusal(res)
  if (why) {
    $.ui.toast(marked(tr(loc, 'archiveRefused', { why })), { timeoutMs: 8000 })
    return
  }
  if (parent) await notifyParentOfArchive($, parent)
}

/** A title (or id) as one safe line for the note: no `<`, `>` and no line breaks, so it cannot close or fake the tag. */
function noteSafe(v: string): string {
  return v.replace(/[<>]/g, '').replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * #1272: the parent session and the display name of THIS session, read through get_session before the archive. Null on
 * any miss or error (no parent, older app): the note is a courtesy and stays silent.
 */
async function probeParentOfSelf($: EngineInterface): Promise<{ parent: string; name: string; title: string } | null> {
  try {
    const res = await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
    if (res.isError) return null
    const text = res.content.map(b => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '')).join('')
    const info = JSON.parse(text) as { sessionId?: unknown; title?: unknown; parentSessionId?: unknown }
    const parent = typeof info.parentSessionId === 'string' ? info.parentSessionId.trim() : ''
    if (!parent) {
      parentless = true
      return null
    }
    const name = [info.sessionId, info.title].filter((v): v is string => typeof v === 'string').map(noteSafe).filter(Boolean).join(' ')
    return { parent, name, title: typeof info.title === 'string' ? info.title.trim() : '' }
  } catch {
    return null
  }
}

/**
 * #1343: a side session whose card turns green (shipped, released, delivered, done) tells its parent, so a parent that
 * only waited on it (`👉 ➜ 🔗`) renders a fresh card and turns green too. The app wakes a parent only for side-session
 * turns it started itself; a turn the person drove in the side session's own chat (typing "ship" there) used to leave
 * the parent stale until someone wrote in it. The parent decides from its own linked-session state (another side
 * session still open, an own mandatory step) — this note only gives it the turn. One note per outcome heading; no
 * parent, an older app or a failed send stays silent.
 */
async function notifyParentOfFinish($: EngineInterface, heading: string): Promise<void> {
  try {
    const outcome = noteSafe(heading.replace(/^(?:🟩|👉|⏳|🧘|🔥|🟥|🟦)\s*/u, ''))
    if (!outcome || (await read($, parentNoted)) === outcome) return
    const parent = await probeParentOfSelf($)
    if (!parent) return
    await update($, parentNoted, () => outcome)
    await $.mcp.call('ccd_session_mgmt', 'send_message', {
      session_id: parent.parent,
      message: `<side-sessions-event>Side session finished: ${parent.name || 'unnamed'} — ${outcome}</side-sessions-event>`,
    })
  } catch {
    /* no parent tool, older app: the note is a courtesy */
  }
}

/** The running main turn is the person's own move in this chat: the app tells the parent only of turns the parent started. */
let personTurn = false
/** get_session named no parent: never asked again on a prompt (a session does not get one later). */
let parentless = false

/**
 * #1467: the other two moves of a linked side session (`🔗` title) the person drives in its own chat. `working`: it
 * waited on them and they answered, so the parent's `👉 ➜ 🔗` asks for nothing any more. `waiting`: that turn ended on a
 * card that needs them again. Like the finish note it only gives the parent a turn; hooks/lib/side-sessions.js reads the
 * fixed opening words, and the parent's head follows its whole linked state (an own step or another waiting one keeps 👉).
 */
async function notifyParentOfMove($: EngineInterface, move: 'working' | 'waiting', heading = ''): Promise<void> {
  try {
    if (parentless) return
    const p = await probeParentOfSelf($)
    if (!p || !/^🔗/u.test(p.title) || (move === 'working' && !/^🔗\s*👉/u.test(p.title))) return
    const text = noteSafe(heading.replace(/^(?:👉|🟥)\s*/u, ''))
    const key = `${move}:${text}`
    if ((await read($, parentNoted)) === key) return
    await update($, parentNoted, () => key)
    const what = move === 'working' ? `Side session working again: ${p.name} — the person answered in its own chat` : `Side session waits on the person: ${p.name} — ${text}`
    await $.mcp.call('ccd_session_mgmt', 'send_message', { session_id: p.parent, message: `<side-sessions-event>${what}</side-sessions-event>` })
  } catch {
    /* no parent tool, older app: the note is a courtesy */
  }
}

/** #1272: after a SUCCESSFUL archive the parent gets a `<side-sessions-event>` note; a send failure stays silent. */
async function notifyParentOfArchive($: EngineInterface, p: { parent: string; name: string }): Promise<void> {
  try {
    await $.mcp.call('ccd_session_mgmt', 'send_message', {
      session_id: p.parent,
      message: `<side-sessions-event>Side session archived: ${p.name || 'unnamed'} (devops band: Archive pressed)</side-sessions-event>`,
    })
  } catch {
    /* no send_message, older app: the note is a courtesy */
  }
}

/**
 * The sidebar title of a session the usage limit just stopped: `⏳ ➜ 🤖 X` → `👉 ➜ 🔋 X`, through the app's own
 * session tools — no model turn (there is none left; until now only a paused card set this title, so a turn the limit
 * cut kept its ⏳). Terminal, older app, a refusal: the title stays, ss.title.sweep renames it from another session.
 */
async function markLimit($: EngineInterface): Promise<void> {
  try {
    const res = await $.mcp.call('ccd_session_mgmt', 'get_session', { session_id: 'self' })
    if (res.isError) return
    const text = res.content.map(b => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '')).join('')
    const next = limitTitle((JSON.parse(text) as { title?: unknown }).title)
    if (next) await $.mcp.call('ccd_session_mgmt', 'set_session_title', { session_id: 'self', title: next })
  } catch {
    /* display only */
  }
}
// The session's folder (session.start), for the subagents' briefs.
let sessionCwd = ''

async function repoRoot($: EngineInterface): Promise<string> {
  try {
    return (await $.session.root()) || sessionCwd
  } catch {
    return sessionCwd
  }
}

// --- #1239: an unfinished concept after a restart ---
// ss.concept.resume writes the offer and tells the model not to relaunch; this band row asks the person.
// Fortsetzen / Abschließen send the prompt the hook names, as the person's own; Später only hides the row.
const conceptOffer = atom({ plugin: 'devops', key: 'conceptOffer' } as const, null as ConceptOffer | null, { shape: 'concept-offer-1' })

async function loadConceptOffer($: EngineInterface): Promise<void> {
  const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
  let offer: ConceptOffer | null = null
  if (cwd) offer = conceptOfferFrom(await $.fs.read(`${cwd}/.claude/concept-resume-offer.json`).catch(() => ''), await $.clock.now())
  await update($, conceptOffer, () => offer)
}

async function pressConceptOffer($: EngineInterface, choice: 'resume' | 'later' | 'close'): Promise<void> {
  const o = await read($, conceptOffer)
  await update($, conceptOffer, () => null)
  if (!o || choice === 'later') return
  await $.prompt.submit({ text: conceptOfferPrompt(o, choice), asUser: true })
}

// --- Batch collect (docs/dev/mods.md § Batch collect) ---
// While `/do-batch` collects, the mod files the prompt itself through the SAME node entry the hook family uses
// (scripts/batch-note.js) and drops the prompt only after that entry confirmed the note. Every other outcome passes the
// prompt on, so the classic hook (prompt.batch.collect.js) handles it exactly as without the mod.
let batchCache: { at: number; view: BatchView | null } = { at: 0, view: null }

type BatchAttachment = { id?: string; filename?: string; mediaType?: string }

/** The collection as armed for this session (count and previews of the notes), read from the mode file; cached 2 s. */
async function batchView($: EngineInterface, force = false): Promise<BatchView | null> {
  const now = await $.clock.now()
  if (!force && batchCache.at > 0 && now - batchCache.at < 2000) return batchCache.view
  let view: BatchView | null = null
  const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
  if (cwd) {
    try {
      const mode = await $.fs.read(`${cwd}/.claude/batch-mode.json`)
      const notes = await $.fs.read(`${cwd}/.claude/batch.md`).catch(() => '')
      view = batchViewFrom(mode, notes, await $.session.id().catch(() => ''), now)
    } catch {
      view = null
    }
  }
  batchCache = { at: now, view }
  return view
}

/** The submitted images / documents as base64 for the writer; null when any one cannot be read whole (the hook then takes the prompt). */
async function batchAttachments($: EngineInterface, e: { attachments?: readonly BatchAttachment[] }): Promise<{ name?: string; mediaType?: string; base64: string }[] | null> {
  const out: { name?: string; mediaType?: string; base64: string }[] = []
  for (const a of e.attachments || []) {
    if (!a.id) return null
    let base64 = ''
    let offset = 0
    for (;;) {
      const m = await $.prompt.media({ id: a.id, offset })
      if (!m || typeof m.base64 !== 'string' || typeof m.size !== 'number' || m.size > BATCH_MAX_ATTACHMENT_BYTES) return null
      base64 += m.base64
      if (m.next === undefined) break
      offset = m.next
    }
    out.push({ name: a.filename, mediaType: a.mediaType, base64 })
  }
  return out
}

/**
 * File this prompt as a batch note when collection is armed. `{ drop }` only when the writer confirmed (exit 0, a parsed
 * note number, every attachment written); null for everything else, including every error: the caller then passes the
 * prompt on. Never throws.
 */
async function fileBatchNote(
  $: EngineInterface,
  e: { text: string; isMeta?: true; command?: unknown; attachments?: readonly BatchAttachment[]; origin?: { kind?: string } },
): Promise<{ drop: string } | null> {
  let n = 0
  try {
    if (!batchMaybeCollectable(e) || (e.origin && e.origin.kind !== 'composer' && e.origin.kind !== 'bridge')) return null
    if (!(await open($))) return null
    const armed = await batchView($, true)
    if (!armed || armed.ended) return null // an ended collection is not armed: the prompt passes on
    const files = await batchAttachments($, e)
    if (!files) return null
    const sessionId = await $.session.id().catch(() => '')
    const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
    // No dedupe key: two identical prompts are two notes. A duplicate is harmless, a dropped note is not.
    const request = { cwd, sessionId, text: e.text, attachments: files }
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/batch-note.js`], { cwd, stdin: JSON.stringify(request), timeoutMs: BATCH_WRITER_TIMEOUT_MS })
    if (r.exitCode !== 0) return null
    const out = parseWriterOutput(r.stdout)
    if (!out) return null
    n = out.n
  } catch {
    return null
  }
  // The note is filed: nothing below may change that, so display failures are swallowed and the prompt is still dropped.
  let loc: Locale = 'en'
  try {
    loc = (await sharedNow($)).loc
    $.ui.toast(marked(tr(loc, 'toastNote', { n })), { timeoutMs: 4000 })
    // The writer's count is the authority; the new note's preview joins the list until the next read of batch.md.
    const prev = batchCache.view ? batchCache.view.notes : []
    batchCache = { at: await $.clock.now(), view: { count: n, notes: [...prev, batchPreviewLine(e.text)].slice(-n) } }
    $.ui.invalidate('ui.render')
  } catch {
    /* display only */
  }
  return { drop: batchDropReason(n, loc) }
}

/**
 * The batch row's Go: the execute marker as the person's own prompt. The classic hook (prompt.batch.collect.js) fires
 * the merge on it exactly as when typed; during a running turn the engine holds it until that turn ends (Spike 4 busy).
 * The one batch button that is meant to cost a turn.
 */
async function pressBatchGo($: EngineInterface): Promise<void> {
  let first = false
  await update($, batchPress, p => {
    first = p === null
    return p ?? 'go'
  })
  if (!first) return
  try {
    await $.prompt.submit({ text: 'go', asUser: true })
  } catch {
    await update($, batchPress, () => null)
  }
}

/**
 * The batch row's Off: the skill's Step 5 (watchdog stop + deactivate) through scripts/batch-off.js, no model turn.
 * The notes stay in .claude/batch.md. Anything but a confirmed `ok` leaves the mode as it was and says to type "aus".
 */
async function pressBatchOff($: EngineInterface): Promise<void> {
  let first = false
  await update($, batchPress, p => {
    first = p === null
    return p ?? 'off'
  })
  if (!first) return
  const loc = (await sharedNow($)).loc
  let notes: number | null = null
  try {
    const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
    const sessionId = await $.session.id().catch(() => '')
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/batch-off.js`], { cwd, stdin: JSON.stringify({ cwd, sessionId }), timeoutMs: BATCH_WRITER_TIMEOUT_MS })
    const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop() || ''
    const j = r.exitCode === 0 ? (JSON.parse(line) as { ok?: unknown; notes?: unknown }) : null
    if (j && j.ok === true) notes = typeof j.notes === 'number' ? j.notes : 0
  } catch {
    notes = null
  }
  batchCache = { at: 0, view: null }
  await update($, batchPress, () => null)
  await update($, batchOpen, () => false)
  $.ui.toast(marked(notes === null ? tr(loc, 'toastBatchOffFailed') : tr(loc, 'toastBatchOff', { n: notes })), { timeoutMs: 6000 })
  $.ui.invalidate('ui.render')
}

/**
 * The ended row's "Weiter sammeln": re-arm the collection through scripts/batch-on.js (fresh window, watchdog, notes kept),
 * no model turn. Anything but a confirmed `ok` leaves the mode as it was and says how to do it by hand.
 */
async function pressBatchResume($: EngineInterface): Promise<void> {
  let first = false
  await update($, batchPress, p => {
    first = p === null
    return p ?? 'resume'
  })
  if (!first) return
  const loc = (await sharedNow($)).loc
  let notes: number | null = null
  try {
    const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
    const sessionId = await $.session.id().catch(() => '')
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/batch-on.js`], { cwd, stdin: JSON.stringify({ cwd, sessionId }), timeoutMs: BATCH_WRITER_TIMEOUT_MS })
    const line = (r.stdout || '').trim().split('\n').filter(Boolean).pop() || ''
    const j = r.exitCode === 0 ? (JSON.parse(line) as { ok?: unknown; notes?: unknown }) : null
    if (j && j.ok === true) notes = typeof j.notes === 'number' ? j.notes : 0
  } catch {
    notes = null
  }
  batchCache = { at: 0, view: null }
  await update($, batchPress, () => null)
  $.ui.toast(marked(notes === null ? tr(loc, 'toastBatchResumeFailed') : tr(loc, 'toastBatchResume', { n: notes })), { timeoutMs: 6000 })
  $.ui.invalidate('ui.render')
}

/** #1105: decide and store the return recap. The gap comes from the engine (resume) or the last main turn's end. */
let recapRunning = false

async function showRecap($: EngineInterface, secondsSinceLastResponse: unknown): Promise<void> {
  // Once per return: a recap still on screen, or one being made, is never made again (no second fork).
  if (recapRunning) return
  recapRunning = true
  try {
    await makeRecap($, secondsSinceLastResponse)
  } finally {
    recapRunning = false
  }
}

async function makeRecap($: EngineInterface, secondsSinceLastResponse: unknown): Promise<void> {
  const now = await $.clock.now()
  const gap = recapGap(secondsSinceLastResponse, (await read($, spike)).lastMainEnd, now)
  const stored = await read($, recap)
  if (stored.shown) return
  const plan = recapPlan(gap, !!(stored.card && stored.card.text))
  if (plan === 'none') return
  let text = ''
  let source: 'fork' | 'card' = 'card'
  if (plan === 'fork') {
    try {
      const r = await $.model.fork({ prompt: RECAP_PROMPT })
      if (r.isAnswered && r.text.trim()) {
        text = clampRecap(r.text)
        source = 'fork'
      }
    } catch {
      /* falls back to the card */
    }
  }
  if (!text && stored.card) text = stored.card.text
  if (!text) return
  await update($, recap, r => ({ ...r, shown: { text, source, at: now } }))
  $.ui.invalidate('ui.render')
}

/** #1103 / Spike 4: arm the timer of one due entry; it fires once (claimed in $.state first), then submits its prompt. */
function armWake($: EngineInterface, id: string, delayMs: number): void {
  if (wakeTimers.has(id)) return
  const timer = $.clock.after(delayMs, () => {
    wakeTimers.delete(id)
    void fireWake($, id).catch(() => undefined)
  })
  wakeTimers.set(id, timer)
}

async function fireWake($: EngineInterface, id: string): Promise<void> {
  let fire = false
  let entry: WakeDue | undefined
  await update($, wake, list => {
    const r = claimWake(list, id)
    fire = r.fire
    entry = list.find(d => d.id === id)
    return r.list
  })
  if (!fire || !entry) return
  const firedAt = await $.clock.now()
  const row: Record<string, unknown> = { ts: new Date(firedAt).toISOString(), mode: 'wake', id, tag: entry.tag, due: new Date(entry.at).toISOString(), late_ms: firedAt - entry.at }
  try {
    const r = await $.prompt.submit({ text: `SPIKE_WAKE ${entry.tag} — the devops mod's $.clock timer (/mods-spike-wake) fired and submitted this prompt. Reply with one line.` })
    row.submitted = true
    row.origin = (r as { origin?: unknown }).origin ?? null
  } catch (err) {
    row.submitted = false
    row.error = err instanceof Error ? err.message : String(err)
  }
  await appendSpikeLog($, row).catch(() => undefined)
}

/** After a (re)load: arm every open due entry again; an overdue one fires at once, a fired one never again. */
async function rearmWakes($: EngineInterface): Promise<void> {
  const now = await $.clock.now()
  for (const p of pendingWakes(await read($, wake), now)) armWake($, p.id, p.delayMs)
}

/**
 * #1106 6b / 6c: ask the one writer to store `text` and answer its excerpt. Null for everything that is not a confirmed
 * redirect (small or exempt text, a guard-released output, a refusal, a timeout, missing node, garbage): the caller then
 * keeps the text whole. Never throws.
 */
async function redirectText($: EngineInterface, kind: 'paste' | 'output', text: string, command?: string): Promise<string | null> {
  try {
    if (!(await open($))) return null
    const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
    if (!cwd) return null
    const request = { cwd, kind, text, command, tool: 'Bash' }
    const r = await $.process.run(['node', `${$.plugin.root}/scripts/paste-redirect-write.js`], { cwd, stdin: JSON.stringify(request), timeoutMs: REDIRECT_TIMEOUT_MS })
    if (r.exitCode !== 0) return null
    const out = parseRedirectOutput(r.stdout)
    return out ? out.excerpt : null
  } catch {
    return null
  }
}

/** The machine-wide run marker (B13): one cleanup run per repo, seen by every session. */
async function readMarker($: EngineInterface): Promise<RunMarker | null> {
  const home = await homeDir($)
  return home ? markerFrom(await readJson($, home + RUN_MARKER)) : null
}

async function writeMarker($: EngineInterface, m: RunMarker): Promise<void> {
  const home = await homeDir($)
  if (home) await $.fs.write(home + RUN_MARKER, `${JSON.stringify(m, null, 1)}\n`).catch(() => undefined)
}

/** Ends this session's run in the marker (other sessions show the block again once the report is newer). */
async function endRun($: EngineInterface): Promise<void> {
  try {
    const m = await readMarker($)
    const sid = await $.session.id()
    if (m && m.session === sid && m.endedAt === undefined) await writeMarker($, { ...m, endedAt: await $.clock.now() })
  } catch {
    /* the marker is bookkeeping: a stale one expires after 2 h */
  }
}

/** Starts one cleanup subagent; a press while one runs does nothing (one press = one run, one run per repo machine-wide). */
/** The B14 learn offer of a finished run: spent once, then sent as the person's `devops learn` prompt. */
async function pressLearn($: EngineInterface, _shown: CleanupRun): Promise<void> {
  // Spend the offer from the live state, not the render closure: a double press submits once.
  let cause = ''
  let runs = 2
  await update($, cleanup, s => {
    cause = s.learn || ''
    runs = s.learnRuns || 2
    return cause ? { ...s, learn: undefined, learnRuns: undefined } : s
  })
  if (!cause) return
  await $.prompt.submit({ text: learnPrompt(cause, runs), asUser: true })
}

/** The band's backlog button: folds the block and sends the do-run trigger phrase as the person's prompt. */
async function pressBacklog($: EngineInterface, loc: Locale): Promise<void> {
  await update($, backlogFold, () => false)
  await $.prompt.submit({ text: tr(loc, 'backlogPrompt'), asUser: true })
}

async function startCleanup($: EngineInterface, kind: 'plan' | 'apply', auto = false): Promise<void> {
  const sh = await sharedNow($, true)
  const root = await repoRoot($)
  const repo = (sh.hyg && sh.hyg.repo) || root
  const sid = await $.session.id().catch(() => '')
  const now = await $.clock.now()
  if (kind === 'plan') {
    const other = await readMarker($)
    if (markerActive(other, repo, now) && other && other.session !== sid) {
      $.ui.toast(marked(tr(sh.loc, 'runBusy')), { timeoutMs: 8000 })
      return
    }
  }
  let go = false
  let plan = ''
  await update($, cleanup, s => {
    go = false
    if (s.phase === 'planning' || s.phase === 'applying') return s
    if (kind === 'apply' && s.phase !== 'planned') return s
    go = true
    plan = s.report
    return {
      phase: kind === 'plan' ? 'planning' : 'applying',
      agentId: null,
      report: kind === 'plan' ? '' : s.report,
      at: 0,
      causes: kind === 'plan' ? { ...((sh.hyg && sh.hyg.causes) || {}) } : s.causes,
      ...(kind === 'plan' && auto ? { auto: true } : {}),
    }
  })
  if (!go) return
  // The apply refreshes the marker's start too, so the 2-h staleness counts from the latest step of the run.
  await writeMarker($, { repo, session: sid, startedAt: now })
  try {
    const description = kind === 'plan' ? 'Branch cleanup plan' : 'Branch cleanup apply'
    const r = await $.agent.spawn({
      prompt: kind === 'plan' ? cleanupPlanPrompt(root, sessionCwd) : cleanupApplyPrompt(root, sessionCwd, plan),
      description,
      subagentType: 'general-purpose',
      model: 'opus',
    })
    if (r.deny !== undefined) throw new Error(String(r.deny))
    // Core sets agentId; where a host leaves it out, the session's agent list names the run by its description.
    let agentId = r.agentId
    if (!agentId) {
      const listed = (await $.agent.list()).filter(a => a.description === description)
      agentId = listed.length ? listed[listed.length - 1].id : undefined
    }
    if (!agentId) throw new Error('no agent started')
    await update($, cleanup, s => ({ ...s, agentId: agentId as string }))
    // #1161: the run shows in the band; the pane opens only on the band's explicit "Open in pane".
  } catch (err) {
    const why = err instanceof Error ? err.message : 'spawn failed'
    await update($, cleanup, () => ({ phase: 'failed', agentId: null, report: tr(sh.loc, 'spawnFailed', { why }), at: 0 }))
    await endRun($)
  }
}

/** A finished apply run: its causes go to the history; the same unmerged cause in two runs offers `devops learn` (B14). */
async function recordRun($: EngineInterface, run: CleanupRun, now: number): Promise<{ cause: string; runs: number } | null> {
  const home = await homeDir($)
  if (!home) return null
  const sh = await sharedNow($)
  const repo = (sh.hyg && sh.hyg.repo) || (await repoRoot($))
  const history: CleanupHistory = addRun(historyFrom(await readJson($, home + HISTORY_FILE)), { repo, at: now, causes: run.causes || {} })
  await $.fs.write(home + HISTORY_FILE, `${JSON.stringify(history, null, 1)}\n`).catch(() => undefined)
  return learnCause(history, repo)
}

// One gate answer per session (reset at session.start); module vars reset on reload anyway.
let gate: Promise<boolean> | null = null
function open($: EngineInterface): Promise<boolean> {
  if (!gate) gate = featureAllowed($, 'claude-mods').catch(() => false)
  return gate
}

/** A pane title in the session's language. */
async function titleOf($: EngineInterface, key: 'titleCleanup' | 'titleAgents' | 'titleShip'): Promise<string> {
  return tr((await sharedNow($)).loc, key)
}

async function readJson($: EngineInterface, path: string): Promise<unknown> {
  try {
    const t = await $.fs.read(path)
    return typeof t === 'string' ? JSON.parse(t) : null
  } catch {
    return null
  }
}

// #1204: usage-live.json is read at most every 10 s (a 300-byte file; Home's scrape result shows within seconds). It fills a window the stored budget lacks (right after a resume)
// and wins over the stored one when its reading is newer than this session's last measure (an idle session, 2026-12-12).
let liveCache: { at: number; live: unknown } | null = null
const LIVE_CACHE_MS = 10_000
async function bandBudget($: EngineInterface, stored: Budget | null, now: number): Promise<Budget | null> {
  if (!liveCache || now - liveCache.at > LIVE_CACHE_MS || now < liveCache.at) {
    let live: unknown = null
    try {
      const home = await homeDir($)
      live = home ? await readJson($, `${home}/.claude/usage-live.json`) : null
    } catch {
      live = null
    }
    liveCache = { at: now, live }
  }
  return budgetForBand(stored, liveCache.live, now)
}

async function usageNow($: EngineInterface): Promise<Budget | null> {
  try {
    return budgetFrom(await $.session.usage())
  } catch {
    return null
  }
}

type Shared = {
  at: number
  loc: Locale
  sid: string
  hyg: Hygiene | null
  /** This repo's backlog pile-up (backlog-report.json), null when not due. */
  backlog: BacklogView | null
  marker: RunMarker | null
  threshold: number
  env: CompactEnv
  work: Pick<WorkState, 'concept' | 'changes'>
}
let shared: Shared | null = null
const SHARED_TTL_MS = 10_000

function positive(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null
}

async function gitOut($: EngineInterface, cwd: string, args: string[]): Promise<string | null> {
  try {
    const r = await $.process.run(['git', ...args], { cwd: cwd || undefined, timeoutMs: 3000 })
    return r.exitCode === 0 ? r.stdout : null
  } catch {
    return null
  }
}

/** B7: is there open work: a concept page open here, or unshipped changes (dirty tree, commits ahead of the default branch). */
async function openWork($: EngineInterface, cwd: string): Promise<Pick<WorkState, 'concept' | 'changes'>> {
  const concept = cwd ? (await readJson($, `${cwd}/.claude/concept-active.json`)) !== null : false
  let changes = false
  const status = await gitOut($, cwd, ['status', '--porcelain'])
  if (status && status.trim()) changes = true
  else {
    for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
      const ahead = await gitOut($, cwd, ['rev-list', '--count', `${ref}..HEAD`])
      if (ahead !== null) {
        changes = Number.parseInt(ahead.trim(), 10) > 0
        break
      }
    }
  }
  return { concept, changes }
}

/**
 * Everything the band reads from the machine, cached 10 s: the orphan report, the run marker, the
 * cleanup threshold (project > global config, default 50), the language, the user's own auto-compact
 * settings and whether work is open. One place, so band and status line cannot disagree.
 */
async function sharedNow($: EngineInterface, force = false): Promise<Shared> {
  const now = await $.clock.now()
  if (!force && shared && now - shared.at < SHARED_TTL_MS) return shared
  const home = await homeDir($)
  const cwd = sessionCwd.replace(/[\\]/g, '/').replace(/[/]+$/, '')
  const hyg = home ? hygieneFrom(await readJson($, `${home}/.claude/orphan-report.json`), cwd, now) : null
  let language: unknown
  let windowCap: number | null = null
  let pctOverride: number | null = null
  const files = [home && `${home}/.claude/settings.json`, cwd && `${cwd}/.claude/settings.json`, cwd && `${cwd}/.claude/settings.local.json`]
  for (const f of files) {
    const j = f ? ((await readJson($, f)) as Record<string, unknown> | null) : null
    if (!j || typeof j !== 'object') continue
    if (typeof j.language === 'string' && j.language) language = j.language
    const env = (j.env && typeof j.env === 'object' ? j.env : {}) as Record<string, unknown>
    windowCap = positive(j.autoCompactWindow) ?? positive(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) ?? windowCap
    pctOverride = positive(env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) ?? pctOverride
  }
  // The process environment wins over the settings' env block.
  pctOverride = positive(await $.env.get('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE').catch(() => undefined)) ?? pctOverride
  windowCap = positive(await $.env.get('CLAUDE_CODE_AUTO_COMPACT_WINDOW').catch(() => undefined)) ?? windowCap
  const main = (hyg && hyg.repo) || cwd
  const threshold = nudgeThresholdFrom(
    main ? await readJson($, `${main}/.claude/devops-config.json`) : null,
    home ? await readJson($, `${home}/.claude/devops-config.json`) : null,
  )
  const next: Shared = {
    at: now,
    loc: localeFrom(language),
    sid: await $.session.id().catch(() => ''),
    hyg,
    backlog: home ? backlogFrom(await readJson($, `${home}/.claude/backlog-report.json`), (hyg && hyg.repo) || cwd, now) : null,
    marker: await readMarker($),
    threshold,
    env: { pctOverride, windowCap },
    work: await openWork($, cwd),
  }
  shared = next
  return next
}

async function refreshHygiene($: EngineInterface): Promise<void> {
  const sh = await sharedNow($, true)
  await update($, hygiene, () => sh.hyg)
  // The count stays in the band's cleanup block; the status line carries the plugin's state only (refreshStatus).
}

async function refreshShip($: EngineInterface): Promise<void> {
  let root = ''
  let branch = ''
  try {
    root = await $.session.root()
  } catch {
    /* none */
  }
  try {
    const b = await $.process.run(['git', 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root || undefined, timeoutMs: 3000 })
    if (b.exitCode === 0) branch = b.stdout.trim()
  } catch {
    /* no git */
  }
  const cp = root ? shipFrom(await readJson($, `${root}/.claude/.ship-checkpoint.json`), branch) : null
  let pr: ShipView['pr'] = null
  try {
    const r = await $.process.run(['gh', 'pr', 'view', '--json', 'number,state,statusCheckRollup'], {
      cwd: root || undefined,
      timeoutMs: 8000,
    })
    if (r.exitCode === 0) pr = checksFrom(r.stdout)
  } catch {
    /* no gh, no PR, or over 8 s */
  }
  const view: ShipView = { branch, steps: cp ? cp.steps : [], next: cp ? cp.next : '', pr, checkedAt: await $.clock.now() }
  await update($, ship, () => view)
}

/**
 * The load marker: proof that the mod loaded in this session. ss.mods.load.js (SessionStart)
 * reports a session that ran without one, so a silent load failure (#105936) shows up.
 */
async function writeLoadMarker($: EngineInterface, surface: string | null, interactive: boolean): Promise<void> {
  const home = await homeDir($)
  if (!home) return
  const file = home + LOAD_MARKER
  const sid = await $.session.id()
  const prev = (await readJson($, file)) as { sessions?: LoadMark[] } | null
  const kept = (prev && Array.isArray(prev.sessions) ? prev.sessions : []).filter(s => s && s.sid !== sid).slice(-(LOAD_MARKER_MAX - 1))
  const row: LoadMark = { sid, surface, interactive, ts: new Date(await $.clock.now()).toISOString() }
  loadRow = row
  await $.fs.write(file, `${JSON.stringify({ sessions: [...kept, row] }, null, 1)}\n`)
}

let loadRow: LoadMark | null = null
/** #1176: the marker row of this session gets `hint: true` once the line under the prompt was drawn. */
async function markHintDrawn($: EngineInterface): Promise<void> {
  const home = await homeDir($)
  if (!home) return
  const file = home + LOAD_MARKER
  const sid = await $.session.id()
  const prev = (await readJson($, file)) as { sessions?: LoadMark[] } | null
  const rows = prev && Array.isArray(prev.sessions) ? prev.sessions : []
  const own = rows.find(r => r && r.sid === sid)
  if (own && own.hint) return
  // The row this session wrote at session.start, also when the file was rotated or unreadable since.
  const base = own || (loadRow && loadRow.sid === sid ? loadRow : null)
  if (!base) return
  const next = [...rows.filter(r => r && r.sid !== sid).slice(-(LOAD_MARKER_MAX - 1)), { ...base, hint: true }]
  await $.fs.write(file, `${JSON.stringify({ sessions: next }, null, 1)}
`)
}

/**
 * Version skew: the plugin version this module was loaded with (module scope, so a reload of new code starts over)
 * against the manifest on disk. An in-place update mid-session → one toast per new version: restart the session.
 */
let loadedVersion = ''
let skewToasted = ''
async function manifestVersion($: EngineInterface): Promise<string> {
  const m = (await readJson($, `${String($.plugin.root || '').replace(/[\\]/g, '/')}/.claude-plugin/plugin.json`)) as { version?: unknown } | null
  return m && typeof m.version === 'string' ? m.version : ''
}
async function checkSkew($: EngineInterface): Promise<void> {
  try {
    const onDisk = await manifestVersion($)
    if (!loadedVersion) {
      loadedVersion = onDisk
      return
    }
    const skew = versionSkew(loadedVersion, onDisk)
    if (!skew || skewToasted === skew.to) return
    skewToasted = skew.to
    $.ui.toast(marked(tr((await sharedNow($)).loc, 'versionSkew', skew)), { timeoutMs: 12000 })
  } catch {
    /* display only */
  }
}

/** C9: the notices a hook asks Claude to show verbatim, as toasts; once per session. */
async function toastNotices($: EngineInterface, contexts: readonly string[] | undefined): Promise<void> {
  const texts = verbatimNotices(contexts)
  if (!texts.length || (await read($, flags)).noticesShown) return
  await update($, flags, f => ({ ...f, noticesShown: true }))
  for (const text of texts) $.ui.toast(marked(text), { timeoutMs: 8000 })
}

/** B1 (#2): the band's session marker, read by the card tool to shrink the transcript card. Written while the band draws. */
const BAND_MARKER = '/.claude/devops-band-active.json'
const BAND_MARKER_EVERY_MS = 60_000
const BAND_MARKER_KEEP_MS = 24 * 3600_000
let bandMarkAt = 0
async function touchBandMarker($: EngineInterface, now: number): Promise<void> {
  if (now - bandMarkAt < BAND_MARKER_EVERY_MS) return
  bandMarkAt = now // before the awaits: a second draw during the write does not write again
  try {
    const home = await homeDir($)
    const sid = await $.session.id().catch(() => '')
    if (!home || !sid) return
    const file = home + BAND_MARKER
    const prev = (await readJson($, file)) as { sessions?: Record<string, { at?: unknown }> } | null
    const old = prev && prev.sessions && typeof prev.sessions === 'object' ? prev.sessions : {}
    const sessions: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(old)) if (v && typeof v.at === 'number' && now - v.at < BAND_MARKER_KEEP_MS) sessions[k] = v
    // The mod API names no Remote Control state (no event field, no $.session member), so it is never known here: null.
    sessions[sid] = { at: now, remoteControl: null }
    await $.fs.write(file, `${JSON.stringify({ sessions }, null, 1)}\n`)
  } catch {
    /* display only: a marker that cannot be written leaves the full card */
  }
}

async function appendSpikeLog($: EngineInterface, row: unknown, log = SPIKE_LOG): Promise<string> {
  const home = await homeDir($)
  if (!home) throw new Error('no home folder')
  const file = home + log
  let prev = ''
  try {
    const t = await $.fs.read(file)
    prev = typeof t === 'string' ? t : ''
  } catch {
    /* first row */
  }
  const lines = prev.split('\n').filter(Boolean).slice(-(SPIKE_LOG_MAX_LINES - 1))
  lines.push(JSON.stringify(row))
  await $.fs.write(file, `${lines.join('\n')}\n`)
  return file
}

/**
 * The title hook names the exact rename for this prompt: the mod does it and takes the request out of the context the
 * model reads. Null (no request, or the call failed) leaves the context as it is, so the model renames as before.
 */
async function takeTitleRequest($: EngineInterface, contexts: readonly string[]): Promise<string[] | null> {
  for (let i = 0; i < contexts.length; i++) {
    const req = titleRequest(String(contexts[i]))
    if (!req) continue
    const before = await threadTitle($)
    if (!(await renameThread($, req.title))) return null
    // Already back on ⏳ for this turn (titleResumes): what it said before that is the title to give back.
    if (titleBefore === null || statusOf(before) !== '⏳') titleBefore = before
    return [...contexts.slice(0, i), req.rest, ...contexts.slice(i + 1)].filter(c => c.trim())
  }
  return null
}

/**
 * A permission request waits on the person: the thread's ⏳ turns into 👉. The model cannot do this, it is held by the
 * same request. (The `session.state` event says it more directly, but naming it stops the whole module from loading
 * before Claude Code 2.1.333.)
 */
async function titleWaits($: EngineInterface): Promise<void> {
  if (!(await read($, inThread)) || !(await optNow($)).on) return
  const now = await threadTitle($)
  const target = statusOf(now) === '⏳' ? withStatus(now, '👉') : null
  if (target && (await renameThread($, target))) titleBeforeWait = now
}

/** The request was answered (a tool call came back, or the turn ended): the title says what it said before. */
async function titleGoesOn($: EngineInterface): Promise<void> {
  const back = titleBeforeWait
  if (back === null) return
  titleBeforeWait = null
  // Renamed meanwhile (a card, the model): that title stands.
  if ((await threadTitle($)) === withStatus(back, '👉')) await renameThread($, back)
}

/** A turn starts on a title the mod had paused: Claude works again, nothing waits for the person. */
async function titleResumes($: EngineInterface): Promise<void> {
  const was = pausedByMod
  if (was === null) return
  pausedByMod = null
  const target = (await threadTitle($)) === was ? resumedTitle(was) : null
  if (target && (await renameThread($, target))) titleBefore = was
}

/**
 * A main turn ended without a card: a ⏳ the mod set for it goes back, unless background work still runs. With steps
 * open on the thread's checklist it becomes the paused head instead: a bare or green title would read as finished (#1418).
 */
async function giveTitleBack($: EngineInterface, limit: boolean): Promise<void> {
  const before = titleBefore
  titleBefore = null
  if ((before === null && !stepsOpen) || (await read($, card)) !== null) return
  if (Object.keys(await read($, shells)).length > 0 || (await read($, agents)).some(a => typeof a.endedAt !== 'number')) return
  const now = await threadTitle($)
  if (statusOf(now) !== '⏳' || waitsForThread(now)) return
  const paused = stepsOpen ? pausedTitle(now, limit ? '🔋' : '✋') : null
  const target = paused ?? (statusOf(before) !== '⏳' ? before : null)
  if (target && (await renameThread($, target)) && paused) pausedByMod = paused
}

/** Posts a thread's card and its title head; the result the model reads then, or null when it has to post itself. */
async function postCard($: EngineInterface, text: string, record: unknown): Promise<unknown> {
  const c = threadCardFrom(text)
  // An unknown record shape cannot be rewritten: posting anyway would make the model post a second card.
  if (!c || withText(record, '') === undefined) return null
  const { posted, row } = await postThreadCard($, c)
  await appendSpikeLog($, { ts: await $.clock.now(), check: 'thread.card.post', posted, ...row }, THREAD_LOG).catch(() => undefined)
  if (posted === 'no') return null
  if (posted === 'unknown') return withText(record, unconfirmedCardResult(text, c))
  const renamed = !!c.title && (await renameThread($, c.title))
  titleBefore = null
  stepsOpen = false
  return withText(record, postedCardResult(text, c, renamed))
}

/**
 * A background shell run (Bash, or PowerShell on Windows) starts: remember when, and whether it is a concept watcher.
 * A foreground call the app moved to the background at its timeout is one too: only its result says so.
 */
async function noteShellStart($: EngineInterface, e: { tool_use_id?: string }, result: unknown): Promise<void> {
  const id = e.tool_use_id
  const taskId = backgroundTaskId(result)
  if (id && ((e as { run_in_background?: boolean }).run_in_background === true || taskId) && (await open($))) {
    const now = await $.clock.now()
    if (taskId) await update($, shellTasks, map => ({ ...Object.fromEntries(Object.entries(map).slice(-49)), [taskId]: id }))
    await update($, shells, map => {
      const keep = Object.entries(map).filter(([, t]) => now - t < 24 * 3600_000).slice(-49)
      return { ...Object.fromEntries(keep), [id]: now }
    })
    if (isWatcherCommand((e as { command?: unknown }).command)) {
      await update($, watchers, map => {
        const live = Object.keys(map).slice(-49)
        return { ...Object.fromEntries(live.map(k => [k, true as const])), [id]: true as const }
      })
    }
  }
}

export const register: Register = on => {
  on('ui.render', { component: 'Pane', requestId: HOME_PANE }, async ($, e) => renderHome($, e, await homeCtx($)))
  on('ui.close', async ($, e, next) => {
    const r = await next(e)
    if (e.id === HOME_PANE) homeClosed()
    return r
  }).catch(($, e, next) => next(e))

  on('session.start', async ($, e, next) => {
    gate = null
    bandMarkAt = 0
    batchCache = { at: 0, view: null }
    optPopup = false
    optCache = null
    shared = null
    const started = await next(e)
    if (!(await open($))) return started
    await $.command.register({ name: 'devops-agents', description: 'devops: show this session\'s subagents in a pane' })
    await $.command.register({ name: 'devops-ship', description: 'devops: show the ship checkpoint and PR checks of this branch' })
    await $.command.register({
      name: 'mods-spike-fork',
      description: 'devops spike: one fork of this thread, logs its cache read to ~/.claude/devops-mods-spike.jsonl',
    })
    await $.command.register({ name: 'mods-spike-wake', description: 'devops spike: a mod timer wakes this session after N minutes (default 1.5) via prompt.submit' })
    await $.command.register({ name: 'devops', description: 'devops: what the plugin saved and cost, from its local logs (no model call)' })
    sessionCwd = e.cwd || ''
    await checkSkew($)
    await writeLoadMarker($, e.surface || null, e.isInteractive === true).catch(() => undefined)
    await refreshHygiene($)
    // Status element: what the savings log already holds is old news, the MCP server is asked once, the state goes on screen.
    hintDrawn = false
    footerDrawn = false
    besideDrawn = false
    footerModes = 0
    savingsMtime = -1
    await checkSavings($, await homeDir($), null).catch(() => undefined)
    cancelMcpBoot()
    await checkMcp($, 0).catch(() => undefined)
    await refreshStatus($).catch(() => undefined)
    await rearmWakes($).catch(() => undefined)
    await restoreCard($)
    return started
  })

  // The dispatcher holds those notices until the first typed prompt (lib/thread-notice-hold.js), so they also come from there.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    const result = await next(e)
    if (await open($)) {
      await toastNotices($, result && result.additionalContext)
      await checkSkew($)
      const contexts = result && result.additionalContext
      if (Array.isArray(contexts) && (await optNow($)).on) {
        const own = await takeTitleRequest($, contexts)
        if (own) return { ...result, additionalContext: own }
      }
    }
    return result
  })

  // C9: the SessionStart notices the hooks ask Claude to show verbatim also become toasts; the hook text stays as is.
  // Once per session: a compaction or resume re-runs SessionStart with the same notices, which stay in the band.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    const source = (e as { source?: string }).source
    // #1239: the hooks just decided whether an unfinished concept waits for the person's choice.
    if (await open($)) await loadConceptOffer($).catch(() => undefined)
    if ((source === 'resume' || source === 'compact') && (await open($))) await restoreCard($)
    if (source !== 'compact' && source !== 'resume' && (await open($))) await toastNotices($, result && result.additionalContext)
    // #1105: a start after a gap shows a recap once: warm cache → one fork (no effort: an effort can force a full cache
    // write), cold or a failed fork → the last card's own text, no model call. Detached, so it never holds the start.
    if (source !== 'compact' && source !== 'clear' && (await open($))) {
      void showRecap($, (e as { seconds_since_last_response?: unknown }).seconds_since_last_response).catch(() => undefined)
    }
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the engine's answer

  // C6: a permission request waits. Additive: perm.approval.watch.js runs as before.
  on('classic.Notification', async ($, e, next) => {
    const result = await next(e)
    if (e.notification_type === 'permission_prompt' && (await open($))) {
      const loc = (await sharedNow($)).loc
      $.ui.toast(marked(`${tr(loc, 'permission')}${e.message ? `: ${e.message}` : ''}`.slice(0, 200)), { timeoutMs: 8000 })
      await titleWaits($)
    }
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the engine's answer

  // C4: record each subagent as it starts (the event's answer is passed on unchanged).
  on('agent.spawn', async ($, e, next) => {
    const spawned = await next(e)
    if (spawned && spawned.agentId && (await open($))) {
      const row: AgentRow = {
        id: spawned.agentId,
        type: e.subagentType,
        description: e.description,
        model: spawned.model || '',
        startedAt: await $.clock.now(),
        status: 'running',
      }
      await update($, agents, list => [...list.filter(a => a.id !== row.id), row].slice(-50))
      startTicker($)
      // The first background subagent of the session opens the pane once; closed by the person, it stays closed.
      if (e.background && !(await read($, flags)).agentsPaneOpened) {
        await update($, flags, f => ({ ...f, agentsPaneOpened: true }))
        await $.ui.open({ id: AGENTS_PANE, title: await titleOf($, 'titleAgents') })
      }
    }
    return spawned
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the engine's answer

  // C4 + C6: a subagent ends; a long one gets a toast.
  on('classic.SubagentStop', async ($, e, next) => {
    const result = await next(e)
    if (await open($)) {
      const now = await $.clock.now()
      let done: AgentRow | undefined
      await update($, agents, list =>
        list.map(a => {
          if (a.id !== e.agent_id || typeof a.endedAt === 'number') return a
          done = { ...a, endedAt: now, status: 'completed' }
          return done
        }),
      )
      if (done && now - done.startedAt >= LONG_RUN_MS) {
        const loc = (await sharedNow($)).loc
        $.ui.toast(marked(`${tr(loc, 'finishedAfter', { what: done.type, t: elapsed(now - done.startedAt) })}: ${done.description}`.slice(0, 200)), { timeoutMs: 8000 })
      }
    }
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the stop answer

  // Probe (concept 20261221-2315-mods-in-threads): the one token check moved here and timed. pre.session.list.limit.js
  // keeps the same rule for sessions without the mod; nothing that protects work or data moved.
  on('tool.call', { tool: SESSION_LIST_TOOL }, async ($, e, next) => {
    if (!(await open($)) || !(await optNow($)).on) return next(e)
    const from = await $.clock.now()
    const deny = sessionListUnbounded(e as { limit?: unknown })
    const ms = (await $.clock.now()) - from
    await appendSpikeLog($, { ts: from, check: 'session.list.limit', ms, denied: deny }, CHECK_LOG).catch(() => undefined)
    return deny ? { deny: SESSION_LIST_DENY } : next(e)
  }).catch(($, e, next) => next(e)) // fail open, as the hook does

  // C6 (close-out): a background shell run starts; remember when. The call is passed on unchanged.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    const result = await next(e)
    await noteShellStart($, e, result)
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the tool call
  on('tool.call', { tool: 'PowerShell' }, async ($, e, next) => {
    const result = await next(e)
    await noteShellStart($, e, result)
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the tool call

  // A stopped run never sends a notification: it is over with the stop, or the title would claim work for a day.
  on('tool.call', { tool: 'TaskStop' }, async ($, e, next) => {
    const result = await next(e)
    const task = String((e as { task_id?: unknown }).task_id || '')
    const id = task && (await open($)) ? (await read($, shellTasks))[task] : undefined
    if (id) await update($, shells, map => Object.fromEntries(Object.entries(map).filter(([k]) => k !== id)))
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the tool call

  // Card band: a prompt starts a new main turn → the last card is spent, the task list starts over.
  // A turn without text (a continuation, the app's no-output nudge after a card) keeps both.
  // Passive Spike 1: a main turn that starts after a long pause is armed; its first request's usage is logged.
  on('turn.start', async ($, e, next) => {
    const started = await next(e)
    if (e.agentId === undefined && (await open($))) {
      const now = await $.clock.now()
      if (isThreadPrompt(e.text) && !(await read($, inThread))) {
        await update($, inThread, () => true)
        await refreshStatus($).catch(() => undefined)
      }
      if ((e.text || '').trim()) await titleResumes($)
      if (startsTypedTurn(e as { text?: string; isMeta?: unknown; origin?: { kind?: string } | null })) {
        if ((await read($, card)) !== null) await persistCard($, null)
        await update($, card, () => null)
        await update($, halted, () => null)
        await update($, pointsOpen, () => [])
        await update($, progress, () => ({ steps: [], activity: '', startedAt: now }))
        await update($, recap, r => (r.shown ? { ...r, shown: null } : r))
      }
      // A queued Go has reached its turn: the merge turn runs. The button stays away until that turn ends — the mode is
      // still armed meanwhile, and a second press would queue a second merge (Codex review, 2026-11-17). Matched on the
      // text, not startsTypedTurn: the press is a plugin submit, whose origin the engine may report as 'plugin'.
      if (/^go\b/i.test((e.text || '').trim())) await update($, batchPress, p => (p === 'go' ? 'going' : p))
      personTurn = isPersonPrompt(e as { text?: string; isMeta?: unknown })
      if (personTurn) void notifyParentOfMove($, 'working') // read before the model's first call renames the session
      await update($, spike, s => {
        const gapMs = s.lastMainEnd ? now - s.lastMainEnd : 0
        return { ...s, armed: gapMs >= SPIKE_PAUSE_MS ? { turnId: e.turnId, gapMs } : null }
      })
      // Status element: a server that died mid-session shows at the next turn, asked at most every few minutes.
      if (now - mcpCheckedAt >= MCP_RECHECK_MS) await checkMcp($).catch(() => undefined)
      // The line under the prompt is on screen but the fallback text still is too: drop it now at the latest.
      if (hintDrawn && !statusCleared) await refreshStatus($).catch(() => undefined)
    }
    return started
  }).catch(($, e, next) => next(e)) // display and measuring only: never changes the turn

  // Card band: what the main turn is doing (task list, running tool), and the card the card tool rendered.
  // The call and its result pass through unchanged; the card itself stays with the tool and stop.flow.guard.
  on('tool.call', async ($, e, next) => {
    const tool = String(e.tool)
    const main = (e as { agentId?: string }).agentId === undefined
    const gateOpen = main && (await open($))
    if (gateOpen) {
      const input = e as unknown as Record<string, unknown>
      if (isThreadTool(tool) && !(await read($, inThread))) {
        await update($, inThread, () => true)
        await refreshStatus($).catch(() => undefined)
      }
      // New work after a ship: an edit, or a plan with open steps, ends the "settled" state.
      if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool)) await update($, settled, () => false)
      const act = activityOf(tool, input)
      await update($, progress, p => {
        let steps = p.steps
        if (tool.endsWith('ccd_turn__update_plan')) steps = applyPlan(p.steps, input)
        else if (tool === 'TodoWrite') steps = todoSteps(input.todos)
        return { ...p, steps, activity: act || p.activity }
      })
      if ((tool.endsWith('ccd_turn__update_plan') || tool === 'TodoWrite') && (await read($, progress)).steps.some(st => st.status !== 'completed')) {
        await update($, settled, () => false)
      }
    }
    const startedAt = gateOpen ? await $.clock.now() : 0
    const result = await next(e)
    await titleGoesOn($)
    if (gateOpen) {
      // Status element: the hooks' telemetry of this call, a benefit this call logged, and a red MCP dot asked again.
      try {
        const home = await homeDir($)
        await checkHooks($, home, startedAt)
        await checkSavings($, home, startedAt)
        await expireEcho($)
        if ((await read($, health)).mcp === false) await checkMcp($)
      } catch {
        /* display only */
      }
    }
    // #1150: the card text — the card tool's result, or the band data the offline renderer left for this session
    // (`node mcp-server/index.js --render-card` via Bash, the way out when the MCP server is gone; its stdout may be
    // filtered or persisted, so the band reads the renderer's own file instead).
    let cardSource: string | null = null
    if (gateOpen && isCardTool(tool) && result && typeof result.text === 'string' && !result.isError) cardSource = result.text
    else if (gateOpen && isOfflineCardRender(tool, (e as { command?: unknown }).command) && result && !result.isError) {
      try {
        const home = await homeDir($)
        const sid = await $.session.id().catch(() => '')
        if (home && sid) cardSource = bandCardText(await readJson($, bandCardFile(home, sid)), startedAt, await $.clock.now())
      } catch {
        /* display only */
      }
    }
    if (cardSource) {
      await checkSkew($)
      const view = cardFromResult(cardSource)
      if (view) {
        await update($, halted, () => null)
        await update($, card, () => view)
        await persistCard($, cardSource)
        if (isShippedCard(view)) await update($, settled, () => true)
        if (isReleaseCard(view)) await update($, released, () => ({ line: releaseLine(view.heading), at: view.at }))
        if (view.title) await update($, lastCard, () => ({ title: view.title, at: view.at }))
        if (isShippedCard(view)) await notifyParentOfFinish($, view.heading)
        else if (/^(?:👉|🟥)/u.test(view.heading)) {
          if (personTurn) await notifyParentOfMove($, 'waiting', view.heading)
          else await update($, parentNoted, n => (n === 'working:' ? '' : n)) // it waits again: the next answer is news
        }
        const text = recapCardText(view)
        if (text) {
          const at = await $.clock.now()
          await update($, recap, r => ({ ...r, card: { text, at } }))
        }
      }
    }
    if (gateOpen && result && !result.isError && !('deny' in result && result.deny) && (await optNow($)).on) {
      // The model's own rename: the title on record follows it.
      const named = (e as { title?: unknown }).title
      if (tool === 'mcp__hearthbot__rename_thread' && typeof named === 'string') await recordThreadTitle($, named)
      if (tool === 'mcp__hearthbot__update_progress_checklist') stepsOpen = hasOpenStep((e as { text?: unknown }).text)
      // A resolved thread asks nothing of the person and runs nothing any more.
      if (tool === 'mcp__hearthbot__set_thread_resolved' && (e as { resolved?: unknown }).resolved === true) {
        const now = await threadTitle($)
        const done = ['⏳', '👉', '🧘'].includes(statusOf(now) || '') ? withStatus(now, '🟩') : null
        if (done) await renameThread($, done)
      }
      if (cardSource && isCardTool(tool)) {
        const posted = await postCard($, cardSource, (result as { result?: unknown }).result)
        if (posted !== null) {
          const context = (result as { context?: readonly string[] }).context
          return { result: posted, ...(context ? { context } : {}) } as typeof result
        }
      }
    }
    // #1106 6c: a large Bash stdout reaches the model as head + tail + path. Exempt commands (test, git, gh, CI) and an
    // output pre.tokens.guard released on an identical retry stay whole: the writer decides, one path with the guard.
    const stdout = gateOpen ? outputMaybeRedirect(tool, result) : null
    if (stdout !== null && result && 'result' in result && result.result) {
      const cut = await redirectText($, 'output', stdout, String((e as { command?: unknown }).command || ''))
      // The hooks beneath may have attached `context` (a PostToolUse reminder): it rides along unchanged.
      const context = (result as { context?: readonly string[] }).context
      if (cut) return { result: { ...(result.result as Record<string, unknown>), stdout: cut }, ...(context ? { context } : {}) } as typeof result
    }
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the tool call

  // C6 (close-out): its notification arrives; a long one gets a toast. The prompt is passed on unchanged.
  on('prompt.submit', async ($, e, next) => {
    // Batch collect first: a confirmed note ends the submission here (drop); anything else falls through unchanged.
    const filed = await fileBatchNote($, e)
    if (filed) return filed
    // #1106 6b: a large paste enters as head + tail + the path of its byte-exact original; anything unconfirmed stays whole.
    const excerpt = pasteMaybeRedirect(e) ? await redirectText($, 'paste', e.text) : null
    const result = await next(excerpt ? { ...e, text: excerpt } : e)
    const notice = taskNotice(e.text)
    if (notice && (await open($))) {
      const startedAt = (await read($, shells))[notice.toolUseId]
      if (typeof startedAt === 'number') {
        const now = await $.clock.now()
        const isWatcher = (await read($, watchers))[notice.toolUseId] === true
        await update($, shells, map => {
          const rest = { ...map }
          delete rest[notice.toolUseId]
          return rest
        })
        if (isWatcher) {
          await update($, watchers, map => {
            const rest = { ...map }
            delete rest[notice.toolUseId]
            return rest
          })
        }
        // A concept watcher ending normally is plumbing that wakes Claude anyway: a toast only when it failed, at any length.
        const failed = isFailedStatus(notice.status) || /\bfailed\b|exit code [1-9]/i.test(notice.summary)
        if (isWatcher ? failed : now - startedAt >= LONG_RUN_MS) {
          const what = notice.summary || tr((await sharedNow($)).loc, 'bgCommand', { s: notice.status || tr((await sharedNow($)).loc, 'finishedWord') })
          $.ui.toast(marked(`${what} · ${elapsed(now - startedAt)}`.slice(0, 200)), { timeoutMs: 8000 })
        }
      }
    }
    return result
  }).catch(($, e, next) => next(e)) // display only: a failure never changes the prompt

  // The step itself passes through unchanged (`yield* next(e)`); only its reported usage is read afterwards.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    try {
      if (e.agentId === undefined && e.index === 0 && result && result.usage && (await open($))) {
        const s = await read($, spike)
        if (s.armed && s.armed.turnId === e.turnId) {
          const gapMs = s.armed.gapMs
          await update($, spike, x => ({ ...x, armed: null }))
          await appendSpikeLog($, passiveSpikeRow(gapMs, result.usage, await read($, budget), await $.clock.now()))
        }
      }
    } catch {
      /* measuring only */
    }
    return result
  })

  // A cleanup subagent ended: its answer is the plan (or the apply result) the pane shows.
  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId === undefined && (await open($))) {
      const now = await $.clock.now()
      await update($, spike, s => ({ ...s, lastMainEnd: now, armed: null }))
      // #1150: a main turn that ends without a card leaves the band a status: stopped, or the answer's first line.
      if ((await read($, card)) === null) {
        const ev = e as { isAborted?: unknown; answer?: unknown }
        const aborted = ev.isAborted === true
        const text = aborted ? '' : answerHead(ev.answer)
        await update($, halted, () => (aborted || text ? { aborted, text, at: clockAt(now) } : null))
      }
      // A usage limit cut the turn: no model turn is left to rename the session, so the band does it.
      const end = e as { answer?: unknown; reason?: unknown }
      const limit = isLimitStop(end.answer, end.reason)
      if (limit) await markLimit($)
      await titleGoesOn($)
      await giveTitleBack($, limit)
      // The merge turn is over: a mode it retired takes the row with it; one still armed (merge failed) offers Go again.
      await update($, batchPress, p => (p === 'going' ? null : p))
    }
    if (e.agentId !== undefined && (await open($))) {
      const run = await read($, cleanup)
      if (run.agentId === e.agentId && (run.phase === 'planning' || run.phase === 'applying')) {
        const answer = (e.answer || '').trim()
        // #1160: a planning answer without the `## Plan` heading (an interim "waiting …" line) is no plan — it
        // fails instead of offering Apply, so a deletion is only ever offered for a real, reviewable plan.
        const noPlan = run.phase === 'planning' && !!answer && !planComplete(answer)
        const planned = e.isAborted || !answer || noPlan ? 'failed' : run.phase === 'planning' ? 'planned' : 'done'
        // A Home run (auto) skips the Apply confirmation: a plan with actions applies at once, one without ends here.
        const autoApply = planned === 'planned' && run.auto === true && planSummary(answer).actions > 0
        const phase = planned === 'planned' && run.auto === true && !autoApply ? 'done' : planned
        const now = await $.clock.now()
        const loc = (await sharedNow($)).loc
        // B14: a finished run feeds the history; the same unmerged cause in two runs makes the pane offer `devops learn`.
        const offer = phase === 'done' ? await recordRun($, run, now).catch(() => null) : null
        await update($, cleanup, () => ({
          phase,
          agentId: null,
          report: noPlan ? `${tr(loc, 'planIncomplete')}\n\n${answer}` : answer || tr(loc, 'noAnswer'),
          at: now,
          causes: run.causes,
          ...(offer ? { learn: offer.cause, learnRuns: offer.runs } : {}),
        }))
        if (phase !== 'planned') await endRun($)
        if (autoApply) {
          await startCleanup($, 'apply')
          return result
        }
        $.ui.toast(marked(cleanupToast(phase, loc)), { timeoutMs: 8000 })
        if (offer) $.ui.toast(marked(tr(loc, 'toastLearn')), { timeoutMs: 10000 })
        // #1161: the result lands in the band's cleanup row; no pane opens on its own.
        await update($, cleanupOpen, () => false)
      }
    }
    return result
  }).catch(($, e, next) => next(e)) // display only

  // C5: the live budget, one source (session.measure); nothing is written. The scoped Fable share is not in the
  // measure: it is read from usage-live.json (hooks/lib/budget.js), and a read that fails is simply no Fable bar.
  on('session.measure', async ($, e, next) => {
    const measured = await next(e)
    if (await open($)) {
      const b = budgetFrom(e)
      if (b.fable == null) {
        try {
          const home = await homeDir($)
          const f = home ? fableFromLive(await readJson($, `${home}/.claude/usage-live.json`), await $.clock.now()) : null
          b.fable = f ? f.pct : null
          b.fableResetsAt = f ? f.resetsAt : null
        } catch {
          /* no Fable bar */
        }
      }
      const measuredAt = await $.clock.now()
      await update($, budget, prev => ({
        fiveHour: b.fiveHour ?? (prev ? prev.fiveHour : null),
        weekly: b.weekly ?? (prev ? prev.weekly : null),
        context: b.context ?? (prev ? prev.context : null),
        fiveHourResetsAt: b.fiveHourResetsAt ?? (prev ? prev.fiveHourResetsAt ?? null : null),
        weeklyResetsAt: b.weeklyResetsAt ?? (prev ? prev.weeklyResetsAt ?? null : null),
        // Not carried over: a Fable share that is gone, stale or reset is no bar (never a false one).
        fable: b.fable ?? null,
        fableResetsAt: b.fableResetsAt ?? null,
        contextTokens: b.contextTokens ?? (prev ? prev.contextTokens ?? null : null),
        contextWindow: b.contextWindow ?? (prev ? prev.contextWindow ?? null : null),
        // Only a reading that carried a window stamps the time: a newer usage-live.json then wins (budgetForBand).
        measuredAt: b.weekly != null || b.fiveHour != null ? measuredAt : (prev ? prev.measuredAt ?? null : null),
      }))
      // A thread's status line carries the usage numbers: keep them live.
      if (await read($, inThread)) await refreshStatus($).catch(() => undefined)
    }
    return measured
  })

  on('command.run', { command: 'devops-agents' }, async $ => {
    await $.ui.open({ id: AGENTS_PANE, title: await titleOf($, 'titleAgents') })
    return { text: 'Agents pane opened.' }
  })

  // The keyboard path to the info card (and the terminal's, whose hint line takes no press). The answer stays one
  // short line: a command's output can enter the conversation, the figures must not cost tokens.
  on('command.run', { command: 'devops' }, async $ => {
    await toggleInfo($)
    return { text: `devops Home pane toggled (${HOME_PANE}).` }
  })

  on('command.run', { command: 'devops-ship' }, async $ => {
    await $.ui.open({ id: SHIP_PANE, title: await titleOf($, 'titleShip') })
    await refreshShip($)
    return { text: 'Ship / CI pane opened.' }
  })

  // Spike 4 (#1103): one $.clock timer, its due time in $.state; at the time it submits a prompt, logged to the spike log.
  on('command.run', { command: 'mods-spike-wake' }, async ($, e) => {
    const ms = wakeDelayMs((e as { args?: string }).args || '')
    if (ms === null) return { text: 'Usage: /mods-spike-wake [minutes, 0.1-360]' }
    const now = await $.clock.now()
    // Unique within the session even for two commands in the same millisecond.
    const id = `w${now}-${(await read($, wake)).length}-${++wakeSeq}`
    const tag = `after ${Math.round(ms / 100) / 10} s`
    await update($, wake, list => scheduleWake(list, id, now + ms, tag))
    armWake($, id, ms)
    return { text: `Wake armed: a prompt arrives in ${Math.round(ms / 1000)} s (logged to ~/.claude/devops-mods-spike.jsonl).` }
  })

  // C10, Spike 1: ONE fork, no `effort` (an effort can force a full cache write).
  on('command.run', { command: 'mods-spike-fork' }, async $ => {
    const before = (await usageNow($)) || (await read($, budget))
    const t0 = await $.clock.now()
    const r = await $.model.fork({ prompt: SPIKE_PROMPT })
    const t1 = await $.clock.now()
    const after = await usageNow($)
    let contextTokens: number | null = null
    try {
      const u = await $.session.usage()
      contextTokens = typeof u.context.tokens === 'number' ? u.context.tokens : null
    } catch {
      /* unknown */
    }
    const usage = r.isAnswered ? r.usage : null
    const row = {
      ts: new Date(t0).toISOString(),
      ms: t1 - t0,
      isAnswered: r.isAnswered,
      reason: r.isAnswered ? undefined : r.reason,
      cache_read_input_tokens: usage ? usage.cache_read_input_tokens : null,
      cache_creation_input_tokens: usage ? usage.cache_creation_input_tokens : null,
      input_tokens: usage ? usage.input_tokens : null,
      output_tokens: usage ? usage.output_tokens : null,
      context_tokens: contextTokens,
      cache_read_share:
        usage && contextTokens ? Math.round((usage.cache_read_input_tokens / contextTokens) * 1000) / 1000 : null,
      five_hour_before: before ? before.fiveHour : null,
      five_hour_after: after ? after.fiveHour : null,
      weekly_before: before ? before.weekly : null,
      weekly_after: after ? after.weekly : null,
    }
    let where = ''
    try {
      where = await appendSpikeLog($, row)
    } catch (err) {
      where = `not written (${err instanceof Error ? err.message : 'error'})`
    }
    const share = row.cache_read_share === null ? 'n/a' : `${Math.round(row.cache_read_share * 100)} %`
    return {
      text: r.isAnswered
        ? `Spike fork: cache read ${row.cache_read_input_tokens}, cache write ${row.cache_creation_input_tokens}, output ${row.output_tokens} (cache read ${share} of the context). Log: ${where}`
        : `Spike fork not answered (${row.reason}). Log: ${where}`,
    }
  })

  on('ui.render', { component: 'Pane', requestId: AGENTS_PANE }, async ($, e, next) => {
    if (!(await open($))) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    await read($, tick) // the live clock: a bump redraws the elapsed times
    const now = await $.clock.now()
    let live: Record<string, string> = {}
    try {
      live = Object.fromEntries((await $.agent.list()).map(a => [a.id, a.status]))
    } catch {
      /* the recorded status stands */
    }
    const list = (await read($, agents)).map(a => (live[a.id] && typeof a.endedAt !== 'number' ? { ...a, status: live[a.id] } : a))
    if (list.some(a => typeof a.endedAt !== 'number' && a.status === 'running')) startTicker($) // after a reload
    const rows = agentRows(list, now)
    const loc = (await sharedNow($)).loc
    const room = Math.max(1, (e.viewport?.rows ?? 24) - 2)
    return (
      <Box flexDirection="column">
        {rows.length === 0 && <Text dimColor>{tr(loc, 'noAgents')}</Text>}
        {rows.slice(-room).map(r => (
          <Text dimColor={r.isDone}>{r.text}</Text>
        ))}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: SHIP_PANE }, async ($, e, next) => {
    if (!(await open($))) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    const v = await read($, ship)
    const pr = v && v.pr
    const loc = (await sharedNow($)).loc
    return (
      <Box flexDirection="column">
        {!v && <Text dimColor>{tr(loc, 'noShip')}</Text>}
        {v && <Text>{tr(loc, 'shipBranch', { b: v.branch || tr(loc, 'unknown') })}</Text>}
        {v && (
          <Text>
            {`${v.steps.length ? tr(loc, 'shipDone', { steps: v.steps.join(', ') }) : tr(loc, 'shipNone')}${v.next ? tr(loc, 'shipNext', { next: v.next }) : ''}`}
          </Text>
        )}
        {v && <Text>{pr ? tr(loc, 'prLine', { n: pr.number, state: pr.state, pass: pr.pass, fail: pr.fail, pending: pr.pending }) : tr(loc, 'prNone')}</Text>}
        <Button key="refresh" label={tr(loc, 'refresh')} onPress={() => refreshShip($)} />
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: CLEANUP_PANE }, async ($, e, next) => {
    if (!(await open($))) return next(e)
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    const run = await read($, cleanup)
    const loc = (await sharedNow($)).loc
    const head =
      run.phase === 'planning' ? tr(loc, 'panePlanning')
      : run.phase === 'applying' ? tr(loc, 'paneApplying')
      : run.phase === 'planned' ? tr(loc, 'panePlanned')
      : run.phase === 'done' ? tr(loc, 'paneDone')
      : run.phase === 'failed' ? tr(loc, 'paneFailed')
      : tr(loc, 'paneIdle')
    const finish = async () => {
      await update($, cleanup, () => IDLE)
      await endRun($)
    }
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{head}</Text>
        {run.report && <Markdown key="cleanup-report" text={run.report} />}
        {run.phase === 'done' && run.learn && (
          <Box key="cleanup-learn-offer" flexDirection="column" gap={1}>
            <Text>{tr(loc, 'learnOffer', { runs: run.learnRuns || 2, cause: run.learn })}</Text>
            <Box flexDirection="row">
              <Button
                key="cleanup-learn"
                variant="primary"
                label={tr(loc, 'learnBtn')}
                onPress={() => pressLearn($, run)}
              />
            </Box>
          </Box>
        )}
        <Box flexDirection="row" gap={2}>
          {run.phase === 'planned' && <Button key="cleanup-apply" variant="primary" label={tr(loc, 'btnApply')} onPress={() => startCleanup($, 'apply')} />}
          {(run.phase === 'planned' || run.phase === 'done' || run.phase === 'failed') && (
            <Button key="cleanup-discard" label={run.phase === 'planned' ? tr(loc, 'btnDiscard') : tr(loc, 'btnClose')} onPress={finish} />
          )}
          {(run.phase === 'idle' || run.phase === 'done' || run.phase === 'failed') && (
            <Button key="cleanup-plan" label={tr(loc, 'btnPlan')} onPress={() => startCleanup($, 'plan')} />
          )}
        </Box>
      </Box>
    )
  })

  // The band above the prompt (concept 20261115-1417-band-redesign, design r2-d2):
  //   a card is shown: left the card part (title, heading, CTA points, buttons), a divider, right the status
  //     rail (context ring + Compact when advised, the cleanup block when due); the time sits in the band's
  //     top-right corner. The terminal has no columns: the same parts, one column.
  //   working: turning ⏳ + the running step (n/m · text) + the tool; the rail shows the ring only.
  //   idle: one slim row, "Last: {card title} · {time}" left, ring chip + 🧹 N ▸ right; hidden when nothing is due.
  // The word "devops" lives in the app's footer line (SessionMode, beside "Fable 5.2 · Hoch · …"), not in an own line under
  // the input: bold and bright while the plugin is active, dim otherwise (the reason dim after it), the last benefit dim
  // after it while it is fresh, then the relevant usage as numbers (Wk / Fb / 5h by bandBarsRelevant): up to
  // FOOTER_USAGE_INLINE_MAX items inline (footerUsageInline), more as ONE group on the line under the input (PromptHint). The mini chip "›" after
  // the word opens the devops Home pane. The opt-out is the Home pane's switch menu (no switch here). Terminal: no footer row of ours; the PromptHint
  // keeps its live pills and gets "● devops" as its tail.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    if (!(await open($))) return next(e)
    if (!(await optNow($)).on) return next(e) // off: the band's chip is the only devops element
    if (e.surface === 'terminal') return next(e)
    const loc = (await sharedNow($)).loc
    const state = await read($, health)
    const now = await $.clock.now()
    const ok = isActive(state)
    const note = ok ? echoText((await read($, echo)).last, now, loc) : ''
    noteWordDrawn($)
    footerDrawn = true
    footerModes = (e.props.modes ?? []).length
    const bars = await footerBars($)
    const inline = footerUsageInline(bars, note, footerModes, loc)
    const engineRow = await next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    // No flexWrap: the SessionMode slot cuts what does not fit instead of wrapping (verified on a real Desktop 2026-11-29).
    // flexShrink 0 on the row and the word: none of our parts gives up width, so a slot that has room shows the text whole.
    return (
      <Box key="devops-mode-row" flexDirection="row" alignItems="center" columnGap={inline ? 1 : 2} flexShrink={0}>
        <Box key="devops-mode-word" flexDirection="row" alignItems="center" columnGap={1} flexShrink={0}>
          {statusWordEl($, { Box, Button, Text }, ok, inactiveReason(state, loc), 'devops-word-wrap', true)}
          {note && <Text key="devops-note" dimColor>{note}</Text>}
        </Box>
        {inline && footerUsageEl(bars, { Box, Text }, 'devops-mode-usage', loc)}
        {engineRow}
      </Box>
    )
  })

  // The hint line under the prompt. Desktop: the engine's row unchanged, plus the WHOLE usage group when it does not stay
  // in the footer row (footerUsageInline: more than FOOTER_USAGE_INLINE_MAX items, a fresh note or an engine mode label)
  // and nothing else of devops.
  // Terminal: "● devops" as the hint's tail.
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    if (e.surface !== 'terminal') {
      if (!(await open($)) || !(await optNow($)).on) return next(e)
      // Only once the footer row really was drawn: on a host that never raises SessionMode the band's fallback row stays the one place.
      if (!footerDrawn) return next(e)
      const bars = await footerBars($)
      if (bars.length === 0) return next(e)
      const ok = isActive(await read($, health))
      const loc = (await sharedNow($)).loc
      const note = ok ? echoText((await read($, echo)).last, await $.clock.now(), loc) : ''
      if (footerUsageInline(bars, note, footerModes, loc)) return next(e)
      const engineRow = await next(e)
      const { Box, Text } = $.ui.resolve(e)
      return (
        <Box key="devops-hint-usage-row" flexDirection="row" alignItems="center" columnGap={2}>
          {engineRow}
          {footerUsageEl(bars, { Box, Text }, 'devops-hint-usage', loc)}
        </Box>
      )
    }
    if (!(await open($))) return next(e)
    if (!(await optNow($)).on) return next(e)
    const loc = (await sharedNow($)).loc
    // (Not `h`: that name is the JSX factory.)
    const state = await read($, health)
    const said = echoText((await read($, echo)).last, await $.clock.now(), loc)
    const ok = isActive(state)
    const note = ok ? said : `${tr(loc, 'stInactive')} · ${inactiveReason(state, loc)}`
    noteWordDrawn($)
    const tail = [e.props.tail, `${ok ? '●' : '○'} devops${note ? ` · ${note}` : ''}`].filter(Boolean).join(' · ')
    return next({ ...e, props: { ...e.props, tail } })
  })

  // Claude Projects thread: the panel draws no SessionMode row, so the footer's look ("devops ›" + coloured Wk / Fb) goes
  // beside the prompt box (BesidePrompt, 2.1.331+). Whether the thread panel draws this slot is not documented: once it
  // does, besideDrawn keeps the band from repeating the word, and the plain status line is cleared (noteWordDrawn).
  on('ui.render', { component: 'BesidePrompt' }, async ($, e, next) => {
    if (e.surface === 'terminal' || !(await read($, inThread)) || !(await open($)) || !(await optNow($)).on) return next(e)
    const engineRow = await next(e)
    const { Box, Text } = $.ui.resolve(e)
    // No Button: the slot refuses one (no press, no hover), so the word here is not pressable.
    const row = await threadWordRow($, { Box, Text }, 'devops-beside')
    if (!besideDrawn) {
      besideDrawn = true
      noteWordDrawn($)
    }
    return (
      <Box key="devops-beside-wrap" flexDirection="row" alignItems="center" columnGap={2}>
        {engineRow}
        {row}
      </Box>
    )
  })

  // The card's answer and its result lines never show here: they stay inline in the transcript.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || !(await open($))) return next(e)
    const opt = await optNow($)
    if (!opt.on) {
      // Off (project or session): only the chip with its way back, nothing else of the band.
      const locOff = (await sharedNow($)).loc
      const { Box: OBox, Button: OButton, Text: OText } = $.ui.resolve(e)
      return (
        <OBox key="band" flexDirection="column" rowGap={1}>
          {optPopup && optPopupEl($, e, locOff, opt)}
          <OBox key="devops-off" flexDirection="row" alignItems="center" columnGap={2}>
            <OText key="devops-off-label" dimColor>{tr(locOff, opt.scope === 'session' ? 'optChipSession' : 'optChipProject')}</OText>
            <OButton key="optout-enable" label={tr(locOff, 'optEnable')} onPress={() => toggleOptPopup($, !optPopup)} />
          </OBox>
        </OBox>
      )
    }
    await touchBandMarker($, await $.clock.now())
    const sh = await sharedNow($)
    const loc = sh.loc
    const working = e.props.isWorking === true
    const prog = await read($, progress)
    const c0 = working ? null : await read($, card)
    const bt = await batchView($)
    // One count source: a batch hint card's heading froze "0 Einträge" at render time; the live batchView() count replaces it.
    // An ended collection never keeps the frozen "sammelt — 1 Eintrag": the heading says it ended, with the live count (A9).
    const liveHead = c0 && bt && isHintCard(c0) ? (bt.ended ? batchEndedLine(loc, bt.count) : liveBatchHeading(c0.heading, bt.count)) : null
    const c = c0 && liveHead ? { ...c0, heading: liveHead } : c0
    const last = await read($, lastCard)
    // #1157: a later non-ship card keeps the session's release visible above its own heading.
    const rel = c && !isReleaseCard(c) ? await read($, released) : null
    const w = working ? workingLine(prog) : null
    const now = await $.clock.now()
    const b = await bandBudget($, await read($, budget), now)
    const bars = budgetBars(b, now) // terminal glyph line; Desktop: the footer row (or the fallback status row)
    const desktopSurface = e.surface !== 'terminal'
    const ring = ringPercent(b, sh.env)
    const run = await read($, cleanup)
    const folded = await read($, fold)
    const hintsUp = await read($, hintsOpen)
    const opened = await read($, pointsOpen)
    const hintCard = isHintCard(c)
    const hidden = markerHides(sh.marker, (sh.hyg && sh.hyg.repo) || '', sh.sid, (sh.hyg && sh.hyg.reportAt) || 0, now)
    const cv = working || hidden ? null : cleanupView(sh.hyg, sh.threshold)
    const bv = working ? null : sh.backlog
    const bfold = bv ? await read($, backlogFold) : false
    const isSettled = await read($, settled)
    const advised = compactAdvised(ring, { concept: sh.work.concept, changes: sh.work.changes, steps: prog.steps.some(s => s.status !== 'completed'), settled: isSettled }, c)
    const idle = !w && !c
    const inf = await read($, info)
    const infoData = inf.open ? inf.data : null
    const hl = await read($, health)
    const rc = working ? null : (await read($, recap)).shown
    const offer = await read($, conceptOffer)
    // Idle and nothing due (no cleanup, no context worth a glance, no budget bar, no batch collection, no info card): the band stays away.
    // #1150: a stopped turn is a state worth the band on its own — the user must see that nothing runs any more.
    const halt = idle ? await read($, halted) : null
    // #1161: a cleanup run in any phase but idle keeps the band up — the whole flow lives here, not in a pane.
    // A graphical surface keeps a last row only until the footer row (SessionMode) has been drawn: the word and the bars live there.
    // Usage due is a reason to keep the band only where the footer row does not carry it (terminal, or a host without SessionMode).
    const usageHere = bars.length > 0 && !(desktopSurface && footerDrawn)
    // A thread whose BesidePrompt slot never drew keeps the band up: its slim row carries the word and the usage.
    const threadWord = e.surface !== 'terminal' && (await read($, inThread)) && !besideDrawn
    if (!threadWord && (e.surface === 'terminal' || hintDrawn) && idle && run.phase === 'idle' && !cv && !bv && !usageHere && !bt && !infoData && !optPopup && !rc && !offer && !(halt && halt.aborted) && !(ring !== null && ring >= CONTEXT_SHOW_PERCENT)) return next(e)
    const { Box, Button, Markdown, Text } = $.ui.resolve(e)
    // Desktop: the card's animated SVG (bars, hourglass, ring) at a fixed size; the terminal has no Svg, so glyphs.
    const desktop = e.surface !== 'terminal'
    const Svg = desktop ? ($.ui.resolve(e) as { Svg?: any }).Svg : null
    // A Claude Projects thread's side panel is narrow: the compact band below, and no fixed-width cards.
    // The mobile app is narrow in every session: the same slim row, and one column (no side rail) while a card is up.
    const inProject = await read($, inThread)
    const phone = e.surface === 'mobile' && !inProject
    const thread = desktop && (inProject || (phone && !c))
    const wide = desktop && !thread && !phone
    // The card's type scale as far as the mod API has one: title/heading 16 px medium, points 14 px, time 12 px tabular.
    const S: Record<string, any> = desktop
      ? {
          title: { size: 'heading', weight: 'medium' },
          point: { size: 'body', dimColor: true },
          time: { size: 'caption', dimColor: true, tabular: true },
          small: { size: 'caption', dimColor: true },
        }
      : { title: { bold: true }, point: { dimColor: true }, time: { dimColor: true }, small: { dimColor: true } }
    // Card text: the card's own type scale as an image where it fits (the API's Text has no pixel sizes); else the wrapping Text.
    const cardText = (key: string, text: string, role: 'title' | 'heading' | 'time') => {
      const img = Svg ? cardTextSvg(text, role) : null
      return img ? (
        <Box key={key}>
          <Svg source={img.source} alt={img.alt} width={img.width} height={img.height} />
        </Box>
      ) : (
        <Text key={key} {...(role === 'time' ? S.time : S.title)}>{text}</Text>
      )
    }
    const toggle = () => update($, fold, v => !v)
    // Collecting: one persistent row, neutral colour (the confirmation toast carries the event, this the standing state).
    // The count folds the note list open (zero tokens, instead of `/do-batch status`); Go queues the execute marker as the
    // person's prompt, also while a turn runs; Off ends the mode through a script, no turn. Typing go / aus works as before.
    // A batch hint card shows the live count in its heading (one count source): the row then keeps only list + buttons.
    const batchUp = bt ? await read($, batchOpen) : false
    const pressed = bt ? await read($, batchPress) : null
    const batchEl = bt ? (
      <Box key="batch" flexDirection="column" rowGap={1}>
        <Box key="batch-row" flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap">
          {bt.ended && !liveHead && <Text key="batch-ended" {...S.small}>{marked(batchEndedLine(loc, bt.count))}</Text>}
          {bt.count > 0 ? (
            <Button key="batch-fold" plain label={`${liveHead || bt.ended ? tr(loc, 'batchList') : marked(tr(loc, 'bandBatch', { n: bt.count }))} ${batchUp ? '▾' : '▸'}`} onPress={() => update($, batchOpen, v => !v)} />
          ) : liveHead ? null : (
            <Text key="batch-count" {...S.small}>{marked(tr(loc, 'bandBatch', { n: bt.count }))}</Text>
          )}
          {pressed ? (
            <Text key="batch-pressed" {...S.small}>{tr(loc, pressed === 'go' ? 'batchQueued' : pressed === 'going' ? 'batchMerging' : pressed === 'resume' ? 'batchResuming' : 'batchStopping')}</Text>
          ) : bt.ended ? (
            // Ended on its own: Go stays (the notes are still to be done), "keep collecting" re-arms, no "Off" (nothing runs any more).
            [
              <Button key="batch-go" label={tr(loc, 'batchGo')} variant="primary" onPress={() => pressBatchGo($)} />,
              <Button key="batch-resume" label={tr(loc, 'batchResume')} onPress={() => pressBatchResume($)} />,
            ]
          ) : (
            [
              bt.count > 0 ? <Button key="batch-go" label={tr(loc, 'batchGo')} variant="primary" onPress={() => pressBatchGo($)} /> : null,
              <Button key="batch-off" label={tr(loc, 'batchOff')} onPress={() => pressBatchOff($)} />,
            ]
          )}
        </Box>
        {batchUp && bt.count > 0 && (
          <Box key="batch-notes" flexDirection="column">
            {bt.notes.slice(0, BATCH_LIST_MAX).map((n, i) => (
              <Text key={`batch-note-${i}`} {...S.small}>{`${i + 1}. ${n}`}</Text>
            ))}
            {bt.notes.length > BATCH_LIST_MAX && <Text key="batch-more" {...S.small}>{tr(loc, 'batchMore', { n: bt.notes.length - BATCH_LIST_MAX })}</Text>}
          </Box>
        )}
      </Box>
    ) : null
    // #1105: the return recap, once, above everything else; ✕ or the next typed prompt removes it.
    const recapEl = rc ? (
      <Box key="devops-recap" flexDirection="row" alignItems="flex-start" columnGap={1} paddingX={1} borderStyle="round" borderColor={DIVIDER} {...(wide ? { width: INFO_WIDTH } : {})}>
        <Text {...S.small}>{rc.source === 'fork' ? '↩︎' : '↩︎ 🗂'}</Text>
        <Box flexDirection="column" flexGrow={1}>
          {rc.text.split(String.fromCharCode(10)).map((line, i) => (
            <Text key={`recap-${i}`} {...(i === 0 ? {} : S.point)}>{line}</Text>
          ))}
        </Box>
        <Text key="recap-mark" {...S.small}>{BAND_MARK}</Text>
        <Button key="recap-close" plain label="✕" onPress={() => update($, recap, r => ({ ...r, shown: null }))} />
      </Box>
    ) : null
    const optEl = optPopup ? optPopupEl($, e, loc, opt) : null
    // #1239: one row, the band's first: the open concept and its three choices.
    const offerEl = offer ? (
      <Box key="devops-concept-offer" flexDirection="row" alignItems="center" columnGap={1} paddingX={1} borderStyle="round" borderColor={DIVIDER} flexWrap="wrap">
        <Text>🧭</Text>
        <Box flexGrow={1}>
          <Markdown key="concept-offer-text" text={marked(conceptOfferLine(offer, loc, now))} />
        </Box>
        <Button key="concept-resume" variant="primary" label={tr(loc, 'conceptResume')} onPress={() => pressConceptOffer($, 'resume')} />
        <Button key="concept-later" label={tr(loc, 'conceptLater')} onPress={() => pressConceptOffer($, 'later')} />
        <Button key="concept-close" plain label={tr(loc, 'conceptClose')} onPress={() => pressConceptOffer($, 'close')} />
      </Box>
    ) : null
    // The info card of the status element: left-aligned, the band's first row, so it sits right above the prompt's left edge.
    const infoEl = (() => {
      if (!infoData) return null
      const ok = isActive(hl)
      const head = infoHeadline(infoData, loc)
      const rows = infoRows(infoData, loc)
      return (
        <Box key="devops-info-row" flexDirection="row">
          <Box key="devops-info" flexDirection="column" rowGap={1} paddingX={1} borderStyle="round" borderColor={DIVIDER} {...(wide ? { width: INFO_WIDTH } : {})}>
            <Box key="info-top" flexDirection="row" alignItems="center" columnGap={1}>
              <Text color={ok ? STATUS_GREEN : STATUS_RED}>●</Text>
              <Text bold>{`devops ${tr(loc, ok ? 'stActive' : 'stInactive')}`}</Text>
              {infoData.version && <Text {...S.small}>{`v${infoData.version}`}</Text>}
              <Box flexGrow={1} />
              <Button key="info-close" plain label="✕" onPress={() => update($, info, i => ({ ...i, open: false }))} />
            </Box>
            {!ok && <Text key="info-reason" color={STATUS_RED}>{inactiveReason(hl, loc)}</Text>}
            {infoIsEmpty(infoData) ? (
              <Text key="info-empty" {...S.small}>{tr(loc, 'infoEmpty')}</Text>
            ) : (
              <Box key="info-head" flexDirection="row" alignItems="center" columnGap={2}>
                <Text {...S.title}>{head.value}</Text>
                <Box flexDirection="column">
                  <Text>{head.label}</Text>
                  <Text {...S.small}>{head.note}</Text>
                </Box>
              </Box>
            )}
            {rows.map(r => (
              <Box key={r.key} flexDirection="row" columnGap={2}>
                <Text bold>{r.value}</Text>
                <Box flexDirection="column">
                  <Text>{r.label}</Text>
                  <Text {...S.small}>{r.note}</Text>
                </Box>
              </Box>
            ))}
            <Box key="info-foot-row" flexDirection="row" alignItems="center" columnGap={2}>
              <Text key="info-foot" {...S.small}>{tr(loc, 'infoFoot')}</Text>
              <Box flexGrow={1} />
              <Button key="optout-open" plain label={tr(loc, 'optOffBtn')} onPress={() => toggleOptPopup($, !optPopup)} />
            </Box>
          </Box>
        </Box>
      )
    })()

    // #1161: once a run exists, its status, plan and buttons are the band's cleanup row; the rail block keeps only the
    // start button (idle) or the dim running label.
    const cta = !cv ? null : run.phase === 'planning' || run.phase === 'applying' ? (
      <Text key="cleanup-run" dimColor>{`[ ${tr(loc, 'cleanupBtn')} · ${tr(loc, run.phase === 'planning' ? 'runPlanning' : 'runApplying')} ]`}</Text>
    ) : run.phase === 'idle' ? (
      <Button key="cleanup" label={tr(loc, 'cleanupBtn')} onPress={() => startCleanup($, 'plan')} />
    ) : null
    const runUp = run.phase === 'idle' ? false : await read($, cleanupOpen)
    const runEl = run.phase === 'idle' ? null : (() => {
      const busy = run.phase === 'planning' || run.phase === 'applying'
      const head = tr(loc, run.phase === 'planning' ? 'panePlanning' : run.phase === 'applying' ? 'paneApplying' : run.phase === 'planned' ? 'panePlanned' : run.phase === 'done' ? 'paneDone' : 'paneFailed')
      const sum = run.phase === 'planned' ? planSummary(run.report) : null
      const finish = async () => {
        await update($, cleanup, () => IDLE)
        await update($, cleanupOpen, () => false)
        await endRun($)
      }
      return (
        <Box key="cleanup-run-row" flexDirection="column" rowGap={1} paddingX={1} borderStyle="round" borderColor={DIVIDER}>
          <Box key="cleanup-run-head" flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap">
            <Text>🧹</Text>
            <Text key="cleanup-run-status" bold={!busy} dimColor={busy}>{marked(head)}</Text>
            {sum && <Text key="cleanup-run-summary" {...S.small}>{tr(loc, 'planSummary', { n: sum.actions, d: sum.decisions })}{sum.unlanded > 0 ? ` · ${tr(loc, 'planUnlanded', { u: sum.unlanded })}` : ''}</Text>}
            {!busy && run.report && (
              <Button key="cleanup-details" plain label={`${tr(loc, 'cleanupDetails')} ${runUp ? '▾' : '▸'}`} onPress={() => update($, cleanupOpen, v => !v)} />
            )}
          </Box>
          {!busy && runUp && run.report && <Markdown key="cleanup-run-report" text={run.report} />}
          {run.phase === 'done' && run.learn && (
            <Box key="cleanup-run-learn" flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap">
              <Text {...S.small}>{tr(loc, 'learnOffer', { runs: run.learnRuns || 2, cause: run.learn })}</Text>
              <Button key="cleanup-learn" label={tr(loc, 'learnBtn')} onPress={() => pressLearn($, run)} />
            </Box>
          )}
          {!busy && (
            <Box key="cleanup-run-buttons" flexDirection="row" columnGap={1} flexWrap="wrap">
              {run.phase === 'planned' && <Button key="cleanup-apply" variant="primary" label={tr(loc, 'btnApply')} onPress={() => startCleanup($, 'apply')} />}
              <Button key="cleanup-discard" label={run.phase === 'planned' ? tr(loc, 'btnDiscard') : tr(loc, 'btnClose')} onPress={finish} />
              <Button key="cleanup-expand" plain label={tr(loc, 'btnExpand')} onPress={async () => $.ui.open({ id: CLEANUP_PANE, title: tr(loc, 'titleCleanup') })} />
            </Box>
          )}
        </Box>
      )
    })()
    const detail = cv && folded && (
      <Box key="cleanup-detail" flexDirection="column">
        {cv.rows.map(r => (
          <Box key={r.key} flexDirection="row" justifyContent="space-between" columnGap={2}>
            <Text {...S.small}>{tr(loc, r.key)}</Text>
            <Text>{r.n}</Text>
          </Box>
        ))}
        <Text key="cleanup-rule" {...S.small}>{ruleText(cv, loc)}</Text>
        {/* One row of air above the button: the rule caption wraps at RAIL_WIDTH and the button sat flush on its last line (#1159). */}
        {cta && (
          <Box key="cleanup-cta" marginTop={1}>
            {cta}
          </Box>
        )}
      </Box>
    )
    // Collapsed: one line "🧹 N leftovers ▸" + the button; expanded: the breakdown, the rule, the button.
    const cleanupBlock = cv && (
      <Box key="hygiene" flexDirection="column" rowGap={1}>
        <Box flexDirection="row" alignItems="center" columnGap={1}>
          <Button key="cleanup-fold" plain label={`🧹 ${junkLabel(cv.n, loc)} ${folded ? '▾' : '▸'}`} onPress={toggle} />
          {!folded && cta}
        </Box>
        {detail}
      </Box>
    )
    // The backlog block, the cleanup block's sibling: "📋 N offene Issues ▸"; expanded, the trigger and the button that
    // sends the do-run trigger phrase as the person's prompt (the run asks its own short question set first).
    const btoggle = () => update($, backlogFold, v => !v)
    const backlogBtn = bv ? <Button key="backlog-run" label={tr(loc, 'backlogBtn')} onPress={() => pressBacklog($, loc)} /> : null
    const backlogDetail = bv && bfold && (
      <Box key="backlog-detail" flexDirection="column">
        <Text key="backlog-rule" {...S.small}>{backlogRuleText(bv, loc)}</Text>
        <Box key="backlog-cta" marginTop={1}>
          {backlogBtn}
        </Box>
      </Box>
    )
    const backlogBlock = bv && (
      <Box key="backlog" flexDirection="column" rowGap={1}>
        <Button key="backlog-fold" plain label={`📋 ${tr(loc, 'backlogChip', { n: bv.open })} ${bfold ? '▾' : '▸'}`} onPress={btoggle} />
        {backlogDetail}
      </Box>
    )
    const ringEl =
      ring === null ? null : Svg ? (
        <Box key="ring" flexDirection="row" alignItems="center" columnGap={1}>
          <Svg source={ringSvg(ring, advised)} alt={tr(loc, 'ringAlt', { p: ring })} width={RING_SIZE} height={RING_SIZE} isInteractive />
          <Box flexDirection="column">
            <Text bold {...(advised ? { color: AMBER } : {})}>{ring} %</Text>
            <Text {...S.small}>{tr(loc, 'ctx')}</Text>
          </Box>
        </Box>
      ) : (
        <Text key="ring" dimColor={!advised} {...(advised ? { color: AMBER } : {})}>{`🧠 ${tr(loc, 'ctx')} ${ring} %`}</Text>
      )
    // The same native button as "Aufräumen" (round-4 review: the square amber pill read as foreign); the amber ring carries the urgency.
    const compactBtn = advised && !working ? <Button key="compact" label={tr(loc, 'compact')} onPress={() => $.session.compact()} /> : null
    const budgetEl = !bars.length || Svg ? null : <Text key="budget" dimColor>{budgetLine(b, now, loc)}</Text>
    // Fallback only: a host that never draws the footer row (SessionMode) keeps the status word and the relevant bars in the
    // band's last row. Once the footer row has been drawn, the band has no permanent last row any more (the word and the
    // bars live in the footer line, concept 20261129-0215-devops-ui-nachschaerfen A6).
    const statusRow = !Svg || hintDrawn ? null : (
      <Box key="devops-status-row" flexDirection="row" alignItems="center" columnGap={2}>
        {statusWordEl($, { Box, Button, Text }, isActive(hl), inactiveReason(hl, loc), 'devops-word-wrap')}
        <Box key="budget" flexDirection="row" alignItems="center" columnGap={2} flexWrap="wrap">
          {bandBarsRelevant(b, now).map(bar => (
            <Box key={`bar-${bar.label}`} flexDirection="row" alignItems="center" columnGap={1}>
              <Text>{barName(bar.label, loc)}</Text>
              <Svg source={budgetBarSvg(bar, { width: BAND_BAR_SIZE.width })} alt={budgetBarAlt(bar, loc)} width={BAND_BAR_SIZE.width} height={BAND_BAR_SIZE.height} isInteractive />
              <Text size="footnote" color={TIME_COLOR}>{bar.short ?? bar.watermark}</Text>
            </Box>
          ))}
        </Box>
      </Box>
    )

    // --- Claude Projects thread (Desktop side panel, ~450 px): one slim row instead of card column + rail + bars row ---
    // The thread's own card widget sits right above in the transcript with title, heading, points, buttons and usage, so the
    // band drops the whole card part (its title image shrank to unreadable size there, Ship showed twice). Here stay the
    // running step, the context ring, the cleanup / backlog chips and Compact. The thread panel has no footer row, so the
    // footer's "devops ›" + coloured usage lead the slim row (threadWordRow) until BesidePrompt draws them; the plain status
    // line (threadStatusText) only stands in before the first draw. Occasional rows (recap, concept offer, info, batch, cleanup run) as before.
    if (thread) {
      const haltText = idle ? haltedLine(halt, loc) : ''
      // The footer's stand-in while BesidePrompt does not draw here: "devops ›" + coloured usage, first in the slim row.
      const wordRow = inProject && !besideDrawn ? await threadWordRow($, { Box, Button, Text }, 'slim-devops') : null
      if (wordRow) noteWordDrawn($)
      return (
        <Box key="band" flexDirection="column" rowGap={1}>
          {recapEl}
          {offerEl}
          {optEl}
          {infoEl}
          {batchEl}
          {runEl}
          <Box key="slim" flexDirection="row" alignItems="center" columnGap={2} flexWrap="wrap">
            {wordRow}
            {w ? (
              <Box key="slim-working" flexDirection="row" alignItems="center" columnGap={1} flexShrink={1}>
                {Svg ? <Svg source={hourglassSvg()} alt={tr(loc, 'working')} width={HOURGLASS_SIZE} height={HOURGLASS_SIZE} isInteractive /> : <Text>⏳</Text>}
                <Text {...S.small}>{clampText(w.head, SLIM_STEP_CLAMP)}</Text>
              </Box>
            ) : haltText ? (
              <Text key="slim-halt" {...S.small}>{haltText}</Text>
            ) : null}
            {/* Outside a project no status line carries the numbers on a phone, and there is no footer row. */}
            {phone && threadBars(b, now).length > 0 && <Text key="slim-usage" {...S.small}>{threadStatusText(hl, threadBars(b, now), null, now, loc)}</Text>}
            <Box flexGrow={1} />
            {ring !== null && (
              <Box key="slim-ring" flexDirection="row" alignItems="center" columnGap={1} flexShrink={0}>
                {Svg && <Svg source={ringSvg(ring, advised, RING_CHIP_SIZE)} alt={tr(loc, 'ringAlt', { p: ring })} width={RING_CHIP_SIZE} height={RING_CHIP_SIZE} isInteractive />}
                <Text {...S.small} {...(advised ? { color: AMBER } : {})}>{`${ring}%`}</Text>
              </Box>
            )}
            {bv && <Button key="backlog-fold" plain label={`📋 ${bv.open} ${bfold ? '▾' : '▸'}`} onPress={btoggle} />}
            {cv && <Button key="cleanup-fold" plain label={`🧹 ${cv.n} ${folded ? '▾' : '▸'}`} onPress={toggle} />}
            {compactBtn}
          </Box>
          {cv && folded && (
            <Box key="cleanup-popover" flexDirection="column" paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
              {detail}
            </Box>
          )}
          {bv && bfold && (
            <Box key="backlog-popover" flexDirection="column" paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
              {backlogDetail}
            </Box>
          )}
        </Box>
      )
    }

    // --- idle: one slim row; the batch chip sits left, the ring + 🧹 right; the expanded breakdown is its own right-aligned column ---
    if (idle) {
      // #1150: after a card-less turn its status wins over the older card's "Last:".
      const text = haltedLine(halt, loc) || lastLine(last, loc)
      return (
        <Box key="band" flexDirection="column" rowGap={1}>
          {recapEl}
          {offerEl}
          {optEl}
          {infoEl}
          {runEl}
          {(batchEl || text || cv || bv || compactBtn || (ring !== null && ring >= CONTEXT_SHOW_PERCENT)) && (
          <Box key="idle" flexDirection="row" alignItems="center" columnGap={2}>
            {batchEl}
            {text && <Text key="idle-last" {...S.small}>{text}</Text>}
            <Box flexGrow={1} />
            {ring !== null && (
              <Box key="idle-ring" flexDirection="row" alignItems="center" columnGap={1}>
                {Svg && <Svg source={ringSvg(ring, advised, RING_CHIP_SIZE)} alt={tr(loc, 'ringAlt', { p: ring })} width={RING_CHIP_SIZE} height={RING_CHIP_SIZE} isInteractive />}
                <Text {...S.small} {...(advised ? { color: AMBER } : {})}>{`${Svg ? '' : '🧠 '}${ring} %`}</Text>
              </Box>
            )}
            {bv && <Button key="backlog-fold" plain label={`📋 ${bv.open} ${bfold ? '▾' : '▸'}`} onPress={btoggle} />}
            {cv && <Button key="cleanup-fold" plain label={`🧹 ${cv.n} ${folded ? '▾' : '▸'}`} onPress={toggle} />}
            {compactBtn}
            <Text key="idle-mark" {...S.small}>{BAND_MARK}</Text>
          </Box>
          )}
          {cv && folded && (
            <Box key="cleanup-detail-row" flexDirection="row">
              <Box flexGrow={1} />
              <Box key="cleanup-popover" flexDirection="column" width={RAIL_WIDTH} paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
                {detail}
              </Box>
            </Box>
          )}
          {bv && bfold && (
            <Box key="backlog-detail-row" flexDirection="row">
              <Box flexGrow={1} />
              <Box key="backlog-popover" flexDirection="column" width={RAIL_WIDTH} paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
                {backlogDetail}
              </Box>
            </Box>
          )}
          {budgetEl}
          {statusRow}
        </Box>
      )
    }

    // --- working: ⏳ + the step + the tool; the rail is the ring alone ---
    const workEl = w && (
      <Box key="working" flexDirection="row" alignItems="center" columnGap={1}>
        {Svg ? <Svg source={hourglassSvg()} alt={tr(loc, 'working')} width={HOURGLASS_SIZE} height={HOURGLASS_SIZE} isInteractive /> : <Text>⏳</Text>}
        <Text bold>{w.head}</Text>
        {w.detail && <Text dimColor>{w.detail}</Text>}
      </Box>
    )

    // --- the card part: title, heading, CTA points (never the result lines), the card's own buttons ---
    const archiveBtn = archiveOffered(c, working) ? (
      <Button key="card-archive" label={tr(loc, 'archiveBtn')} onPress={() => pressArchive($, loc)} />
    ) : null
    const buttons = c && (c.buttons.length > 0 || archiveBtn) && (
      <Box key="card-buttons" flexDirection="row" columnGap={1} flexWrap="wrap">
        {c.buttons.filter(bt => !(archiveBtn && isCardClosePrompt(bt.prompt))).map((bt, i) => (
          <Button key={`card-button-${i}`} label={bt.label} variant={bt.primary ? 'primary' : undefined} onPress={() => pressCardButton($, bt.prompt)} />
        ))}
        {archiveBtn}
      </Box>
    )
    // Hint cards: a pointer surface (Desktop, editor) shows a round "?" whose hover overlays the hints; touch and the terminal toggle.
    const hoverHints = hintCard && Svg && (e.surface === 'desktop' || e.surface === 'vscode')
    // #3: a point shows at most POINT_CLAMP characters (2 lines) with "…"; the full text on hover (Desktop overlay) or behind ▸ (terminal).
    const pointRows = (list: string[], clamp = true) =>
      list.map((p, i) => {
        const shown = clamp ? clampText(p, POINT_CLAMP) : p
        const cut = shown !== p
        if (desktop) {
          return (
            <Box key={`card-point-${i}`} position="relative" flexDirection="row" columnGap={1}>
              <Text color={VIOLET} weight="medium">›</Text>
              <Text {...S.point}>{shown}</Text>
              {cut && (
                <Box position="absolute" top={1} left={2} width={HINTS_WIDTH} display="none" hover={{ display: 'flex' }} paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
                  <Text {...S.point}>{p}</Text>
                </Box>
              )}
            </Box>
          )
        }
        const open = opened.includes(i)
        return (
          <Box key={`card-point-${i}`} flexDirection="row" columnGap={1}>
            <Text dimColor>{`› ${cut && !open ? shown : p}`}</Text>
            {cut && <Button key={`card-point-more-${i}`} plain label={open ? '▾' : '▸'} onPress={() => update($, pointsOpen, v => (v.includes(i) ? v.filter(x => x !== i) : [...v, i]))} />}
          </Box>
        )
      })
    // The title: one line with "…", the full title on hover.
    const titleShown = c && c.title ? clampText(c.title, TITLE_CLAMP) : ''
    const titleEl = !c || !c.title ? null : desktop && titleShown !== c.title ? (
      <Box key="card-title-wrap" position="relative">
        {cardText('card-title', titleShown, 'title')}
        <Box position="absolute" top={1} left={0} width={HINTS_WIDTH} display="none" hover={{ display: 'flex' }} paddingX={1} borderStyle="round" borderColor={DIVIDER} backgroundColor={POPOVER_BG}>
          <Text {...S.point}>{c.title}</Text>
        </Box>
      </Box>
    ) : desktop ? (
      cardText('card-title', c.title, 'title')
    ) : null
    const hintToggle = !hintCard ? null : hoverHints ? (
      <Box key="hints" position="relative">
        <Svg source={helpSvg()} alt={tr(loc, 'hints')} width={HELP_SIZE} height={HELP_SIZE} />
        <Box
          position="absolute"
          top={1}
          left={0}
          width={HINTS_WIDTH}
          display="none"
          hover={{ display: 'flex' }}
          flexDirection="column"
          rowGap={1}
          paddingX={1}
          borderStyle="round"
          borderColor={DIVIDER}
          backgroundColor={POPOVER_BG}
        >
          {pointRows(c!.points, false)}
        </Box>
      </Box>
    ) : (
      <Button key="hints-toggle" plain label={hintsUp ? '? ▾' : '?'} onPress={() => update($, hintsOpen, v => !v)} />
    )
    const points = c && (!hintCard || (hintsUp && !hoverHints)) && pointRows(c.points)

    const markUp = railCornerTaken({ cleanupButton: !!cta, folded, backlog: !!backlogBlock, ring: ring !== null })

    if (!desktop || phone) {
      // Terminal and phone: one column, same parts.
      return (
        <Box key="band" flexDirection="column" rowGap={1}>
          {recapEl}
          {offerEl}
          {optEl}
          {infoEl}
          {batchEl}
          {runEl}
          {workEl}
          {c && (c.title || c.at) && (
            <Box key="card-title" flexDirection="row" justifyContent="space-between" columnGap={2}>
              <Text {...S.title}>{titleShown}</Text>
              <Text {...S.time}>{[c.at, BAND_MARK].filter(Boolean).join(' · ')}</Text>
            </Box>
          )}
          {rel && <Text key="card-released" {...S.small}>{rel.at ? `${rel.line} · ${rel.at}` : rel.line}</Text>}
          {c && (
            <Box key="card-heading-row" flexDirection="row" columnGap={1}>
              <Text key="card-heading" bold>{c.heading}</Text>
              {hintToggle}
            </Box>
          )}
          {points}
          {buttons}
          {phone ? statusRow : budgetEl}
          {ringEl}
          {compactBtn}
          {cleanupBlock}
          {backlogBlock}
        </Box>
      )
    }
    return (
      <Box key="band" flexDirection="column" rowGap={1}>
        {recapEl}
        {offerEl}
        {optEl}
        {infoEl}
        {batchEl}
        {runEl}
        <Box key="zones" position="relative" flexDirection="row" columnGap={2}>
          <Box key="main" flexDirection="column" flexGrow={1} rowGap={1}>
            {workEl}
            {titleEl}
            {rel && <Text key="card-released" {...S.small}>{rel.at ? `${rel.line} · ${rel.at}` : rel.line}</Text>}
            {c && (
              <Box key="card-heading-row" flexDirection="row" alignItems="center" columnGap={1}>
                {cardText('card-heading', c.heading, 'heading')}
                {hintToggle}
              </Box>
            )}
            {points}
            {buttons}
          </Box>
          {/* The divider spans the whole zone height. #1170: the rail is the small fixed context column (ring, Compact,
              cleanup) only; the usage bars moved under the zones, so the card column gets the band width minus 30 cells
              instead of ~half of it (the 34-cell bars column beside the ring forced points and buttons to wrap and clip). */}
          <Box key="rail-divider" width={1} backgroundColor={DIVIDER} />
          <Box key="rail" flexDirection="row" columnGap={2} width={RAIL_WIDTH} flexShrink={0}>
            <Box key="rail-ring" flexDirection="column" rowGap={1} width={RAIL_WIDTH}>
              {ringEl}
              {compactBtn}
              {cleanupBlock}
              {backlogBlock}
            </Box>
          </Box>
          {c && c.at && (
            <Box key="card-time" position="absolute" top={0} right={0}>
              {cardText('card-time-text', c.at, 'time')}
            </Box>
          )}
          {/* Whose panel this is: bottom right, out of the flow, so it takes no row and no column. The rail beside it is
              left-aligned; where its last row fills the width, the mark moves up under the time. */}
          <Box key="card-mark" position="absolute" right={0} {...(markUp ? { top: 1 } : { bottom: 0 })}>
            <Text {...S.small}>{BAND_MARK}</Text>
          </Box>
        </Box>
        {statusRow}
      </Box>
    )
  })
}
