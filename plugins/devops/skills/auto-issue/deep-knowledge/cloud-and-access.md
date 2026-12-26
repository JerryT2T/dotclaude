# Foreign-repo access and cloud sessions (#1377)

Read from auto-issue Step 1 (target repo) and Step 2, and from do-learn's issue-filing branches.

## 1. Access preflight

Before work whose output is a write to a repo outside the session (`{target_repo}` set, or a review that ends in issues there), probe once, first, before the work:

1. Cloud session (`CLAUDE_CODE_REMOTE=true`): `add_repo` for `{o}/{r}` with `access: push`.
2. One REST call: `gh api repos/{o}/{r}/labels --jq length`.

Either fails (`GitHub access to this repository is not enabled for this session`, `you need push access`, 403/404) → say it in the first reply, one line, with the fix: "no push access to `{o}/{r}`: enable the repo in the Claude GitHub App (github.com > Settings > Applications > Claude > Repository access), then retry". Then continue with the work and go to section 2 for the delivery. Do not stop the work.

## 2. Blocked write: one script, same turn

**In a Claude Projects thread** no script (the person may only have a phone): post the issue titles and
bodies now, and ask on a `mcp__hearthbot__request_decision` card to grant the Claude GitHub App access to
`{o}/{r}` (path above). File them after the yes.

Outside a thread:

The turn that hits the block (or the preflight failure) delivers, once, with no repeated explanation:

- one ready-to-run script for the user's OS (Windows: `.ps1`; Linux/macOS: bash; unknown: ask nothing, use the OS of the user's machine named in the session, else `.ps1` on win32) holding every issue to file;
- the exact start command (`powershell -ExecutionPolicy Bypass -File .\file-issues.ps1`, or `bash file-issues.sh`);
- prerequisites in one line: `gh` installed, `gh auth login` done with access to `{o}/{r}`.

Script rules: bodies written to files and passed with `--body-file` (never inline quoting); idempotent by title (`gh issue list --repo {o}/{r} --state all --search "<title> in:title" --json title` first, skip a hit); labels sent only if `gh label list --repo {o}/{r} --limit 1000` has them; title format per issue-rules.md. The script is the user's own run, so it carries no `# via auto-issue` marker.

## 3. Cloud sessions: REST, not `gh issue`

In a cloud session every GraphQL call fails (`GitHub GraphQL is not available from Claude Code sessions`), and all `gh issue ...` commands use GraphQL. Same root cause and same decision as #1202 (`mcp-server/ship/lib/github.js` `restMode()`: `CLAUDE_CODE_REMOTE=true`, or `DEVOPS_GH_REST=1`). Reading has a script with the arguments of gh, writing goes through `gh api` with the trailing `# via auto-issue` marker (`pre.issue.guard` accepts marked `gh api` issue writes):

| Instead of | Use |
|---|---|
| `gh issue create --title T --body-file F --label L` | `gh api repos/{o}/{r}/issues -f title=T -F body=@F -f 'labels[]=L'  # via auto-issue` |
| `gh issue edit N --body-file F` | `gh api -X PATCH repos/{o}/{r}/issues/N -F body=@F  # via auto-issue` |
| `gh issue edit N --add-label L` | `gh api repos/{o}/{r}/issues/N/labels -f 'labels[]=L'  # via auto-issue`. Never `labels[]` in a PATCH of the issue: that replaces every label it has |
| `--milestone 'Name'` (create or edit) | `-F milestone=<number>` on the create or PATCH call; the number: `gh api 'repos/{o}/{r}/milestones?state=all&per_page=100' --jq 'map([.number, .title])'` |
| `gh issue view`, `gh issue list`, `gh label list`, `gh pr list`, `gh pr view`, `gh repo view` | `node "{PLUGIN_ROOT}/scripts/gh-rest.js" issue view N --json ...`: the same arguments and JSON as gh. Exit 1 means unknown, never "nothing found" |

Create returns `html_url`: Step 4 verifies that URL's repo as usual. Outside cloud sessions keep `gh issue`.
