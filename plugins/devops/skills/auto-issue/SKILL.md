---
name: auto-issue
version: 0.3.0
description: >-
  Create, refine or update GitHub issues and milestones with enforced title
  format and labels. The single owner of every issue write: skills, agents and
  hooks delegate here instead of calling `gh issue create` / `gh issue edit`.
  Do NOT trigger for: PR creation (do-ship), commits, implementation. Triggers
  on: "create issue", "new issue", "neues Issue", "Issue erstellen",
  "refine issue", "Issue anpassen", "milestone planen".
layer: 5
invokes: []
user-invocable: false
triggers:
  en: ["create issue", "new issue", "refine issue", "update issue", "plan a milestone"]
  de: ["neues Issue", "Issue erstellen", "mach ein Issue", "Issue refinen", "Issue ergänzen", "Issue anpassen", "milestone planen"]
allowed-tools: Bash(gh *), AskUserQuestion, Read, Grep, mcp__plugin_devops_dotclaude__health_check, mcp__plugin_devops_dotclaude__match_issues, mcp__plugin_devops_dotclaude__render_completion_card
---

# Setup Issue — GitHub Issue & Milestone Management

Create issues and milestones with enforced formatting and optional board
integration, and refine existing issues in place. Every GitHub issue write in
the plugin goes through this skill (`{PLUGIN_ROOT}/deep-knowledge/plugin-behavior.md` →
"Issue Creation & Editing — Always Delegate").

## Invocation modes

| Mode | When | Steps |
|---|---|---|
| **create** (default) | no existing issue is named | Step 1 → 1a → 2 → 3 → 4 → 5 |
| **refine** | an existing issue number / URL is named, or a caller hands over `{issue}` | Step 1 → 1a → R1 → R2 → R3 → 5 |

### Caller hand-over (non-interactive)

Other skills and agents (`/do-run backlog` Step 2, `/auto-concept` `create-issues`,
`/do-learn`, `/do-batch`, and the orchestrator on behalf of a `pox` review's
follow-ups) invoke this skill through the **Skill** tool with a
self-contained prompt. When the hand-over carries every required field, no
`AskUserQuestion` fires — the caller already decided. Ask only when a
required field is missing **and** the user is present; otherwise apply the
documented default silently and report the omission in the card.

Hand-over fields — create: `title`, `type`, `body` (with the
`**User value:**` line), optional `target_repo`, `labels`, `milestone`.
Refine: `issue` (number or URL), `refinement` (the section content, see R2),
optional `title`, `type`, `labels`, `milestone`, `target_repo`. The caller
supplies content; this skill supplies format, gate, labels, board, verify and
the card.

## Step 0 — Load Extensions

Injected by the override loader (`[skill-overrides]` block); none shown → none exist.

**Project extensions define:**
- GitHub owner and project board ID
- Additional required labels (e.g., `role:*`, `module:*`)
- GraphQL field IDs for board status/custom fields
- Milestone naming preferences

## Step 1 — Gather details

Determine from user input or the caller hand-over; ask via AskUserQuestion
only for what is still missing (see "Caller hand-over" above):
- **Mode**: `refine` when an issue number / URL / `{issue}` is given, else `create`
- **Title**: `[TYPE] Short imperative description` (deep-knowledge/issue-rules.md;
  never `[FIX]` — bugs are `[BUG]`)
- **Type**: bug, feature, refactor, chore, design, docs
- **Description**: Imperative mood, sentence case, no trailing period
- **Target repo** (`{target_repo}`): an `owner/name` slug when the issue belongs
  to a **different** repository than the session's. Absent → the current repo.
- Any additional required fields the project extension defines (roles, modules).

In `refine` mode, title / type / description come from the existing issue
(`gh issue view {issue} --json number,title,body,labels,milestone,state,url`
— with `--repo "{target_repo}"` when set) and are only *checked*, not asked:
a title that violates the format (or uses `[FIX]`) is corrected in R3, never
questioned. A closed issue is refined only when the caller says so
explicitly; otherwise stop and report it.

### Target repo — when a caller hands one over

Callers route issues to other repositories (`/do-learn` files plugin defects
against the plugin source repo from a consumer project). An issue created in
the wrong repo looks successful and leaves the real one untouched.

- Carry `{target_repo}` through to Step 2 as `--repo`, to Step 3's skip
  condition, and to Step 4's check.
- Labels, milestones, and board fields of the *current* project may not exist
  in `{target_repo}`. Verify with `gh label list --repo {target_repo} --limit 1000 --json name --jq '.[].name'`
  (the default list is capped at 30 labels; no `--search` filter, so
  `role:*`/`module:*` labels show up too) before
  sending any label — check **every** label you send, **including `type:*`**: `gh issue create` hard-fails on
  an unknown label. Missing there → create the issue without it and say so,
  rather than losing the issue. Drop milestone/board steps unless the target
  is configured for them.

**Access and cloud sessions** (deep-knowledge/cloud-and-access.md): with a foreign
`{target_repo}`, probe push access before the work and name a missing access in
one line with its fix; a blocked write is delivered in the same turn as one
script for the user's OS plus its start command. When `CLAUDE_CODE_REMOTE=true`
use the `gh api` REST forms from that file instead of `gh issue ...`
(GraphQL is blocked there), keeping the `# via auto-issue` marker.

## Step 1a — User-value gate (mandatory)

Apply the gate from deep-knowledge/issue-rules.md to every issue before
creating or refining it: implementing this one issue alone must already
produce a positive user effect, direct or indirect. Failing issues are not
created; their sub-tasks are bundled into one issue as issue-rules.md
describes. In `refine` mode an existing body without the `**User value:**`
line gets one written in R2 — an issue that cannot honestly carry that line
is reported as failing the gate, not silently refined.

Multiple issues in one request: gate each one in isolation **before the first
`gh issue create`**, also when the user named the number or the split. The
tell: a `**User value:**` line that needs another issue ("noticed once #2 is
in") fails. If several only pass together, create none of them: propose the
merged issue (title, sub-task checklist) and end the turn; where nobody can
answer, create the merged one. The inverse: topics that could each be fixed and
closed alone are one issue each, cross-linked with `Related: #N`, also when the
user asked for "an issue" and named both in one sentence.

## Step 2 — Create the issue

```bash
gh issue create --title '[TYPE] Title' --body "$(cat <<'EOF'
Description
EOF
)" --label "type:X"  # via auto-issue
```

Titles go in single quotes (a literal `'` becomes `'\''`); double quotes would
run backticks and `$(…)` inside a title. Bodies Claude composes itself use the
quoted-`'EOF'` heredoc form shown above, never a bare `"Description"` string.
A body that contains text fetched from GitHub (R2) never goes into a heredoc —
see R2.

With a `{target_repo}` from Step 1, `--repo` is mandatory — without it `gh`
files into whatever repo the CWD is:

```bash
gh issue create --repo "{target_repo}" --title '[TYPE] Title' --body "$(cat <<'EOF'
Description
EOF
)" --label "type:X"  # via auto-issue
```

Every `gh issue create` / `gh issue edit` this skill runs carries the trailing
`# via auto-issue` marker comment shown above — `pre.issue.guard` lets a
marked write through only while this skill runs in the current turn
(everyone else's raw `gh issue` call is blocked). Never drop the marker when
composing the command (a multi-line `\` / PowerShell-backtick continuation is
fine), and never add it to a command this skill itself did not construct.

**Never pass the body on stdin via a heredoc** (`--body-file - <<'EOF'`): the
body lines follow the opener on new lines, so the marker no longer sits on the
`gh` command's own segment and the guard blocks the write. For a multi-line
body use a command substitution:

```bash
gh issue create --title '[TYPE] Title' --body "$(cat <<'EOF'
Description

**User value:** <direct or indirect effect>
EOF
)" --label "type:X"  # via auto-issue
```

The body always includes the `**User value:** <direct or indirect effect>`
line.

Add optional flags based on project extension:
- `--label "role:Y,module:Z"` — if project defines these label categories
- `--milestone 'Name'` — if milestones are configured

## Step 3 — Add to project board (if configured)

Only if the project extension provides owner + project ID **and** the issue
landed in this session's own repository: `{target_repo}` unset, or equal to
the current repo compared case-insensitively (a `{target_repo}` that merely
names the current repo keeps its board item). GitHub accepts cross-repo
project items, so without this check a foreign issue lands on this board.

Add the issue to the project board via the GitHub API. Set custom fields
(e.g., "Agent Role") via GraphQL if the extension provides field IDs.

## Step 4 — Verify

Verify what Steps 1–3 were told to produce — a requirement they deliberately
skipped is met, not missing:
1. User-value gate passed and body contains the `**User value:**` line
2. Labels: at least `type:*` (plus any project-specific requirements) — unless
   Step 1 dropped a label the target repo does not have, which is a reported
   omission, not a failure
3. Milestone: if configured
4. Project board item: if configured **and** Step 3 did not skip it for a
   cross-repo issue
5. **Landing repo** — when Step 1 set `{target_repo}`, the `owner/name` in the
   returned issue URL must match it, compared case-insensitively (GitHub
   slugs are case-insensitive). A real mismatch means the issue was created in
   the wrong repository: say so plainly, give the wrong URL, and do not report
   success. Close the misfiled issue only if the user asks.

Missing required items = hard error. Fix before reporting success.

## Refine mode — update an existing issue

The write-back path for every skill that enriches an issue after analysis
(`/do-run backlog` Step 2 "Refine → issue", `/auto-concept` follow-ups, a user asking
to "refine #NNN"). The original body is **never rewritten** — the refinement
is one managed section the skill owns and can replace on the next run.

### R1 — Fetch and diff

`gh issue view` from Step 1 gives the current title, body, labels and
milestone. Compare against the hand-over: what is new (refinement section),
what is a correction (title format, missing `type:*`, missing milestone) and
what is already in place (no-op — never rewrite unchanged fields, every edit
notifies watchers).

### R2 — Managed refinement section

Compose the section from the hand-over `refinement` (or, on direct user
invocation, from the conversation) between two HTML markers, so a second
refinement replaces the first instead of stacking:

```markdown
<!-- refinement:start -->
## Refinement

**User value:** <one line — only when the original body has none>

### Acceptance criteria
- [ ] <observable, testable outcome>
- [ ] …

### Implementation plan
1. <file / area → change>
2. …

### Decisions
- <question → resolution, with the reason>

_Refined <YYYY-MM-DD> by <skill or "session">; size <S|M|L>._
<!-- refinement:end -->
```

Rules for the section:
- Acceptance criteria are outcomes, not tasks — the tester must be able to
  tick each one without reading the code.
- `Decisions` lists every open question the analysis resolved, so a later
  autonomous run never re-asks it.
- A `**User value:**` line already present in the original body stays there;
  the section does not add a second one.
- Project extensions may add sections (`## Test plan`, rollout notes …) —
  they go inside the markers as well.

Write it back with the body from R1: replace the text between existing
markers, else append the section after the original body (one blank line in
between):

The body contains the **fetched** issue text, which anyone can write on a
public repo — a line reading `EOF` would end a heredoc early and run the next
line as shell. So never inline it: write the full body (original text with the
refinement section replaced/appended) with the **Write tool** to
`issue-{issue}-body.md` in the session scratchpad directory (absolute path —
`{body_file}`), then pass the file:

```bash
gh issue edit {issue} --body-file "{body_file}"  # via auto-issue
```

With a `{target_repo}`, add `--repo "{target_repo}"` before `--body-file`.

Build the body from the fetched body — never from memory of what the issue
"probably" says — and never touch the text above the markers.

### R3 — Metadata corrections

Apply only what R1 flagged, each as `gh issue edit {issue} <flags>  # via
auto-issue` (flags may be combined into one call; the marker is never
omitted):
- Title not in `[TYPE] …` form, or `[FIX]` → `--title '[TYPE] …'`
- No `type:*` label → `--add-label "type:<type>"` (verify the label exists in
  `{target_repo}` first, as in Step 1)
- Hand-over names a milestone that is not set → `--milestone '<name>'`
- Extension labels (`role:*`, `module:*`) resolved the same way as in Step 2

Then verify like Step 4: re-run `gh issue view`, check exactly one
`<!-- refinement:start -->` … `<!-- refinement:end -->` pair, exactly one
`**User value:**` line, a conforming title, a `type:*` label. Anything missing
= hard error, fix before the card.

## Milestone Creation

See deep-knowledge/milestone-rules.md for naming conventions and level prefixes.

## Step 5 — Completion Card

After the issue/milestone is created or refined and verified, call
`mcp__plugin_devops_dotclaude__render_completion_card` with variant
`fallback` (no code change, no ship — just a GitHub artifact created or
updated).

Pass: `variant: "fallback"`, `summary` (e.g. "Issue #123 created" /
"Issue #123 refined"), `lang`, `session_id`, and `changes` (issue number →
title, labels, milestone; in refine mode also what R3 corrected).
Output the markdown VERBATIM as the LAST thing in the response.

**Invoked from another skill mid-flow** (hand-over): return control to the
caller **without** rendering a card — the caller's own card reports the
issues created / refined. Only a direct user invocation ends with the card.

## Rules

- This skill owns every issue write: other skills, agents and hooks delegate
  here via the Skill tool and never run `gh issue create` / `gh issue edit`
  themselves
- Issue status tracking (In Progress / Done) is handled by hooks, not this skill
