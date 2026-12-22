# Agent Orchestration

> **Single-Source-of-Truth for test autonomy decisions:** see [test-autonomy.md](test-autonomy.md).
> This file retains the agent wave model; the QA testing protocol is [agent-qa-wave.md](agent-qa-wave.md), the interactive engagement rules are [agent-engagement-rules.md](agent-engagement-rules.md).

Shared orchestration logic for agent selection, prompting, and wave execution.
Referenced by the auto-agents skill — the single execution path of every
implementing skill (do-run, auto-concept implement, auto-fix, auto-harden,
auto-polish) — and by the do-run modes. *Whether* to spawn at all —
and how many — is decided upstream by the always-on delegation policy in
[agent-proactivity.md](agent-proactivity.md); this file covers the *how* once
that decision is made.

## Agent Selection

Select agents based on domains touched, complexity, and risk:

| Agent | When to include | Wave |
|-------|----------------|------|
| **research** | Topic needs investigation first | 0 (pre-work) |
| **pox** (`Lens:` customer / tech / business) | Elaboration unless the acceptance criteria come from outside — lenses in parallel, then a po synthesis; procedure and gate: [feature-elaboration.md](feature-elaboration.md) | 0 |
| **scout** | Pure locating / sweeps ("where is X?") | 0 (pre-work) |
| **analyst** | Reading WITH a verdict: triage (ready / needs-decision / oversized / already-fixed), diagnose-only, branch triage, cause analysis — never edits, never replaced by an implementer | 0 (pre-work) |
| **builder** | Implementation: business logic, APIs, data models, platform code (`windows-platform.md`), UI components, templates, styling, AI/ML integration. Parallel = one builder per disjoint ownership bundle ("two builders on disjoint files"); a contract-defining bundle goes first (wave 1), its consumers after (wave 2) | 1–2 |
| **designer** | UX/UI decisions, design system, specs | 0 or 2 |
| **qax** | Unit tests, build check, browser-based visual verification | 3 |
| **pox** (`Review:`) | Go/no-go against the acceptance criteria — with `Lens: customer` and qa screenshots for UI/game work | 4 |

### Selection Criteria

- Include an agent only if it adds **concrete value** — not for coverage
- Prefer fewer agents with clear purpose over many with vague roles
- Always include **qax** for any code changes (Wave 3)
- Include **pox** only for feature-level work, not bugfixes or refactoring.
  Its lens agents argue one perspective each and may run on `model: "sonnet"`;
  the synthesis that weighs them keeps opus

### Model & Effort Defaults

Each agent defines `model` and optionally `effort` in its frontmatter.
The orchestrator can override both at invocation time: `model` freely within the
rules below, `effort` only in the cases of § Effort at spawn (Claude Code
2.1.292+; it beats the frontmatter, `CLAUDE_CODE_EFFORT_LEVEL` beats both).
This table is the **source of truth for the `Model · Effort` column** of
every agent card (auto-agents Step 5: `scripts/agent-card.js` for the plan,
`pre.agent.announce` for each spawn) — both resolve `model · effort` from
the frontmatter, a Model cell (the family resolved per run to its newest
release, never a pinned id) and an Effort cell; the `/do-run burn` plan lists
`default → override` per role — keep it in sync with the agent frontmatter.
An override at invocation shows as `default → override` (`sonnet → opus`,
`medium → high`).
One standing override comes from the delegation policy's budget class
([agent-proactivity.md](agent-proactivity.md) § Budget): under
`ask-before-parallel` and `sonnet-only` (unless the user answered "the right
agents"), the opus roles run as `opus · high → sonnet · high` — shown exactly
like any other override — and the prompt's tool-call ceiling (item 6 of the
template) drops to ≤ 10 or ≤ 5. `feature` falls back the same way, with
`effort: "high"` at spawn: Sonnet gives up far more at `medium` than Opus does. `/do-run burn` is exempt (explicit run skill); any other
do-run mode is not, with the ceiling on analysis roles only
([agent-proactivity-details.md](agent-proactivity-details.md) § Budget).

| Agent | model | effort | Notes |
|-------|-------|--------|-------|
| **pox** | opus | high | Strategic decisions — needs deep reasoning |
| **research** | opus | high | Cross-referencing, fact verification |
| **redteam** | opus | high | Adversarial review — inter-wave risk gate |
| **builder** | sonnet | medium | Standard code generation (backend, UI, AI integration) |
| **analyst** | sonnet | medium | Read-only judgment: triage, diagnose, cause analysis |
| **designer** | sonnet | medium | Design specs |
| **qax** | sonnet | medium | Test execution + evaluation |
| **scout** | haiku | medium | Read-only locating and sweeps — replaces Explore (which inherits the session); measured against sonnet · low in `docs/haiku-5-5-scout.md` |
| **feature** | opus | medium | Long autonomous run: elaborates, builds, delegates |
| **rethinker** | opus | high | Code-blind ideation, one lens per agent (do-run rethink only) |
| **concept-author** | opus | high | Writes one auto-concept round fragment from a brief (auto-concept Step 5c only) |
| **concept-watcher** | haiku | medium | Waits for a submission on an open artifact concept page (started only with `concept-artifact.js watch`) |

**Model override rules:**
- Override `model` at invocation for cost control: `Agent({ subagent_type: "research", model: "sonnet", ... })`.
  Pass `sonnet`, `opus` or `fable` — `fable` is an accepted value for upward
  overrides, not only `opus`. `haiku` belongs to `scout` (haiku · medium) and
  to `concept-watcher`, which only follows a fixed loop: Haiku 5.5 matched sonnet · low on locating at about 1/20 of the
  token price, but trails Sonnet 5.5 far on agentic work (Terminal-Bench 4.0:
  39 % vs. 71 %), so it never runs an agent that edits, plans, reviews,
  researches or decides, and never below `medium` (at `low` Anthropic reports
  skipped searches and early stops under long system prompts). Budget
  downgrades never raise: "the 1-agent tier runs on `model: sonnet`"
  (agent-proactivity.md § Budget) lowers an opus agent; a `scout` spawn keeps
  `model: haiku` in every class.
- **Always name the model**, also when it equals the session's — a spawn that
  would inherit it (Explore, general-purpose, `model: inherit`) is refused once
  by `pre.agent.model` (a `subagent_type: "fork"` spawn is exempt: it keeps the
  session model by design, and takes no `model` field — never use a fork for a
  cheaper-model run); the identical retry is the deliberate exception —
  except on a Fable session, where an inherited spawn would run on Fable: there
  the model must always be named.
- **`general-purpose` / `Explore` only when no devops type fits** — the spawn's
  `description` ends with the reason (`… (general-purpose: needs Write outside
  repo)`). Reading with a verdict → `analyst`; locating → `scout`.
- **Effort is chosen by agent**: the cheap tier is a small model at `medium`,
  not a big one at `low` — haiku·medium for locating beats opus·anything;
  reasoning roles keep medium/high.
- **Effort at spawn** — this table is the standing instruction the Agent
  tool's `effort` parameter asks for, and these are its only uses: the
  `feature` fallback above, and `effort: "high"` for a Complex-tier implementer
  bundle on sonnet (long or tricky, yet well specified; it stays on sonnet).
  Never lower a default, never raise one to `xhigh` or `max`: Anthropic reserves
  those for measured gains. A Claude Code that refuses the parameter → spawn
  without it.
- **`/do-run burn` inverts this**: it overrides **upward only** (sonnet → opus)
  per its depth profile, and never downgrades for cost. The overrides come
  from `scripts/burn-plan.js gate` (`models`), applied by auto-agents' burn
  conveyor (`--burn`); mechanical and filler tasks keep the defaults. The
  frontmatter effort stays, an upgraded role runs at `opus · medium`. Its goal is to turn budget that would expire into
  depth-per-task rather than breadth-of-unfinished-tasks. See
  `skills/do-run/modes/burn/deep-knowledge/burn-scheduler.md` § Depth profiles.
- **Implementers stay on sonnet** (`builder`, `designer`,
  `qax` — their frontmatter; `analyst` too): a well-specified bundle (contract given, files
  named, tests known) is never upgraded. `opus` (`fable` see § Fable below) only for
  design-heavy, architecture or ambiguous work (no contract yet, an open
  trade-off, a cross-cutting refactor) — and only in budget class `free`.
  In every other class (Pro always lands there) an implementer is never
  upgraded, also inside `/do-run` and after "the right agents": a smaller
  plan only makes the rule lighter. Unaffected: the opus roles' own
  frontmatter (`pox`, `research`, `redteam`, `feature` — the full-ceremony
  synthesis and the redteam gate keep opus) and `/do-run burn`, which
  upgrades on purpose via `burn-plan.js gate`. Sonnet at `high` is the step before
  an upgrade (§ Effort at spawn). Measured: 86 implementer
  spawns on opus cost ≈ $1,500 per 50 sessions; on sonnet ≈ $300.
- **Fable** (`fable`, Fable 5.2 since 2026-11-09) is never a default and never
  replaces an opus role's frontmatter. An upgrade to `fable` only for
  `rethinker` or architecture work with no contract yet — open-ended work,
  where its lead is large — and only when all hold: class `free`, the
  `[budget]` line carries no `· Fable N% →` gate (FABLE.blockAt in
  `hooks/lib/plan.js`), and the plan includes Fable (Max/Ultra/premium seats;
  on Pro it bills usage credits — never upgrade there). Never `feature` or an
  implementer: on coding Opus leads. `/do-run burn` stays on opus too (its
  cost model and reserve are calibrated on opus; an implementer eval on 3
  real past fixes of this repo, 2026-11-10: Opus·medium and Fable·high both
  passed 3/3, Fable at 4.6× the API cost). Evidence, 2026-11-10:
  Artificial Analysis index Fable·medium 56 vs Opus·high 52 at about the same
  API $/task; a real-repo A/B at medium (52 runs each) Opus 85 % vs Fable 77 %
  at 1.6× cost for Fable; our own 3-task eval of the analysis roles
  (Opus·high vs Fable·medium via API credit, blind judge): Fable won 1
  (material, open-ended budget analysis), 2 ties, at 1.5–2.0× $ per task
  while using 25–60 % fewer tokens (fewer turns) — under the switch bar
  (≥ 2 of 3 wins at ≤ 1.3×), so research / redteam / pox stay opus · high.

### Complexity Tiers

| Tier | Signals | Strategy |
|------|---------|----------|
| **Simple** | Single domain, < 5 files, clear scope | Work directly, no sub-agents |
| **Medium** | 2 independent domains, no cross-deps | 2-3 parallel agents for independent domains |
| **Complex** | 3+ domains, cross-cutting, or high risk | Full agent roster with wave model |

These tiers map 1:1 onto the delegation policy: Simple → Inline, Medium → the
automatic 1-agent / 2–3-agent tiers, Complex → the auto-agents full ceremony,
offered, never auto-started.

**Effort budget per agent** (Step 4 of the prompt template — embed it, scaled to
tier). Anthropic's multi-agent work found over-investment on simple queries to be
a primary failure mode; coding has *fewer* parallelizable parts than research, so
budget tightly:

- **Simple** → no sub-agent; handled inline.
- **Medium** → ~5–15 tool calls per agent, one focused domain, no exploratory sprawl.
- **Complex** → ~15–30 tool calls per agent; beyond that, report a scope-cut or
  sub-split rather than grinding on.

These are guide rails, not hard limits — the point is that an agent which blows
past its budget **pauses and reports** instead of disappearing into a long,
unsupervised tail. Reserve large fan-out (many agents) for genuinely
breadth-parallel work; most coding tasks do not need it (15× token overhead).

### Parallel implementers per wave

The count follows the work, not a fixed number. Parallel **implementers**
(agents that edit files) in one wave:

1. **One agent per disjoint ownership bundle** — a set of files plus the
   interfaces / contracts those files own. Two bundles that touch the same
   interface are ONE bundle. Never give two agents the same file.
2. **A shared contract changes first, serially** — then fan out, and hand the
   finished contract change to every later agent as a note (agents that know
   the concurrent change recover most interference; agents that don't fail
   almost always when one changes a helper the other relies on).
3. **Ceilings** — coupled or feature work: **5** per wave. Homogeneous,
   mechanical units (per-module migrations, per-file fixes) where each agent
   has its own worktree and its own passing tests: up to **10** per wave.
   More bundles than the ceiling → another wave (or bundle them), never a
   wider wave.
4. **Budget class** — `ask-before-parallel` → at most 3 implementers per wave;
   `sonnet-only` → at most 2. An explicit run skill (`/do-run burn`, a ceremony
   yes) is exempt from the budget class and keeps the ceilings of 3. Any other
   do-run obeys it, and *spare the window*, an unattended run or a Claude
   Projects thread (never asked there) means one implementer at a time.
5. **Read-only lens agents** (research, scout, analyst, qa, redteam, po) are not
   implementers: up to ~8 in parallel, limited by cost only — they cannot
   conflict, and more independent lenses keep adding signal.
6. **Fewer wake-ups** — every background completion wakes the orchestrator
   with its full context (measured: 323 wake-ups × ~353 k tokens in 50
   sessions). Prefer one agent per disjoint bundle over many tiny agents;
   work of ≤ ~5 tool calls is done inline, not by a background agent; a
   command that finishes in < ~2 min (a test file, a lint, a build step) runs
   in the foreground, not with `run_in_background`.
6. **Synthesis stays short, verification does not** — every wave with more
   than one implementer ends in the inter-wave gate below: merge, then the
   full test suite. A central check after the merge is what keeps parallel
   errors from compounding; the prose summary is what gets cut.
7. **Priority app or quiet window** — when `~/.claude/governor/state.json`
   has a non-empty `pressure.priority` (a game or other app holds CPU, GPU or
   disk) or a non-empty `pressure.over` (any resource over the 80 % budget),
   or the task names a quiet window ("heavy work only after HH:MM")
   that has not started: at most **one** implementing agent at a time (this
   overrides the ceilings and the budget class). Its brief asks for the tests
   of the touched files only — no full-suite command; the orchestrator runs the
   full suite once per merge, serially. Heavy steps — parallel waves, full
   builds and test suites, installs, engine starts — wait for the window (or
   until `pressure.priority` and `pressure.over` are empty); until then do light work (reading,
   planning, docs, small edits). Never raise the priority of a process Claude
   started. Why: N agents each running the full gate multiply the heaviest
   command by N, and an unthrottled run took a priority app's CPU for hours
   (#1115, #1116). See `load-governor.md` § Orchestration behaviour.

Measured: sessions with ≥ 6 agents cost ~5× in the
main context and compacted 1.9× as often, and 7 parallel "split" frontend
agents on one feature were the expensive pattern — overlapping ownership, not
the count, is what made them so. Evidence: Anthropic agent-teams docs ("start
with 3–5", "three focused teammates often outperform five scattered ones",
one file owner per file), `/batch` (5–30 isolated, separately tested units),
Google/MIT "Towards a Science of Scaling Agent Systems" (independent agents
amplify errors 17.2×, a central verifier 4.4×), "Passes Alone, Fails Together"
(arXiv 2609.25396: interference on shared helpers, recovered by a note about
the concurrent change).

### Delegation smells

Agents belong in roughly 30–70 % of implementation sessions (not 100 %: each
costs a context bootstrap). A long session with none is a smell: the suite run
inline again and again (-> `qax`, background), 10+ files touched (-> offer the
ceremony), a `weiter`/`ship` continuation redoing sweeps inline.

## Wave Execution

Follow the wave model from `agent-collaboration.md`. The execution mechanics below
apply regardless of whether the caller is interactive or autonomous.

### Agent Prompt Template

Every spawned agent MUST receive:

1. **Parent branch name** — for branch inheritance protocol
2. **Task description** — specific to their role, not the full user request
3. **Context from previous waves** — handoff data (contracts, findings, decisions)
4. **Commit instruction** — follow `deep-knowledge/commit-conventions.md`;
   for every agent that writes code, include the checkpoint rule verbatim:
   *"Commit `wip(<scope>): <what>` on your branch after every green sub-step
   and at the latest every ~10 file-changing tool calls — an agent cut off by
   a usage limit never gets to commit at the end. Only on your own sub-branch
   or the session's branch — never above it: while the session is on a
   feature branch, never on main, master or the default branch. No git repo:
   no commits."* (§ Checkpoint commits there)
5. **Interaction directive** — set by the calling skill (see below)
6. **Effort budget** — a tool-call / scope ceiling scaled to the complexity tier
   (see § Complexity Tiers). Counters the "over-investment on simple work" failure
   mode. An agent that hits its budget **pauses and reports** a scope-cut or
   sub-split — it does not silently grind past it.
7. **Stopping criteria** — an explicit "you are done when …" so the agent stops at
   sufficiency instead of polishing endlessly. Endless work is token burn and, in
   autonomous mode, a wedge risk. State the concrete done-signal (tests green +
   contract exported, finding answered, etc.).
8. **Distinct scope boundary** — for parallel agents in the same wave, state what
   each one **owns and does NOT touch**. Vague sub-tasks are the #1 cause of
   duplicate work; two agents must never independently solve the same thing.
9. **Budget class** — the NEWEST `[budget] … → class` line in context and, if
   given, the user's answer (spare / full). Copy the line; never a class or
   percentage from memory — a limit message or plan text from before a
   window reset is not an input (`agent-proactivity.md` § Budget). An agent
   that itself spawns agents (`feature`, `designer`) applies the same model +
   ceiling override; the `[budget]` line is injected on user prompts only,
   never inside a sub-agent, so the parent must pass it down. Inside a do-run
   the parent also passes down that the ceiling binds analysis roles only.
10. **Scope contract** — when a `[claude-strict contract]` block is in context
   (strict mode armed — `deep-knowledge/strict.md`), it goes **verbatim at
   the top** of the prompt, before item 1. The `pre.strict.agent-gate` hook
   refuses a spawn without it. It overrides item 5's "make reasonable decisions
   independently" on the scope axis: decisions cover unnamed attributes only,
   never the deliverable. See `code-defaults.md` § Strict Mode.
11. **Image and file attachments** — every `[Anhang-Datei] <path>` line of a
   note the agent implements (do-batch notes, a concept's note list) goes into
   its prompt verbatim, with the instruction *"Open each attached file with
   Read before you change anything — it shows what the note means."* Also any
   screenshot the user pasted for the task, as its saved path. The `[Anhang]`
   description is a summary, not a substitute: an agent working a UI note from
   the description alone builds what the merge turn understood, not what the
   user showed. In two of four analysed batch runs 11 screenshots reached no agent.
12. **Binding spec and acceptance checklist** — when the work implements an
   approved design (an auto-concept design implement, `step5-process.md`
   § 5b), the prompt carries the parity checklist lines the agent owns and
   the mock fragment paths (`docs/concepts/{name}/rounds/NN.html`) as the
   **binding spec**, with the instruction *"Read every listed round fragment;
   its markup, CSS and keyframes are the spec, not a reference. Report each
   checklist line you own as built with evidence, or as not built with the
   reason."* A prose summary of the decisions never replaces them (#935).
   Geometry lines (selector, measured box at the reference viewport, source
   round) go into the prompt as numbers, copied from `parity.md`, never as
   "bigger" or "like the other element" (#1229).
   Every other auto-concept implement passes the same way: the path of the
   verbatim brief `docs/concepts/{name}/briefs/implement.md` and the
   checklist lines the agent owns, with the order to return an acceptance
   table — item → done / partial / not done → evidence (#1004).
   Each line travels with its source quote (the quote wins; "like X" names X's
   real mechanism with file:line, #1110); a moved role is two lines — B gains
   it, A loses it — and the agent owning A's line removes it (#1111). Rules:
   `step5-process.md` § Every implement.
13. **Browsers never take focus** — scripted browsers run headless, also for a
   real GPU; headed only on request or while the user is away, never activated
   (`browser-tool-strategy.md` § Scripts that start their own browser, #1099).
14. **No process outlives the agent** — the instruction *"Write and change
   files with Write / Edit, never with a shell heredoc or `python3 -` on
   stdin. Before you report, stop every background command and process you
   started (dev servers, test runs, watchers spawned by a hook you ran from a
   temp copy); report 'nothing left running'."* A heredoc that never closes
   keeps its shell waiting for stdin as a child of the session: the Desktop
   app then counts the whole session as running ("läuft noch" on archive)
   while every card says nothing is pending (2026-11-20, a `python3 -`
   heredoc hung for 3 h). Reaping what an agent still left is Step 7 of
   `skills/auto-agents/SKILL.md`.

### Interaction Directives

The calling skill sets the interaction mode for all spawned agents:

| Mode | Directive |
|------|-----------|
| **Autonomous** | "Work autonomously. Do NOT use AskUserQuestion. Make reasonable decisions independently. Document all decisions in your commit messages." |
| **Background** | Same as Autonomous |
| **Interactive** | See § Interactive Mode — Engagement Rules below. Pass the full rule block as the agent's interaction directive. |

### Interactive Mode — Engagement Rules

The full rule block (when to ask, how to ask, what to decide alone, the concept-page cases) lives in [agent-engagement-rules.md](agent-engagement-rules.md). Pass it verbatim as the interaction directive of every agent spawned in interactive mode; the orchestrator follows it too.

### Spawning Mechanics

For each wave:

1. **Spawn agents** — parallel within the same wave, sequential across waves
2. **Isolation** — each agent works in an isolated worktree (`isolation: "worktree"`)
3. **Background agents** — use `run_in_background: true`
4. **Foreground agents** — wait for completion before next wave
5. **Collect results** — gather handoff data before spawning next wave

### Single-Agent Shortcut

If only 1 agent is selected (e.g., just research or just qa):
- Skip branching strategy entirely
- Launch the agent directly with full context
- Autonomous/background: `run_in_background: true`
- Interactive: foreground with inline questions

## Inter-Wave Verification Gate

Cascading errors are the dominant multi-agent failure mode: a wrong contract or a
hallucinated "fact" from one wave propagates unchecked into every wave that builds
on it, and surfaces only at the end — or never. QA at Wave 3 is **too late**; by
then two or three agents have already reasoned from the bad output. Independent
verification before the next consumer is the single most underused reliability
mechanism in multi-agent systems.

**Rule: verify each wave's handoff before the next wave consumes it.** Scale the
check to risk:

- **Low risk** (additive, disjoint files): a lightweight self-check — the
  orchestrator reads the handoff (contracts, signatures, findings) and confirms it
  is internally consistent and matches what the next wave was told to expect.
- **Contract-defining waves** (builder → dependent builder): before spawning the
  dependent wave, validate the contract concretely — types compile, exported
  signatures match the handoff, no TODO stubs where the next wave expects real
  APIs. A mismatch here is exactly what cascades.
- **High risk** (security, migration, breaking change, 3+ dependents): spawn the
  `redteam` agent as an explicit inter-wave gate. It returns concrete file/line
  risks the next wave must fold in **before** that wave starts — not after.

**Red-team rounds: at most 2 per diff.** Round 1 reviews the change, a fix
wave folds its findings in, round 2 re-reviews the reworked diff. Whatever
round 2 still finds is fixed only if it is **high** severity and small;
everything else goes into the result's `open` field as open points — never a
third redteam → fix loop. Three rounds on one restructure took ~2.5 h while the third found only mediums.

Treat a handoff claim as **data to verify, not fact to trust**: a finding like
"the API already returns X" gets a 10-second check against the code, not blind
reuse (this is how memory pollution turns one agent's hallucination into the
team's shared assumption). This is the cheapest place to stop an error — the cost
rises with every wave it survives.

**Verify handoff *durability*, not just handoff content.** The content checks
above assume the prior wave's commits are still in the working tree. That is not
guaranteed: a between-wave working-tree reset can silently erase them — observed
when a background-agent spawn triggers a worktree re-sync that does
`git reset --hard origin/<base>`, but equally possible from a CI reset, an
accidental `git reset`, or a junction/worktree refresh. The next wave then runs
on a tree **missing the prior wave's files** and re-invents (or stubs with
`as any`) work that was already committed. Two cheap guards, both mandatory
before a wave consumes the prior wave's handoff:

1. **Push, don't just commit.** A local-only commit is not durable against a
   reset. After each wave, `git push -u origin <integration-branch>` so the work
   survives in `origin` and is recoverable. This is explicitly carved out of the
   autonomous push ban — see `autonomous-execution.md` § Safety Guardrails
   (*the durability exception*): the run's **own** branch, non-force, never
   `main`, no PR, no ship.
2. **Re-assert HEAD.** Confirm the expected commit is still reachable:
   ```bash
   git log --oneline -1            # is this the wave-N commit you expect?
   git merge-base --is-ancestor <expected-sha> HEAD || echo "✗ HEAD diverged"
   ```
   If HEAD diverged, restore before proceeding — `git reset --hard origin/<integration-branch>`
   (work was pushed in guard 1), or recover dropped commits from `git reflog` +
   `git checkout <sha> -- <paths>`. Never let a wave start on a tree that lost a
   prior wave's output.

If the environment is prone to between-wave resets, prefer **inline (foreground)
wave handoffs** over background-agent spawns — a foreground handoff has no
spawn-triggered refresh window.

### Recovering a cut-off agent

A usage limit, a crash or a closed session stops agents mid-task. Their
checkpoint commits (`commit-conventions.md` § Checkpoint commits) are on
their branches; anything after the last checkpoint is uncommitted in their
worktrees. Before the run continues, per cut-off agent:

1. **Secure the rest** — its worktree shows changes (`git status
   --porcelain`) → commit them on its branch as `wip(<scope>): salvage after
   a stop` (stage the task's files; never secrets; hooks stay on). Never
   above the session's branch: while the session is on a feature branch, a
   worktree on `main`, `master` or the default branch keeps its changes
   uncommitted.
2. **Continue, don't restart** — same session and the agent id is known →
   `SendMessage` to it ("You were cut off; your work so far is committed on
   `<branch>`. Finish the task, commit, report."), context intact. Otherwise a
   fresh agent of the same role continues **on that branch** from the last
   commit, never from scratch.
3. **Never remove its worktree** while its branch has commits the target
   branch lacks or the worktree has changes. `node
   "{PLUGIN_ROOT}/scripts/burn-plan.js" prune-check --branch=<b>
   --worktree=<w> --integration=<target>` checks both (exit 1 = keep);
   `git merge-base --is-ancestor` alone calls a worktree without commits
   "safe" while it holds the only copy of the work.

A burn run does all three through `burn-plan.js resume-check --apply`
(`skills/do-run/modes/burn/deep-knowledge/burn-scheduler.md` § Resume).

## QA Wave — Testing Protocol

The testing rules the QA agent (Wave 3) must follow — unit tests, build checks, browser-based visual verification and the `userFinalTest` hand-off to the completion card — live in [agent-qa-wave.md](agent-qa-wave.md). Include ALL applicable instructions from there in the QA agent prompt.

## Side sessions (`start_session`)

A brief for a side session carries one marker so the parent's title and card know the mode:
`[devops:handoff]` when the child ships itself, `[devops:deliver]` when the parent integrates and ships. A child whose first prompt carries `[devops:deliver]` ends with the `delivered` card and never ships. No marker means an independent follow-up: the parent's status does not change — except a session the user asked for (`initiation: "user_asked"`), which counts as `handoff`; mark it anyway. Card and title rules: `completion-card-design.md` § 3, `session-title-scheme.md` § Side sessions.

## Branch Strategy

See `agent-collaboration.md` § Sub-Branch Strategy and § Branch Inheritance Protocol.
The orchestrator (calling skill) is responsible for:

1. Creating the integration branch if not already on a feature branch
2. Pushing it to origin before spawning sub-agents
3. Merging each wave's branches back before spawning the next wave — then
   **pushing the integration branch again** (`git push origin <integration-branch>`)
   so the merged-back work is durable before the next wave spawns. Right after
   each sub-branch merge is verified, hand that agent's worktree and branch to
   the shared cleanup rule:
   `node "{PLUGIN_ROOT}/scripts/integration-check.js" --integration <integration-branch> --sub <sub-branch|path> --remove --now` (`--now` skips only the ≥30 min idle wait; every other safety check stays). An agent worktree goes only once it is due under the age/count rule (`cleanup.autoCleanMinAgeDays`, `autoCleanKeepNewest`, `autoCleanMaxGB`); until then it is kept for inspection (`kept-for-inspection`) and `ship_hygiene` removes it later. A reset
   between waves can only lose what was never pushed (see Inter-Wave Verification
   Gate § handoff durability).
4. Before returning (and before any report), prove integration: `node "{PLUGIN_ROOT}/scripts/integration-check.js" --integration <integration-branch> --slug <run-slug> [--sub <branch|path,...>] [--remove]` lists every agent worktree / run branch not yet in the integration branch or holding uncommitted work (`open`: "ungelandet: N Teile"); `--remove` (final sweep; add `--now` right after a merge to skip the idle wait) deletes only the run's own parts (`--sub`, or branches carrying the whole slug) that are landed, clean, have own commits, no live/recent session and no ignored files (re-checked, never forced; other runs' worktrees are never touched). Squash/cherry-pick/copy integrations are recognised; anything else is unfinished work, never "done". `substop.agent.wip` already WIP-commits an agent worktree's leftovers on its branch.
5. Shipping the integration branch ONCE at the end — sub-branches are merged back (step 3), not shipped individually. Sub-branch names are dash-joined `<parent>-<role>`, never slash-nested (a slash collides with the checked-out integration branch's ref).
