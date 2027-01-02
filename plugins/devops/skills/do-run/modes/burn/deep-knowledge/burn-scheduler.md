# Burn Scheduler — Targets, Lanes, Refill, Window, Durability

Read this at the start of `/do-run burn` Step 2. It explains the rules that
`{PLUGIN_ROOT}/scripts/burn-plan.js` implements — the script is the source of
truth for every number; this file is the why. Nothing here is computed by
the model.

## Why this file exists

**A burn has one job: use up the limits** — every 5-hour window to its end,
and the week down to what the person still needs. The prompt is the
direction the work takes, not the size of the job.

Three versions got here:

1. "Always the maximum agent count, never idle": spend rate up, nothing
   landed when the limit hit.
2. The #335 redesign and the 2026-09-25 audit: depth before breadth, every
   task lands on its own, the arithmetic moved into `burn-plan.js`. Durable —
   and far too careful: the run ended when the prompt's queue was empty, the
   window stopped at 92 %, a start gate refused runs that "a normal run
   spends anyway", and four questions stood before the first task. A friend's
   short prompt used 10 % of one 5-hour window and stopped (2026-12-06).
3. This one: the limits are the targets, the queue is only the start. When
   the queue runs short the gate asks for the next round of work in the
   direction the user set (`refill`), until a target is reached. What made
   version 2 durable — per-task landing, checkpoint commits, salvage, the
   resume cron — is what makes it safe to go to the limit.

## The targets

Two numbers, derived once at `init` and stored as `state.target`:

- **The 5-hour window** (plans that have one): a task starts while its whole
  projected run stays at or below 99 %; below 95 % a small task still starts
  when no projected run fits; from 97 % the window counts as full and the
  run pauses until its reset. A hard limit stop inside a window is possible
  and recoverable — it is not a failure.
  **To the limit (#1401):** these caps (99 / 95 / 97) apply only while a
  working non-burn session is present or no OS-level resume trigger is armed.
  With no `foreign` session and a live trigger (`burn-activity.js arm-resume`, job name `burn-resume*`, fire time at most 6 h ahead, spent once it fired
  — a scheduled job no model owns, armed before the limit, one owner per PC in
  `burn-activity.json`; it counts only while the job is registered) the gate
  lets the window run to 100 % (`env.osResume`); the shutdown watcher owns
  the PC-off end, checkpoint commits and `resume-check` the state.
  The trigger is armed by `burn-activity.js arm-resume-os --session=<id>`
  (once per window, before the first spawn; `--at` defaults to the reset in
  `usage-live.json`): it registers the one-shot job `burn-resume-<pc>`
  through `lib/scheduler.js` (`kind: "once"`: Task Scheduler on Windows, a
  dated crontab line on Linux/macOS; any other platform records nothing, so
  the caps stay), a few minutes after the reset, then records it. A second
  session reuses the owner. At fire time `scripts/burn-resume.js` relaunches
  `claude -p "BURN_RESUME: …"` in the project of every burn session that
  stopped beating (no-op when none), drops the record and removes the job; a
  failed relaunch is tried again every 10 minutes, three times. The week
  then keeps only the pace need (`target.keepToLimitPct`, no fixed 5 %); a
  week that resets at the horizon always keeps just the 1 % floor (#1400).
- **The week's keep** (`keepPct`): what the burn leaves untouched.
  - The user named a weekly target (`--week-target=N`) → exactly 100 − N, also
    for a run to the limit (with `--week-hard` their own tasks stop there too); wins over the rules below and `--reserve`, and
    ends with that week.
  - The user said "alles" (`hardness: all`), or the week resets before the
    burn ends → nothing but the reading's own 1 %.
  - Otherwise: the person's own pace this week (earlier burns taken out —
    the ledger beside the usage file), over the hours that follow the burn —
    no margin on top, a week that ends short of its limit is what a burn is
    there to prevent; at least 5 %. On a plan **without** a 5-hour window
    nothing else brakes a burn, so early in the week an even share of the
    week counts as needed and fades as the week's own numbers come in.
- **The horizon** (`horizonAt`): when the burn ends by itself. PC stays on →
  none, it runs until the week is at its keep. PC goes off → the last
  5-hour window that resets within 11 hours (no window: 8 hours). `--horizon`
  (`reset`, or hours) overrides; never later than the weekly reset. A time
  shown to the user carries its reason (`horizonWhy`, in `brief` also
  `horizonHours`) in the same sentence.

`init` prints the one `startLine` that names all of it; the user can
overrule it with a word ("alles leer", "PC bleibt an", "bis zum Reset").
The PC decision belongs to the evening, not to one run: a run that started
before another session asked — or before the user answered after all —
follows the answer (`retarget` on the gate's result; `on` cancels the
shutdown watcher, `off` starts it). A `--pc` given to one run is that run's
alone and is not moved (`pcFixed`).

## The two spend dimensions

| Dimension | Spends by | In-flight unlanded work | Loss on hard stop |
|-----------|-----------|-------------------------|-------------------|
| **Depth** | Opus instead of Sonnet, a redteam pass, a higher tool-call ceiling | unchanged | the unfinished part of one task |
| **Breadth** | More lanes working different tasks at once | grows with lane count | one unfinished part per lane |

Depth first — and then as many lanes as the target needs. Breadth is no
longer the last resort: a window that would end half empty is the failure.

## Depth profiles

| Profile | Opus for | Extra pass | Tool calls | depthFactor |
|---------|----------|------------|------------|-------------|
| `standard` | per `agent-orchestration.md` § Model & Effort Defaults | — | 15–30 | 1.0 |
| `deep` | builder, designer | redteam on the task diff | 30–45 | 1.5 |
| `max` | deep + qa | redteam on the task diff | 45–60 | 2.0 |

The first version's per-task **PO review** and **second QA** are gone: the
second QA re-ran what the first had verified, and a PO weighs trade-offs that
nobody decides while the user is away. The frontmatter effort stays: the model,
the pass and the ceiling are what change.

Mechanical tasks (lint, rename, import sort, dependency bump) and start-queue
filler (P3–P5) always run at `standard`. The user's prompt and what the
refill rounds find take the run's profile — after the first queue they are
the burn's actual work.

## When the option is offered — `offer`

Q4 shows "Budget verbrennen" when, at the user's own pace this week
(`used % ÷ elapsed hours`, at least 12 h elapsed), at least 10 % above the
reserve would expire unused. The literal `burn` argument needs no offer. A
Claude Project thread is never offered it (#1261).

## Deriving the plan — `plan` / `init`

1. **Keep** — from the target. Nothing burnable above it → `no-budget`.
2. **Profile** — `max`; `deep` when less than 10 % is spendable, or when the
   prompt's own tasks fit the budget at deep but not at max.
3. **Lanes** — what it takes to reach the target in the time there is: with
   a window, the rest of the window by its reset (planned 25 % faster than
   the estimate says); without one, the burnable week by the horizon. Clamped
   to `LANE_CAP` (4); every burn session on this PC plans for its share, and
   together they never run more than 6 lanes.

A burn never refuses for being "not worth it", and never for an empty
queue: `uplift` (budget ÷ the prompt's cost at standard depth) is only
reported. The refusals left: `usage-unknown`, `no-reset-time`,
`reset-imminent` (< 30 min to the weekly reset), `no-budget`. An unreadable
usage at `init` is read again once (`get_usage`) before the run falls back
to a plain autonomous one.

Estimates: a standard lane spends `laneHourlyPct` of the weekly budget per
hour, a task costs `unitCostPct × size weight (S 1 · M 2.5 · L 5) ×
depthFactor`. Defaults are set for Ultra and scaled by plan capacity (Max
5x ×2, Pro ×10). After every finished run `state finish` records one sample
of each, normalized to standard depth, in `~/.claude/burn-calibration.json`;
from three samples on, the median replaces the default. Within a run the
gate also corrects upward when the reading shows the tasks cost more than
estimated (at most 3×). Usage numbers are account-wide — another session's
spend makes the samples more conservative, never less.

## The gate — before every spawn

`burn-plan.js gate` decides and claims (the task moves to `inFlight` before
the agent starts). Order:

1. Finished → `stop`. Paused → `wait` (`reason: paused`): the run waits
   for its window and its resume crons bring it back — `state finish` refuses
   a paused run. Drained → `wait` until the lanes are empty, then `finish`.
2. **Horizon** passed → drain (`horizon`): the time the burn was given is
   over, the PC goes off.
   A window pause that would end at or after it finishes the run the same way
   (not for a week-reset horizon: queued work goes on after the reset).
3. **Usage unreadable** (scraper down, cache served, stale) → `hold` twice
   (each call retries the refresh). From the third on: **blind mode** — one
   lane, at most half of what was spendable at the last reading, every
   estimate counted 1.5×, the 5-hour window capped at 92 %, refill rounds
   only for small tasks; when that allowance is used up → drain
   (`usage-unknown`). Blind mode still honours the checks that need no
   fresh number: a passed week reset drains, and while the 5-hour window of
   the last reading has not reset, a task that would overrun it pauses until
   that reset — the projection adds up every blind task claimed since that
   reading; the same holds for an empty queue behind a full window (a pause
   until the reset, not the end of the run). A fresh reading ends blind
   mode. Caution lives here and only here: going to the limit needs a number.
   A `hold` or a `wait` for a round with nothing in flight carries a
   one-shot `retryCron` — nothing else would call the gate again.
4. **Week reset** since the start, burn on → drain (`week-reset`): the budget being
   burned is gone — checked with or without a usage reading.
5. **Week at its keep** → drain (`week-target`).
6. **Lanes** — re-sized to reach the target at every call, from the window
   rate measured in this window's readings (fallback: weekly lane rate × 10).
   `adjusted` on the result says so.
7. **Pick** the first queue item (priority order) that fits
   - the week above the keep,
   - the **5-hour window** (its whole run, with every busy lane, at or below
     99 %; a window under 10 % takes any task, so a task bigger than a window
     cannot wait forever),
   - no file of a task in flight.

   A free lane takes a queued task first.
8. **Refill** — nothing to pick and fewer queued tasks than lanes → `refill`:
   the next round of work is asked for *before* the lanes run dry
   (`queue-short`), with the largest task size that still fits (`sizeHint`).
   See below.
9. **The window is the limit** — no projected run fits: below 95 % a small
   task still starts (`windowOverrun`), or a round for small tasks is asked
   (`window-rest`). From there → `wait` while lanes are busy, then
   **`pause`** — never an end: the run stays resumable after the reset. With
   auto-resume armed the result carries two one-shot crons, the window reset
   + 15 min (`resumeCron`) and 45 min later (`resumeCronRetry` — the first
   may fire into an account that is still limited); arm both and record
   `burn-plan.js state resume-cron --for=<resumeAt> --job=<id>`. Without it
   (`resumeCron: null`) the run waits for the user's next prompt.
10. A new 5-hour window since the last resume cron → `rearmResumeCron` on
    the result: arm it the same way, so a hard stop in this window is
    resumed too. There is no recurring tick: every cron is one-shot.
11. **Nothing left** — the queue is empty, every source came back empty
    since the last find, and so did the one wide **last call** to the user's
    goal (`lastCall`) → drain (`nothing-left`). The burn does not invent
    work to hit a number, and it does not give up on one quiet round.

## Refill — where the work comes from after the prompt

The start queue is the prompt, split into landable tasks — nothing else.
Everything after it is found by rounds, one generator per round, in the
order of the ladder:

`intent · backlog · intent · audit · harden · intent · sessions · polish`

`intent` — what the user would want next in the direction of the prompt,
built on what the rounds before landed — comes back after every other
source. What each generator does and the value floor a found task must pass:
`{PLUGIN_ROOT}/skills/auto-agents/deep-knowledge/burn-refill.md`.

- A round is one read-only background agent; the lanes keep working. Its
  answer comes back with `state enqueue --round=<round>` — also when it is
  empty. A late report of a round that was given up adds its tasks and
  closes nothing; tasks for a run that ended with nothing left bring it back.
- A source that came back empty is skipped until some round finds something
  again; a source whose tasks mostly fail (≥ 3 ended, more failed than
  landed) is benched for the run. A round that never reports (its agent died
  with a limit) is given up after 60 min and its source is asked again — a
  missing answer is not an empty one. From the second lost round in a row a
  lost round counts as empty, so a night of dying rounds still ends.
- When every source is empty, one more round goes to `intent` with the wide
  brief (`lastCall: true`, `burn-refill.md` § Last call). A find opens all
  sources again; only its empty answer is `nothing-left`.
- A decision that belongs to the user (a product direction, something
  irreversible) is never queued: it is stored as a **proposal** and printed
  in the report.
- Every 4 landed tasks the full test suite runs before the next round
  (`qaFirst`); a red run's fix goes ahead of everything found.

## Other sessions

`burn-plan.js gate` reads `~/.claude/burn-activity.json`
(`scripts/burn-activity.js`) — who else burns on this PC, who else works:

- **Other burn sessions** share the job: each plans for its share of the
  window and the week, lanes add up to at most 6 across all of them, and the
  window rate is measured over everyone's busy lanes.
- **Sessions that do not burn and are working** go first, always. Each one
  (at most three counted) is kept a standard lane for 1.5 hours — of the
  window (at most 40 %) and of the week. The burn keeps going up to that
  line; only when the line is reached does it `hold` (`foreign-priority`,
  retry in 5 min, a one-shot `retryCron` when nothing is in flight) and take
  the rest once they are done. A burn never pauses for a session that is
  merely open.
- **The PC question** is asked once per burn activity on the PC — the first
  session asks, the answer is stored there and every other burn session
  reads it; no answer within a minute counts as "PC ausmachen"
  (`modes/burn.md` Step 1). Yesterday's activity decides nothing today. Of
  two explicit words of the user (`answer`) the later one counts, and "PC
  anlassen" stops a watcher that is already waiting (`burn-activity.js pc`);
  a phrase that only implies the PC (`preset`: "gute Nacht", "bin gleich
  wieder da") never replaces an explicit word and stops nothing. One shutdown
  watcher per PC (`bedtime-shutdown.js`) waits for every burn and every
  working session; the external watchdog fires only after the watcher's cap.

## Landing protocol — the conveyor

Every queue item is an **independently landable unit**: one coherent commit,
its own targeted tests green, meaningful without a later item. Per task:

1. `gate` → `spawn`: the agent works on `burn/<slug>-<role>-<n>` in its own
   worktree. `burn-plan.js state agent <id> --agent-id=<id> --agent=<role>
   --branch=<b> --worktree=<w>` right after the spawn — the agent id is what
   lets a cut-off agent be continued with its context.
2. **Checkpoint commits while working** — the rule every implementing agent
   follows (`{PLUGIN_ROOT}/deep-knowledge/commit-conventions.md` § Checkpoint
   commits), here as `wip(burn): …`; the orchestrator records them with
   `state checkpoint <id>`. The first version's "commit before returning"
   saved nothing: an agent killed by a limit never returns.
3. Passes per profile — `redteam` reviews a substantive task diff; a
   high-severity finding goes back to the implementing agent once.
4. Targeted tests for the changed modules only.
5. Merge the sub-branch into `burn/<slug>`; `git push -u origin burn/<slug>`
   (non-force, no PR, no ship — `autonomous-execution.md` § Safety
   Guardrails). No remote, or the integration branch is the session's own
   `main` → the merge stays local and `state land` gets `--pushed=false`. `init` and `state integration` refuse `main`, `master`, `trunk`,
   every remote's default branch (under any spelling — `Main`, `heads/main`,
   `refs/heads/main`) and the parent of a sub-branch session as the integration branch, and a salvage never
   commits onto them — unless the session itself works on that branch (no
   feature branch, by necessity). From a feature branch, `main` is reached
   only through `/do-ship`.
6. `burn-plan.js state land <id> --sha=<sha>`.
7. `gate` for the next task.

## Lane mechanics

- `foreground: true` (one lane) → spawn in the foreground; more lanes →
  `run_in_background: true`, and only one merge at a time.
- **Never remove a burn worktree without `burn-plan.js prune-check
  --branch=<b> --worktree=<w>`** — exit 0 only when the branch has nothing the
  integration branch lacks AND the worktree is clean AND the worktree's HEAD
  is contained in the integration branch. Unknown is keep: no branch, an
  unreadable `git status`, a detached or moved HEAD → exit 1. `git merge-base
  --is-ancestor` alone called a worktree with no commits "safe" while it held
  the only copy of an agent's uncommitted work.

## Resume after a limit stop

A hard stop (5-hour or weekly limit, crash) leaves `status` running or
paused and the tasks in `inFlight`. Who decides what happens next:

| Entry | Who | Choice |
|-------|-----|--------|
| The user types after the stop (same session) | `prompt.burn.resume` → one question | **Burn fortsetzen** (recommended) · Burn abschalten · Run beenden |
| Another session opens the worktree of a quiet run | same hook, once per session | same question |
| `/do-run` in a new session | router Step 2 | **Mit Burn fortsetzen** (recommended) · Ohne Burn fortsetzen · Run neu starten |
| `/do-run burn` into an open burn | router Step 1 | continue, no question |
| `BURN_RESUME:` (window cron) / `AUTONOMOUS_RESUME:` | hook, no question (user away) | the run's policy — **continue**; **off** for a burn somebody switched off; **end** for a run that is winding down (ended by the user, horizon, week) — a cron never brings it back |
| `BURN_TICK:` into a burn that was not stopped | hook, no question | one gate call (`[burn-tick]`) |
| A burn cron into a finished run | hook (`[burn-closed]`) | nothing — `resumed` refuses a finished run |
| Any entry after the weekly reset | `resumed` | burn **off**, whatever was asked |

`burn-plan.js resumed --trigger=… --choice=…`:

- **continue** — profile and lanes are re-derived from the **current** usage
  against the run's own targets (keep and horizon stay as decided at the
  start); nothing burnable left above the keep, or a weekly reset, falls
  back to off (`why`). A round that was out when the limit hit is asked
  again. An unreadable usage is no reason to switch off: the burn stays as
  it was (`why: usage-unknown`) and the gate's hold takes it from there.
  A burn that is off — the user's choice, a weekly reset — is switched on
  again only by the user's own "Burn fortsetzen", never by a cron
  (`why: burn-off`), and then with targets derived for the week it is in.
- **off** — the burn stops, the run does not: the prompt's open tasks finish
  at standard depth on one lane, no more rounds; found tasks and start-queue
  filler move to `skipped`.
- **end** — drain: finish what is in flight, report, card.

Then `resume-check --apply` for the in-flight tasks: a dirty worktree is
salvaged as a `wip(burn):` commit on its own branch (a refusing pre-commit
hook → `BURN-SALVAGE-<id>.patch`; hooks are never skipped). Secret-shaped
files (`.env*`, keys, certificates, credential and token files — matched
case-insensitively) never enter the salvage, even when the agent had already
staged them; a failed `git add` salvages nothing and says so. The filter also
catches real source files that happen to be secret-shaped (a `secrets.ts`, a
committed `.npmrc`): `salvageWorktree` returns every path it left out as
`excluded`, carried onto the requeued task and into `resume-check`'s printed
actions, so the requeue is never silently missing files. Every `gate`/`state`
write holds `BURN-STATE.json.lock` — written with the holder's PID and
timestamp, taken over once that PID is dead or the lock is older than
`LOCK_STALE_MS`, and only by renaming the stale lock to a unique name first
(the loser of that race retries instead of also holding it) before creating a
fresh one with `wx` — so parallel calls never claim one task twice and a
holder killed mid-lock is never stuck blocking every waiter for the full
stale window. Then
`continue-agent` (same session, agent id known → `SendMessage`, context
intact) · `merge` · `requeue-with-branch` (a fresh agent continues the wip
branch — it re-reads, it does not redo) · `requeue`.

## The report — `state finish` / `report`

`state finish` records the calibration sample and what this burn took from
the week (the ledger the next burn's keep reads — the stretch of the week
each run saw go by, so two burns of one night count once), and prints the burn's own
account: spend and windows, what landed by source (the user's goal first,
upkeep after), what failed, the proposals nobody decided, and why it ended —
`week-target`, `horizon`, `week-reset`, `nothing-left`, `user-ended`,
`usage-unknown`. That text goes into the run's report and card as it is.

## BURN-STATE.json (v2)

Written only through `burn-plan.js`, atomically, after every transition.
Project root of the run's worktree; git-excluded (`/BURN-*`, autonomous Step
3c).

```json
{
  "version": 2,
  "slug": "burn-2026-12-06-2310",
  "integrationBranch": "burn/burn-2026-12-06-2310",
  "status": "running | paused | draining | finished",
  "burn": { "active": true },
  "profile": "max", "lanes": 2, "laneCap": 4, "reservePct": 5,
  "target": { "pc": "off | on", "hardness": "expiring | all", "keepPct": 12, "keepWhy": "pace", "horizonAt": "…", "horizonWhy": "windows", "priorBurnPct": 0 },
  "refill": { "enabled": true, "round": 3, "emptyStreak": 0, "emptySince": [], "pending": { "generator": "intent", "round": 2, "at": "…", "sizeHint": "M" }, "landedSinceQa": 2, "lastQa": null, "history": [] },
  "proposals": [{ "text": "…", "options": ["…"], "why": "…", "generator": "intent", "at": "…" }],
  "plan": { "requiredPerHour": 3.1, "uplift": 6.7, "reservePct": 12, "remainingAtStart": 60, "remainingAtFirstStart": 60, "startedAt": "…", "firstStartedAt": "…", "planName": "Max 20x", "estimates": {} },
  "weekResetAt": "…",
  "sessionId": "<CLAUDE_CODE_SESSION_ID>",
  "resume": { "auto": "continue | off", "autoArmed": true, "cronFor": "…" },
  "budgetAt": { "remainingPct": 58, "sessionPct": 41, "checkedAt": "…", "sessionResetAt": "…" },
  "readings": [{ "at": "…", "weeklyRemaining": 58, "sessionUsed": 41, "lanesBusy": 2 }],
  "holds": 0, "blind": null,
  "queue":    [{ "id": "r3-1", "task": "…", "size": "M", "priority": "P2", "source": "refill", "generator": "intent", "why": "…", "files": [], "branch": "…(after a requeue)" }],
  "inFlight": [{ "id": "t4", "profile": "max", "agent": "builder", "agentId": "…", "sessionId": "…", "branch": "burn/…-builder-4", "worktree": "…", "checkpoints": 3 }],
  "done":     [{ "id": "t1", "sha": "abc1234", "pushed": true, "profile": "max", "claimedAt": "…", "landedAt": "…" }],
  "failed": [], "skipped": [],
  "drained": false, "drainReason": null, "pause": null,
  "lastResume": { "at": "…", "trigger": "manual", "requested": "continue", "applied": "continue", "why": null },
  "events": [{ "at": "…", "type": "claim | land | requeue | refill | enqueue | lanes | hold | blind | retarget | drain | pause | resumed | …" }],
  "heartbeatAt": "…"
}
```

A v1 file (no `status`) is still recognized as an open run by the router and
the hook; `resumed` upgrades nothing it does not need. A run with refill on
and the burn active is open even with an empty queue — the next round fills
it (`burn-plan.js status` → `open`).

## Dry runs — `burn-plan.js simulate`

`node burn-plan.js simulate --all --text` plays whole burns against a
synthetic account — weekly budget, rolling 5-hour window, other sessions
spending in parallel, a scraper that goes blind — with the real decision
code, the earlier burns next to this one. No tokens. Scenarios:
happy-path · five-hour-window · weekly-stop-other-session · usage-blind ·
multi-lane-drain · manual-resume-after-limit · window-pause-manual ·
auto-resume-burn-off · tight-budget · filler-heavy · agent-cannot-continue ·
short-prompt (the friend's case: a short prompt fills every window) ·
short-prompt-pc-off · no-window · everything · nothing-left ·
other-session-first, window-to-limit, window-to-limit-foreign. `scripts/burn-sim.test.js`
pins their outcomes; add a scenario for every new failure mode before
changing the gate.
