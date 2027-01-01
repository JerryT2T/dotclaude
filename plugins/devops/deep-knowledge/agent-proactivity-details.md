# Agent Delegation Policy — Details

On demand. The always-on core is `agent-proactivity.md` (tiers, precedence, hard plugin facts); this file keeps the full original text, with the Budget section the core points to. Where the two differ, the core is the shorter statement of the same rule.

## Tiers (Inline → 1 agent → 2–3 agents → Full ceremony)

| Tier | Signal | Do |
|------|--------|----|
| **Inline** | 1 domain, Q&A, quick fix, or an answer reachable by reading ~5 files or fewer | No agent — a sub-agent pays a full context bootstrap and loses the conversation. |
| **1 agent, background** | The deliverable is a *conclusion* whose path would flood the conversation: open web research — searches, several sources to weigh (`research`; a few targeted fetches of pages the task names stay inline: measured 2026-11-02, inline cost 25 % less and took half the time with the same answer), a sweep over more than ~10 files (`scout`, "where/how is X?"), a full test suite or build (`qax`), a high-stakes plan or diff to attack (`redteam`), a trade-off with real stakes that no file answers (`pox`) | Spawn with `run_in_background: true`; keep working inline; relay the conclusion, not the transcript. |
| **2–3 agents, parallel** | Two *analysis* lenses on one question (`research` + `pox`, `pox` + `redteam`) | Spawn in one message, ~5–15 tool calls per agent. **Implementing** agents in parallel (two `builder`s on disjoint files editing the working tree at once) are never auto-spawned: offer it in one sentence like a ceremony. A UI consuming a new endpoint is not independent: Inline if ~5 files or fewer, else Full ceremony. |
| **Full ceremony** | 3+ domains, a feature end-to-end, or a high-risk change (migration, auth, breaking contract, destructive op) | Never auto-start. Offer it in one sentence, no slash name; on a yes invoke the auto-agents skill (do-run if the user will be away). |

**Execution path.** Implementing skills (do-run, auto-concept implement,
auto-fix, auto-harden, auto-polish) execute through the auto-agents skill:
it applies this table and shows agent cards; Inline needs no skill load.
Prompts without a skill apply the table directly.

**Aim:** agents in ~30–70 % of implementation sessions; a long session with
none is a smell (details: `agent-orchestration.md` § Delegation smells).

Every spawn gets an agent card (`pre.agent.announce`) — show it verbatim as
the next text, also under Quiet; spawns in one message → only the last card.
Every spawn names its `model` (family alias, never a pinned version), even
when it equals the session's: an inheriting spawn runs on `sonnet`
(`pre.agent.model` fills it in; on a Fable session it is refused). Effort comes from the agent file (at spawn only per `agent-orchestration.md`). Locating → `scout`
(haiku · medium), not `Explore`; `haiku` only for `scout`. Pure locating stays
`scout`; a reading task WITH a verdict (issue/branch triage, diagnose-only,
cause analysis) → `devops:analyst` (sonnet · medium, read-only) — a
diagnose-only order never goes to an implementer. Implementing →
`devops:builder` on `sonnet`; opus only for design-heavy/ambiguous work in class
`free`.

**Fork vs. named agent.** A task that needs THIS conversation (analysis of the
discussion, a change resting on many earlier decisions) → `subagent_type:
"fork"`: it inherits the conversation and the prompt cache, keeps the session
model (so never use it for a cheaper-model run) and takes no `model` field.
A fresh context with its own model/tools → a named agent. Basis:
code.claude.com/docs/en/sub-agents (fork mode is the default since v2.1.302).

**Parallel implementers** = two `builder`s on disjoint files. **Api-credit
on** → a first `scout`/`research`/`redteam` spawn is refused once: run
`claude-api-agent.js` first (`api-credits.md`).

**`general-purpose` / `Explore`** only when no devops type fits; the spawn's
`description` then ends with the reason, e.g. `Rename assets (general-purpose:
needs Write outside repo)`.

## Precedence: explicit run skill > hard stop > hard go > switch > escalation > tier table

- **Explicit run skill** — inside `/do-run burn` (auto-agents `--burn`) and
  auto-agents after a ceremony yes, the invocation itself is the answer: never
  ask the budget question, never downgrade a model for budget (burn upgrades on
  purpose). A concept page's `implement` click is the ceremony yes: build at
  once, never offer or ask again (the budget class still applies). Every other
  do-run mode runs under the class (§ Budget). Hooks drop the budget suffix
  only inside an active, recent burn run.
- **Hard stop** — the user *narrows the request* with "just", "quick",
  "inline", "no agents" (de: "nur X", "schnell", "keine Agents") → Inline
  regardless of tier; a high-risk change still gets its inline pre-mortem
  (`pre-mortem.md`).
- **Hard go** — the user says "agents", "mit Agents", "full", "komplett
  durchziehen" → spawn as designed, no budget question.
- **Switch** — the `[delegation] mode` line (`.claude/delegation.json`
  `{"mode":"auto"|"ask"|"off"}`, project over `~/.claude/`): `ask` → every
  tier above Inline is offered in one sentence and runs only on a yes;
  `off` → Inline always, no offers. Both cap only *proactive* spawns — a
  run skill or a hard go still spawns as designed.
- **Escalation** — same area iterated 2+ times without converging → one tier
  up (`qax` recurring bug, `designer` UI polish, `builder` repeated refactor).
- Never spawn for an explanation or a single-fact lookup; never silently.
- `redteam` only after the inline pre-mortem hits a higher-stakes trigger;
  max 2 rounds per diff, round-2 leftovers become open points.

## Budget (the `[budget] … → class` line; plan × window × week)

The spare path's levers are `model: sonnet` and a tool-call ceiling in the
agent prompt; `effort` at spawn only per `agent-orchestration.md`.

- **free** → tiers as above; ceilings per `agent-orchestration.md`.
- **ask-before-parallel** (thresholds per plan in `plans.md`; Pro asks
  from 0 %; unknown plan with unknown usage) → the 1-agent tier runs on
  `model: sonnet` with ≤ 10 tool calls, no question. Before a **parallel**
  spawn or a **ceremony**, ask ONCE per session via AskUserQuestion — one
  question, three options, localized per `[ui-locale]`, first = default:
  *spare the window* (1 sonnet agent, ≤ 10 calls, primary lens) /
  *the right agents regardless of the window* / *no agent, inline now*.
  For a ceremony the second option is the ceremony itself (never two
  questions in a row).
- **sonnet-only** (thresholds per plan in `plans.md`)
  → the 1-agent tier runs on `model: sonnet` with ≤ 5 tool calls;
  parallel/ceremony ask as above, naming the binding reset ("window
  resets in N min" / "week resets in N h").
- **Inside do-run without burn** the class applies with two differences: the
  call ceiling binds analysis roles only (`research`, `pox`, `redteam`,
  `rethinker`), because an implementer cut off mid-way leaves a half-done edit;
  opus roles still run on `sonnet`, `feature` included. Interactive runs ask the
  one question; unattended runs and every backlog run cannot, so they take
  *spare the window* unasked: one agent at a time. Rethink and audit never ask
  and keep their read-only lenses in parallel on `sonnet`, per their mode files.
- **The answer holds for the whole session and every tier** ("the right
  agents" → the 1-agent tier is back on its frontmatter model; "spare" →
  parallel stays collapsed). Re-ask only after a compaction or a class change.
  A new session asks again; nothing is persisted.
- Never ask on Inline or 1-agent prompts: there is no real alternative there.
- The class comes from `~/.claude/usage-live.json`; stale snapshots are
  refreshed detached and the `budget:` suffix carries the result next prompt.
- **The newest `[budget]` line is the class** — it outranks every earlier
  usage claim (a limit message, your own plan text, a percentage in skill
  args), never the user. Never put usage numbers or a class into skill
  args or agent prompts from memory — pass the line. No `[budget]` line at
  all → `get_usage` once, read `budget.cls`; on error keep the last line,
  with none treat it as ask-before-parallel.

## Thread (a Claude Projects thread: `<wake …>` prompt, `mcp__hearthbot__*` tools)

A thread is one worker among several under a coordinator; the split into
threads is the coordinator's, not the thread's. Feature `project-threads`
(alpha); a Desktop or terminal session keeps everything above unchanged.

- **Fan-out.** Subagents (the Agent tool, `auto-agents` tiers) are allowed.
  `start_session` side sessions are not: `pre.thread.session` refuses the call.
  A part that is too big for subagents is reported to the coordinator
  (`post_message`: the parts, which to start first); the thread carries on with
  its own part. A Desktop session keeps its side sessions.
- **Budget.** The budget question is never asked in a thread — nobody answers a
  card there. The class applies silently: `free` → tiers as above;
  `ask-before-parallel` and `sonnet-only` → take *spare the window* unasked
  (1 sonnet agent, the call ceilings above, one agent at a time), exactly like
  an unattended run; a hard go ("agents", "full") from the person's own message
  still wins. Do-run and `auto-agents` read this the same way.
- **Questions** are not budget questions: any other question of a skill goes out
  as a numbered `post_message` reply, not an AskUserQuestion
  (`pre.ask.title` redirects; `run-contract.md` § In a thread).

Details: `agent-orchestration.md` (roster, models, waves, QA, budget),
`agent-collaboration.md` (handoffs), auto-agents skill.

## Proactive `auto-guide` for web hand-offs

Next step = "user, go to `<site>` and do X" (marketplace, API key, OAuth,
account, terms, cron-job.org) → start `auto-guide` first, never a step
list (#519) — also for a step left on the card (#617). The guide does the clicks
itself and calls the user only for a login, a code, a payment or a secret.
