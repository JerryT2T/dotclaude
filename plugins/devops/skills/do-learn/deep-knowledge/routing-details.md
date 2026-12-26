# Routing Details — Execution per Branch

Execution detail for `/do-learn` — the Q3 detection recipe it calls from
Step 2, then one section per branch for Step 3. The decision stays in the
skill body (Step 2).

Branch letters are the ones from the Step 2 matrix: A (plugin repo, plugin
rule), B (upstream issue), C (this project), D (another project), E (global).

## Detecting a different target project (feeds Step 2, Q3)

Most learnings target the current project — assume that unless the text
says otherwise. Candidates come from Claude Code's own project records, never
from a hard-coded directory:

```
node "{PLUGIN_ROOT}/scripts/recent-projects.js" [--match <name>] [--remote <owner/name>] [--within-min N]
```

It returns JSON `[{path, remote, lastActivityMs}]` (newest first; worktrees
normalised to the main repo; read-only; honours `CLAUDE_CONFIG_DIR`). Scan the
learning text for a hint, in this order:

1. **Explicit path** — an absolute path to a directory that exists.
2. **Project name** — `--match <name>` (case-insensitive substring of the
   folder name), or `--remote <owner/name>` for a repo slug.
3. **Project keyword** — "in projekt X", "im X repo", "for the X app" → as 2.

Three outcomes — keep the middle one distinct from the third:

1. **Exactly one hint, resolving to one known project** → that is the target.
   Confirm once with the user before writing.
2. **Any hint that matches no project, or several** — a path that does not
   exist, a share, a bare name matching nothing → **ask**; silently falling
   back to the current project would file another project's rule into this one.
3. **No hint at all** → current project, no ask.

Conflicting hints → AskUserQuestion with the candidates plus "current project".

### Reach by activity (branches B and D)

Applies when the target repo is not the session's own (B: the plugin repo from
a consumer session; D: another project). The session's own repo is never
asked about — implement there, also in a read-only session.

1. `recent-projects.js --within-min 60 --remote <slug>` (or `--match <name>`).
   `lastActivityMs` counts any Claude Code activity there, which includes the
   user's own sessions.
2. **A hit** → AskUserQuestion with two options: **(a) new session there /
   hand-off prompt** — emit the copy-pastable `/do-learn <learning with all
   context>` block (branch D, no-remote path), nothing is filed; **(b) issue**
   — the path below.
3. **No hit, or the script fails** → issue, no question. Without a GitHub
   remote, the hand-off block replaces the issue.

Never drop the learning: every outcome ends as an edit, an issue, or a block
the user holds.

## A — Plugin repo, plugin rule: pick the file

**Defect first.** Most learnings that reach this branch describe plugin code
misbehaving (a hook blocking the wrong command, a cleanup script trusting a
bad ref, an MCP server dying at boot). Fix them where the code lives —
`hooks/`, `scripts/`, `mcp-server/` — with a regression test beside the
module; write a `.md` rule only for the *convention* the fix establishes, if
any, where the file list below says.

For a rule (no code at fault), in order of preference:

1. **Behavioral rule for an existing skill** → `plugins/devops/skills/<skill>/SKILL.md`.
   Extend the relevant Step or append a numbered rule. Keep steps tight; if the
   rule needs more than a few lines, put the bulk in that skill's sibling
   `deep-knowledge/` and reference it from the Step.
2. **Reference content / mental model / convention** → `{PLUGIN_ROOT}/deep-knowledge/<topic>.md`.
   Grep `{PLUGIN_ROOT}/deep-knowledge/INDEX.md` first for an existing file to
   append to. After creating a new one, regenerate the index:
   `node plugins/devops/scripts/gen-dk-index.mjs plugins/devops/deep-knowledge`.
3. **Agent behavior** → `plugins/devops/agents/<name>.md`.
4. **Hook behavior** → `plugins/devops/hooks/<phase>/<hook>.js`.

**Eval case instead of (or beside) a `.md`.** A rule about *model behaviour*
(what Claude does when a skill runs) is proven by an eval case where that makes
sense: `plugins/devops/evals/skills/<skill>/<case>/` with `case.yaml`,
`prompt.md` (frontmatter `tags: [skill-body, <skill>, learned]`), `scaffold.sh`
and `graders.js`, copied from the nearest existing case (`do-learn/*`,
`auto-issue/bug-with-marker` for a stubbed `gh`). The tag `learned` makes
`evals/ship-gate.js` run it before the next ship. An eval case is a valid
solution form beside hook, skill and deep-knowledge; a code defect still gets a
regression test.

The repo-root `CLAUDE.md` is the last resort — only when neither a skill nor
deep-knowledge fits and the rule is a one-liner. The plugin directory has no
CLAUDE.md of its own; its conventions live in `{PLUGIN_ROOT}/CONVENTIONS.md`.

The `post.claude.budget` hook measures every CLAUDE.md edit (25-line budget).
If it reports, extract per `{PLUGIN_ROOT}/deep-knowledge/content-conventions.md`
or say in Step 5 why you left it.

## B — Upstream issue: what to hand over

The plugin source repo's canonical slug is `JerryT2T/dotclaude` (do not derive
it from `marketplace.json`: its owner field still names the old account). Pass
the slug straight through; do not assume a local checkout exists. Reaching the
repo by activity (an ask when it was active in the last hour): see "Reach by
activity" above.

**Same symptom before?** One call, e.g. `gh issue list --repo <slug> --state all
--search "<symptom keywords> created:>=<date 30 days ago>"`. A hit → link the
predecessors in the body and make the issue name the shared cause and prove it
(escalation), not file a fresh sibling.

In a cloud session (`CLAUDE_CODE_REMOTE=true`) the `gh issue list` above and the
filing run through REST, and a foreign repo gets an access preflight and, when
blocked, one script for the user's OS: `{PLUGIN_ROOT}/skills/auto-issue/deep-knowledge/cloud-and-access.md`.

Delegate to `/auto-issue` via the **Skill** tool (never `gh issue create`; see
`{PLUGIN_ROOT}/deep-knowledge/plugin-behavior.md` → "Issue Creation — Always
Delegate") with a self-contained prompt:

- **title** — `[BUG] <short>` for a defect, `[FEATURE] <short>` for a gap or
  improvement. Imperative, sentence case, no trailing period. The prefix must be
  one from the table in `{PLUGIN_ROOT}/skills/auto-issue/deep-knowledge/issue-rules.md`
  — `auto-issue` treats a format violation as a hard error.
- **body** — the full learning text, plus `Captured from a session in
  {current-project}.`, plus which plugin part it concerns (skill / hook / agent /
  MCP / convention), plus a `**User value:**` line (`auto-issue` Step 1a
  rejects an issue without one) phrased as the effect on anyone using the
  plugin ("every project hitting X stops losing Y"), not on this session.
  Close the body with an **Environment** block, so a later triage can tell
  whether a fix landed after the version that hit it:

  ```
  **Environment**
  - Plugin: devops v<version from {PLUGIN_ROOT}/.claude-plugin/plugin.json>
  - Claude Code: <`claude --version`> · <surface: Desktop app | terminal | IDE>
  - Model: <session model id>
  - OS: <platform + version>
  ```

  Fill every line from the real source in this session, never from memory; a
  value that cannot be read is written as `unknown`, never left out.
- **Beweis** (mandatory block in the body, in the language of the rest of the
  body per `issue-rules.md`; `auto-issue` keeps its own body language rules):

  ```
  **Beweis**
  - Kind: Regressionstest | Eval-Case
  - Trigger: "<the user's words that exposed it, verbatim>"
  - Pass criterion: <what a green test / a passing grader observes>
  ```

  Code defect → `Regressionstest`; rule about model behaviour → `Eval-Case`
  (a consumer project has no eval suite, so this block is how the proof reaches
  the repo that has). A missing block is a hand-over error.
- **target repo** — the slug, so the issue lands upstream rather than in the
  consumer repo. `auto-issue` Step 1 takes this as `{target_repo}` and passes
  it to `gh issue create --repo`; its Step 4 verifies the returned URL's
  `owner/name` against it.
- **issue type** — `bug` or `feature` accordingly.
- **one topic per issue** — a learning covering two independent topics is two
  hand-overs in the same `/auto-issue` call, cross-linked (Split rule in
  `issue-rules.md`), never one issue with both.

Nothing is persisted locally in this branch. Report the issue URL after
checking its owner/name is the upstream slug — an issue in the consumer repo
also returns a valid-looking URL.

**If `auto-issue` declines** (user-value gate): do not drop the learning —
re-frame the body around the user-visible effect of fixing the defect ("every
project using the plugin keeps hitting X"), or fall back to branch D's
copy-pastable prompt so the user can file it themselves.

## C — This project: pick the container

Prefer the largest fitting container: **deep-knowledge > skill > CLAUDE.md**.

- **Reference / explanation / mental model** → `{project}/.claude/deep-knowledge/<topic>.md`
  (e.g. `architecture.md`, `data-flow.md`). Mirrors the plugin's own layout,
  under `.claude/` so all project-level Claude config sits in one place
  (`{PLUGIN_ROOT}/deep-knowledge/claude-directory-structure.md`). Create the
  directory if missing; append under a short heading.
- **A rule about how Claude works in this repo (when X, do Y)** → the repo's
  root `{repo-root}/.claude/rules/<topic>.md`. Claude Code loads that folder in
  local sessions and in cloud threads of a Claude Project, so nothing has to be
  migrated when a Claude Project or a cloud thread appears later. One topic per
  file, kebab-case name, the rule as 1–3 lines with its why; Grep the folder
  first and extend a file that already covers the topic. Never `devops.md` —
  that file is the plugin's managed block (`scripts/cloud-rules.js`). Optional
  `paths:` frontmatter scopes a rule to files. The root of the repo, not the
  session's folder: a session in a subfolder or a worktree writes to the repo
  root of its own checkout.
- **A rule that is a skill's own procedure** (it only makes sense inside a
  project skill that exists) → that skill's `reference.md`. A skill extension
  stays an extension (C-override below): it does **not** load in a cloud thread
  without the project plugin — the report says so.
- **A rule that spans repos** (a Claude Project with several repos, "fürs
  Projekt" meaning all of them) → no file. Hand it over as ready text for the
  Claude Project's instructions (Project settings > Memory > Project
  instructions; 16,000 characters), in the report, and tell the person to paste
  it there. Never write the same rule into every repo.

Append a one-line pointer to `{project}/CLAUDE.md` only as a last resort, so the
new file gets discovered. The `post.claude.budget` hook measures the result;
relay what it says rather than counting lines yourself.

### Which project is meant in a thread

In a thread of a Claude Project, "fürs Projekt" / "for the project" can mean
this repo, another repo of the Claude Project, or the whole Claude Project. A
thread answers with a reply, not with `AskUserQuestion`: post ONE numbered reply
(`post_message`) — 1 this repo (name it), 2 another repo of the project (name
them when known), 3 the whole Claude Project, a rule across repos — and take the
person's next message as the answer. 1 → the rules file above; 2 → Q3's other-
project path (branch D); 3 → "A rule that spans repos". A rule that names its
repo, or a Claude Project with a single repo, needs no question. A Desktop or
terminal session keeps the normal Q3. The thread channel itself (numbered reply,
title head) is the thread rules' business, not this skill's.

### A learning handed over from the project chat

The coordinator cannot run this skill (no repo, no plugin), so a "devops learn"
the person says in the project chat arrives as a thread whose relay orders
do-learn, ideally with the person's message attached (`<cited author="user">`).
That relay is the invocation. The person already said it once and is away:
skip Step 1's confirm line ("Learning: … — richtig?") when the cited message
plus the coordinator's context name the surprise, derive the rule, execute the
branch, and put the verbatim rule in the report so the person can correct it
afterwards. Ask (numbered reply) only when the learning stays ambiguous. A
learning about how threads and the coordinator work together is a plugin rule
(Q1): `{PLUGIN_ROOT}/deep-knowledge/project-threads.md`, and for the coordinator's side the
text in `{PLUGIN_ROOT}/deep-knowledge/project-instructions-snippet.md`.

### Scheduled-task rules — the runbook is the home

A learning about a Desktop scheduled task (the routine forgets pushed-but-
unmerged branches, lets review holds rot, leaves idle-tick sessions
un-archived) has exactly one home: **the file the task reads at the moment
the rule applies**.

1. Read `~/.claude/scheduled-tasks/<name>/SKILL.md` and find the runbook it
   delegates to (typically `docs/<routine>.md` or `.claude/deep-knowledge/…`
   inside the project it names). A rule for the *work path* — what to do with
   a queue item, how to ship, what to verify — goes into that runbook, under
   the step it changes. The runbook is repo-tracked, so the rule ships with
   the project and survives task re-creation.
2. Only a rule for the *tick itself* — the gate, the idle exit, session
   hygiene, what runs before the runbook is opened — goes into the task's
   `SKILL.md`. Edit it in place; a twin task with an identical body (a day/
   night pair) gets the same edit.
3. Never a third file — rules split across several files leave the next run
   unable to tell which one wins.

The task's `SKILL.md` lives under `~/.claude/`, but it exists for one project
only — routing treats it as that project's file (branch C, no branch-E ask).
The commit of a runbook change goes through the project's normal ship path;
the `pre.ship.guard` hook blocks a hand-rolled `gh pr create`/`gh pr merge`
from here just as it does anywhere else.

### C-override — a deliberate deviation from a plugin default

The narrow case where the current project customizes plugin behavior and the
rule must **not** become the plugin default.

The entry condition (SKILL.md tie-breaker 3) is a reason *why every other
project would be wrong to inherit this*, not why this project wants it. "Our branches are all
named `feature/xyz`, so `/do-ship` should allow slashes" is a plugin bug wearing a
project's clothes: every consumer with that naming hits it. Compare with "this
project's ship must skip the Docker publish step because it produces no
container artifact" — nothing to push upstream there.

A reason that only explains the local need does not count.

1. Match the learning to a plugin skill by topic (`ship`, `fix`, `concept`,
   `flow`, …).
2. Create `{project}/.claude/skills/<skill>/reference.md` if absent (never a
   `SKILL.md` — Claude Code would load it as a skill of its own), scaffolded
   from the same template as `auto-extend` Step 3.
3. Append the rule under `## Project rules` — 1–3 lines each.
4. Longer than 3 lines → put the bulk in a sibling file in that folder and
   leave a one-line pointer in `reference.md`.

No skill matches → treat it as ordinary branch C content.

## D — Another project

Resolve the target's remote: `git -C "{target_project}" remote get-url origin`.

- **Has a GitHub remote** → delegate to `/auto-issue` via the **Skill** tool,
  never `gh issue create` (that skill enforces title format, labels, milestone,
  and project-board rules, including any project extension in
  `{target_project}/.claude/skills/auto-issue/` — see
  `{PLUGIN_ROOT}/deep-knowledge/plugin-behavior.md` → "Issue Creation — Always
  Delegate"). Target repo set to that project, title
  `[CHORE] Capture learning: <short>`, body = the learning plus
  `Captured from a session in {current-project}.` and a `**User value:**` line
  naming what following the rule improves, plus the branch B **Environment**
  block when the learning is about a tool or plugin behaviour, plus the branch B
  **Beweis** block (kind, trigger verbatim, pass criterion) and the branch B
  same-symptom search, type `chore`.
  If it declines, fall
  through to the no-remote path below.
- **No GitHub remote** → ask first. Default option (a): emit a copy-pastable
  block for the user to paste into that project's session —

  ```
  /do-learn <learning text including all context>
  ```

  plus a one-line summary of what the rule should achieve. Option (b), only on
  explicit confirmation: apply the change directly with Edit/Write.

## E — Global or unscoped

**This turn only asks; it writes nothing**: no file under `~/.claude/`, none in the repo, no feedback
memory as a stand-in. "In every project" in the user's own prompt is the reason for this question, not
its answer. Ask (`AskUserQuestion`; not available → as the last line of the reply):

> "Diese Regel betrifft globale Claude-Anweisungen (nicht projektspezifisch).
> Soll ich sie wirklich global persistieren oder lieber projektspezifisch?"
>
> 1. Global in `~/.claude/…` (proceed)
> 2. Stattdessen im aktuellen Projekt persistieren (re-route to B or C)
> 3. Abbrechen

**Cloud container** (`CLAUDE_CODE_REMOTE=true`): a `~/.claude/` write is lost with the container, so
option 1 is not offered. Offer: a rule in this repo (re-route to B or C), the rule's text to paste into
Project settings > Memory, or cancel.

Never write `~/.claude/CLAUDE.md` without the user's answer to this question.

## Usage-format drift notice

The SessionStart line `[ss.usage.drift.notice]` (`hooks/lib/usage-drift.js`, at most once a calendar month per machine) offers "devops learn" when the claude.ai usage response lost its weekly data or changed shape. A missing or null `five_hour` is not drift, nor is a null `seven_day`; the next healthy response clears the record. Treat it as a plugin issue (branch B): search for the same signature first, then file one issue per topic. The notice never files anything by itself; the user's "devops learn" is the click.
