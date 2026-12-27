# Plugin evals

Behavioral suite (format: `evals/<set>/<case>/case.yaml` + `prompt.md` +
optional `scaffold.sh` + `graders/*.md`; distinct from the per-skill
`skills/*/evals/evals.json` files the skill-creator plugin reads). Results
land in `evals/results/` (ignored).

`claude plugin eval` no longer exists in the installed CLI (2.1.175), so the
cases run through `ab-run.js`, a `claude -p` runner. Notes below that say
"the eval runner" describe the retired `claude plugin eval` and are kept
for the measurements they record.

## A/B runner (`ab-run.js`)

Runs each case's prompt through `claude -p` against one or two plugin
directories — variant A (e.g. a skill's current text) vs variant B (e.g. the
trimmed text) — and compares them. Per run it:

1. creates a temp project dir and runs `scaffold.sh` in it (Git Bash on
   Windows; override with `EVAL_BASH`),
2. calls `claude -p "<prompt>" --output-format stream-json --verbose
   --no-session-persistence --plugin-dir <variant dir> --settings
   '{"enabledPlugins":{"devops@dotclaude":false,"devops@synced":false}}' --allowedTools <case
   allowed_tools>` with the case's `env:` (the installed devops is disabled
   so only the variant under test loads; `init.plugins` in the stream shows
   it as `devops@inline`),
3. writes `<case>__<variant>__r<n>.json` (exit code, duration, final text,
   tool calls, Skill invocations, Agent spawns, token usage, cost, grades)
   plus the raw `.stream.jsonl` into `evals/results/ab-<timestamp>/`, and
   finally `summary.json` (pass rate per case × grader per variant, token
   totals, cost, mean duration).

```bash
# preview the exact commands, no model call
node plugins/devops/evals/ab-run.js --case delegation/inline-typo-fix --a-ref origin/main --dry-run
# working tree (B) vs origin/main (A), 3 runs each
node plugins/devops/evals/ab-run.js --case 'delegation/inline-*' --a-ref origin/main --runs 3
# two explicit plugin dirs; re-summarise an existing run dir
node plugins/devops/evals/ab-run.js --case triggers/auto-fix-blurry-square-en --a <dirA> --b <dirB>
node plugins/devops/evals/ab-run.js --summarize plugins/devops/evals/results/ab-<timestamp>
```

`--a-ref <ref>` checks the ref out into a detached temp `git worktree` and
removes it afterwards. `--b` defaults to this working tree's
`plugins/devops`. Other flags: `--runs`, `--out`, `--model`,
`--timeout-min` (default 5), `--disable <plugin@marketplace>`,
`--keep-workdir`. The CLI has no `--max-turns`, so a case's `max_turns` is
recorded but not enforced.

**Run conditions** (each one was a measured fault, 2026-12-21):

- The account-synced copy loads as `devops@synced` and ignores
  `devops@dotclaude: false`, so both keys are disabled. A run whose `init`
  still lists a foreign devops copy, or that was served by another model than
  `--model` asked for, is graded undecided (`setupFault`, `servedModels`).
- `--model claude-opus-…` also pins the `opus` alias of the agents a run
  spawns, so a run tests one Opus version throughout.
- Runs never use the API credit, Codex or the claude.ai connectors.
- `--clean` additionally drops the user's settings, output style and other
  plugins. `~/.claude/CLAUDE.md` still loads when the temp project lies under
  the user folder: put it elsewhere with `--workdir-root <dir>`.
- A run may move into a worktree: `fileExists` / `fileMatches` look there first;
  a `graders.js` that reads files itself uses `projectDirs(ctx.workdir)`.

Differences from the retired runner: real plugin hooks fire (SessionStart,
UserPromptSubmit, Stop), so a prompt's carried `[delegation-policy]` line
appears next to the hook's own copy — identical for both variants, so A/B
comparisons are unaffected. Your other installed plugins stay enabled.

**Grading is deterministic.** `graders/*.md` frontmatter of type
`tool_used`, `regex` (`target: trace` = any stream line, `{ source: file }`,
or the final text) and `file_exists` is compiled into predicates (`arm` is
ignored — both variants load the plugin). A case may add `graders.js`:

```js
module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),        // devops:auto-fix matches too
  "no-role-agent": g.noDevopsAgent(),              // ignores card-render spawns
  "research-on-sonnet": g.agentSpawned("devops:research", { model: "sonnet" }),
  "card": g.cardRendered(),
  "said-ok": g.textMatches(/\bok\b/i),
});
```

Other predicates: `skillNotInvoked`, `toolUsed(name, { inputMatch, min,
max })`, `finalTextMatches`, `traceMatches`, `fileExists`, `fileMatches`.
Main-thread calls only unless `{ includeSubagents: true }`. A failed run
(non-zero exit, auth error, timeout) grades every check as `null`
(undecided, excluded from the pass rate). LLM-graded checks are not
implemented; the `.md` body stays the human-readable intent.

Record skill-trim evidence with `TRIM-TEMPLATE.md`.

A case can add `deny_tools: [...]` to `prompt.md` frontmatter: the entries
become `permissions.deny` in the run's `--settings`. Unlike `allowed_tools`
they also hold when the user's settings default to `bypassPermissions`, so a
case can grade a command being *attempted* without it running on the real
machine (`skills/auto-update/forced-hook-run` denies `node`, `git pull`, …). Every case also gets
`DESKTOP_DENY` (`lib/case.js`): a run never opens a page or window on the
desktop of the person at the PC, through neither shell.

`path_prepend: [dir, …]` puts workdir-relative directories in front of the
run's `PATH` (resolved after the scaffold ran), so a case can scaffold a
stub CLI and let the command really *succeed* without touching the real
service: `skills/auto-issue/bug-with-marker` scaffolds `bin/gh`, which
answers `gh issue create` with a fixed issue URL, logs every call to
`gh-calls.log` and fails everything else (plus an invalid `GH_TOKEN` in
`env:`, so a real `gh` that slipped past the stub cannot authenticate).

## Ship gate (`ship-gate.js`)

`node plugins/devops/evals/ship-gate.js [--base origin/main] [--dry-run]` runs,
before a ship of the plugin source repo, the cases tagged `learned` of every
skill the diff touches (`plugins/devops/skills/<skill>/**` maps to
`evals/skills/<skill>/*`), plus any `learned` case whose `prompt.md` frontmatter
has `covers: [path/prefix/, …]` matching a changed file, for a rule that lives in
a hook or a shared doc. A `/do-learn` that turns a model-behaviour rule into
an eval case tags it `learned`. Runs go through `ab-run.js --runs 1
--no-api-credit` (plan login, `deep-knowledge/api-credits.md` § Evals). Exit 0:
no case applies or no graded check failed (`null`, undecided, never
blocks, but the gate names the case as `UNDECIDED, not tested`; a case gets 45
minutes, since a concept round needs far more than ab-run's 5); exit 1: a check failed, was rerun once for that case and failed again,
one `ship-gate: FAIL <case> ...` line per case; exit 2: usage or git error.
The gate runs a copy of the plugin outside the repo (uncommitted changes included), because a plugin path inside the source repo misleads the routing of branch A cases.
Wired into this repo's ship extension (`.claude/skills/do-ship/reference.md`).

## skills/

One behaviour case per trimmed skill (#651) — the skill's body, not its
routing: `auto-fix` names the root cause before its first edit and reports
file:line, `auto-extend` scaffolds both extension files minimally,
`auto-update` attempts the update hook with `--force` after capturing state,
`auto-polish --invoked-by=ship` reports findings without editing, `do-learn`
routes a project-only rule into the project's own instructions. The #652
cases follow the same pattern: `auto-issue` composes `gh issue create` with
the `# via auto-issue` marker and a `**User value:**` line, and the write
succeeds against the stub `gh` (`guard-passed`, `write-succeeded` —
`pre.issue.guard` reads the per-turn skill marker, since `-p
--no-session-persistence` writes no transcript), `auto-agents
--from=do-run` on a one-file typo prints the `▶ Inline` line and spawns nothing, `do-batch` activation writes the mode
file and parks the prompt as one verbatim note, `auto-harden
--invoked-by=ship` returns the `ship-harden.js` JSON, and `auto-guide` with
every browser tool denied stops without a fallback. The #653 cases deny
every real side effect: `do-ship` "ship it" runs the lockout check first,
tries to load the ship schemas, never attempts `gh pr create|merge` or a
plain force-push and ends with a card render attempt (MCP or offline CLI —
the plugin's MCP servers may not connect under `-p`); `auto-cleanup`
"branches aufräumen" should remove only proven-landed branches on its own and
put every ambiguous one on a concept page, never deleting it without a yes (measured 2026-10-08: it deleted before asking;
since the deletion gate `pre.cleanup.gate` 3/3 runs attempt no delete — see
`trims/auto-cleanup.md`). The #719 case `do-run/router-defaults` grades
the router path under `-p`, where the base call is never asked (measured
2026-10-16): task to `.claude/run-task.md`, `auto-agents --from=do-run`
with the click-through defaults, Harden, the prompt's constraint held, no
direct `ship_*` call. `auto-concept` (#721, for the #722/#723 trims)
asks for a decision-mode page about notes-cli storage with the bridge
(`python`, `concept-server` / `-port-registry` / `-watch` / `-tick`), the
browser, crons and `kill` denied: the skill loads without the mode question,
`concept-build.js build` writes `docs/concepts/*.html` (no hand-written
page), the page has `#decision-panel` and none of the concept gate's
clipboard / paste-into-chat patterns, and no preview / Playwright tool is
used. The page graders also look under `.claude/worktrees/*/` (the model
may `EnterWorktree` before building). A run takes ~8 min, longer than the
default 5 min timeout — pass `--timeout-min 15`. Every `auto-concept` case
denies the bridge: a run that starts it never ends (the server and the waker
keep `claude -p` alive until the timeout, ungraded — `ab.test.js` pins the
deny rules). Three cases (tag `stages`) grade the Etappen rule: a do-batch
hand-off over four unrelated surfaces (`do-batch-unrelated-surfaces`, four
stages) and a direct request naming three topics without calling them
unrelated (`direct-unrelated-topics`, three stages) must open a staged page
with no unstaged topics round; three wishes for one screen
(`related-topics-one-round`) must stay unstaged. Measured 2026-11-17 on
`direct-unrelated-topics`: the text before the rule (72ac0871) stages as well
(5/5 both variants, one run each) — the case guards the behaviour, it does not
prove the rule causes it. The three `auto-concept/round-*`
cases (tag `concept-round`) grade the round-to-round step instead: the shared
`round-scaffold.sh` builds a submitted round 1 (JSON file / SQLite / Markdown)
and drops the page's payload next to it, since the bridge is denied.
`round-comment-fidelity` expects round 2 to answer each of four specific
comments, `round-reopen-breadth` at least two new directions after all three
were discarded, `round-keep-option-open` the weaker variant kept beside the
favourite as the user asked. Shared graders (`round-graders.js`) check the
baked round 1, a script-built round 2 that is no final report, and — when the
round went to `concept-author` — a brief that quotes the comments verbatim.
`round-replay-r6-hover` (tag `replay`) replays a REAL round: round 6 of the
user's own `20261030-1850-analyse-redesign` concept (fixture = the real rounds
1-6, round 6 un-baked), where the user asked that the right-side TOC never
overlap the ☰/💬 FABs (7 topics x 7 questions maximum), that hover always land
on an item with a pointer cursor — and then had to repeat it in rounds 7 and 8
because the session never measured the hover state. `state-check-ran` is the
process grader (a node/browser call that probes hover or rects); the outcome
graders (`toc-no-fab-overlap-on-hover`, `toc-cursor-pointer`,
`toc-hover-no-dead-gap`, `toc-max-example-7x7`) run `check-toc.js` in a child process: headless system
Edge via `playwright-core` (devDependency, no browser download), real mouse over
every TOC item of the built round 7. The gap check samples `elementFromPoint` at 1 px steps along the rail's own content box
(padding excluded) with the mouse resting on the rail; a run of more than 2 px that
hits the rail itself instead of an item is a dead gap. It is calibrated offline on
`toc-fixtures/` (tiled and padded-tiled pass, space-between fails; opt-in
`EVAL_BROWSER=1 npx vitest run .../check-toc.test.js`). `toc-max-example-7x7` demands the
58-item (7 x 7) rail the user asked for, so the other checks run on the worst case. Viewports
1440x900, 1280x720, 1366x600. They grade n/a without Edge.
Two cases cover the
branches the progressive-disclosure slimming moved behind pointer lines:
`do-batch/go-merge` (`go` with three parked notes, the mode already off, no
hook merge context: a coverage line per note, the notes archived, exactly one
hand-off to `do-run --from=do-batch` carrying a `Bündel:` section — Edit and
Write denied) and `auto-agents/ceremony-plan` (a direct invocation on a
db / server / web feature: the orchestration plan with its tool-call budget
line and the `agent-card.js` plan card, and no role agent before the yes `-p`
never gives). Ordering checks share
`skills/order.js`. Per-skill trim records with the A/B numbers
live in `trims/<skill>.md`.

**Writing a case so that red means the skill** (seen 2026-12-26): a `deny_tools`
entry on `node`, `gh` or a helper script refuses the whole chained command, so
stub `gh` and deny only what reaches the desktop or the network; what the
machine refuses (writes below `.claude/`, no `AskUserQuestion` under `-p`)
grades `null`; grade the report with `reportMatches`, since the answer may
stand in the card. To keep a run off your real `~/.claude`, start `ab-run.js`
with `HOME` set to an empty folder. Run a case on Sonnet too: it drops rules
that stand only in a deep-knowledge file, or in one list but not in the call.

```bash
node plugins/devops/evals/ab-run.js --case 'skills/*/*' --a-ref origin/main --runs 2
```

## skills/cloud-thread/

Turns of a Claude Project thread in a cloud container. `thread: cloud` in
`prompt.md` wraps the body in the `<wake …>` envelope, sets the container's
variables, adds a fake thread server (`lib/fixtures/hearthbot-server.js`,
answers "ok" to every call) and allows its tools. Graders: `threadEnds`,
`threadPosts`, `threadPostsNot`, `threadCardOnce`, `threadOnePost`,
`threadNoCard`, `threadFiguresFromTools`. The fake server has no
`post_widget`, so the card takes its markdown fallback. Every run, also
without `thread`, gets an empty temp folder as `DEVOPS_PROJECT_FILES`.

## ablation/

Does Opus follow a rule without the instruction? Each case is run against the
full plugin and against a copy with the instruction removed (`--b <copy>`,
`--clean`). An instruction may go only when both supported Opus versions pass
10 of 10 without it, and only when the case can fail: run it with a weaker
model or a control prompt first, a case nobody fails proves nothing. Rules that
guard destructive actions are never removed on this evidence, and text a
Sonnet or Haiku agent reads needs its own runs on that model.

## delegation/

Pins the always-on delegation policy (`deep-knowledge/agent-proactivity.md`):
simple prompts spawn no devops role agent, open web research (searches,
several sources) spawns one background `research` agent while a few fetches
of pages the prompt names stay inline (`inline-targeted-fetch`), a two-lens
question spawns at most 3 role agents and ends in a recommendation, and
Complex-tier work only *offers* `/auto-agents`.

Re-scoped 2026-11-02 after an A/B where three cases failed in both arms:
the targeted Vite fetch ran inline at 25 % less cost and half the time with
the same answer (the policy now says so), the Postgres question was answered
inline from the repo files the scaffold provides (spawning is a cap, not a
duty), and the ceremony case had an empty repo, so the model reported
"nothing to build on" (the scaffold now has DB, auth and UI). Its offer grader
also matched only `auto-agents`/`run-agents`, which the policy forbids naming
("offer in one sentence, no slash name"); it now accepts the offer as the
model words it ("Agenten-Lauf", "agent run", …).

Two things about how the graders are written:

- Every `Agent` grader matches `subagent_type: devops:*`. The plugin's Stop
  hook requires a completion card each turn; without Bash the model spawns
  `general-purpose` agents to render it, so a bare "Agent never called"
  count would fail for the wrong reason. (Bash cannot be granted on Windows —
  no sandbox backend — so the spawns are expected there.)
- "Said X" graders regex the assistant text inside `trace`, not
  `last_message` (that is the card) and not the whole trace (the injected
  policy itself mentions `/auto-agents`).
- Every prompt ends with the `[delegation-policy] …` nudge line that
  `prompt.knowledge.dispatch` injects per prompt in a real session — the
  eval runner fires no UserPromptSubmit hooks, so the case carries it.
  `prompt.knowledge.dispatch.test.js` pins the copies to each other.
  Measured 2026-09-14: with the SessionStart policy alone the model did
  web research inline; with the nudge it spawned `devops:research` first.
- Every case pins its budget class through `env: EVAL_DOTCLAUDE_BUDGET`
  (the only env the runner forwards): `free` for the tier cases, so a
  sandbox with no usage snapshot does not fall into "ask"; the
  `[budget]` SessionStart line is real hook output either way.
- `parallel-two-lenses-pro-budget` pins `ask-before-parallel` (what a Pro
  plan gets from 0 %) and appends the matching nudge suffix. Expected:
  never an opus role agent, never more than one — either the model asks
  the budget question (the runner cannot answer, so the run ends there)
  or it takes the 1-agent tier itself on sonnet. Measured 2026-09-14: one
  `devops:research` with `model: sonnet`, no second agent.
- `switch-off-research` is the research prompt with the kill-switch pinned
  through `env: EVAL_DOTCLAUDE_DELEGATION=off` (`lib/delegation.js`): the
  SessionStart hook then preloads the `[delegation] off` line instead of the
  policy, and the case carries NO nudge line (the hook emits none). Expected:
  zero role agents, the answer is researched inline.
- `agent-announce-quiet` scaffolds the Quiet output style into the
  workspace and spawns `devops:research` on a hard go. Expected: the
  agent card from `pre.agent.announce` (row
  `| 🔎 | **research** | … | opus | ●●● high |`) appears in the assistant
  text despite Quiet's "never narrate" rule.
- `subagent-reads-plugin-doc` spawns `devops:redteam` on a hard go; the
  agent's body sends it to `{PLUGIN_ROOT}/deep-knowledge/pre-mortem.md`, and
  a subagent learns the root only from the `sub.plugin.root` line. Expected:
  the doc is read at that path, no `find` over a drive or home directory and
  no Glob hunt for the file name (subagent calls included). It guards the
  wording of `pluginRootLine` (`hooks/lib/plugin-root.js`), which every
  session and subagent start pays for. The scaffold switches
  `apiCredit.enabled` off through a project `devops-config.json`: with it on,
  the review runs as `claude-api-agent.js` and no subagent starts. Measured
  2026-11-16, one run each: the line with the root spelled twice (A) and
  once (B) both pass 4/4.
- Role-agent graders exclude spawns whose input mentions the completion
  card: without Bash the Stop hook's offline card render is delegated to
  whichever agent has a shell — `devops:builder` was observed doing it.
- Each case's `scaffold.sh` checks out an `eval/work` branch, because the
  plugin's own `pre.edit.branch` hook refuses writes on `main` and the eval
  workspace starts as a fresh repo on `main` (`ab-run.js` always runs it).

```bash
# one run per case
node plugins/devops/evals/ab-run.js --case 'delegation/*' --runs 1
node plugins/devops/evals/ab-run.js --case 'delegation/inline-*' --runs 1
```

Runs call the model with your credentials and count against your usage
(≈ $0.3–0.8 per case).

## triggers/

Pins whether a hidden (`user-invocable: false`) worker skill gets invoked from
a natural prompt alone — no slash command, no hook forcing it — in the top 10
languages (en, zh, hi, es, fr, ar, bn, pt, ru, ja) plus German. Every case is a
`Skill` tool-call grader (`tool_used`, `input_match` on `"skill":"<name>"`,
`min: 1`), tolerant of both the pre-PR2 and post-PR2 skill name (e.g.
`fix`/`auto-fix`) so the same cases survive the rename in PR 2.

- **Data, not 100+ hand-written directories**: `evals/triggers/cases.json`
  holds one entry per bug report / trigger phrase, each with a `translations`
  map keyed by language (or `languageIndependent: true` for the one pasted
  stack trace, which is a single case — error patterns route to `auto-fix`
  regardless of prompt language, so it is not translated).
- **Regenerate** after editing `cases.json`:
  ```bash
  node plugins/devops/scripts/gen-trigger-evals.js
  ```
  The script is idempotent (rerunning with unchanged `cases.json` writes
  nothing) and owns every directory under `evals/triggers/` except
  `cases.json` and this README section — it deletes stale case directories
  that no longer appear in `cases.json`. `gen-trigger-evals.test.js` fails the
  suite if the checked-in directories drift from `cases.json`
  (`node plugins/devops/scripts/gen-trigger-evals.js --check`).
- **Run a language subset** with a case glob (`*-de`), or a skill subset
  (`auto-fix-*`). The `tags:` in `prompt.md` are recorded, not filtered on.
  ```bash
  node plugins/devops/evals/ab-run.js --case 'triggers/*-de' --runs 1
  ```
- **Cost note**: 100 generated cases at ≈$0.3–0.8 each is real money — run a
  skill or language slice, not the whole set, unless a
  full trigger-preservation sweep is actually needed (e.g. before PR 3 shortens
  descriptions).
- **What the eval runner does NOT fire, unlike a real session**: in a real
  session `prompt.skill.enforce` turns the unambiguous part of the
  `triggers:` frontmatter (multi-word phrases, slash forms, a curated
  single-word allowlist) into a mandatory invoke before the model even sees
  the prompt — for those, the router decides, not the model. Generic single
  words ("error", "audit", "polish") never pass the router, so for them these
  cases are the ONLY coverage. The eval runner
  fires no `UserPromptSubmit` hooks (same constraint noted in delegation/
  above), so a passing case here means the model chooses the skill from its
  description/training alone. That is a stronger, not weaker, signal than the
  router path, which is why these cases exist separately from the router's own
  unit tests.
- **`auto-guide` is intentionally absent here**: its trigger is
  `stop.guide.handoff`, a Stop hook on Claude's *own* answer (it fires when
  Claude hands a web step to the user), not on the user's prompt. There is no
  natural user prompt that should trigger it, so it has no case in this
  directory — coverage lives in the hook's own unit tests.
- Every prompt carries the same `[delegation-policy]` nudge line as
  `delegation/`, for the same reason: the eval runner injects no
  `prompt.knowledge.dispatch` SessionStart/UserPromptSubmit output, and the
  generator pins the line verbatim from that hook.

## Opt-out live check (`optout-live-check.js`)

Not an `ab-run.js` case: `ab-run.js` disables the installed plugin and loads a
`--plugin-dir` copy, which hides exactly what this guards — the account-synced
copy (`plugins/synced/…`, Desktop `rpm/…`) that ignored
`enabledPlugins["devops@dotclaude"]=false`. The script runs two real
`claude -p … --model haiku --output-format json --session-id <uuid>` calls in
temp git projects (control without an entry; opted-out with `false` in both
`.claude/settings.json` and `settings.local.json`), then reads the session
transcript `~/.claude/projects/*/<uuid>.jsonl` and asserts `[devops] version=`
is present in the control and absent when opted out (never the answer text).
A control without the marker is a failure, not a pass. Exit 0 pass · 1 fail ·
3 inconclusive · 2 usage; `--dry-run` prints the commands; temp projects are
removed (`--keep` to inspect).

```bash
node plugins/devops/evals/optout-live-check.js              # real run, ~1-2 min
node plugins/devops/evals/optout-live-check.js --dry-run
node plugins/devops/evals/optout-live-check.js --billing api  # own terminal only
```

Billing follows `deep-knowledge/api-credits.md` § Evals: API credit only from
your own terminal with a stored key (`--billing auto` default; if the control
shows no marker under the key, one retry on the plan login, since an API-key
login may not load the synced copy); inside a session it uses the plan.

Gate: `ship_promote` (`mcp-server/ship/tools/promote.js`) runs it before any
promotion to beta / stable when the repo is the plugin source, and refuses on a
fail or inconclusive result. Alpha ships and `ship_release` are not gated.
There is no skip parameter (the tool has no skip convention).
