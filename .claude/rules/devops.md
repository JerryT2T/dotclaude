<!-- >>> devops (managed) >>> -->
# Working rules (devops plugin)

Written by the devops plugin (revision 7) and kept current by it. Your own text goes outside the markers.

## Branches
- Never work on `main`, `master` or the default branch. Branch off it as `<type>/<topic>`
  (a Claude Project thread: `claude/thread-<slug>`) and reach `main` only through a pull request.
- One task, one branch. Do not switch a checkout other work is using; use a worktree instead.

## Commits
- `<type>(<scope>): <subject>` with type feat, fix, refactor, perf, test, docs, chore or style.
  Subject: at most 72 characters, imperative, no trailing period. The body says why, not what.
- One commit per finished logical unit; `wip(<scope>): <what>` as a checkpoint. A bug fix is its own commit.

## Version and changelog
- The version number and CHANGELOG belong to the ship step. A work commit never bumps them.
- A cloud session cannot push tags; `.github/workflows/tag-on-version.yml` sets the release tag after the merge: look
  with `git ls-remote --tags origin`, report the tag, ask for nothing. Only without that file pass on the tag commands.

## Result format (when no devops plugin renders the completion card)
- End every task with one plain-text reply: a heading `✨✨✨ <title> ✨✨✨`, then a line that starts
  with a status icon (👉 needs you, 🟩 done or info, 🟥 failed), then at most 3 numbered points:
  what works now, what was tested and how, what is open (branch and PR link in the last point).

## Where a thread runs
- A Claude Project thread (a `<wake …><project …>` prompt) in a cloud container (`CLAUDE_CODE_REMOTE=true`): end the FIRST
  reply with one line that it runs in the cloud. No block "Where threads run" in the project instructions: also ask the
  coordinator to start the next threads with "Work locally" on a device that has this repo. Do the work. Else say nothing.
- The rest needs the person's computer: push the branch, name it in the last reply with what is left and why it
  only works there, and offer "continue locally". On a yes ask the coordinator for it; it starts once a device is online.

## Claude Project thread without the devops plugin
- Only when no skill named `devops:…` is loaded and the prompt is a Claude Project thread (`<wake …><project …>`):
  end the FIRST reply with one line that the devops plugin is not active here and is enabled once for the
  claude.ai account (claude.ai > Plugins), not per project. Anywhere else, say nothing.
- Such a thread is finished and only waits for the ship: ONE decision card Ship / Not now (in the person's language) in the
  project chat; no card tool: ask the coordinator for it. Something needs rework: no ship question, ask in the thread.
- A rule about how devops behaves goes to an issue on the plugin repo (JerryT2T/dotclaude), never to project memory.
<!-- <<< devops (managed) <<< -->
