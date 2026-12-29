# Release Flow

## Commit + Push

Stage version-bumped files and remaining changes. Commit per `{PLUGIN_ROOT}/deep-knowledge/commit-conventions.md`.

```bash
git push -u origin <branch>
```

## Create PR

Create a pull request via the GitHub API:

- Title: `<type>(scope): subject` — under 70 chars
- Body MUST start with `Closes #NNN` / `Fixes #NNN` for every resolved issue
- Base branch: `main`
- Include a `## Summary` and `## Test plan` section in the body

## Pre-Merge CI Checks Gate

Between PR creation and merge, `ship_release` waits for the PR's checks: as long
as they are pending and none is red, 30 min at most. See `quality-gates.md → Pre-Merge CI Checks Gate`.

- **green** → continue to merge
- **failed / timeout** → return success: false, do NOT merge, render `ship-blocked` card
- **no checks configured** → silent skip
- **bypass**: `skipChecks: true` or `DEVOPS_SHIP_SKIP_CHECKS=1` (hot-fix only)

This prevents the historical failure mode where lokal grün + merge → CI rot auf
`main` without anyone noticing.

## Merge PR

Merge the PR via the GitHub API:

- Strategy: squash merge
- The remote branch is deleted after the merge, pinned to the merged head; one that moved on stays
- Verify remote branch is gone: `git ls-remote --heads origin <branch>`
- If branch persists (API hiccup), cleanup step 3 handles it as a fallback

## Tag — alpha channel (ring model)

After merge, `ship_release` creates the ANNOTATED alpha tag on main:

```bash
git tag -a alpha/v<X.Y.Z> origin/main -m '{"channel":"alpha","version":"<X.Y.Z>"}'
git push origin alpha/v<X.Y.Z>
```

- Tag on the **squash-merge commit on main** — not on the feature branch
- Format: `alpha/vX.Y.Z` — every ship publishes to the earliest channel;
  `beta/vX.Y.Z`, `stable/vX.Y.Z` and the bare `vX.Y.Z` alias are created by
  `/do-ship promote` (promotion, same SHA)
- Annotated, never lightweight — promotion time/actor must be derivable from
  the tag object (all channel tags share one commit)
- Skip if version bump was "none"
- Verify tag exists: `git ls-remote --tags origin | grep "alpha/v<X.Y.Z>"`
- Published tags are immutable — never move or delete them

### When the session cannot push the tag — owner hand-off (#566)

A push the remote refuses for permission reasons (403, `Permission … denied`,
a protected-tag rule, `GH013`) is not retried — it fails the same way every
time. `ship_release` drops the unpushed local tag and returns
`tagHandoff: { tag, target, permanent, reason, commands, gates, note }`; a push
that kept failing on transient errors carries the same block with
`permanent: false`. `commands` is the copy-ready sequence the owner runs:

```bash
git fetch origin main
git tag -a alpha/v<X.Y.Z> <merge sha> -m '{"channel":"alpha","version":"<X.Y.Z>"}'
git push origin alpha/v<X.Y.Z>
git ls-remote --tags origin alpha/v<X.Y.Z>
```

Done only when `ls-remote` lists the tag — "Everything up-to-date" proves
nothing. Never GitHub's web release form: it creates a lightweight tag.
This block is the single source of the manual tag step; the manual ship
checklist (#567) points here instead of restating it.

### Cloud session: CI creates the tag (#1212)

A claude.ai cloud session never pushes tags (environment policy), so the owner
step above is the last fallback, not the plan. When the repo has
`.github/workflows/tag-on-version.yml` (scaffold `templates/tag-on-version.yml`;
its literal `TAG_PREFIX` sets e.g. `alpha/`), `ship_release` polls
the remote tag via REST (`tagPollAttempts` x `tagPollDelayMs`) after the refused
push: found -> `tagVerified: true`, `tagCreatedBy: "ci"`, no `tagHandoff`. Never
found -> `tagHandoff` with a `workflowNote`. No workflow -> `tagHandoff` with a
`setupOffer` (reply "Tag-Workflow einrichten").

**A ring repo without the workflow gets it in the same ship (#1437).** After the
preflight and before the build `ship_run` scaffolds `tag-on-version.yml` (and
`promote-tag.yml`) and commits only these files, so the merge sets its own tag;
the ship order covers it, nothing is asked. Result: `tagWorkflow: { added: true, paths }`.
Only in a cloud session, for a final ship with a bump, when the repo has
`alpha/vX.Y.Z` tags and neither the branch nor the base has the workflow. The
files use the commit SHA the repo's workflows pin `actions/checkout` to.
Refused (reasons below), or the push is refused for the `workflow` scope → the
ship goes on without the files, `tagWorkflow: { added: false, reason }` plus one
warning, and `tagHandoff` keeps the commands but no `setupOffer`
(`setupRefused` names the reason). Code: `ship/lib/tag-workflow-step.js`.

### Cloud session: CI promotes too

`ship_promote` runs its gates and guards as always. In a cloud session it then
starts `.github/workflows/promote-tag.yml` (`workflow_dispatch`, which the proxy
allows) instead of pushing, and waits for the tags (`workflowPollAttempts` x
`workflowPollDelayMs`) -> `tagCreatedBy: "ci"`. The workflow re-tags the same
commit and, for stable, creates the GitHub Release. A tag set in CI starts no
`on: push: tags` workflow, so `promote-tag.yml` starts the repo's own release or
build workflow on the tag, and that one publishes the release; it needs a
`workflow_dispatch` trigger, else nothing is promoted (`error` names the file). No workflow on the default
branch, or no tags in time -> `success: false` with `missing` and a
`promoteHandoff` (`commands`, `reason`, `setupOffer`). A local session pushes
the tags itself, as before.

### Reply "Tag-Workflow einrichten"

No new MCP tool; run the script from the repo root:

    node {PLUGIN_ROOT}/mcp-server/ship/lib/tag-workflow-scaffold-cli.mjs

It writes the template to `.github/workflows/tag-on-version.yml` with the
literal tag prefix (`alpha/` when the repo has `alpha/vX.Y.Z` tags, else none)
the default branch of origin and the repo's JSON version file (`.claude-plugin/plugin.json`, else
`package.json`), and prints JSON. Exit 1 means nothing was
written, `reason` and `promote.reason` say why: an existing tag-on-version workflow is never overwritten, and
a repo without a JSON version file is refused, and so is one whose workflow starts on the tag to be set but has no `workflow_dispatch` (a tag set in CI starts nothing by itself; `tag-on-version.yml` starts it on the tag). Report the reason, do not improvise.

A repo with ring tags: it also writes `.github/workflows/promote-tag.yml` (refused while a workflow that starts on `v*` tags has no
`workflow_dispatch`: add the trigger first, `promote.reason` names the file); `written` lists the new files. Once merged, the first run also sets the tag
of the current version when it is missing.

When `written` is not empty, land the files like any change: a `chore/tag-workflow` branch, one
commit, a PR through the normal ship flow. Never push it to main. If the branch
push is refused, save its stderr to a file and run
`node {PLUGIN_ROOT}/mcp-server/ship/lib/tag-workflow-scaffold-cli.mjs --classify-push <stderr-file> --branch <branch>`:
`refused: true` carries a `text` naming the missing `workflow` scope and the
`commands` (`gh auth refresh -h github.com -s workflow`, then the push) for the
owner. A tag made with `GITHUB_TOKEN` does not trigger other workflows (the
template documents the PAT route).
dotclaude itself runs both workflows.

## GitHub Release — at PROMOTION, not at ship

Ship creates NO GitHub Release (alpha ships on every merge — a Release per
alpha is noise). Releases are owned by the promotion flow:

- **beta**: tags-only at launch (no Release; deferred until an external beta
  audience exists — spec §11)
- **stable**: the bare `v<X.Y.Z>` tag push triggers `.github/workflows/release.yml`
  (notes from CHANGELOG); `ship_promote` polls for the Release and creates it
  via `gh` as an idempotent fallback. Range computation must exclude channel
  tags: `git describe --tags --match 'v[0-9]*' --abbrev=0 HEAD~1`.

Format per `templates/github-release.md`: title/tag `v<X.Y.Z>`, body mirrors
the CHANGELOG entry (Added/Changed/Fixed + Contributors), scope = changes
since the previous STABLE release only, verification via GitHub API.

## CI tag filter

The release workflow's tag trigger must match **all** semver tags
(`v[0-9]+.[0-9]+.[0-9]+`), not just `.0` tags. A filter like `v*.*.0`
silently skips patches.
