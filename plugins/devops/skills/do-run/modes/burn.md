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
**at most one question call, within the first minute**, starts by itself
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
to `burn-plan.js plan` / `init`.

## Step 0.3 — Autostart (`BURN_AUTOSTART:`)

The one-minute cron of Step 1 fired: nobody answered. No question, now or
later. Take the defaults for whatever is still open — `burn-activity.js pc
--set=off --source=default` when `burn-plan.js brief` still says `askPc:
true` (an answer another session recorded meanwhile wins by itself), "Sofort
autonom" for the start — and continue with Step 2. The cron arriving while
Step 1's own question is still on screen is exactly this case: the question
counts as unanswered.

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
   | "PC danach aus", "fahr den PC runter", "shutdown", a bedtime phrase ("ich gehe ins Bett", "gute Nacht") | `burn-activity.js pc --set=off --source=preset` |
   | "PC anlassen", "PC bleibt an", "ich bin gleich wieder da" | `burn-activity.js pc --set=on --source=preset` |
   | "alles leer", "komplett aufbrauchen", "bis 100 %", "Woche leer machen", "nichts übrig lassen" | `burn-activity.js hardness --set=all --source=preset` — the week goes down to its last percent |
   | "bis zum Reset", "für N Stunden" | `--horizon=reset` / `--horizon=<N>` for `init` in Step 2 |

   Without a hardness phrase the burn takes what would **expire**: the week
   keeps what the user needs at their own pace until its reset — decided,
   not asked. The start line (Step 2) names the number and the phrase that
   lifts it.
2. `burn-plan.js brief` → `askPc`, `pc`, `peers`, `ifPcOff`, `ifPcOn`,
   `autostart`, `thread`.
   - `thread: true` (a Claude Project thread) → no question at all: the PC
     stays on (`--pc=on`), the resume policy is off (`--resume-auto=off`).
     Go to Step 2.
   - `askPc: false` → the PC decision of this evening exists already (another
     burn session on this PC asked, or the prompt answered it): never ask it
     again. One line: "PC danach: {aus|an} — heute schon entschieden."
3. **What is still open?**
   - the PC question, when `askPc: true`;
   - the start question, only when the prompt leaves a fork that changes
     *what gets built* and that ten minutes with the user would settle
     better than a guess. A detail the burn can decide is not a fork.

   Nothing open → Step 2, at once.
4. **Arm the autostart before asking** — `CronCreate` one-shot,
   `cron: autostart.cron`, `prompt: autostart.prompt`; keep the job id.
   Then ONE `AskUserQuestion` call with the open questions:

   ```
   header: "PC danach"     multiSelect: false
   question: "Soll der PC nach dem Burn ausgehen? Gilt heute für alle Burn-Sessions auf diesem PC. (Ohne Antwort in einer Minute: PC ausmachen.)"
   1. "🔴 PC ausmachen (Recommended)" — Der Burn füllt die 5h-Fenster dieser Nacht bis {ifPcOff.horizonLocal}; dann fährt der PC herunter, sobald keine Session mehr arbeitet.
   2. "🟢 PC anlassen"                — Der Burn läuft weiter, bis die Woche bei {100 − ifPcOn.keepPct} % steht.

   header: "Start"         multiSelect: false   [only with a real fork, named in the question]
   question: "<die Weiche in einem Satz>. Erst kurz klären oder direkt los? (Ohne Antwort in einer Minute: direkt los.)"
   1. "Sofort autonom (Recommended)" — Ich entscheide das selbst und nenne die Entscheidung im Report.
   2. "Erst ~10 Min. klären"         — Wir klären es gemeinsam; ohne weitere Antwort starte ich nach zehn Minuten von selbst.
   ```

   Without a 5-hour window (`ifPcOff.horizonLocal` is then eight hours out)
   option 1 reads "… arbeitet bis {ifPcOff.horizonLocal}; dann …".
5. **Resolve.**
   - An answer → `CronDelete` the autostart job. PC answer →
     `burn-activity.js pc --set=<off|on> --source=answer`.
   - "Erst ~10 Min. klären" → `burn-plan.js brief --discuss` gives the
     ten-minute `autostart`: arm it, then talk. The user's go, or that
     cron, starts the burn; whatever was settled goes into
     `.claude/run-task.md`.
   - No answer → the cron fires `BURN_AUTOSTART:` → Step 0.3.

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
   it. The router's own Backlog answer with "Budget verbrennen" is a
   different run — `modes/backlog.md`: depth per issue, `--refill=off`,
   ended by its last issue.
2. **Write the state:**

   ```bash
   burn-plan.js init --queue=@<queue.json> --slug=<slug> --integration-branch=burn/<slug> \
     [--horizon=<reset|N>] [--resume-auto=off]
   ```

   (`burn-plan.js plan --queue=@<queue.json>` prints the same plan without
   writing anything.) `init` takes the PC and hardness decisions from the
   burn activity, derives the keep, the horizon, the profile and the lanes,
   and arms the resume policy by itself. It refuses while an open run exists
   (`open-run-exists`) — that is Step 0.5's case, not a reason to `--force`.
   `ok: false` otherwise means there is nothing to burn right now
   (`usage-unknown`, `no-budget`, `reset-imminent`): say so in one line and
   run the prompt as a normal autonomous run instead.
3. **Say the start line** — `startLine` from `init`, word for word, as the
   one thing the user reads before leaving: what gets filled, how far the
   week goes and why, when it ends, what happens to the PC.
4. **PC goes off** (`target.pc: "off"`) → `node
   "{PLUGIN_ROOT}/scripts/bedtime-shutdown.js" start --cap-min
   <watchdog.shutdownCapMin>` now, not at the end: the detached watcher
   powers the PC off once no session works any more and no burn waits for
   its window, and it survives this session being cut off. It is one watcher
   per PC — a second burn session only extends its cap.
5. **Watchdog** — `autonomous-watchdog.js register "<flag path>"
   <watchdog.hours> <watchdog.action>` (autonomous Step 4d, with these
   values instead of its 8 h).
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
| Step 6.5, Step 7 | as written; the report carries `state finish`'s `report` text |
| Step 8 | only 8c (the done flag). The PC is the shutdown watcher's. |

## Rules

- **NEVER auto-trigger** — only `/do-run burn` (or legacy `/run-burn`) or the router's "Budget verbrennen" tick
- **The limits are the job** — the burn ends on the gate's `finish`
  (`week-target`, `horizon`, `week-reset`, `nothing-left`, `user-ended`),
  never because the prompt is done, the queue is empty, or it "feels like
  enough". An empty queue is the gate's `refill`.
- **The script decides, the model executes** — targets, plan, spawn, refill,
  window, fit, resume action and prune safety come from `burn-plan.js`;
  never compute or override them by hand.
- **One question call, one minute** — Step 1, and only what is open. After
  the start: none.
- **The PC decision is one per evening and PC** — asked by the first burn
  session, read by all others, followed by runs already going (`retarget`).
- **Other sessions first** — a session that is working and is not a burn gets
  the rest of the window; the gate holds the burn (`foreign-priority`) only
  when the budget cannot carry both. Burn sessions share the lanes.
- **Value, not motion** — a round's tasks must clear the floor in
  `burn-refill.md`; product decisions become proposals in the report, never
  tasks. When every source is empty, the burn ends (`nothing-left`).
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
