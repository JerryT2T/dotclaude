# Home Backup (opt-in)

Back up the allowlisted part of `~/.claude` (settings, agents, own skills/commands, project memory, scripts, scheduled tasks and cloud-routine snapshots) to ONE target — opt-in, off by default, via `scripts/home-backup.js`:

| Target | For | Needs |
|---|---|---|
| `github` | a private GitHub repo (default) | `gh` logged in |
| `folder` | local disk, NAS share (`\\nas\backup\claude` or a mounted path), a **Google Drive for Desktop** folder (`--target drive` finds it) | the folder reachable at run time |
| `rclone` | Google Drive without the desktop client, OneDrive, Dropbox, S3, SFTP … | `rclone` with a configured remote (`rclone config` — interactive, the user does it) |
| `command` | anything else | the user's own shell command |

## What it does

A daily OS-scheduler job (Task Scheduler on Windows, crontab elsewhere; 12:30; on Windows it also starts 5 minutes after you log on and does nothing there when the backup already succeeded since 12:30 was last due) runs `home-backup.js run`. That is a plain node script: **zero model tokens**. It

1. stages only what the generated `~/.claude/.gitignore` allows (deny by default; credentials, `*.jsonl` transcripts, caches, plugin dirs, anything named `*token*`/`*secret*`/`*credential*`, `*.env` are never staged — enforced again in code, symlinks/junctions are skipped),
2. does nothing, silently, when nothing changed,
3. scans every staged file for secrets (keys, tokens, private keys, credential assignments) and private data (e-mail, phone, IBAN, credit card),
4. on a hit: unstages **just the files with hits**; the rest is committed and delivered (status `partial`, exit 0). Only when every changed file has a hit nothing is committed or pushed (`blocked`, exit 1). Either way it writes `~/.claude/home-backup-report.txt` + `.json` (file, line, rule — never the value) and raises a desktop notification,
5. otherwise commits `backup: <ISO date>` as `claude-home-backup <noreply@localhost>` (never the user's e-mail) — a second change on the same day **amends** that day's commit —,
6. delivers to the target, and only after a successful delivery applies retention.

`~/.claude/.git` is the staging engine for every target; only `github` has a remote.

## Git repos inside `~/.claude` (a cloned skill, `git init` in a folder)

A folder with its own `.git` (directory with a `HEAD`, or a `.git` file) is left out as a whole — its contents are **not** backed up. Before `git add`, `scripts/lib/nested-repos.js` finds these folders (only where the allowlist would reach) and excludes them by pathspec, so the run still succeeds and sets `lastSuccessAt`.

Every run names each one in `home-backup-report.txt` / `.json` (kind `warning`, field `excluded`), the log, the output of `run` and `status`: path, origin URL without credentials (to clone it again) and what exists only there (no commit yet, unpushed commits, uncommitted changes, stashes). No origin → the folder exists on this machine only. A folder that was backed up before it became a repo keeps that older copy in the backup, unchanged. The desktop notification comes once, when the set of folders or their origins changes.

The report itself is not part of the backup: before moving to a new machine, note the listed origins or copy those folders by hand.

## Retention — daily window + weekly anchors

Kept: the newest state plus older versions, at most one per day, from `homeBackup.keepDays` (default **14**) different days, plus the **first state of each of the last `homeBackup.keepWeeks`** (default **4**, `0` = off) ISO weeks (weekly anchors). One pure function (`scripts/lib/backup-retention.js`) decides for every target. Older versions are deleted automatically, **only after the new state was delivered** — a failed delivery never prunes anything:

- `github`: push the new head first; then the local history is rebuilt from the kept trees (`commit-tree`), old commits are expired and `gc --prune=now`ed, and a second `--force-with-lease` push cuts the remote. A failing second push is a warning; the next run pushes the pruned head. The backup repo is a dedicated repo — never point it at a project repo.
- `folder`: one plain full copy per day in `<path>/YYYY-MM-DD/` (no `.git`), written to a temp folder and renamed. Day folders not kept are deleted — **only if the marker file `.claude-home-backup` exists in `<path>`**. `setup` writes it; an empty folder is claimed on first delivery. A non-empty folder without the marker is never cleaned: the run still delivers, the report (kind `warning`) and log name the missing marker.
- `rclone`: `rclone sync <snapshot> <remote>/YYYY-MM-DD`, then `rclone purge` of the day folders not kept; a failing purge is a warning (report + log), the run still counts as delivered.
- `command`: the command gets the snapshot; retention is its job (it receives `HOME_BACKUP_KEEP_DAYS` and `HOME_BACKUP_KEEP_WEEKS`).

Nothing changed → nothing is written and no version is spent: versions count days *with* a change, not calendar days.

Switches live in devops-config (global only): `homeBackup.enabled`, `target`, `repo` / `path` / `remote` / `command`, `keepDays`, `keepWeeks`, `onRoutineChange`.

The run lock is considered stale after 40 minutes.

**Reminders:** the toast repeats only when the findings change — plus once per 3 days while the last clean backup (`lastSuccessAt` in `home-backup-state.json`) is 3+ days old. The SessionStart hook `ss.backup.stale` prints one line when `homeBackup.enabled`: an info while files are left out (`ℹ Claude-Konfig-Backup: heute 10:49 gesichert, 9 Dateien ausgelassen → „Backup-Details“`), a warning when the last run without an error (`lastBackupAt`) is older than 2 days. It names counts only; a hit excludes the whole file, not just the matched value. Silent otherwise.

**Token cost:** the daily run and every routine-triggered run cost nothing. Only the one-time setup conversation costs tokens — well under 0.1 % of a Pro plan's weekly usage — plus, with `onRoutineChange ask`, one line once per session.

## Secret inventory — where secrets live (`key-portals.md`)

`scripts/secret-inventory.js` keeps `~/.claude/key-portals.json` + a readable `key-portals.md` (both in the backup allowlist): per project, which portal **holds** a secret (GitHub Actions / Dependabot secrets, Vercel env, a local env file, a `.secrets` folder, Windows credentials) and which portal **issued** it (Supabase, Google Cloud Console, Stripe, Anthropic Console …, derived from the secret's name prefix). Stored: project, portal, kind, a count, purpose (optional), first/last seen, source. **Never a value, never a secret's name** — names are read in memory only to derive the issuer.

Kept current without a model:

| When | What |
|---|---|
| a Bash/PowerShell call creates a secret | hook `post.secrets.inventory` records it: `gh secret set`, `vercel env add`, `wrangler secret put`, `supabase secrets set`, `fly secrets set`, `firebase functions:secrets:set`, `gcloud secrets create`, `netlify env:set`, `railway variables --set`, `heroku config:set`, `cmdkey /add` |
| auto-guide stores a key | `web-guide.js store … --portal <portal>` records the env file and the issuing portal |
| a skill creates a secret on a portal no command shows (an OAuth client in Google Cloud, a key on a provider dashboard) | `node "{PLUGIN_ROOT}/scripts/secret-inventory.js" record --project <repo folder> --portal "<portal>" [--purpose "<what for>"] [--name <KEY>]` — `--name` only derives the issuer |
| the backup run (`home-backup.js run`) | refreshes by scanning at most once per 20 h (`homeBackup.portalInventory`, default on): `gh secret list` per GitHub repo, `vercel env ls` (CLI installed; else the entry says `ungeprüft`), env files at the top level and one folder below (not `*.example`), `.secrets/`, OAuth client JSON files, `~/.claude/*.env`, `cmdkey /list` |

Roots: `homeBackup.inventoryRoots`, else `wipWatch.roots`, else every project Claude Code worked in (the folder and its direct children; session worktrees skipped). A scanned entry the next scan no longer finds stays with `entfernt <date>` (the history of where secrets were created); recorded entries are never dropped by a scan, and a project whose scan failed (gh error) keeps its entries. "Wo haben wir überall Secrets?" → `secret-inventory.js list`; refresh now → `secret-inventory.js scan`.

## Routine changes (hook `post.backup.routine`)

When a **recurring** routine is created or changed — a Desktop scheduled task with a `cronExpression`, or a cloud routine (`RemoteTrigger` create/update with a cron schedule) — the hook reacts. One-time tasks (`fireAt`, `run_once_at`), ad-hoc tasks and session crons (`CronCreate`) are skipped. A cloud routine lives only on the server, so its last known JSON is written to `~/.claude/routine-snapshots/cloud/<id>.json` first (the secret scan applies to it).

| `homeBackup.onRoutineChange` | Effect |
|---|---|
| `ask` (default) | one line of context, once per session: ask the user whether to back up now; yes → `home-backup.js run` |
| `auto` | `home-backup.js run` starts detached and silent — no interaction, no tokens |
| `off` | nothing; the daily run covers it |

User says "immer automatisch sichern" → `node "{PLUGIN_ROOT}/scripts/devops-config.js" set homeBackup.onRoutineChange auto --global`. Backup not set up yet → the hook offers the setup once per machine (marker `~/.claude/home-backup-routine-hint`) and never again. Many triggers in a row stay cheap: a run that finds another one working only leaves `home-backup.rerun` (the running one does one more pass), and the same day amends one commit.

## Setup — the user says so

Triggers: "richte Home-Backup ein", "Home-Backup einrichten", "set up home backup".

Ask for the target only if the user named none (one `AskUserQuestion`: GitHub repo (recommended) / Google Drive / NAS or folder / own command), then the one value it needs, only if unknown. GitHub default: `<gh user>/claude-home` (`gh api user -q .login`). In the same question set ask whether routine changes are backed up automatically (`--on-routine-change auto`) or after a question (`ask`, default).

```bash
node "{PLUGIN_ROOT}/scripts/home-backup.js" setup --repo <owner>/claude-home
node "{PLUGIN_ROOT}/scripts/home-backup.js" setup --target drive
node "{PLUGIN_ROOT}/scripts/home-backup.js" setup --target folder --path "//nas/backup/claude"
node "{PLUGIN_ROOT}/scripts/home-backup.js" setup --target rclone --remote gdrive:claude-home-backup
node "{PLUGIN_ROOT}/scripts/home-backup.js" setup --target command --command "<shell command>"
```

Optional on every form: `--keep-days <n>`, `--on-routine-change ask|auto|off`. Switching the target later is the same `setup` call with the new target.

`drive` looks for Google Drive for Desktop (`<letter>:\My Drive` / `Meine Ablage` on Windows, `~/Library/CloudStorage/GoogleDrive-*` on macOS, `~/Google Drive`) and uses `<that>/claude-home-backup`. None found → offer installing Drive for Desktop, or `rclone` (the user runs `rclone config` once — interactive OAuth; use the auto-guide skill). A NAS share must be reachable when the job runs; a failed write reports and notifies like a failed push, the next run retries.

**Own command** (`command`): runs through the shell inside the snapshot folder with `HOME_BACKUP_DIR` (full copy, no `.git`), `HOME_BACKUP_DAY` (`YYYY-MM-DD`), `HOME_BACKUP_KEEP_DAYS`, `HOME_BACKUP_KEEP_WEEKS`, `HOME_BACKUP_COMMIT`. Exit ≠ 0 → report + notification, retried next run. Example (Windows): `robocopy "%HOME_BACKUP_DIR%" "E:\backup\%HOME_BACKUP_DAY%" /MIR & exit /b 0`.

For `github` it verifies `gh auth status`, creates the private repo if missing (refuses an existing public one) and refuses a `~/.claude` repo with a different origin. Every target: `git init` in `~/.claude`, `.gitignore`, the daily job, the switch, the first run; a `folder` inside `~/.claude` is refused. Safe to re-run: it fixes, never duplicates. Report the result in one or two lines: target, job time, first-run outcome (`pushed`, `delivered`, `unchanged` or `blocked`).

If the first run is `blocked` (common: project memory or `CLAUDE.md` often name an e-mail address), handle it as below — the user can preview everything with `scan` first. The notification repeats only when the set of findings changes, not every day. If `gh` is not logged in, tell the user to run `gh auth login` (interactive; do not attempt it).

The job runs the launcher `~/.claude/devops-jobs/home-backup.js` (not in the backup), which finds the newest installed devops plugin in `~/.claude/plugins/installed_plugins.json` at run time — plugin updates need no re-run. Only a moved node binary does (the job stores `process.execPath` of the setup).

## Other commands

| User says | Run |
|---|---|
| "Home-Backup aus" / "disable home backup" | `node "{PLUGIN_ROOT}/scripts/home-backup.js" disable` — removes the job, sets `homeBackup.enabled=false`; the target and `~/.claude/.git` stay (say so) |
| "Backup-Details" / "backup details", "Home-Backup Status" | `node "{PLUGIN_ROOT}/scripts/home-backup.js" status` — enabled, target + destination, keep days, routine mode, job registered, last run, every left-out file as file:line (rule). Offer the choices of § A scan hit for those files. |
| "was würde gesichert / prüfen" | `node "{PLUGIN_ROOT}/scripts/home-backup.js" scan` — dry run of both scans, prints file:line rule |
| run now | `node "{PLUGIN_ROOT}/scripts/home-backup.js" run` |

## A scan hit (notification "Home-Backup blockiert" / "teilweise")

Read `~/.claude/home-backup-report.txt` (kind `partial`: the listed files were skipped, everything else is backed up). Show the user each hit as file, line, rule — **never print the matched value**; if they want to see it they open the file themselves. The user decides, per hit:

- **Remove or redact** the data in the file (then the next run goes through), or
- **Allow** it deliberately in `~/.claude/.backupallow` (gitignore-like, one entry per line):
  - `path-glob` — skip a file for all rules
  - `path-glob:rule-id` — skip one rule in that file (e.g. `agents/contacts.md:email`)
  - `value-sha256:<hex>` — allow one exact value by its SHA-256, so the file never contains the value

The scans are pattern rules: they catch keys, tokens and structured personal data, not free-text private details (names, addresses in prose) — say so when the user relies on them. Never add an allow entry on your own and never to "get the backup through". Binary files and files over 2 MB show up as rule `unscannable` and block until allowlisted. Rule ids: `private-key`, `api-key-sk`, `github-token`, `slack-token`, `aws-access-key`, `google-api-key`, `jwt`, `credential-assignment`, `email`, `phone`, `iban`, `credit-card`, `unscannable`.

A failed push, folder write, rclone sync or command also writes the report (kind `error`) and notifies; the commit stays local and the next run delivers it. A successful run deletes a stale report (a `warning` for retention or left-out repos is written anew).

## Restore (new machine)

1. Install Claude Code and `git` + `gh`; run it once if it created a fresh `~/.claude`, then move that directory away (e.g. `mv ~/.claude ~/.claude.fresh`).
2. `github`: `git clone https://github.com/<owner>/claude-home ~/.claude` (an older day: `git checkout <sha>` from `git log`). `folder` / `rclone`: copy the content of the wanted `YYYY-MM-DD` folder to `~/.claude`.
3. Clone the left-out repos back into their folders (§ Git repos inside `~/.claude`).
4. Reinstall plugins from the restored marketplaces: `claude plugin update` (restored settings list them; caches are not in the backup).
5. `/login` in Claude Code. Credentials are never in the backup.
6. Run `setup` with the same target again to re-register the daily job on the new machine. Cloud routines: recreate them from `routine-snapshots/cloud/*.json` (`RemoteTrigger create` with the stored `body`).
