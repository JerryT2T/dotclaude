// State of the devops mods (hooks/mods/index.tsx, feature `claude-mods`, alpha).
// Display only: every value is copied from an engine event or a file the
// plugin's scripts already write.

export type AgentRow = {
  id: string
  type: string
  description: string
  model: string
  startedAt: number
  endedAt?: number
  status: string
}

export type Budget = {
  fiveHour: number | null
  weekly: number | null
  context: number | null
  /** Window resets, epoch ms (the rate limit's resetsAt); null when none was reported. */
  fiveHourResetsAt?: number | null
  weeklyResetsAt?: number | null
  /** The scoped Fable share of the week (percent used) and its reset, epoch ms; null/absent when unknown, stale or unused. */
  fable?: number | null
  fableResetsAt?: number | null
  /** The measured context: tokens in use and the window they sit in (session.measure); the ring's basis, never a model constant. */
  contextTokens?: number | null
  contextWindow?: number | null
  /** The account has no 5-hour window: none delivered now and none ever (plan.js fiveHourWindow 'none', e.g. a verified Ultra plan). The band then draws no 5h bar. */
  fiveHourNone?: boolean
  /** When this session's own measure (session.measure) delivered the windows, epoch ms; a newer usage-live.json wins over it. */
  measuredAt?: number | null
}

/** copies: undecided safety copies (parked ≥ 3 days); optional so a value stored before it still reads. */
export type Hygiene = {
  branches: number
  worktrees: number
  copies?: number
  ageHours: number
  /** Of branches + worktrees: agent worktrees (`.claude/worktrees/agent-*`, `worktree-agent-*`) and broken worktrees; the rest are plain branches. */
  agent?: number
  broken?: number
  /** Landed leftovers hygiene would remove (report `landedLeftovers`): count toward the nudge threshold only. */
  landed?: number
  /** Unlanded or dirty at-risk entries no live session uses, idle >= 1 day (or age unknown): always shown. */
  inactive?: number
  /** Those inactive unmerged entries by cause ("agent worktree", "session worktree", "branch"), for the learn offer. */
  causes?: Record<string, number>
  /** The report's own time (epoch ms) and the repo's path in it. */
  reportAt?: number
  repo?: string
}

/** ~/.claude/devops-cleanup-run.json: one cleanup run per repo machine-wide; other sessions hide the block while it runs. */
export type RunMarker = { repo: string; session: string; startedAt: number; endedAt?: number }

/** ~/.claude/devops-cleanup-history.json: finished runs with the inactive unmerged leftovers each cause held. */
export type CleanupHistory = { runs: Array<{ repo: string; at: number; causes: Record<string, number> }> }

export type ShipView = {
  branch: string
  steps: string[]
  next: string
  pr: { number: number; state: string; pass: number; fail: number; pending: number } | null
  checkedAt: number
}

/**
 * The cleanup run the band's button starts: a plan subagent (reads only), then, on the pane's
 * Apply button, an apply subagent that executes exactly that plan. idle = nothing running.
 */
export type CleanupRun = {
  phase: 'idle' | 'planning' | 'planned' | 'applying' | 'done' | 'failed'
  agentId: string | null
  report: string
  at: number
  /** Inactive unmerged leftovers by cause when the run started (the learn offer's input). */
  causes?: Record<string, number>
  /** The cause a finished run offers `devops learn` for; set once, when the repeat rule holds. */
  learn?: string
  learnRuns?: number
  /** Started from Home: a finished plan applies at once, without the Apply confirmation. */
  auto?: boolean
}

/** Once-per-session flags: SessionStart notices toasted, Agents pane opened by itself. */
export type SessionFlags = { noticesShown: boolean; agentsPaneOpened: boolean }

/**
 * Passive Spike 1: when the last main turn ended (epoch ms) and, while a turn that
 * followed a long pause runs, its id and the pause length; null = nothing armed.
 */
export type SpikeWatch = { lastMainEnd: number; armed: { turnId: string; gapMs: number } | null }

/** #1103: a mod timer's due time, kept in $.state so a reload re-arms it and it fires once. */
export type WakeDue = { id: string; at: number; tag: string; fired: boolean }

/** One button of the completion card: its label and the prompt it sends. */
export type CardButton = { label: string; prompt: string; primary: boolean }

/**
 * The completion card's template part as the card tool rendered it (never the
 * `answer`, which stays inline in the transcript): title, time, decision
 * heading, open points and buttons. Copied from the tool's result, not rebuilt.
 */
export type CardView = {
  title: string
  at: string
  heading: string
  points: string[]
  buttons: CardButton[]
}

/** One step of the turn's task list (update_plan / TodoWrite), as the tool call set it. */
export type PlanStep = { text: string; status: 'pending' | 'in_progress' | 'completed' }

/** What the main turn is doing: its task list and the tool call running now. */
export type Progress = { steps: PlanStep[]; activity: string; startedAt: number }

/** The newest observed benefit in the savings log: a search that came back narrower, or text the local model wrote. */
export type LastBenefit = { kind: 'narrowed' | 'delegated'; tokens: number; at: number }

/**
 * ~/.claude/devops-savings.jsonl, netted. `net7` (blocked minus released, last 7 days) is an estimate;
 * `narrowed` rows are measured upper bounds over the whole log, `since` its first row (epoch ms).
 */
export type Benefit = {
  net7: number
  /** net7 with each block capped at what one call of its tool can return (CALL_CAP_TOKENS): the circa saving. */
  kept7?: number
  /** kept7 and blocks7 counted only from the token log's first row on: used when the week's hook rollup is missing. */
  keptLog?: number
  blocksLog?: number
  blocks7: number
  released7: number
  narrowed: number
  narrowedTokens: number
  since: number | null
  last: LastBenefit | null
}

/** The hook-telemetry rollup of the last 7 days: the hooks' own output in tokens (chars ÷ 4) and guard blocks. */
export type Overhead = { ownTokens7: number; guardBlocks7: number; blocksBy: Record<string, number> }

/**
 * ~/.claude/devops-token-log.jsonl (alpha `token-log`), last 7 days: `ctx` = tokens the devops hooks handed the
 * model (chars ÷ 4, the context-reaching part only) in sessions that have a measured usage, split into the main
 * thread (`mainCtx`) and subagents (`subCtx`); `skipped` = hook text of sessions without one. The API usage over
 * the same window, main thread: `fresh` = new context (input + cache writes), `read` = cache reads, `out` =
 * output; `sub…` the same for subagents. `from` = the oldest row used.
 */
export type TokenShare = {
  ctx: number
  fresh: number
  read: number
  out: number
  from: number
  mainCtx?: number
  subCtx?: number
  skipped?: number
  subFresh?: number
  subRead?: number
  subOut?: number
}

/**
 * Whether the plugin's hooks run and its MCP server is connected. `misses` = tool calls in a row without a
 * fresh hook record; they only count once `proven` (a fresh record was seen in this session), so a machine
 * whose hook telemetry is switched off never reads as "hooks not running".
 */
export type Health = { hooks: boolean; mcp: boolean; misses: number; proven?: boolean }

/** The last benefit as it went on screen (`shownAt`); it leaves again after 90 s. */
export type Echo = LastBenefit & { shownAt: number }

/** The benefit line's state: the newest log event already accounted for, and the one on screen. */
export type EchoState = { seenAt: number; last: Echo | null }

/**
 * ship-timings.jsonl, last 7 days: distinct branches a ship released and their repos, full test runs a build
 * reused, and builds that stopped a ship (build, lint or tests red: `ship_build` outcome `blocked`).
 */
export type Ships = { branches7: number; reused7: number; repos7?: number; stopped7?: number }

/** devops' own load in one state: averages over `ms` measured time, peaks = the highest single scan, `…By` = the group ahead in it. */
export type PcSide = {
  ms: number
  runs: number
  cpu: number
  cpuMax: number
  cpuBy: string
  ramMB: number
  ramMaxMB: number
  ramBy: string
  groups: { id: string; cpu: number; ramMB: number }[]
}

/** ~/.claude/governor/usage.json, last 7 UTC days: `open` = a Claude Code process ran, `closed` = none did. CPU in % of the whole PC. */
export type PcUsage = { cores: number; totalMB: number; open: PcSide | null; closed: PcSide | null }

/** Everything the info card shows, read from the local logs once when it opens. */
export type InfoData = {
  benefit: Benefit
  overhead: Overhead | null
  api: { usd7: number; runs7: number } | null
  ships: Ships | null
  tokens?: TokenShare | null
  pc?: PcUsage | null
  /** A scheduled devops job is set up (backup, WIP watch, session grader): only such a run measures the PC while Claude Code is closed. */
  pcJobs?: boolean
  version: string
  at: number
}

/** The info card under the status element: open or not, and what it read when it opened. */
export type InfoState = { open: boolean; data: InfoData | null }

/** #1105: the last completion card's text (kept for a cold return) and the recap shown once on a return. */
export type RecapState = {
  card: { text: string; at: number } | null
  shown: { text: string; source: 'fork' | 'card'; at: number } | null
}

declare module 'claude-code' {
  interface PluginState {
    devops: {
      agents: AgentRow[]
      budget: Budget | null
      hygiene: Hygiene | null
      ship: ShipView | null
      shells: Record<string, number>
      /** tool_use_ids of background Bash runs that are devops concept watchers (waker, pulser, bridge). */
      watchers: Record<string, true>
      cleanup: CleanupRun
      flags: SessionFlags
      /** Bumped every few seconds while a subagent runs, so the Agents pane redraws its elapsed times. */
      tick: number
      spike: SpikeWatch
      card: CardView | null
      /** This session is a Claude Projects thread. */
      inThread: boolean
      /** The outcome the parent session was last told (#1343). */
      parentNoted: string
      progress: Progress
      /** The band's cleanup block expanded (per session). */
      fold: boolean
      /** The band's backlog block expanded (per session). */
      backlogFold: boolean
      /** A ship / released / finished card is on record: no open work until a new edit or an open plan. */
      settled: boolean
      /** The hint card's points are expanded behind its `?` (per session). */
      hintsOpen: boolean
      /** Terminal: card points expanded past the 120-character clamp (indices). */
      pointsOpen: number[]
      /** The last card's title and time, kept after the card is spent (the idle row's "Last:"). */
      lastCard: { title: string; at: string } | null
      /** Hooks running and MCP server connected: the status element's green or red dot. */
      health: Health
      /** The last benefit shown next to the status element. */
      echo: EchoState
      /** The info card a press on the status element opens. */
      info: InfoState
      /** The return recap (#1105): the last card's text and the recap on screen. */
      recap: RecapState
      /** Spike 4 / #1103: the due times of the mod's wake timers. */
      wake: WakeDue[]
      /** The band's batch note list is expanded (per session). */
      batchOpen: boolean
      /** A batch button was pressed and its action is running: the row says so instead of offering the buttons again. */
      batchPress: 'go' | 'going' | 'off' | 'resume' | null
      /** The cleanup run's report is expanded in the band. */
      cleanupOpen: boolean
      /** The open concept the band offers to resume. */
      conceptOffer: { slug: string; title: string; round: number | null; lastAt: number | null; paused: boolean } | null
      /** A stopped turn: nothing runs any more. */
      halted: { aborted: boolean; text: string; at: string } | null
      /** The session's release line, kept above a later card. */
      released: { line: string; at: string } | null
    }
  }
}
