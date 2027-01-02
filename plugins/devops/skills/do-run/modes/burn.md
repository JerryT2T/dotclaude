<!-- do-run mode `burn` — the body of the former `run-burn` skill (v0.4.0), moved in PR 2 of the skill restructure (docs/superpowers/specs/2026-09-24-skill-restructure-design.md), rewired onto scripts/burn-plan.js by the 2026-09-25 burn audit (docs/superpowers/specs/2026-09-25-burn-wiring-design.md) and turned from "spend what expires, carefully" into "the limits are the job" on 2026-12-06. Its triggers, allowed tools and argument hint live in ../SKILL.md. -->

# Run Burn

**A burn has one job: use up the limits.** Every 5-hour window is filled up
to its reset (where the plan has one), and the week is brought down to what
the user still needs before its reset — as **landed, verified work**, never
as spend rate. The prompt is the direction, not the amount: when it is done
and budget is left, the burn keeps working in the same direction — what the
user would ask for next, then the backlog, then the upkeep an audit finds —
until the limits are reached, the PC is due to go off, or honestly nothing
worth doing is left.

A burn is normally the last prompt before the user walks away. So it asks
**at most one question, in text, within the first minute**, starts by itself
when nobody answers, and decides everything else alone.

**Everything that is arithmetic or bookkeeping is code:**
`{PLUGIN_ROOT}/scripts/burn-plan.js` derives the targets and the plan,
decides every spawn and every refill round (`gate`), writes
`BURN-STATE.json`, coordinates with the other sessions on this PC
(`burn-activity.js`), checks what a hard stop left behind and whether a
worktree may go. This file never asks the model to compute a lane count, a
keep, a horizon or a fit — and never to decide that "the budget is not worth
a burn" or "the work is done, so the burn is over". The model's part is
judgment: splitting tasks, finding the next round, running agents, landing
their work. Rules and rationale:
`{PLUGIN_ROOT}/skills/do-run/modes/burn/deep-knowledge/burn-scheduler.md` —
**read it at the start of Step 2.**

**This mode MUST only run when explicitly invoked via `/do-run burn` (or the pre-PR-2 `/run-burn`),
or when the user ticked "Budget verbrennen" in the do-run router's Q4.**
Never trigger from hooks, prompt phrasing, or heuristic matching.

`burn-plan.js` below means `node "{PLUGIN_ROOT}/scripts/burn-plan.js"`,
`burn-activity.js` means `node "{PLUGIN_ROOT}/scripts/burn-activity.js"`.
Their `--session` defaults to `$CLAUDE_CODE_SESSION_ID` — the id the hooks
see — so it is passed only where a `[burn-resume]` / `[burn-tick]` block
names one.

## Step 0 — Load Extensions

The do-run `[skill-overrides]` block covers this mode, including the pre-PR-2 `run-burn/` dir; none shown → none exist.

Extension-overridable knobs: `LANE_CAP` (`--lane-cap=N`) and a fixed week
reserve (`--reserve=N`, replaces the derived keep when it is higher), passed
to `burn-plan.js brief` / `plan` / `init`.

## Cloud (`CLAUDE_CODE_REMOTE=true`)

The job is the same, the limits. There is no PC, no lane plan and no cron that
lasts, so `burn-plan.js` and Steps 0.3 to 3 do not apply. The run is a list
with a hard end that fills itself up again. `Q` below is
`node "{PLUGIN_ROOT}/scripts/task-queue.js"`; it reads the week through
`scripts/cloud-usage.js` and decides about targets, rounds and the end.

One list per repo, shared by every thread on it. A running task stays with its
session; another thread gets the next open one. A session without any call for
2 hours has lost its task, so during a long task run `Q status` now and then.

1. **Tasks:** split the prompt as in Step 2. No backlog is collected up front.
2. **List:** `Q init --max 50 --hours <h> --refill --until-week <percent|auto> [--hard] "<task>" …`.
   - No time named → `--hours 8`. It is a hard end, as `--max` is.
   - No percent named → `auto`: what the person needs until the weekly reset
     stays. "bis 90 %" → `90`. "alles leer" and the like → `100`.
   - At the percent the filling up ends, the person's own tasks are still
     done. "höchstens 90 %", "nicht über 90 %", "at most 90 %" → `90 --hard`:
     the run stops after the running task, `leftOver` names the rest.
   - A `note` in the answer (the week is already past that point): the given
     tasks are done, nothing is added.
3. **Wake-up:** `Q wake`. `arm: true` → one call of the `tool` it names, at the
   time it names, with its `prompt` word for word (it carries the `wakeId`).
   Never a second one beside it. Refused, or no such tool → `Q wake --refused`.
4. **Start line** from `Q status`: tasks, end time, `usage` as it stands, the
   weekly target with what it means for their own tasks (both are in
   `usage`), and `wake`. With `none` there, say it plainly: a replaced
   container stops the run until the person writes.
5. **Each round:** `Q next`.
   - `task` → do it, commit, push the branch, `Q done <id> --result "<one
     line>" --commit <sha>` (or `fail`), `Q next` again. `resumed: true` was cut
     off: read its pushed commits first.
   - `running` → your task is not closed yet. Its agent still works → end the
     turn (step 3 when not armed). It finished → `Q done` / `fail`. It is gone (a
     replaced container, a dead turn) → `Q next --again`; a second break gives
     the task up.
   - `refill` → one round at its `source` by
     `{PLUGIN_ROOT}/skills/auto-agents/deep-knowledge/burn-refill.md` (brief,
     floor, last call; the agent returns the array, `B state` does not exist
     here). `Q add "<task>" …`, or `Q add --none` when nothing cleared the
     floor. Proposals go into the report. Then `Q next`.
   - `wait` → what is left runs in another session. No report, no `Q end`:
     step 3 when `wake` says "not armed", then end the turn.
   - A progress line carries `usage`. An unknown week is said as unknown and
     does not stop the run: tasks and end time hold.
   - `wake` says "not armed" → step 3 again. A `QUEUE_RESUME:` prompt means the
     same: `Q status`, step 3, `Q next`. With the run over it only reports,
     when that was not done yet.
   - `Q end` refuses for another thread's live run. `--force` only when the
     person asks to stop that run.
   - `stop` → step 6.
6. **Report:** the reason `stop` gives, the results, what `leftOver` names, and the week at the start
   and at the end from `usage`. The points cover the whole account, other
   sessions included: never call them the cost of this run. Landing follows the
   rules of the run, as on the computer.

## Step 0.3 — Autostart (`BURN_AUTOSTART:`)

The one-minute cron of Step 1 fired: nobody answered. No question, now or
later. Take the defaults for whatever is still open — `burn-activity.js pc
--set=off --source=default` (a default never replaces a decision that
exists: an answer another session recorded meanwhile wins by itself),
"Sofort autonom" for the start — and continue with Step 2.

This cron can only fire because Step 1 asks in text and ends its turn: a
session with an open question dialog is not idle, and its crons wait until
somebody answers.

After "Erst ~10 Min. klären" the same prompt means the ten minutes are over:
start with what was settled so far and decide the rest alone.

## Step 0.5 — Resume Detection (router answer)

An open run (`burn-plan.js status` → `open: true`) was found by the do-run
router before anything else (`../SKILL.md` Step 2) — take its answer, never
ask again:

- **"Mit Burn fortsetzen"** (also the answer without a question when this
  run was started with the literal `burn`) → `burn-plan.js resumed
  --trigger=router --choice=continue` (re-derives profile and lanes from the
  current usage; falls back to off when the week has reset or nothing is
  left above its keep — it says so in `why`), then Step 0.6 from
  "resume-check".
- **"Ohne Burn fortsetzen"** → `burn-plan.js resumed --trigger=router --choice=off`,
  then Step 0.6 from "resume-check".
- **"Run neu starten"** → continue to Step 1; `init --force` in Step 2
  archives the old state to `BURN-STATE.prev.json` (never delete it — it is
  the only record of the previous run's branches).

## Step 0.6 — Resume after a limit stop

Entered from Step 0.5, from a `BURN_RESUME:` machine prompt (do-run Step 1),
or when the `prompt.burn.resume` hook injects a `[burn-resume]` block. The
block says which case applies:

- **Manual nudge** (the user typed something after the limit): ask the ONE
  question the block spells out — `"Burn fortsetzen (Recommended)"` ·
  `"Burn abschalten"` · `"Run beenden"` — unless the prompt already answers
  it. The user is present, so the autonomous post-confirmation lockout does
  not forbid this question.
- **The week is over** (the block says so, #1439): no question. The first reply
  carries the block's line for the user word for word, then the commands it
  names: the burn is off, no new rounds, what is open from the user's prompt is
  finished as a normal run. A gate result with `userLine` is the same news.
- **The session was gone without a limit** (the app restarted): the block asks
  like a manual nudge; the agents of that session no longer run, so step 2
  below always applies.
- **Automatic resume** (`BURN_RESUME:` / `BURN_TICK:` / `AUTONOMOUS_RESUME:`):
  no question. The block names the policy — continue, unless the run was
  started with the resume off, or the week has reset.

Then, in order:

1. `burn-plan.js resumed --trigger=<manual|auto> --choice=<off|continue|end>`
   (skip when Step 0.5 already ran it).
2. `burn-plan.js resume-check --apply` — for every
   in-flight task it salvages a dirty worktree as a `wip(burn):` commit on its
   own branch (a refusing pre-commit hook → a `BURN-SALVAGE-<id>.patch`
   instead), then reports one action:
   - `continue-agent` → `SendMessage` to the recorded `agentId`: "Your run was
     cut off by a usage limit; your work so far is committed as wip on
     `<branch>`. Finish the task, commit, report." If the agent cannot be
     reached, `burn-plan.js state requeue <id> --branch=<branch>`.
   - `merge` → land it (the conveyor, from "targeted tests").
   - `requeue` / `requeue-with-branch` → already requeued by `--apply`; the
     next agent starts on the wip branch, not from scratch.
3. `choice=end` → no new spawns: finish what is in flight, then the report
   and card (autonomous Step 7). Otherwise continue the conveyor
   (auto-agents `--burn`, Step 3).

## Step 0.7 — A tick into a running burn (`BURN_TICK:`, `[burn-tick]`)

A one-shot cron of the burn itself came back while the run was not stopped —
a hold that waited for other sessions, or a resume cron after a stop that
left no trace. The `[burn-tick]` block names one `gate` call: run it and
follow the decision in the conveyor
(`{PLUGIN_ROOT}/skills/auto-agents/deep-knowledge/burn-conveyor.md`). `wait`
means the lanes are working — nothing to do. No question, no restart, no
new `init`.

## Step 1 — The one question, in the first minute

**Being here is the confirmation** — the user's own "Budget verbrennen" tick
or the literal `/do-run burn` / `/run-burn`. Nothing about the burn itself is
asked: not how hard, not which sources, not the plan.

1. **Read the prompt for what it already answers** — each is recorded, none
   is asked:

   | The prompt says | Record |
   |---|---|
   | the PC named in so many words: "PC danach aus", "fahr den PC runter", "shutdown" · "PC anlassen", "PC bleibt an" | `burn-activity.js pc --set=<off\|on> --source=answer --quote="<their words, verbatim>"` — the user's explicit word: it replaces an earlier answer of this evening, and "anlassen" stops a waiting shutdown watcher. A wish about the budget ("mach die 100 % voll", "alles leer") says nothing about the PC: it is no PC answer at all. An "on" whose quote does not name the PC comes back `downgraded` to a preset and stops nothing |
   | a phrase that only implies it: a bedtime phrase ("ich gehe ins Bett", "gute Nacht") · "ich bin gleich wieder da" | `burn-activity.js pc --set=<off\|on> --source=preset` — never replaces an explicit word, never stops a watcher |
   | "alles leer", "komplett aufbrauchen", "bis 100 %", "Woche leer machen", "nichts übrig lassen" | `burn-activity.js hardness --set=all --source=preset` — the week goes down to its last percent |
   | "bis zum Reset", "für N Stunden" | `--horizon=reset` / `--horizon=<N>` for `brief` and `init` |
   | a weekly target: "Woche auf 90 %", "bis 90 %" (N = share of the week used) | `--week-target=90` for `brief` and `init` — exact, higher or lower than the derived keep and any `--reserve`. It ends the filling up; their own tasks are still built afterwards |
   | an upper limit: "höchstens 90 %", "nicht über 90 %", "maximal 90 %", "at most 90 %" | `--week-target=90 --week-hard` — also their own tasks stop there, the report lists them |

   Without a hardness phrase the burn takes what would **expire**: the week
   keeps what the user needs at their own pace until its reset — decided,
   not asked. The start line (Step 2) names the number and the phrase that
   lifts it.
2. `burn-plan.js brief [--horizon=<reset|N>] [--reserve=N] [--week-target=N] [--week-hard]`
   (the same flags `init` gets, so the question shows what the run does;
   `--discuss` calls too) → `askPc`, `pc`, `pcPending`, `peers`, `ifPcOff`,
   `ifPcOn`, `autostart`, `thread`.
   - `thread: true` (a Claude Project thread) → no question at all, and no
     flag for it: the run takes the PC decision of this evening when a burn
     session on the device recorded one, else the PC stays on; after a limit
     it goes on by itself like every burn. Go to Step 2.
   - `pc` set → the PC decision of this evening exists already (another
     burn session on this PC asked, or the prompt answered it): never ask it
     again. One line: "PC danach: {aus|an} — heute schon entschieden."
   - `pcPending: true` → another burn session is asking this minute: do not
     ask. One line: "PC danach: wird gerade in einer anderen Session gefragt
     — dieser Burn folgt der Antwort." The run starts with the PC on and
     follows the answer when it lands (`retarget`).
3. **What is still open?**
   - the PC question, when `askPc: true`;
   - the start question, only when the prompt leaves a fork that changes
     *what gets built* and that ten minutes with the user would settle
     better than a guess. A detail the burn can decide is not a fork.

   Both `burnablePct` are 0 → the week is already at its keep: no question,
   Step 2 (`init` answers `no-budget`).

   Nothing open → Step 2, at once.
4. **Ask in text, never as a dialog.** An open `AskUserQuestion` keeps the
   turn open, and a cron fires only into an idle session: a dialog nobody
   answers would hold the burn all night. So arm the autostart first —
   `CronCreate` one-shot, `cron: autostart.cron`, `prompt:
   autostart.prompt`; keep the job id — then write the open questions as
   the turn's **last text** and end the turn:

   ```
   **PC danach?** Gilt heute für alle Burn-Sessions auf diesem PC.
   1 · 🔴 PC ausmachen (Standard) — der Burn füllt die 5h-Fenster dieser Nacht bis {ifPcOff.horizonLocal} und bringt die Woche auf {100 − ifPcOff.keepPct} %; dann fährt der PC herunter, sobald keine Session mehr arbeitet.
   2 · 🟢 PC anlassen — der Burn läuft weiter, bis die Woche bei {100 − ifPcOn.keepPct} % steht oder zurückgesetzt wird.

   **Start?** <die Weiche in einem Satz>          [only with a real fork]
   a · Sofort autonom (Standard) — ich entscheide das selbst und nenne die Entscheidung im Report.
   b · Erst ~10 Min. klären — ohne weitere Antwort starte ich nach zehn Minuten von selbst.

   Ohne Antwort starte ich um {autostart.fireAtLocal} mit dem Standard.
   ```

   Where an option's `keepToLimitPct` is below its `keepPct`, append to it:
   "(ohne andere arbeitende Session und mit Neustart über das Betriebssystem
   bis {100 − …keepToLimitPct} %)".

   **A clock time never stands without its reason** — read
   `ifPcOff.horizonWhy`, never guess it from the time.

   Without a 5-hour window (`ifPcOff.horizonWhy: "night"`) option 1 is this,
   word for word:

   ```
   1 · 🔴 PC ausmachen (Standard) — der Burn arbeitet bis {ifPcOff.horizonLocal}: feste {ifPcOff.horizonHours} Stunden ab Start, weil der Plan kein 5h-Fenster hat, und nur bei „PC ausmachen“. Er bringt die Woche bis dahin Richtung {100 − ifPcOff.keepPct} %; dann fährt der PC herunter, sobald keine Session mehr arbeitet.
   ```

   - `ifPcOff.horizonWhy: "usage-unknown"`: the reason is "weil die Nutzung
     gerade nicht lesbar ist", not a missing window.
   - `ifPcOff.horizonWhy: "asked"`: both options end at
     `{…horizonLocal}`, "weil du {N} Stunden gesagt hast".
   - `ifPcOff.horizonWhy: "week-reset"` (with or without a window): option 1
     reads "… bis {ifPcOff.horizonLocal}, weil dann die Woche zurückgesetzt
     wird".
   - The user named a weekly target ({Ziel} %): add this line under option 1,
     since the time may come first:

   ```
   Bei „PC ausmachen“ kann er um {ifPcOff.horizonLocal} aufhören, bevor dein Wochenziel von {Ziel} % erreicht ist; „PC anlassen“ hat keine Uhrzeit und läuft bis {100 − ifPcOn.keepPct} %.
   ```
5. **Resolve.** The next prompt is the user's reply or the cron.
   - A reply ("1", "2", "aus", "anlassen", "2b", a sentence) → `CronDelete`
     the autostart job. PC answer → `burn-activity.js pc --set=<off|on>
     --source=answer --quote="<the reply, verbatim>"`. What else the reply says belongs to the task: append
     it to `.claude/run-task.md`. Then Step 2.
   - "Erst ~10 Min. klären" → `burn-plan.js brief --discuss` gives the
     ten-minute `autostart`: arm it, then talk — in text, each turn ended.
     The user's go, or that cron, starts the burn; whatever was settled
     goes into `.claude/run-task.md`.
   - No reply → the cron fires `BURN_AUTOSTART:` → Step 0.3.
   - **An answer after the start still counts.** The user answers the PC
     question minutes later, or changes their mind: record it the same way
     (`--source=answer --quote="<their words>"` — of two words of the user the later one counts).
     "PC anlassen" stops a waiting shutdown watcher by itself
     (`watcherCancelled`), and every running burn follows the decision at
     its next gate call (`retarget`).

   From the start on the autonomous lockout holds: no further question.

## Step 2 — Queue, targets, state

**Read `{PLUGIN_ROOT}/skills/do-run/modes/burn/deep-knowledge/burn-scheduler.md` first.**

1. **The queue is only the start.** Split the user's prompt
   (`.claude/run-task.md`, verbatim) into landable tasks — P0, source
   `prompt`. That is all the queue needs: the rounds that follow are found
   by the conveyor (`refill`), from the prompt's direction outward. No task
   source is asked and none is collected up front. An empty prompt ("burn"
   alone) is a valid start — the queue is `[]` and the first round asks what
   this project needs most.

   ```json
   { "id": "t1", "task": "…", "size": "S|M|L", "priority": "P0",
     "mechanical": false, "source": "prompt", "files": ["src/a.js"] }
   ```

   - **Landable** — one coherent commit, its own targeted tests green,
     meaningful without any later task. Split anything larger. This is what
     makes a limit cost at most the unfinished part of one task per lane.
   - **Size** — `S` / `M` / `L`, a coarse class the gate uses for the budget
     and window fit. Not a token estimate.
   - **Files** — the files a task will touch; the gate never runs two tasks
     on the same file at once.
   - **Depth is assigned by the script:** the user's work takes the run's
     profile, mechanical tasks stay at `standard`.

   A prompt that is about the backlog ("arbeite den Backlog ab") → one
   task per open issue that passes the author trust gate
   (`{PLUGIN_ROOT}/deep-knowledge/issue-trust.md`) and is ready to build,
   milestone order, the issue number in the task text so its commit closes
   it. The router's Backlog answer with "Budget verbrennen" arrives here
   the same way, with its F3 / F4 selection as the start queue (one task per
   selected issue). The burn does not end with the last issue: the rounds
   after it stay in the backlog's direction first.
2. **Write the state:**

   ```bash
   burn-plan.js init --queue=@<queue.json> --slug=<slug> --integration-branch=burn/<slug> \
     [--horizon=<reset|N>] [--reserve=N] [--week-target=N] [--week-hard] [--resume-auto=off]
   ```

   (`burn-plan.js plan --queue=@<queue.json>` prints the same plan without
   writing anything.) `init` takes the PC and hardness decisions from the
   burn activity, derives the keep, the horizon, the profile and the lanes,
   and arms the resume policy by itself. It refuses while an open run exists
   (`open-run-exists`) — that is Step 0.5's case, not a reason to `--force`.
   `usage-unknown` → the reading failed, which says nothing about the
   budget: call `mcp__plugin_devops_dotclaude__get_usage` once (it reads the
   usage afresh) and run `init` again. Still refused, or `no-budget` /
   `reset-imminent`: there is nothing to burn right now — say so in one
   line (with `no-budget`: the week is at {100 − plan.remainingPct} %, and
   {plan.keepPct} % stay for the user's own week) and run the prompt as a
   normal autonomous run instead.
3. **Say the start line** — `startLine` from `init`, word for word, as the
   one thing the user reads before leaving: what gets filled, how far the
   week goes and why, when it ends, what happens to the PC.
4. **PC goes off** (`target.pc: "off"`) → `node
   "{PLUGIN_ROOT}/scripts/bedtime-shutdown.js" start --cap-min
   <watchdog.shutdownCapMin>` now, not at the end: the detached watcher
   powers the PC off once no session works any more and no burn waits for
   its window, and it survives this session being cut off. It is one watcher
   per PC — a second burn session only extends its cap.
5. **Watchdog** — `watchdog.action: "guard"` (the PC stays on) → nothing to
   register: `init` armed the burn guard. It looks every `everyMin` minutes
   whether the run still lives, leaves a beating run alone however long it
   takes, and starts a dead one again (`scripts/burn-guard.js`). Any other
   action → `autonomous-watchdog.js register "<flag path>" <watchdog.hours>
   <watchdog.action>` (autonomous Step 4d, with these values instead of its
   8 h).
6. **Keep the PC awake** while the burn runs, where the app offers it
   (`mcp__ccd_host__request_keep_awake`); without the tool, go on.

## Step 3 — Run: the autonomous frame with the conveyor

Switch to autonomous mode (`modes/autonomous.md`, same skill — no new Skill
call) with the composite prompt from
`{PLUGIN_ROOT}/skills/do-run/modes/burn/deep-knowledge/composite-prompt.md`.
Under burn the frame runs like this:

| Autonomous step | Under burn |
|---|---|
| Step 0.7, Step 3 (permission audit and priming) | as written |
| Step 2 (its questions) | answered: implement, desktop free, `$SHUTDOWN=no`, `$AUTO_RESUME=no` — shutdown and resume belong to the burn (Step 2 above, the gate's own crons) |
| Step 4 (start gate) | never opened: Step 1 was the gate and its minute is over. A failed priming is logged as an open point, the run starts. |
| Step 4d / 4e / 5.0 | 4d is Step 2.5 above; no 4e resume cron, no 5.0 fail-safe timer — a timer on the first window's end would cut the burn in half |
| Step 5 | auto-agents with **`--burn=<project root>/BURN-STATE.json`** — the conveyor in `{PLUGIN_ROOT}/skills/auto-agents/SKILL.md` § Burn conveyor. The plan is never re-derived in the run; the gate re-sizes it at every call. |
| Step 6.5, Step 7 | as written; the report carries `state finish`'s `report` text. The closing card follows § Ending green below: `ready` turns 🟩 by itself; the unshipped burn branch alone opens no Abschluss page (7b) |
| Step 8 | only 8c (the done flag). The PC is the shutdown watcher's. |

## Ending green

The sidebar shows 🔥 in place of ⏳ while the burn runs (code, nothing to do:
`hooks/lib/burn-state.js` `burnPhase`, `session-title-scheme.md` § Burn).
The user is away, so **about nine in ten burns end 🟩** — or 🟥 when the run
failed — and only the rest on 👉. The closing `ready` card turns 🟩 by itself
(heading `done-burn`, state Committed) when it carries no mandatory step and
nothing pending; every `open` point, required `userTest` / `userFinalTest` or
requirement waiting on the user turns it back to 👉. So, while working and at
the card:

- **Decide what Claude can decide.** A naming, an approach, a scope cut, a
  fix with two sound options: pick, log the choice as a `›` line or a report
  point, move on. Never `open`.
- **Product proposals are report text**, never `open`, never a question.
- **`userFinalTest` only for what no automation can check** (a packaged app
  without takeover, a real third-party account); work that is verified anyway
  and only invites a look gets `optional: true`.
- **👉 only when the user must act:** a web hand-off (API key, login, OAuth,
  terms → `auto-guide` when they are back), a credential or secret, a
  destructive or irreversible step outside the guardrails, or a decision that
  changes the user's goal. Name it as the one `open` point.
- **🟥 when it failed:** nothing landed, the gate aborted, or red tests the
  burn could not fix → the `aborted` card, not a question.
- The open ship is no step of the user's: the card offers it, the heading
  says so (`Burn fertig — alles gelandet, Ship wenn du willst.`).

## Rules

- **NEVER auto-trigger** — only `/do-run burn` (or legacy `/run-burn`) or the router's "Budget verbrennen" tick
- **The limits are the job** — the burn ends on the gate's `finish`
  (`week-target`, `horizon`, `week-reset`, `nothing-left`, `user-ended`),
  never because the prompt is done, the queue is empty, or it "feels like
  enough". An empty queue is the gate's `refill`.
- **The end of the burn is not the end of the order** — what `finish` names in
  `leftover.order` is the user's own work and is built afterwards as a normal
  run (conveyor step 6); `leftover.held` (an upper limit for the week) is
  listed, not built; `leftover.proposals` are report text.
- **The script decides, the model executes** — targets, plan, spawn, refill,
  window, fit, resume action and prune safety come from `burn-plan.js`;
  never compute or override them by hand.
- **One question, in text, one minute** — Step 1, and only what is open.
  Never a dialog that could hold the autostart. After the start: none.
- **The PC decision is one per evening and PC** — asked by the first burn
  session, read by all others, followed by runs already going (`retarget`).
  The user's later word replaces an earlier one, also after the start.
- **Other sessions first** — a session that is working and is not a burn gets
  the rest of the window; the gate holds the burn (`foreign-priority`) only
  when the budget cannot carry both. Burn sessions share the lanes.
- **Value, not motion** — a round's tasks must clear the floor in
  `burn-refill.md`; product decisions become proposals in the report, never
  tasks. When every source and the wide last call are empty, the burn
  ends (`nothing-left`) — never on one quiet round.
- **Depth first, then lanes** — every task of the user's runs at the run's
  profile; the gate adds the lanes it takes to fill the window, and takes
  them back when the target is near.
- **Never downgrade a model for cost** while the burn is on — overrides go
  upward only. Mechanical tasks simply never get the upgrade.
- **Every task lands on its own** — checkpoint commits while working, then
  commit → targeted tests → merge → push, per task.
- **Push the integration branch, never main** — non-force, no PR, no ship.
  A session working on `main` itself merges there but does not push, and a
  repo without a remote merges locally (`state land --pushed=false`).
  This is the one push exception in `autonomous-execution.md` § Safety
  Guardrails; the router's single ship after the run (Q2 "Ship automatisch")
  is not part of the conveyor.
- **Respect autonomous guardrails** — burn amplifies depth and throughput,
  not permissions.
- **A limit stop is never burned through silently** — a manual nudge asks
  (Step 0.6), an automatic resume follows the run's policy, a weekly reset
  ends the burn.
- **BURN-STATE.json after every transition** — through `burn-plan.js state …`
  only; it is the only thing that survives a hard stop.
- **Never prune a burn worktree without `burn-plan.js prune-check`** — exit 0
  only when the branch is merged AND the worktree is clean.
- **The user's prompt always wins** — found work never runs ahead of it.
- **End 🟩 (or 🟥), 👉 only when unavoidable** — § Ending green.
