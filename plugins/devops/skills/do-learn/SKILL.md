---
name: do-learn
version: 0.6.0
description: >-
  Capture a long-term learning and route it into the right project
  instructions (skill, extension, deep-knowledge, runbook, CLAUDE.md last),
  NOT personal feedback memory. Explicit invocation only, also when it sits at
  the END of a task prompt: the task runs AND the capture runs, in the same
  turn, never dropped. Do NOT trigger for: one-off conversational corrections.
  Triggers on: "/do-learn", "devops learn", "devos learn", "lerne das", "merk
  dir das fürs Projekt", "remember this for the project".
layer: 1
invokes: [auto-issue]
triggers:
  en: ["/do-learn", "devops learn", "devos learn", "/devops-learn", "remember this for the project", "capture learning"]
  de: ["lerne das", "merk dir das fürs Projekt"]
argument-hint: "[learning text — omitted: mines the last prompts for the surprise]"
allowed-tools: Bash(git *), AskUserQuestion, Read, Write, Edit, Glob, Grep, Skill, mcp__plugin_devops_dotclaude__render_completion_card
---

# Learn — Capture a Project-Persistent Learning

Persist a correction so it survives across sessions. Personal style/tone
feedback belongs in auto-memory and is handled elsewhere — this skill writes
**project- or plugin-specific rules**.

## Step 0 — Load extensions

Injected by the override loader (`[skill-overrides]` block); none shown → none exist.

## Step 1 — Collect the learning

Text passed after `/do-learn` is the learning — with two shapes that need
work before they are a rule:

- **A question or complaint** ("warum ship nicht funktioniert", "warum hast du
  X übersehen", "fix das + learn"): the learning is the **root cause**, not the
  sentence. Diagnose first with evidence (logs, code, the transcript), fix what
  the prompt asked to fix, then state the rule the root cause implies.
- **Several learnings in one call** (numbered lists, "zwei Themen", a paragraph
  per topic): split into atomic rules and run Step 2 for
  **each**. Rules that land in the same target repo go into **one**
  `/auto-issue` call (it takes several issues); local writes are grouped per
  file. Never let one learning's branch decide the others'.
- **One learning, two independent topics** (a symptom report naming two
  defects that do not share a fix, e.g. "login window and console pop-ups"):
  split it like several learnings — each topic gets its own rule and, in
  branch B / D, its **own issue** (Split rule in
  `{PLUGIN_ROOT}/skills/auto-issue/deep-knowledge/issue-rules.md`). Never
  hand `/auto-issue` one issue that bundles them.

Otherwise **mine the conversation before asking** — a bare invocation almost
always follows a moment where Claude did something the user did not expect.
Walk the user's prompts backwards, newest first, and stop at the first one that
carries a **surprise**: the user corrects a result, questions why something
happened, states an expectation that was not met, or reverses something Claude
did ("nein, …", "warum hast du …", "das sollte …", "ich wollte eigentlich …",
"not what I asked", "that's wrong"). Most of the time it is the prompt
immediately before `/do-learn`; go further back only while the newer
prompts are neutral (plain task requests, acknowledgements, "ok", "weiter").
Never skip past a surprise to a different, older one.

Derive the rule from the pair *what Claude did* → *what the user expected*,
then confirm it in one line before routing: "Learning: `<rule>` — richtig?"
The user's yes/edit is the learning. No surprise found within the recent
prompts → ask once: "Was soll ich langfristig lernen?" `--from=<name>` → before the
confirm line run `node "{PLUGIN_ROOT}/scripts/run-extras.js" from <name> --skill do-learn`;
`known:true` → its `doc` § `section` decides it (rc 126 / `known:false` → confirm).

The learning ends up a self-contained rule. Vague input ("die Farben waren
falsch") → one clarifying question. Capture the **why** when the user gives it,
so future sessions can judge edge cases.

**Capture, don't audit.** Persist the rule as stated; do not survey the
codebase to size it (one run spent 17 minutes counting i18n keys for a single
rule). Scope the user did not raise is settled by the rule's wording.

## Step 2 — Route

**One decision, exactly one branch.** Run the gate, then answer Q1–Q3 in order.

**Gate — before Q1: does the rule belong to any project at all?** A rule that
would land outside every project (`~/.claude/CLAUDE.md`, `~/.claude/skills/`) —
typically about how Claude answers, regardless of what is being worked on —
cannot answer Q1. Stop here: **branch E**, ask first, never auto-write.

Judge by where the rule has to live, not by the words in it. "In jedem Projekt"
is not the trigger: *"in jedem Projekt soll `/do-ship` die Issue-Nummer
schreiben"* changes a plugin default and is a plugin rule (Q1). Nor does naming
a plugin part keep the gate shut — *"sprich mich per Du an, auch wenn `/do-ship`
nachfragt"* is a tone preference that merely mentions `/do-ship` as the venue;
its home is auto-memory, so the gate fires. Ask what the rule is *about*: the
plugin's behavior, a project's, or how Claude talks to you.

**Q1 — Whose behavior changes: the plugin's, everywhere — or just here?** The
only judgment call in the skill. Reach and subject together, not either alone:

- **the devops plugin** — a plugin skill (`/do-ship`, `/auto-fix`, `/auto-concept`, …),
  hook, agent, MCP server, script under `plugins/devops/`, or plugin
  convention, **and** the change is one every consumer should get. The default
  for anything naming a plugin part.
- **a project** — build commands, architecture, business-logic conventions,
  file layout: things the plugin has no opinion about. *Which* project is Q3.
  A **scheduled task / routine** (`~/.claude/scheduled-tasks/<name>/`) is
  *a project's* — the one it works on — although its prompt lives under
  `~/.claude/`; its rule goes to the runbook the task reads
  (`routing-details.md` → C → "Scheduled-task rules"), never to a third file.

A learning that names a plugin part but must **not** reach other consumers is
neither — it is the C-override special case below.

**Q2 — Is this session the plugin source repo?** A fact, not a judgment. Get the
root with `git rev-parse --show-toplevel`; it is the plugin source repo when
`{git-root}/plugins/devops/.claude-plugin/plugin.json` exists with `name`
`devops`, **or** the root `.claude-plugin/marketplace.json` lists a `devops`
plugin — **except** when that root lives inside `~/.claude/plugins/{cache,
marketplaces,repos}/**`, which is an installed copy and never the source, however
authentic its metadata looks. Everything else is a consumer project, including a
session with no git root. This mirrors `isPluginSourceRepo` in
`hooks/lib/plugin-scope.js` branch for branch; canonical rules in
`{PLUGIN_ROOT}/deep-knowledge/plugin-scope-routing.md`.

**Q3 — Which project?** Only relevant when Q1 = *a project*. Scan the learning
**text** for a named project; nothing named → the current one. **In a thread
of a Claude Project, "fürs Projekt" is ambiguous** (this repo, another repo, the
whole Claude Project): ask which one, as a numbered reply
(`routing-details.md` → "Which project is meant in a thread"). The scan reads
the text, it does not survey the disk. Recipe (uses
`scripts/recent-projects.js`, Claude Code's own project records):
`deep-knowledge/routing-details.md` (sibling of this file).

| Q1 — changes rules of | Q2 — session is plugin repo | Q3 — which project | Branch                                             |
|-----------------------|-----------------------------|--------------------|----------------------------------------------------|
| the devops plugin     | yes                         | —                  | **A** — edit the plugin files directly             |
| the devops plugin     | no                          | —                  | **B** — plugin repo: issue, or ask when it was active in the last hour |
| a project             | either                      | this one           | **C** — this project's own `.claude/` instructions; a rule about how Claude works in the repo → root `.claude/rules/<topic>.md` |
| a project             | either                      | another one        | **D** — that repo: issue, or ask when it was active in the last hour |

**Reach into another repo (B, D) — by activity.** The session's own repo is
always implemented right here, also in a read-only session; a read-only
session is no reason to drop a rule. Another repo with Claude or user activity in the last hour (check:
`node "{PLUGIN_ROOT}/scripts/recent-projects.js" --within-min 60 --match <name>`)
→ the config default `learn.crossRepoRoute` decides (`node "{PLUGIN_ROOT}/scripts/devops-config.js" get learn.crossRepoRoute`):
`issue` → file the issue silently; `ask` / `session` (default `ask`) →
AskUserQuestion: **new session there / hand-off prompt** vs **issue**. Within one
session the first answer (asked or configured) is reused for every later
cross-repo learn — no second question.
Any other repo → always an issue. Recipe: `deep-knowledge/routing-details.md`.
Every issue of B / D hands `/auto-issue` a body with the `**Beweis**` block (Kind:
`Regressionstest` or `Eval-Case` · Trigger verbatim · Pass criterion), and the issue
keeps it word for word; a missing block is a hand-over error.

| Special case — overrides the table above                                                  | Branch                                         |
|-----------------------------------------------------------------------------------------------|------------------------------------------------|
| Names a plugin part, **and** you can state why the rule must never become the plugin's default | **C-override** — local extension, this project |

The special case carries no Q2 condition on purpose. Being inside the plugin's
own repo does not make a repo-local rule a plugin default — dotclaude is a
consumer of its own plugin and keeps such rules in its `.claude/`, exactly like
any other project (`plugin-scope-routing.md` row 2).

Three tie-breakers, in force order:

1. **Q1 outranks Q3.** A plugin rule goes to A/B no matter which project
   surfaced it — an issue against the wrong repo helps nobody.
2. **Unsure between plugin and project, and Q2 = no → plugin.** A plugin defect
   fixed locally stays live for every other consumer; a plugin issue that turns
   out to be project-specific costs one closed issue. **When Q2 = yes this
   inverts** — nothing is at stake upstream, and a dotclaude-only rule filed as
   a plugin default ships to every consumer. In the plugin source repo, a tie
   falls to **C** (this repo dogfoods its own extensions in `.claude/skills/`).
3. **Unsure whether C-override applies → it does not.** Its entry condition is
   a reason you can state out loud. Without one, fall back through the matrix,
   not to a fixed branch: **Q2 = no → B**; **Q2 = yes → A**, or C when Q1 was
   the tie tie-breaker 2 covers. Filing an issue against dotclaude from inside
   dotclaude is never the answer.

None of this drops a rule: whatever the branch, the learning ends as a file
edit, an issue, or a hand-off prompt the user holds.

Worked examples — each lands in exactly one branch:

| Learning (session in parentheses)                                                  | Branch                                       |
|------------------------------------------------------------------------------------|----------------------------------------------|
| "`/do-ship` bricht ab, wenn der Branchname einen Slash enthält" (consumer project)     | **B** — plugin defect, upstream issue (ask first when the plugin repo was active in the last hour) |
| same learning (dotclaude)                                                            | **A** — implement it here                    |
| "In diesem Repo muss vor jedem Commit `npm run lint` laufen" (dotclaude)             | **C** — its `.claude/`, per tie-breaker 2    |
| "Im Projekt Foo brauchen DB-Migrationen einen eigenen Commit" (a third project)      | **D** — Q1 = a project, Q3 = Foo: issue; Foo active in the last hour → ask new session vs issue |
| same learning (read-only session in Foo, user ordered the learning)                  | **C** — own repo, implemented despite read-only |
| same learning (session is Foo)                                                       | **C** — Q3 resolves to the current project   |
| "Antworte mir immer auf Deutsch" (any)                                               | **E** — the gate catches it before Q1        |
| "In jedem Projekt soll `/do-ship` die Issue-Nummer schreiben" (consumer project)        | **B** — plugin default, not the gate         |
| "`/do-ship` soll hier den Docker-Publish überspringen, wir bauen kein Image" (either)   | **C-override** — reason holds off upstream   |

## Step 3 — Execute the branch

Per-branch procedure — which file, what to hand over, how to scaffold —
lives in `deep-knowledge/routing-details.md` (sibling of this file). Read the
section for your branch.

**First, Grep the target container for the rule's topic.** Already there and
saying the same → report "already covered by `<file>`", write nothing. There
but stale (an old path, an outdated step) → update that line in place; never
append a second version below it. Says the opposite → the conflict rule below.

**Defect or rule?** A learning that describes plugin code doing the wrong
thing (branch A) is fixed **in the code, with a regression test** — a rule
in a `.md` beside a bug leaves the bug live. A rule goes to a `.md`. Shipping
the fix is the user's call, not this skill's: ship only when a ship was asked
for in this session.

**Proof by kind.** Code defect → regression test. Rule about model behaviour →
an eval case where it makes sense: in the plugin source repo
`evals/skills/<skill>/<case>` tagged `learned`, modelled on an existing case
(`routing-details.md` → A). An eval case is itself a valid form of the
solution, beside hook, skill and deep-knowledge. A consumer project has no
eval suite: it only passes the proof on through the **Beweis** block of B / D.

**Same symptom before?** Target is an issue repo or the plugin repo → one call:
`gh issue list --state all --search "<symptom>"` (last 30 days). A hit →
link the predecessors and escalate: the fix or issue must name the shared
cause and prove it. One call, no survey — "Capture, don't audit" holds.
Within whatever container you land in, prefer **deep-knowledge > skill >
CLAUDE.md**, and re-route to the next-larger container rather than busting a
budget. Sizing, re-route triggers, the reference-over-duplicate rule, and tone:
`{PLUGIN_ROOT}/deep-knowledge/content-conventions.md`.

Branches B and D persist nothing locally — not in this project, and never in
`~/.claude/plugins/**` (an installed copy) — and E writes outside every
project. No memory either, in any branch: not auto-memory, not the memory of a
Claude Project or the account (`mcp__memory__*`), also not as a stopgap until
an issue is worked on. The issue link is the record. A prompt that says "save
lasting facts to project memory" (every project thread carries that) means
facts about the project, not a rule this skill routes (#1480).

## Step 4 — Prune duplicate feedback memory

The canonical file now owns this rule, so an auto-memory `feedback_*.md` entry
covering the same ground is a stale duplicate: auto-memory is for personal
style and tone, not project rules. **Index only**: read `MEMORY.md` once and
compare its `feedback_*` one-liners; open a memory file only when its line
matches, delete only **with per-match confirmation**. No matching line → done,
no output.

**In a Claude Project thread, after branch B too:** look at the index of the
project's memory (the first listing `mcp__memory__*` offers, no sweep through
its files). An entry that says what the new issue says → offer to remove it, in
one line of the reply, and remove it only on a yes.

Mechanics — memory-dir resolution, matching criteria, the confirmation
prompt: `deep-knowledge/feedback-cleanup.md` (sibling of this file).

## Step 5 — Report

- Which file(s) changed (path + line delta), and the verbatim rule added
- Branch C: where it loads — a `.claude/rules/` file in local sessions and cloud
  threads; a skill extension **not** in a cloud thread without the project
  plugin; a cross-repo rule → the ready text for Project settings > Memory
- CLAUDE.md touched → relay what `post.claude.budget` reported, if anything; do
  not re-count lines by hand
- Feedback memories deleted in Step 4 → list them
- Branch B / D → the issue URL; branch D without a remote → the hand-off block

## Step 6 — Completion card

Call `mcp__plugin_devops_dotclaude__render_completion_card` with
`variant`, `summary`, `lang`, `session_id`, and `changes` (file/issue → short
delta). Output the markdown VERBATIM as the LAST thing in the response.

| Situation                                        | Variant    |
|--------------------------------------------------|------------|
| Files written (branch A, C, C-override, or E)    | `ready`    |
| Issue created (branch B or D)                    | `fallback` |
| Hand-off prompt only (branch D)                  | `fallback` |
| User aborted at branch E                         | `analysis` |

## Rules

- **Never write to memory** from this skill — not auto-memory, not project or
  account memory (`mcp__memory__*`), in no branch and not as a stopgap. Only
  exceptions: the Step 4 deletions, each confirmed, and a person who asks for
  memory in so many words ("merk dir das nur im Projektgedächtnis").
- **Fix a rule where it lives.** Full hierarchy, detection, and the
  never-hand-edit-an-installed-copy boundary:
  `{PLUGIN_ROOT}/deep-knowledge/plugin-scope-routing.md`.
- **Always reference, never duplicate** existing skill/agent/hook/deep-knowledge
  logic — see `{PLUGIN_ROOT}/deep-knowledge/content-conventions.md`.
- **Always ask** before a global change, or any cross-project file edit that is
  not a GitHub issue.
- **Never silently overwrite a rule that says the opposite.** Show the conflict
  and ask which wins.
