# Claude load governor

Only heavy load that Claude caused yields: to any foreign, non-OS app with
noticeable load, and always to the 80 % budget. Claude itself, its agents and
MCP servers are never capped or paused; while an app has CPU priority they only
run below normal priority (Flow 5a). Concept:
`docs/concepts/20261005-2144-game-aware-resource-governor.html` (iterations 2–6).

## Parts

| Part | File |
|---|---|
| Pure policy (classification, priority, budget, plan, admission) | `scripts/governor/policy.js` |
| State file, singleton lock, hook file lock | `scripts/governor/state.js` |
| Deferred-command queue (drift check, 24 h expiry) | `scripts/governor/queue.js` |
| Counters → rates | `scripts/governor/sample.js` |
| Parent links Windows has lost (Git Bash, ended shells) | `scripts/governor/lineage.js` |
| What a session started and still runs (`cli.js processes`, `session-procs.json`) | `scripts/governor/session-procs.js` |
| Game libraries (Steam, Epic, GOG, Ubisoft, EA, Xbox, GameConfigStore) | `scripts/governor/libraries.js` |
| Watcher loop (one for all sessions) | `scripts/governor/watcher.js` |
| CLI (incl. `wait`, `report`) | `scripts/governor/cli.js` |
| Bounded JSONL log + `report` digest | `scripts/governor/log.js` |
| Windows adapter + PowerShell helper, native readings | `scripts/governor/adapters/win32.js`, `win-helper.ps1`, `win-sampler.cs` |
| devops' own CPU and RAM per day → `usage.json` in the governor state folder, written at run time (Home pane, Statistik) | `scripts/governor/usage.js`; while no Claude Code is open `usage-watch.js` |
| Hooks | `ss.governor.attach`, `pre.governor.gate`, `post.governor.clear` |
| local-llm gate | `plugins/local-llm/hooks/lib/governor-gate.js` |

## Flow

1. **SessionStart** writes `~/.claude/governor/sessions/<id>.json` with the
   session's Claude Code pid (`CLAUDE_PID`, exported by Claude Code) and
   starts the watcher detached; it exits once no session, no Claude job and no
   throttle remain — pressure alone (a running game) keeps it alive no longer,
   the next session's gate restarts it. A second watcher exits at once (lock file; a
   holder is taken over only when its pid is dead — an unknown start time is
   never treated as reuse; a newer plugin version asks the running one to hand
   over). A session expires when its claude pid is gone. On start the watcher
   sweeps `~/.claude/governor`: `*.tmp` leftovers, foreground records and
   dead sessions older than 1 h, queue entries past their 24 h expiry
   (younger ones may still be waited on), and what ended sessions left
   (`explained/`, `load-wait/`, `resumed/`, `reports/`, resume logs) after 30 days. The atomic writer itself removes its
   tmp file on any failed write/rename (rename retried briefly on
   EPERM/EACCES/EBUSY); only a killed process can leave one, for the sweep.
2. **Every tick** (3 s under pressure or with a fullscreen window in front, 5 s
   calm, 20 s without a Claude job) the helper reads system counters (CPU, disk
   idle time, latency and queue, available RAM, paging) and the foreground
   window. The process list (CPU, memory, IO of every process) comes every
   `procScanMs` (15 s), while nothing presses every `calmScanMs` (30 s), and at
   once when a program the last list did not have comes to the front; GPU values
   with each list, under pressure with each tick. Ticks in between reuse the
   last list and its rates. **No WMI** (`win-sampler.cs`): the shared service
   `WmiPrvSE` alone cost about 1 % of the PC. One system call returns all
   processes without a handle to any; PDH gives the counters; path and command
   line are read once per process, the command line only of shells, runtimes,
   build tools, browsers, Claude and what Claude started, never of a game.
   A **calm tick** ends after the counters: with the same list, no pressure, no
   throttle, the same window in front and CPU/GPU under `foreign.contendPct`,
   nothing further could be decided differently (`cheap-tick.test.js` compares
   both ways). Attribution runs once per list, state files are read again only
   when they changed, and `state.json` is written on a change or with a list. A helper
   timeout skips the tick and is logged once per streak (`tick-skipped` /
   `tick-resumed`). Attribution is **claude ancestry only**
   (no session job object): Claude's processes are the descendants of the
   Claude Code CLI; processes that start with **their own** session's process (and
   MCP servers) are infrastructure (a vitest/jest run over files in an `mcp-server/` folder is
   not). **Lost parents** (`lineage.js`, 2026-12-29): Git Bash starts `npm` and
   `npx` through a stub that exits, so Windows names a dead parent and the whole
   run counted as a foreign app: never throttled, and not in the build/test slot,
   so the gate admitted the next run on top. Each full scan repairs the link from
   Git Bash's own table (`ps -l`, once per process), else from what was Claude's in
   an earlier scan (a shell or session that ended). Only shells, runtimes and build
   tools; any other program whose launcher is gone is the user's. Not covered: a
   background run whose shell ended before the first scan, and one that was
   already orphaned when the watcher started. A job is the subtree of one tool call. The app **hosting**
   Claude is the host — never priority, never learned: every process of the
   Desktop app (recognised by `Claude.exe` under `\WindowsApps\[<publisher>.]Claude_*`, e.g. `AnthropicPBC.Claude_…`, any
   version, so an app update never makes it foreign), every non-OS ancestor
   of a Claude root (VS Code, a terminal, an IDE — never `explorer.exe` or
   other OS processes), **everything those started** (e.g. the Vite/esbuild
   dev server of the Desktop preview) and every process sharing a host's app
   folder.
3. A job is **heavy** after 20 s over 25 % CPU, 20 % GPU or high disk IO
   (> 20 MB/s or > 500 operations/s — many small accesses count) while the
   disk is pressed, or after 20 s of **spawn churn**: ≥ `heavy.churnPerScan`
   (8) new descendants between two process scans counts as CPU load. A test
   suite that forks hundreds of short-lived git/cmd processes burns its CPU (plus
   Defender scans and kernel time) in children that never live through two
   scans, so its measured CPU stays near 0 (2026-11-22: 30 git/s from parallel
   vitest runs, CPU at 100 %, 0 heavy jobs, 0 throttles). Many short jobs that each stay under that bar still add
   up: under a CPU priority app or CPU over budget, `plan` adds the newest
   not-yet-heavy, non-user, non-server jobs to the heavy set (resource CPU)
   until the rest sum to ≤ `heavy.cpuPct` — those are throttled like any
   heavy job. A job whose last scan showed ≥ `heavy.churnPerScan` new
   children joins the heavy set at once in the same situation (no 20 s
   wait: the churn survivors per scan are random, the over-budget reading is
   already smoothed — 2026-12-19: a Claude vitest run held CPU at 100 % for
   30 min with 0 heavy jobs), and `culprit` names that job instead of
   Defender/OS processes that merely scan its children. Kinds: server (listens on a port), foreground (Claude
   waits on it), generator (heavy > 2 min), build. A build, lint or test run
   stays `build` however long it takes, told by the command line of any of its
   processes (`isWorkRun` in `policy.js`, #1503: a ship's test suite became a
   generator after two minutes and stood still for six).
4. **Pressure** = foreign priority per resource ∪ over budget.
   - **Priority** (a running app: decays 10 min after its last load; an app
     that exited: gone after `foreign.exitGraceMs`, 20 s). Only the
     foreground app and known apps get it: an unknown app's measured load
     counts only while it owns the foreground window and the system uses
     ≥ `foreign.contendPct` (60 %) of that resource (disk: while pressed);
     all resources while it is the interactive foreground app; game-library,
     and learned apps while in the foreground (`alwaysPriority` always),
     until nobody has touched the PC for `foreign.awayMs`
     (30 min, whatever window is in front; the first key, mouse or game
     controller input gives it back, #1464);
     manual switch. A background app's load never earns priority, a game's or a
     learned tool's neither (shaders built behind a launcher, an uploader at work,
     #1483) — it counts toward the budget instead. Never: **game launchers** (RSI
     Launcher, Wargaming Game Center and Riot Client as single processes, since they
     can share the folder of their game; `LAUNCHERS`), browsers, chat/IDE hosts,
     script runtimes (node/python …) and **background tools** — `git` and
     everything under `Program Files\Git`, OneDrive / OneDrive.Sync.Service,
     7-Zip, the search indexer, Defender, every exe whose name contains
     `update`/`install`/`setup`, Unity Hub (`BACKGROUND` in `policy.js`;
     extend with `noLearn` — exe names or app-key substrings — or drop an app
     entirely with `neverPriority`).
   - **Budget** — one bar, 80 %, for every resource it measures (2026-12-06:
     the PC lagged with only CPU/disk held to it): CPU/GPU 80/65 hysteresis
     over 10 s. Disk (busiest physical
     disk; a DRAM-less NVMe sits near 100 % active time while still
     responsive, so active time alone never trips it): over when the 20 s
     mean active time ≥ `budget.diskActivePct` (80) **and** the disk is slow
     — mean latency > `diskLatencyMs` (20) or mean queue > `diskQueue` (2);
     ok again when active < `diskReleasePct` (65) or latency and queue are
     both under half their thresholds. RAM: free < max(20 %, 4096 MB), i.e.
     ≥ 80 % in use (10 s), or hard paging averaged over 30 s (`ramSmoothMs`),
     so a paging spike never flips RAM over/ok.
   - **Culprit**: per pressed resource the watcher stores a small `culprit`
     in `state.json` — the app with priority, else the dominant consumer
     grouped by class + exe name (CPU %, GPU %, IO/s, working set), e.g.
     `RAM: OneDrive.Sync.Service.exe 33.0 GB`. A **foreign** app dominating a
     resource over budget past a clear bar (CPU/GPU ≥ 2× the foreign
     threshold, disk ≥ `foreign.diskOps` IO/s, RAM ≥ 20 % of physical memory)
     gets one toast per app per hour (`notify`, logged as `hog`).
   - **No toast while a foreign app holds priority** — not a hog, not
     "Claude command waiting", not "Claude yields to …": that app is the game
     or the work in front of the user, and a toast over it is the disturbance
     itself. The event is logged with `shown:false, why:"priority-app"`.
     Notices of other devops jobs (backup, WIP check, update, ended runs; all through
     `scripts/lib/desktop-notify.js`) wait in `notices.json` and come as one notice once the
     priority is over (`held-notices.js`, #1489), at most 24 h later; `urgent: true` comes at
     once. Limit: with Claude Code closed no watcher knows about a game, so a job's notice
     then shows immediately.
5. **Plan**: on priority every heavy job on that resource yields at once —
   CPU generators are paused, everything else (servers, foreground, builds,
   GPU generators — flagged `requeue`) is capped (CPU hard cap 10 %,
   below-normal priority, very-low IO priority). Over budget: one step per
   10 s, newest job first. **Relief**: each throttled job is re-evaluated
   every tick (≤ 20 s) and steps down one level on its own once none of its
   resources was pressed and the job was not changed for `relaxMs` (30 s) —
   release reason `relief`. (Before: one global relax step per 30 s that any
   change anywhere reset, while git's priority and a permanently "busy"
   NVMe kept the resources pressed — 1 relax vs 23 job-gone in 24 h.)
   **5a. Below normal under a CPU priority app.** Everything of Claude's (CLI,
   MCP servers, jobs, and the Desktop app; not the app in front of the user) goes to below normal
   priority once, and back when the priority ends. Children inherit the class, so
   the short-lived git, node and hook processes no scan sees step back too: they
   were a quarter of the CPU under a game (2026-12-29) and no per-job cap reached
   them. No cap: with a free core nothing is slower. A process already at a lower
   class keeps it; one above normal (the GPU process of a headless Chromium,
   ahead of the game) is lowered too. What started meanwhile inherited the low
   class and is raised with the rest; what began after the last scan, by the next
   ones. Nothing below a process that chose a low class itself is raised. Recorded in `state.yielded` (with the former class) and reversed like a throttle.
   GPU time is not covered: an open Claude window that redraws took 17 % of the GPU
   beside a game at 80 % (2026-12-29). Only minimizing the window ends that.
6. Every throttle is written to `state.json` **before** the OS call, keyed by
   job. A record is removed **only after a successful release** — a crash or a
   failed release leaves it for the next start to reverse. The adapter reverts
   by key (`apply(key, level, pids)` / `release(key, pids)`, pid lists merged,
   never replaced, pruned each tick to live (pid, start time) pairs); on start
   the watcher adopts every recorded throttle and releases it (orphan
   reversal) — a failed revert stays recorded. Release always opens the cap
   job **by name** and sets its CPU rate to 0, so a cap survives no crash; the
   name outlives a killed helper because each capped process holds a
   duplicated handle to its cap job. When the watcher dies, the helper also
   sees its stdin close and reverts everything it applied; a helper that
   times out 3 times in a row is killed and restarted, and its records are
   released again. Disabling the governor, or `governor stop` with no watcher
   running, starts a revert-only watcher that reverses the records and exits.
7. **PreToolUse** gates generators and containers (ffmpeg, blender,
   whisper, llama/ollama, python train/render/generate, docker) and the
   minimal escape list (`wsl`, `schtasks`, `Start-Process -Verb`,
   `sc create`, `systemd-run`, segment-anchored) only when a resource that
   command would load is actually pressed. Builds, tests and browser checks
   (npm test/build, vitest, playwright, tsc, cargo …) never wait for
   pressure — the watcher caps them only if they turn heavy — **except** for
   one machine-wide slot: while an app holds **CPU or disk** priority, builds
   and tests share `admission.slotsUnderPriority` (default 1) slots; another
   one is deferred with reason `priority:<app>` while a build/foreground job
   runs or one was admitted within `admission.reserveMs` (30 s). While
   **any resource — CPU, GPU, disk or RAM — is over the 80 % budget**, no new
   build or test starts at all (`admission.slotsOverBudget`, default 0; reason
   `budget:<resources>`); one already running keeps running and is capped if
   it turns heavy. Parallel sessions each starting a full suite at 100 % CPU
   made the desktop stutter, and a build started on a machine already at
   80 % RAM or GPU lagged it the same way. Ships ask the same `admit`, so
   they wait too. A foreign app that pins a resource over 80 % for long holds
   builds back that long (`wait` times out, the ship starts after its bound);
   `"admission": { "slotsOverBudget": 1 }` in `config.json` restores one slot.
   No pressure never limits them (parallel builds stay fast). Any
   recognised kind still waits while free RAM, minus the expected peaks of jobs
   admitted within `reserveMs` and not measured yet (`admitted.json`, merged
   into `state.admitted` by `readState`, written by the gate through
   `state.recordAdmission`), < expected-per-kind + 4096 MB. Foreign disk IO earns
   priority only while the disk budget is pressed (IO counters include
   network). Matching looks only at
   the LEADING command of each `;`/`&&`/`||`/`|` segment (quotes and heredocs
   stripped); `git`, `gh` and `--version`/`--help` invocations are never
   heavy.
8. **Deferred commands are recorded, never run by the governor** (spec change,
   R4): running them detached would bypass Claude's permission prompts and
   could execute against a stale working tree. The watcher marks a recorded
   command `ready` once resources free up; `prompt.governor.resume`
   (UserPromptSubmit) then tells the session — or the next session in the same
   repo — which commands can run again, with the branch/HEAD they were
   deferred at as a drift reminder, and Claude re-runs the ones still needed
   under normal permissions. Entries expire after 24 h. The gate's refusal
   names the culprit (`Pressed: RAM: OneDrive.Sync.Service.exe 33.0 GB`) and
   the queue id. **Nothing wakes a session that has ended** (2026-12-06): a
   `wait` running as a background task dies with its session process (a
   Remote Control session ends when idle, also with the task still running),
   and the `ready` notice only rides the next prompt. A game kept a backlog
   ship deferred for hours; when it closed, nothing continued until the person
   wrote „weiter“. Since #1295 the watcher restarts such a session **once**:
   when an entry turns `ready` and the session that deferred it was registered
   but has no live record any more, it runs `claude -p --resume <id>` headless
   in the entry's cwd (prompt on stdin, output in `governor/logs/resume-<id>.log`)
   with a prompt naming the command (`scripts/governor/resume.js`). Never while
   the session lives, never twice (`resumedAt`), never for a deferral older than
   `resume.maxAgeMs` (6 h); off with `"resume": { "enabled": false }`. The
   concept watcher uses the same switch: an `OWNER_GONE` with a submission
   pending resumes the owning session once per round (`resumeConcept`, id from
   `--session` or `$CLAUDE_CODE_SESSION_ID`, claim under `governor/resumed/`). The
   headless run has no one to ask, and a Remote Control or Claude Projects
   session's thread tools may be missing there, so a turn that ends on a
   deferred step still says in its reply and checklist that the work continues
   once the load allows, and that the result may only show on the next
   message. The headless run's final reply is that report: the spawn leaves a marker
   (`governor/reports/<id>.json`, log + offset) and the session's next prompt
   (`prompt.governor.resume`) hands it to Claude once, to relay first — so a
   thread learns what the resume did on the person's next message (2026-12-19:
   tests ran and the branch was pushed, the person saw nothing). **A session that stays alive is never resumed** (its Desktop process outlives the
   turn), so nothing wakes it on its own (#1386, 2026-12-19: four sessions idle
   after a game). The gate refusal therefore requires arming `wait <id> --timeout 60m`
   with Bash `run_in_background` **before the turn ends**: the finished task's
   notification wakes the session when the entry is admitted. Safety net (#1386): hooks keep a turn flag per session
   (`governor/turns/<id>.json`: `prompt.governor.resume` sets `turnRunning` true, `stop.governor.turn` false + time;
   `wait <id>` beats `governor/waiters/<id>.json` every poll). When an entry is `ready` and its session is live
   with `turnRunning` false, no fresh waiter, and both states and the session transcript (`~/.claude/projects/*/<id>.jsonl`, none found = no wake) older than `resume.wakeGraceMs` (5 min; a Stop blocked by another hook continues the turn), the watcher
   starts `claude -p --resume <id>` once with a wake prompt (`wokenAt`, never twice; off with `"resume": { "wake": false }`).
   The wake is a headless resume of a session that is still open (not a message into its window), gated by the idle signals above. A running turn, an unknown or dead session is never woken, nor one whose own background work still ran at its last Stop (`pending` in the turn flag): that work wakes it, and a second copy would record it as stopped. How Claude waits: `node "<plugin>/scripts/governor/cli.js" wait <id>`
   (usable with Bash `run_in_background`). `wait` polls the same `admit` rule
   as the gate, bounded (default 15 min, `--timeout 60m` for the pre-turn-end waker), prints what it
   waits for whenever that changes, and exits 0 when admitted (the entry is
   dropped; Claude re-runs the same command itself under normal
   permissions — the gate checks it again, it is never bypassed), 2 on
   timeout, 1 for an unknown id. `wait` itself is a light command for the gate.
   **Work Claude pauses by itself → register a pause** (#1428). `wait` and the
   resume above need a command the gate deferred. A job Claude stops on its own
   because of a game has none, and a self-built background shell that polls for
   the game dies with the session. So: `cli.js pause --note "<what is left>"
   [--until-exit <exe>]`. The entry (`type: "pause"`) turns `ready` once that
   exe, or the app that held priority when it was registered, is gone and
   nothing presses (without an app: after `resume.pauseMinMs`, 2 min); then the
   same resume / wake starts the session with the note. Exit 0 is the only basis
   for "I continue by myself"; exit 1 says why nothing will. Continued by hand
   before that → `unpause <id>`. The watcher stays alive for every entry it has
   to resume a session for, at most `resume.maxAgeMs`. A reboot ends the wait:
   the next session in the repo starts the watcher again.
   **One process per session** (`scripts/governor/runs.js`). A spawn writes
   `governor/runs/<id>.json`; a second one for the same session is refused while
   the first works, and governor resumes stop after `resume.maxPerSession` (3)
   within the window (`pause` then exits 1, a waiting entry shows a toast). A run
   never replaces the governor record of a session that is still open and never
   takes its report; the watcher stays until the run ended. When somebody opens or prompts the session meanwhile,
   `ss.governor.attach` / `prompt.governor.resume` end that run (only when its
   command line is this session's `-p --resume <id>`, never on the pid alone)
   and the prompt gets a note: since when it ran, why, which commands and files
   the transcript names. Unreadable command line → nothing is ended, the note
   says it may still run. A run that ends by itself shows one toast on the PC
   (held back while a game has priority); its report rides the next prompt.
   A headless run never leaves long work in the background: it waits for it, or
   registers a new pause.
   While a deferral of the session is open, its title's status reads **🧘**
   (`🧘 ➜ 🧪 X`): Claude watches the load and carries on by itself — not ⏳,
   not a pause. The gate's refusal carries the rename, `post.governor.clear`
   puts ⏳ back once the session's queue entries are gone
   (`session-title-scheme.md` § A command waits for resources).

## What devops itself costs

`usage.js` reads each full process scan the watcher takes anyway (< 10 ms, no scan
of its own) and adds up the plugin's processes: guard (watcher and
its helper), mcp, ship with its build and
tests, hooks, scheduled jobs, other scripts, each with what it started. Not
devops: Claude Code itself, the commands Claude runs, a repo checkout of this
plugin, windows opened for the user. A process counts by its rate for the whole
interval, so hooks and git calls that begin and end between two scans are in
the average (a sample: exact over hours, a peak of a few seconds can be missed).
RAM is the private working set, as in Task Manager. The scheduled jobs
(`home-backup`, `wip-watch`, `session-grader`) call `usage-watch.attach()`: with no
watcher running it measures from the job's start to its end, below normal
priority, and throttles nothing. Not measured: GPU, disk, Defender scanning new
processes, and another devops script that outlives the last session. Days with
`open` / `closed` sides, 8 kept; merged on write, so a watcher handover adds up.

The governor's own budget: 2.4 % of a 12-thread PC on average before 2026-12-30
(a transcript lookup over 1226 project folders for each of 14 queued entries on
every tick, and WMI), since then about 0.02 % calm and 0.09 % under pressure with
580 processes. Keep it there: nothing per process, session or queue entry in a
tick without a new list, no WMI, no file read that did not change.

## Orchestration behaviour

The governor only sees processes; a run that fans out agents decides the load
before it exists. Autonomous runs and `auto-agents` therefore read
`~/.claude/governor/state.json` (`pressure.priority`, `priorityBy`, `pressure.over`) when sizing
a wave: with a priority app, with any resource in `pressure.over`, or before a quiet window the task names ("heavy
work only after 02:00"), at most one implementing agent runs at a time, briefs
ask for touched-file tests only, the orchestrator runs the full suite once per
merge, heavy steps wait for the window, and a Claude-started process is never
raised in priority. Rules: `agent-orchestration.md` § Parallel implementers
per wave item 7, `autonomous-execution.md` § Safety Guardrails.

Code that starts work or windows on its own reads the same signal through
`hooks/lib/governor-busy.js` (`busyReason` / `priorityApp`, stale after 2 min):
the **burn gate** caps every burn session at one lane while a foreign app holds
priority or RAM is over budget (`wait` reason `pc-busy`), and **every browser
open** through `browser-choice.openCommand` is minimized while a foreign app
holds priority, so a concept page never pulls the user out of a fullscreen
game (2026-12-13: burn ran extra lanes under a game, a page took focus).

## Reading a governor block

The refusal starts with `[governor HH:MM]` (local time) and says it is a
snapshot of the load at that moment, not a diagnosis (#812). A governor
reason from an earlier turn is **no evidence** for the cause of a later
failing run — a timeout, a crash or a red test half an hour later may have
nothing to do with the RAM pressure that deferred a command back then. Before
blaming load, get fresh evidence: the current load or process list, or the
same command cross-checked on the base branch. Without it, report the cause
as "cause unverified", never "because of the governor/RAM".

The same holds for every sentence to the person about why the machine is busy
or what work waits for (#1460): it comes only from a reading taken in the same
turn and carries its time. `governor status` prints one ready to quote (`say`);
without a reading say "unverified, last reading HH:MM". An own earlier look at
`state.json`, or a cause carried along in a compaction summary, is no reading.
A fresh `[governor]` line in the prompt outranks both; it says when the app with
precedence changed. `priorityBy` names who goes first, not who causes the load:
a cause comes from `culprit` or the process list. Never ask the person to close
or pause an app without a reading from this turn.

## Diagnosing a laggy PC

CPU near 100 % while `governor status` shows no heavy job and no throttle
points to a **process-spawn storm**: short-lived git/cmd/conhost children
(test suites with temp repos, hooks across many parallel sessions) plus
Defender (`MsMpEng.exe`, culprit class `os`) scanning every new process.
Per-process CPU (`Get-Process`, Task Manager) misses both — short-lived and
protected processes never show up. Count new processes over ~5 s instead and
group them by parent command line; that names the spawning job. Never kill a
process to fix it without the user's yes.

RAM near zero with no Claude job heavy: rank by **private** memory
(`PrivateMemorySize64`), not working set — a paged-out background service
(e.g. an elevated ML worker under Task Scheduler, no readable command line)
holds gigabytes of commit while its working set looks small. Its parent chain
(`svchost -k netsvcs` = Schedule) and the project's install scripts name it.

## Commands

```
node <plugin>/scripts/governor/cli.js status
node <plugin>/scripts/governor/cli.js priority on|off
node <plugin>/scripts/governor/cli.js not-priority "<app folder or exe>"
node <plugin>/scripts/governor/cli.js always-priority "<app folder or exe>"
node <plugin>/scripts/governor/cli.js queue
node <plugin>/scripts/governor/cli.js log [--runs N] [--tail]
node <plugin>/scripts/governor/cli.js report [--hours 24]
node <plugin>/scripts/governor/cli.js wait <queue-id> [--timeout 15m]
node <plugin>/scripts/governor/cli.js wait --command "<cmd>" [--timeout 15m]
node <plugin>/scripts/governor/cli.js pause --note "<what is left>" [--reason game|load] [--until-exit <exe>]
node <plugin>/scripts/governor/cli.js unpause <id>
node <plugin>/scripts/governor/cli.js stop
```

Config: `~/.claude/governor/config.json`, merged over the defaults in
`scripts/governor/config.js`; `"enabled": false` switches everything off.
`notify: false` keeps notifications out of test/headless runs.

## Debug log

Bounded, so the last few sessions can always be debugged without filling the
disk (`scripts/governor/log.js`):

- **Where:** `~/.claude/governor/logs/`. One JSON-lines file per watcher run,
  `run-<ISO start>-<pid>.jsonl`. Hooks and local-llm write into the running
  watcher's file (named as `logFile` in `state.json`), otherwise into
  `hooks.jsonl` (rotated at 1 MB to `hooks.1.jsonl`).
- **Retention:** the newest `log.keepRuns` runs (default 10), then the oldest
  runs go until everything is ≤ `log.maxTotalMB` (default 20). A run file that
  reaches `log.maxFileMB` (default 2) gets one `log-truncated` line; after
  that only errors and start/stop are written.
- **What:** events, never raw samples — `start`/`stop`, `priority-gained` /
  `priority-lost` (resource, app), `budget-over` / `budget-ok`, `job-heavy` /
  `job-kind`, `yield` (on, count) / `yield-failed`, `throttle` (key, kind, name, resources, level), `release`
  (reason) / `release-failed`, `learned`, `queue-defer` / `queue-ready` /
  `queue-expired` / `queue-inject`, `admit` (gate decision, reason, command
  kind, command cut to 200 chars), `llm-defer`, `hog` (foreign app toast),
  `sweep` (housekeeping counts), `helper-timeout` (once per streak) /
  `helper-killed` / `helper-restart`, `tick-skipped` / `tick-resumed`,
  `tick-error`. While anything is tracked
  or pressed, one `summary` line per minute (budget means incl. disk active
  time and latency, the top 3 disk users as `name:class:ops/MB`, priority
  apps, jobs, throttled); nothing when idle. Identical event + fields within 30 s
  are written once with `repeated: n`. No environment, no file contents.
- **Read:** `governor log` prints the newest run (plus `hooks.jsonl`) one
  event per line; `--runs N` for more runs, `--tail` to follow the current one.
  `governor report [--hours 24]` digests the logs as plain text: runs
  (start, version, stop reason), priority minutes per app and over-budget
  minutes per resource (one `summary` line ≈ one active minute), throttles,
  release reasons, gate decisions and defers, top disk users, error counts —
  top 10 per list.

## "Is a game running?"

Claude asks the governor: `node <plugin>/scripts/governor/cli.js status` → `pressure.priority` / `priorityBy`.
Never a look at the process list: an open launcher (Steam, RSI, Wargaming, Epic …) is no running game, and a game
process without its window in front may only be building shaders. Nobody is told "you are playing" from a process
name. Claude waits for a shader build like for any other load and never ends a game or launcher process.

## Learning rules

Learned priority is earned only by a **foreground** app showing **GPU (3D)**
load, after 60 s (15 s fullscreen). CPU-only load, background apps, launchers
(Steam/Epic/Ubisoft/EA/GOG/Xbox…), browsers, IDEs, chat/Electron hosts,
background tools, host processes and Claude-driven services (Ollama,
AnythingLLM) are never learned. Library and
GameConfigStore apps get priority while in the foreground, not merely for
running or for load behind other windows. A learned entry that is only a launcher is
dropped at the next scan (event `unlearned`). RAM is never a priority trigger — it is
only a system-pressure signal of the 80 % rule.

## Limits (v1)

- Windows only. The Linux and macOS adapters are not in this change (a safety
  classifier blocked writing that adapter code mid-task); the shared key-based
  adapter interface and the OS-exclusion rules for both are in place, and the
  watcher/hooks are a no-op where `createAdapter` returns null.
- Restored priority class is always Normal (the original is not recorded).
- Docker containers are not attributed (vmmem counts as OS load).
- GPU generators are capped, never killed and re-queued (flagged `requeue`).
- The governor does not end leaked wait loops. `pre.waitloop.guard` keeps new
  unbounded or sleepless `until`/`while` loops in Bash from starting; PowerShell
  loops and loops already running are not covered.

## One full test-suite run per project

The governor only reacts once a process-spawn storm runs; parallel full suites
of one repo from several sessions caused one (2026-11-22), and each of them
proves the same thing. `pre.test.fullguard` therefore also holds a lock per
project (`<governor home>/full-suite/<name>-<key>.lock`, library
`hooks/lib/full-suite-lock.js`; the key is the repo's git common dir, so every
worktree of a clone shares it): the first full run (`npm test`, `npx vitest run`
without file filter) takes it, a second one of the same repo from another
session is blocked with holder session, cwd and age and is told to retry or run
touched-file tests. `post.test.release` frees it on PostToolUse/PostToolUseFailure
of the same tool call. Crashed or `run_in_background` holders expire after
30 min (lease, no pid check; the hook is a short-lived child). The same session
may re-run; `DEVOPS_ALLOW_FULL_SUITE=1` overrides.

The lock was machine-wide until 2026-12: a suite in one project then blocked
every other project for up to 30 min whether the machine had room or not.
Across projects the admission gate decides now — it sees every `npm test` and
defers it only while CPU, disk or RAM is pressed.

## Ship steps ask the governor too

`ship_build` spawns its build, lint and test commands itself; no PreToolUse hook
sees them. It asks the same `policy.admit` through
`mcp-server/ship/lib/load-gate.js` before each of the three steps: deferred →
the ship waits and asks again every 5 s (bounded, default 10 min per call, then
it starts anyway); admitted → the step is recorded with `recordAdmission` like a
gate admission, so ships and shell commands that start in the same seconds see
each other's slot and RAM reservation. While a step runs, a foreground record
with the ship server as parent (`ppid`) says that somebody waits for it, so it
is capped at most; held back for a minute or longer, the progress line and the
result (`heldBack`, `machineLoad.heldMs`) name it (#1503). A step that reaches its time limit while
`pressure.priority` / `pressure.over` names CPU, disk or RAM (or free RAM is
under the admission headroom) gets its limit doubled in place. No fresh watcher
state → every question fails open. Details and result fields:
`skills/do-ship/deep-knowledge/quality-gates.md` § Machine load.
