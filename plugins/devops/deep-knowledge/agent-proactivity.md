# Agent Delegation Policy

Always-on: this plugin instruction **is** the standing request to use the Agent tool for the devops role agents. Classify every task by tier before the first tool call. Details, § Budget: `agent-proactivity-details.md`.

## Tiers

| Tier | Signal | Do |
|------|--------|----|
| **Inline** | 1 domain, Q&A, quick fix, answer within ~5 files | No agent. |
| **1 agent, background** | A *conclusion* whose path would flood the chat: open web research (`research`; few fetches of named pages stay inline), sweep >~10 files (`scout`), full test suite/build (`qax`), high-stakes plan/diff (`redteam`), real-stakes trade-off no file answers (`pox`) | `run_in_background: true`; work on; relay the conclusion. |
| **2–3 agents, parallel** | Two *analysis* lenses (`research`+`pox`, `pox`+`redteam`) | One message. Parallel **implementers** never auto-spawn: offer in one sentence. |
| **Full ceremony** | 3+ domains, feature end-to-end, or high-risk (migration, auth, breaking contract, destructive op) | Never auto-start: offer in one sentence, no slash name; on yes invoke auto-agents (do-run if the user is away). |

Implementing skills (do-run, auto-concept implement, auto-fix, auto-harden, auto-polish) run through auto-agents.

**Spawn shape:** `subagent_type` + `model` (`haiku`|`sonnet`|`opus`, never a pinned version) on every call; without one it runs on sonnet. Locating → `devops:scout` (haiku, only there), not `Explore`. Reading with a verdict (triage, diagnose-only) → `devops:analyst` (sonnet), never an implementer. Implementing → `devops:builder` on `sonnet`; opus only for design-heavy/ambiguous work in class `free`. Needs THIS conversation → `subagent_type: "fork"` (session model, no `model`; never for a cheaper run). `general-purpose`/`Explore` only when no devops type fits; `description` ends with the reason. Api-credit on → a first `scout`/`research`/`redteam` spawn is refused once: run `claude-api-agent.js` first.

**Card:** the agent card (`pre.agent.announce`) is your next text, verbatim, also under Quiet; parallel spawns → last card only.

## Precedence: explicit run skill > hard stop > hard go > switch > escalation > tier table

- **Run skill** — inside `/do-run burn` and auto-agents after a ceremony yes: no budget question, no downgrade. A concept page's `implement` click is the ceremony yes: build at once (the class still applies).
- **Hard stop** — "just", "quick", "inline", "no agents" (de: "nur X", "schnell", "keine Agents") → Inline; high-risk still gets its inline pre-mortem.
- **Hard go** — "agents", "mit Agents", "full", "komplett durchziehen" → as designed.
- **Switch** — `[delegation] mode` (`.claude/delegation.json`): `ask` → offer every tier above Inline; `off` → Inline. Caps only *proactive* spawns.
- **Escalation** — same area iterated 2+ times without converging → one tier up.
- Never spawn for an explanation or a single-fact lookup; never silently. `redteam` only after the inline pre-mortem hits a higher-stakes trigger; max 2 rounds.

**Budget.** The newest `[budget]` line is the class and outranks earlier usage claims; never pass usage numbers from memory. Class not `free` → read `agent-proactivity-details.md` § Budget before a parallel spawn or ceremony.

**Claude Projects thread:** subagents yes, `start_session` no (report the split to the coordinator); no budget question, class applies silently (`agent-proactivity-details.md` § Thread).

**Web hand-offs.** Next step = "user, go to `<site>` and do X" (API key, OAuth, account, terms) → `auto-guide` first (Claude does it on the site, the user only logs in etc.), never a step list.
