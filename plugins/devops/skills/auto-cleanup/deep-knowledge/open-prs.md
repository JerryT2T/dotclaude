# Repo-Health Open-PR Inventory

Per-PR detail of SKILL.md Step 5b, read on demand: only when `gh pr list
--state open` returned at least one PR. Every open PR becomes one ambiguous
item on the concept page — work that still has to land.

Then per PR the landing facts:

```
gh pr view <n> --json mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,commits
```

Build one entry per open PR and resolve where its head branch lives:

| `quelle` | Meaning | Derived from |
|---|---|---|
| `session` | head branch is checked out in a worktree (an Aktive Session) | worktree list from Step 2, exact ref equality |
| `lokal` | head branch exists in `refs/heads` but has no worktree | Step 2 truth source |
| `nur-remote` | head branch exists only on origin (cloud session, other machine, archived session whose worktree is gone) | `ls-remote --heads` |
| `fremd` | PR author ≠ `gh api user --jq .login` | author field |

For `quelle: session` also record the worktree's status from Step 2
(`clean` / `has-changes`) and — Desktop app only, best-effort — the owning
session: `mcp__ccd_session_mgmt__list_sessions`, match `worktreePath` /
`branch`, keep `sessionId`, `title`, `isArchived`, `isRunning`. Missing tool
or no match → `session: null`, never a failure.

**Shippability** — exactly one label per PR, decided here, not on the page:

| `shippable` | Condition | Page label |
|---|---|---|
| `yes` | own PR, not draft, `mergeable != CONFLICTING`, head is `lokal` / `nur-remote` / clean `session` | „bereit — via /do-ship landen" |
| `session-dirty` | head worktree has uncommitted changes | „in Session <title> shippen — uncommittete Änderungen" |
| `conflict` | `mergeable == CONFLICTING` | „Konflikt — /do-ship rebased, Konflikte ggf. manuell" (still selectable; `/do-ship` Step 1b resolves what it can and blocks the rest) |
| `draft` | `isDraft` | „Draft — erst fertigstellen" |
| `checks-red` | `statusCheckRollup` has a failed required check | „CI rot — /do-ship wartet nicht auf rot" (selectable, expected to block) |
| `fremd` | not the viewer's PR | „fremder PR — nicht von hier shippen" (never selectable) |

Recommend `Shippen` on the concept page only for `shippable: yes` AND
`mergeStateStatus` in `CLEAN` / `BEHIND` / `UNSTABLE` (no required failure) —
the user opts into the rest consciously. A PR is never both a delete and a
ship candidate: a head branch with an open PR is an ambiguous item whose
decision is `Shippen` / `Behalten` (no delete option); if the user ships it,
`/do-ship` removes the branch itself.

## On the completion card

Every open PR of the inventory that this run did not ship (decision `Behalten`,
or never decided) goes into the final `render_completion_card` call as an
`open[]` item — across all repos the run looked at, not only the current one:

```json
{ "kind": "ship-foreign", "repo": "wows-companion", "pr": 11,
  "ownerSession": "<sessionId or omitted>", "dependabot": false,
  "text": "wows-companion#11 — bereit, ungeshippt" }
```

- `ownerSession` = the `sessionId` the inventory matched for `quelle: session`
  (`list_sessions`); omit it when there is none (`lokal` / `nur-remote` / no match).
- `dependabot: true` for a Dependabot-authored PR (also detected from the text).
- `fremd` PRs (not the viewer's) are not offered: no item.
- Never a `reply` on these items and never plain `open` text for an unshipped PR:
  the card owns the buttons (1-2 items one "Shippen" each, from 3 one "Alle
  shippen"; Dependabot never inside it). A click goes to the owning session
  (`list_sessions` / `send_message` "ship"); with no owner the card asks for the
  user's confirmation, then the PR goes on the ship queue (Step 10b).
