# Routine Check

Names scheduled work that silently stopped. Always on, pure node, no model tokens: the SessionStart hook `ss.routines.check` shows the cached result once a day and starts `scripts/routine-check.js` detached when it is older than 20 hours, so a finding appears in the session after the check. Nothing is said when all is fine. Not in a cloud container.

| Reported | Source | Rule |
|---|---|---|
| Routine does not start | the desktop app's `scheduled-tasks.json` of this account | enabled and its working folder does not exist |
| Routine no longer runs | the session files the app keeps next to it | its last two due days passed without a session it started. `lastRunAt` is ignored: the app moves it forward on a skipped start too |
| Routine in a temporary folder | same | the folder lies in a scratch workspace of the app |
| Scheduled job failed / no longer runs | the daily and weekly jobs under `\devops\` (Task Scheduler) or `# devops:` (crontab) | last exit code not 0, or last run older than two periods |
| GitHub workflow red | `gh api`, only when a workflow file of the repo has a `schedule` | the latest scheduled run of an active workflow failed |

- **The computer was off** is no finding: a missed run counts only when sessions were started on two different days since it was due.
- **Not readable** is said as "not checked" (at most once a week), never counted as healthy: a broken task list, a schedule the check cannot read, a scheduler that does not answer, no `gh` login.
- **Result of a devops job:** on Windows the task runs through `conhost`, which always reports 0. The real exit code is in `~/.claude/devops-jobs/<name>.last.json`, written by the job's launcher.
- **Jobs of an older plugin version:** the same background start registers `home-backup` and `wip-watch` again once per `REVISION` of `scripts/lib/devops-jobs.js`, so new triggers arrive without a setup. `session-grader` gets them with its next `--schedule`.

Cache: `~/.claude/devops-routine-check/` (`machine.json`, one `repo-<hash>.json` per repo, `shown.json`). Delete the folder to check again at the next start.

When the user asks about a line: a missing folder → set the routine's folder to the new path (`update_scheduled_task`, or the app's Scheduled page); a stopped routine → run it once by hand and read that session; a failed job → `node "{PLUGIN_ROOT}/scripts/home-backup.js" status` or `wip-watch.js status`; a red workflow → `gh run list --event schedule`.
