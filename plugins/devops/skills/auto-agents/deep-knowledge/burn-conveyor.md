# auto-agents — burn conveyor (`--burn`)

Read on demand by `SKILL.md` Step 6, only when the run carries `--burn`
(do-run's burn and backlog modes). Every other run skips it.

The burn's targets — fill every 5-hour window, bring the week to its keep —
and its budget, lane, refill and resume rules are code in
`scripts/burn-plan.js` (rationale:
`{PLUGIN_ROOT}/skills/do-run/modes/burn/deep-knowledge/burn-scheduler.md`).
This loop only executes its decisions — it never counts lanes, estimates a
cost, overrides a model or decides that the burn is done by itself. `B` below
is `node "{PLUGIN_ROOT}/scripts/burn-plan.js" … --state=<the --burn path>`.

**The loop ends only on `finish`, `pause`, `stop`, or a `hold` with nothing
in flight.** An empty queue is not an end: the gate asks for the next round
(`refill`). A landed prompt is not an end either — the limits are the job.

1. **`B gate`** → one JSON decision:
   - `spawn` — the task is already claimed. Spawn one agent for it: role by
     the task, `model` from `models[<role>]` when present, the Autonomous
     directive, the tool-call ceiling `toolCalls`, the task's `branch` when
     it resumes a wip branch (and its `salvage` patch to apply first), and
     the checkpoint rule every implementing agent gets
     (`{PLUGIN_ROOT}/deep-knowledge/agent-orchestration.md` § Agent Prompt Template, item
     4) with the scope `burn`. `foreground:
     true` → foreground spawn; else `run_in_background: true`. Right after
     the spawn: `B state agent <id> --agent-id=<id> --agent=<role>
     --branch=<b> --worktree=<w>`. A spawn that fails → `B state requeue
     <id>`. Then gate again (another lane may be free). `windowOverrun:
     true` only says the task may be cut off by the window — spawn it all
     the same; checkpoint commits and the resume cron cover the stop.
   - `refill` — the queue runs short and budget is left: find the next round
     of tasks. Read
     `{PLUGIN_ROOT}/skills/auto-agents/deep-knowledge/burn-refill.md` once per
     run and do what it says for `generator`, with `sizeHint` as the largest
     task size. `qaFirst: true` → the full QA run comes first (step 4), then
     the round. The round is ONE background agent, so the lanes keep working;
     its answer goes back with `B state enqueue --queue=@<tasks.json>`
     (`--queue=[]` when it found nothing — that is an answer too, and the
     gate needs it). Then gate again.
   - `wait` — lanes full, a file conflict, the window, a round still out
     (`refill-pending`) or a drain: wait for the next agent completion.
   - `hold` — `reason: "usage-unknown"`: gate again after the next
     completion or in a minute; the gate itself moves to blind mode.
     `reason: "foreign-priority"`: sessions that do not burn are working and
     get the rest of the window first. With agents in flight → gate again at
     the next completion. With nothing in flight → arm `CronCreate` one-shot
     at `retryCron` with the prompt `BURN_TICK: hold`, say "wartet auf
     `foreignNames`" in one line and end the turn; the tick comes back as a
     `[burn-tick]` block that names the gate call.
   - `pause` — the window is full: arm `CronCreate` one-shot at `resumeCron`
     with the prompt `BURN_RESUME: window reset`, a second one at
     `resumeCronRetry` with the same prompt (the first may fire into an
     account that is still limited), then `B state resume-cron
     --for=<resumeAt> --job=<jobId>`. Report "pausiert bis `resumeAtLocal`"
     (`resumeCron: null`: "— mit »weiter« geht es danach weiter") and end
     the turn. A pause is never the end of the burn.
   - `finish` / `stop` — leave the loop (step 5). `reason` says why:
     `week-target` (the week is at its keep), `horizon` (the PC goes off),
     `week-reset`, `nothing-left` (every source came back empty),
     `user-ended`, `usage-unknown`, `queue-empty` (a run without refill).
   - `rearmResumeCron` present on any decision — arm `cron` and `retryCron`
     the same way (`--for=<windowResetAt>`): a hard stop in this window is
     then picked up after its reset.
   - `adjusted` present — the gate changed the lane count; show the plan
     card again (SKILL.md Step 5), nothing else.
   - `retarget` present — the PC decision of the evening changed after this
     run started (another burn session asked): the run follows it. Register
     the watchdog again with `retarget.watchdog` (`hours`, `action`); with
     `target.pc: "off"` run `node
     "{PLUGIN_ROOT}/scripts/bedtime-shutdown.js" start --cap-min
     <watchdog.shutdownCapMin>` (one watcher per PC — this only extends its
     cap). Put `retarget.startLine` into the run log.
2. **On each completion** (one merge at a time):
   `passes` included `redteam` and the diff is substantive → one redteam
   review of the task diff; a high-severity finding goes back to the same
   agent once (`SendMessage`). Then targeted tests for the changed modules,
   merge the sub-branch into the integration branch, then remove that
   sub-agent's worktree and branch right away (see "Remove after merge"
   below), `git push -u origin
   <integration branch>` (non-force; no PR), `B state land <id>
   --sha=<merge sha>`. The push is skipped — the merge stays local, `state
   land` gets `--pushed=false` — when the repo has no remote or the
   integration branch is the session's own `main`: that push is the ship's. The integration branch is never `main`, `master` or
   the default branch while the session works on a feature branch — `init`
   and `state integration` refuse them unless the session itself is on that
   branch; otherwise `main` is reached only by shipping, which is the
   caller's decision (Step 7). A task that cannot be made green → `B state fail <id>
   --reason=…` (or `requeue` when the cause is external). Then gate again.
   **Remove after merge** — once the merge is verified (sub tip is an
   ancestor of the integration branch, worktree clean) the next step is
   `node "{PLUGIN_ROOT}/scripts/integration-check.js" --integration
   <integration-branch> --sub <sub-branch|path> --remove --now`. `--now` skips
   only the ≥30 min idle wait; landed, clean, own-commits, live-session,
   ignored-file and lock checks (a dead pid's lock is lifted) still apply; a
   kept worktree (`kept` in the output) is retried by the Step 7 sweep. Do
   not hand-delete agent worktrees to get around it: the removal obeys the
   shared age/count rule (`autoCleanMinAgeDays`, `autoCleanKeepNewest`; landed
   in the default branch and pushed), a worktree not yet due stays for
   inspection (`kept-for-inspection`) and `ship_hygiene` removes it later.
3. **Before removing any worktree** → `B prune-check --branch=<b>
   --worktree=<w>`; exit 1 means keep it.
4. **Full QA run** — when a `refill` decision says `qaFirst: true`, and once
   after the loop when anything landed since the last one: the whole test
   suite on the integration branch (one `devops:qax`, background). Then
   `B state qa --result=<green|red>`. Red → the fix is the next task, ahead
   of every found one: `B state enqueue --generator=qa --queue=@<fix.json>`.
5. After the loop: `B state finish --status=<COMPLETED|INTERRUPTED|BLOCKED>`
   — it records the run's calibration sample and what the burn took from the
   week, and prints `report`: the burn's own account (spend, windows, what
   landed by source, what failed, what is open). That text goes into the
   run's report and card as it is.

A usage limit that stops this session mid-loop is not handled here: the next
prompt carries a `[burn-resume]` block from `prompt.burn.resume` (question
on a manual nudge, policy on an automatic resume) or a `[burn-tick]` block
(the burn was not stopped — one gate call). Their steps end by re-entering
this loop.
