# Plugin Settings (devops-config)

How to change devops plugin behaviour when the user asks in plain words — per project or for every project on the machine. No skill: a settings file plus `scripts/devops-config.js`.

## When this applies

The user says how the plugin should behave, in any words: "in diesem Projekt
nie automatisch aufräumen", "den Aufräum-Hinweis erst ab 80 Branches", "überall
nur Hinweise, nichts selbst löschen", "wie ist der Cleanup eingestellt?". Only
the settings below exist — for anything else, say it is not configurable
instead of inventing a key.

## Scope — the user's call

| Scope | File | Applies to |
|---|---|---|
| `--project` | `<main checkout>/.claude/devops-config.json` | this clone and all its worktrees; never committed (listed in the managed `.gitignore` block) |
| `--global` | `~/.claude/devops-config.json` | every project on this machine without its own value |

Resolution per key: project > global > default. "Hier", "in diesem Projekt" →
`--project`; "überall", "immer", "in allen Projekten", "global" → `--global`.
When the words do not say which, ask with `AskUserQuestion` ("Nur dieses
Projekt" / "Alle Projekte") — never pick silently.

In a cloud container (`CLAUDE_CODE_REMOTE=true`) both files are lost with it: only
`threadLocation.default --global`, `threadEffort.mode --global` and `concept.place --global` are stored (the repo's `.claude/devops-cloud.json`, commit it), every
other write is refused. Say so; the person sets it on the computer.

## Commands

```bash
node "{PLUGIN_ROOT}/scripts/devops-config.js" list                      # effective values + where each comes from
node "{PLUGIN_ROOT}/scripts/devops-config.js" set cleanup.nudgeThreshold 80 --project
node "{PLUGIN_ROOT}/scripts/devops-config.js" set cleanup.autoClean false --global
node "{PLUGIN_ROOT}/scripts/devops-config.js" unset cleanup.nudgeThreshold --project   # back to global/default
```

Run them from the project's directory (or pass `--cwd <dir>`). The script
validates key and value and refuses anything else — never edit the JSON by
hand. Confirm the change in one line with the new effective value.

The Home pane (Einstellungen → devops-Einstellungen) covers the boolean keys that are not `globalOnly` (not `apiCredit.contextEditing`; `frustratedMode.suggest` only where its feature is on) as An/Aus switches for a chosen project; Erbt/Projekt/Global = `unset --project` / `set --project` / `set --global`. It reads `list --json --scopes` (adds each file's own values).
Settings of the user rather than of a project have their own rows above it (Browser, Ausgabestil, API-Guthaben, Abschlusskarte): "kleine Karte", "Antwort nur als Text" → `set card.size minimal --global`, never asked for a scope.

## devops ausschalten (opt-out)

The user wants devops silent — for this project, for this session only, or everywhere ("Alle Projekte"):
"devops aus für dieses Projekt", "devops nur für diese Session aus", "devops wieder an".
One script writes the same switches as the mod band's popup:

```bash
node "{PLUGIN_ROOT}/scripts/devops-optout.js" off --scope project            # this project, permanent
node "{PLUGIN_ROOT}/scripts/devops-optout.js" off --scope session --session <session_id>
node "{PLUGIN_ROOT}/scripts/devops-optout.js" on  --scope project            # back on (add --session <id> to clear that flag too)
node "{PLUGIN_ROOT}/scripts/devops-optout.js" off --scope global             # every project (keephome), `on --scope global` to undo
node "{PLUGIN_ROOT}/scripts/devops-optout.js" status --scope project --json
```

Run it from the project's directory (or `--cwd <dir>`); the session id is the current session's. Confirm in one line.

- **Project** writes `.claude/settings.local.json` (git-ignored, never `settings.json`): `enabledPlugins["devops@dotclaude"] = false`. The output style is not touched (it is its own setting, `scripts/output-style.js get|set Quiet|default`, user level); an old `.claude/devops-optout.json` memo from an earlier off is restored once by `on`, then deleted. Every hook and the MCP server (no tools listed) stay silent from the next event on — for every copy of the plugin, including the account-synced one. The statusline is not silenced.
- **Session** writes `~/.claude/devops-optout/sessions/<session_id>.json`: every hook, incl. the permission hooks, exits silently for that session from the next event on. The skills stay listed until the session ends but only run when the user calls them.
- **Global** writes the devops-own flag `~/.claude/devops-optout/global.json` — never `enabledPlugins:false` in user settings (that would unload the plugin and its Home pane). Keephome: hooks, skills, MCP tools and guards rest in every project; the band mod and Home keep rendering so one click switches back.
- **Precedence** (as in Claude Code): session flag > global flag > `settings.local.json` > `settings.json` > user settings; the first explicit true/false decides. No entry: the cache copy is off, an account copy / `--plugin-dir` / eval is on. Corrupt JSON is skipped. Resolver: `hooks/lib/devops-optout.js`.
- **Way back**: the same phrase ("devops wieder an"), the "devops · aus" chip in the mod band, or `/plugin` / `claude plugin enable devops@dotclaude` where no band loads.
- **Account copy**: the skills of the account-synced copy (claude.ai plugin directory) stay listed until the plugin is removed in the claude.ai account — only the hooks and tools are silenced.

## Channel features

Every release ships to all channels, but some features are marked for a
channel: an **alpha** feature is offered only when the plugin's marketplace is
pinned to `alpha`, a **beta** feature to `alpha` and `beta`. A `stable` pin
(the default — also when the pin is missing or unreadable) gets none of them:
their docs are not loaded and their scripts exit 126. The pin lives in
`~/.claude/plugins/.channels.json` (`{"<marketplace>": "alpha"|"beta"|"stable"}`).
Which features exist and which are on for this machine:

```bash
node "{PLUGIN_ROOT}/scripts/feature-flag.js" list          # JSON: channel + each feature's allowed flag
node "{PLUGIN_ROOT}/scripts/feature-flag.js" check <name>  # exit 0 allowed, 126 not on this channel
```

Never offer or describe a feature that `list` reports as not allowed.

## Settings

### `disk` — free space of the project drives

| Key | Default | Meaning |
|---|---|---|
| `minFreeGB` | `20` | devops Home > Übersicht shows one line per drive that holds a project and has less than this many GB free, with the largest groups on it: build caches in worktrees, package caches, recycle bin (`scripts/disk-space.js`). Report only, nothing is emptied. `0` = off. Machine-wide only. |

### `cleanup` — branch/worktree hygiene after a ship

| Key | Default | Meaning |
|---|---|---|
| `autoClean` | `true` | After a successful ship, remove old leftovers on its own (branches, clean session worktrees and a removed branch's same-commit twin on origin, all only when their content provably landed). |
| `autoCleanGateDays` | `3` | The automatic cleanup only runs once a removable leftover is older than this. |
| `autoCleanMinAgeDays` | `3` | …and then removes every removable leftover older than this; younger ones only via the cleanup page. Worktree removal never touches a session's conversation — transcripts follow Claude Code's own `cleanupPeriodDays`. |
| `autoCleanKeepNewest` | `5` | Count trigger: more removable leftovers than this → all but the newest 5 go, whatever their age. A busy repo (~10 sessions a day) never reaches the age gate; the newest 5 stay as recent reference. `0` = off. |
| `autoCleanMaxGB` | `10` | Disk trigger, in two steps. (1) EVERY linked worktree counts, unlanded and thread ones too. Sum above this many GB → worktrees idle for 3 days lose their rebuildable, git-ignored cache folders (`node_modules` beside package.json, `target` beside Cargo.toml, Unity `Library`), oldest first, until the sum fits; checkout, branch and every other file stay (`scripts/lib/build-caches.js`). (2) The kept removable session worktrees, summed newest first, still above it → the one crossing the line and every older one lose their checkout; their branch stays. Files hard-linked to a place outside (uv) do not count: removing them frees nothing. Sizes are measured at most 2 min per background run and cached for up to 7 days in `~/.claude/devops-hygiene.json`. `0` = off. |
| `remoteStaleDays` | `14` | Remote-only branches (no local copy) without any PR whose last commit is older than this are listed on the ship card for a decision — never deleted. |
| `nudge` | `true` | After a successful ship or promote, suggest the cleanup page when too much piles up. |
| `nudgeThreshold` | `50` | Suggest it when more than this many branches/worktrees lie around. |
| `nudgeCooldownDays` | `7` | Days of silence after a suggestion (0 = after every ship above the threshold). |

Also part of every automatic cleanup (not separate settings):

- **Sub-agent leftovers (one rule).** Isolated sub-agent leftovers
  (`.claude/worktrees/agent-*` worktrees, `worktree-agent-*` branches, agent
  sub-branches) whose CONTENT is fully in the default branch (content check,
  `scripts/lib/content-landed.js` — a squash merge hides them from `git cherry`)
  and that are pushed count as removable without a question. They go under the
  same `autoCleanMinAgeDays` / `autoCleanKeepNewest` / `autoCleanMaxGB` rules as
  every other leftover (the newest stay for inspection, the user wants to look
  at what happened), never immediately. The one rule function is
  `scripts/lib/cleanup-rule.js`; `ship_hygiene`, the `auto-cleanup` autonomous
  class (`orphan-scan --clean-landed`) and auto-agents' post-merge removal
  (`integration-check --remove`, `--now` skips only the idle wait) all use it.
  Uncommitted changes, unpushed commits, a live session or content that is not
  fully landed keep a leftover — it then stays in the orphan report as at risk.

- **Landed proof via PR chain.** A branch counts as landed when its tip is an
  ancestor of a merged PR's head (an integration branch that collected
  sub-agent branches) and that head still holds all of the branch's changes.
  Commits made on the integration branch after its PR merged keep it unlanded.
  Needs `gh`; offline the old proof applies.
- **Backup expiry.** Safety copies on origin (`backup/*`, `rescue/*`,
  `salvage/*`, `salvage-land/*`, `parked/*`, `wip/*`) older than 14 days whose content is landed (or covered by a landed leftover) are
  deleted from origin (`trigger: "backup-expiry"` in the removal log).
- **Temp worktrees.** Registered worktrees below the OS temp dir (eval
  variants, deploy-parity builds), idle over 1 h and not locked by a live
  process, are removed once clean and landed (or detached).
- **Stale own PRs.** The card gets a ⚠ OFFEN item per own open PR that is
  superseded by main or untouched for over 5 days with no worktree on its
  head. Nothing is closed automatically.

Calibration of the defaults (plugin source repo, heavy single-project use):
19 / 25 / 32 PRs in the ISO weeks 36–38 of 2026, 52 in the first four days of
week 39. At 50 the hint comes about every one to two weeks in a normal-to-high
week; the 7-day cooldown keeps it weekly at most in peak weeks.

What the automatic cleanup never touches, whatever the settings: branches or
worktrees with unshipped content, worktrees with uncommitted changes, locked
worktrees, worktrees outside `.claude/worktrees/`, the current worktree, the
default branch, remote branches. Those stay for the cleanup page ("branch
cleanup" / "branches aufräumen" — the auto-cleanup skill).

### `autoChanges` — what devops writes into your files by itself (global only)

Each `ask` (default, no answer yet), `yes` (made without a word) or `no` (never). Asked in the setup guide (Step 5b).

| Key | What is written | Without an answer |
|---|---|---|
| `permissions` | a rule in `~/.claude/settings.json` that lets Claude write its own concept files | made, named once |
| `statusline` | `statusLine` in `~/.claude/settings.json`, only when none is set; feeds the usage figures | made, named once |
| `thinkingDisplay` | `env.CLAUDE_CODE_THINKING_DISPLAY_UPDATES=0` in `~/.claude/settings.json` | made, named once |
| `gitignore` | the managed block in a repo's `.gitignore`, and `.claude/rules/devops.md` in a repo without a commit | offered once per clone; the block goes into `.git/info/exclude` |

`node "{PLUGIN_ROOT}/scripts/devops-changes.js" show` lists what is there, `undo <id|all>` takes it back and stores `no`. `all` leaves `thinkingDisplay` alone when devops has no note of having written it: it can be the person's own, and its own id takes it back.
"Lass die Finger von meiner .gitignore" → `autoChanges.gitignore no`.

### `concept` — the auto-concept round loop

| Key | Default | Meaning |
|---|---|---|
| `roundAgent` | `true` | From round 2 on, a sub-agent writes the round fragment (auto-concept SKILL.md § Round author). The session keeps only its short report, so its context does not grow with every round. `false` → every round is written in the session itself. |
| `place` | `artifact` | Global only. Where a concept asked for in a Claude Project thread opens: `artifact` = a page on claude.ai, also for the phone; `computer` = the live page in Edge on the person's computer, and the claude.ai page only when no computer is online (then the reply says why). A cloud thread reads it from the repo's `.claude/devops-cloud.json`: after `set`, run `node "{PLUGIN_ROOT}/scripts/cloud-profile.js" write` in the repo and commit the file. |

"Konzept-Runden ohne Sub-Agent" → `concept.roundAgent false`. "Konzepte immer an meinem PC
öffnen" → `concept.place computer`. The page's look
(tokens, fonts, CSP) is no setting: it lives in a `head.html` (per concept, or
per project at `.claude/skills/auto-concept/head.html`).

### `cloud` — sessions without the local plugin

| Key | Default | Meaning |
|---|---|---|
| `rulesFile` | `true` | Keep the managed `.claude/rules/devops.md` (branch, commit, ship and result rules for sessions without the plugin) in a repo (`scripts/cloud-rules.js`). |
| `autoUpdate` | `true` | Global only. When the claude.ai copy of devops lags behind the installed plugin, the session starts the cloud update itself, once per version; `false` = it only tells you. |

### `card` — the completion card (global only)

| Key | Default | Meaning |
|---|---|---|
| `size` | `full` | `minimal`: the card keeps its title, one line pointing at the text above, the open decision and the buttons; the answer itself is plain chat text. Every piece of work still ends in a card. Design: `deep-knowledge/completion-card-design.md`. |

### `browser` — where pages for the user open (global only)

| Key | Default | Meaning |
|---|---|---|
| `default` | `auto` | `auto` = Edge when installed, else the first installed browser, else in-app. A browser id (`edge`, `chrome`, `firefox`, `brave`, `vivaldi`, `opera`) = that browser; one that is not installed falls back like `auto`. `in-app` = the Desktop app's browser pane. |

The devops Home pane (Einstellungen → Browser) offers the installed browsers
plus In-App and writes this key. In words ("nimm Chrome als Browser", "Seiten
in der App öffnen") → `node "{PLUGIN_ROOT}/scripts/browser-choice.js" set
chrome|in-app|auto` (it refuses a browser that is not installed), not
`devops-config.js set`. What follows the choice:
`deep-knowledge/browser-tool-strategy.md` § The user's browser.

### `threadLocation` — where Claude Project threads start (global only)

| Key | Default | Meaning |
|---|---|---|
| `default` | `local-first` | `local-first` = start threads on the user's computer, with one question where the cloud pays off or the computer is offline. `local-only` = never in the cloud. `cloud-first` = in the cloud, on the computer only what needs it. `ask` = ask each time. A question unanswered for 3 minutes starts by the setting. |
| `projects` | empty | Per-project exceptions: comma-separated `chan_<id>=<value>` entries. An entry with an unknown value or a malformed id is ignored on read and refused on write. |

A request to the coordinator in the project instructions, not an enforced
rule, and untested. In words ("Threads in diesem Projekt nur lokal") →
`node "{PLUGIN_ROOT}/scripts/thread-location.js" set local-only --project
chan_…` (`set inherit --project chan_…` removes the exception; without
`--project` it sets the global value), not `devops-config.js set`.
`block [--project chan_…]` prints the text for the value in effect (single
source: `deep-knowledge/project-instructions-snippet.md`). The script belongs
to the alpha feature `project-threads` and exits 126 on another channel; the
blocks themselves are in that doc either way.

### `threadEffort` — how hard a new Claude Project thread thinks (global only)

| Key | Default | Meaning |
|---|---|---|
| `mode` | `by-task` | `by-task` = the project chat is asked to choose per task: high for features across areas, rebuilds, unclear bugs, audits, backlog runs; medium for clear fixes and ordinary work; low for lookups and small text changes. The model stays, an effort the person names wins. `off` = every thread starts at the model's default effort. |

The default works in every project without a file. Switching it off takes two steps, because the project chat runs in the cloud and sees only the repo: `node "{PLUGIN_ROOT}/scripts/devops-config.js" set threadEffort.mode off --global`, then per repo `node "{PLUGIN_ROOT}/scripts/cloud-profile.js" write` and commit `.claude/devops-cloud.json`. A request to the project chat, not enforced: `project-threads.md` § Effort of a new thread.

### `deployParity` — the deploy-parity build before a ship merges

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `/do-ship` Step 2.5 builds the commit the way the deploy host will (clean checkout, fresh lockfile install, host build command incl. npm `pre`/`post` hooks) and blocks the merge when that build fails. `false` → skipped with a card line. |
| `timeoutSec` | `600` | Budget for install + build together (30–7200). Running out reads as *inconclusive*, never as failed. |

"Keinen Deploy-Build vor dem Ship" → `deployParity.enabled false`; "der
Host-Build darf 20 Minuten dauern" → `deployParity.timeoutSec 1200`. The build
command itself, extra released env names and a hard team-wide opt-out belong in
the committed ship extension (`deployParity:` block in the project's
`.claude/skills/do-ship/reference.md`), not here. Details:
`deep-knowledge/deploy-parity.md`.

### `workspace` — where new work runs

| Key | Default | Meaning |
|---|---|---|
| `ownWorktree` | `false` | `true` → new work started in the main checkout goes straight into its own worktree, also when that checkout holds uncommitted/unpushed changes: ss.git.check reports them but no longer asks "Wo soll die Arbeit laufen?". Set for the project automatically the first time one of its sessions enters a worktree (post.worktree.enter), so the question comes at most once per project. |

"Nie mehr fragen, immer eigener Worktree — überall" → `workspace.ownWorktree true --global`.
"Hier bleiben" stays the `DEVOPS_ALLOW_MAIN=1` bypass in `.claude/settings.local.json`.

### `ship` — what happens after a successful ship

| Key | Default | Meaning |
|---|---|---|
| `archiveAfterShip` | `true` | Desktop app: right after the card of a successful ship (`ship-successful` / `released`, merged) the session archives itself (a Claude Projects thread is resolved instead, under the same conditions). Never for any other card, with an explicit keep (`--keep`, follow-up signals), pending agents/tasks/workflows, open points or user tests on the card, a dirty work tree, or while an autonomous run or ship queue still works. `false` → the session stays in the sidebar. |

### `learn` — where a cross-repo /do-learn rule goes

| Key | Default | Meaning |
|---|---|---|
| `crossRepoRoute` | `ask` | A learned rule that belongs in another repo with Claude or user activity in the last hour: `ask` asks (new session / hand-off prompt vs issue); `issue` files the issue there without asking; `session` also asks. Within one session the first answer is reused for later cross-repo learns. Repos without recent activity always get an issue. |

"Cross-Repo-Learns immer als Issue" → `learn.crossRepoRoute issue --global`.

### `apiCredit` — read-only side work on the plan's monthly API credit (opt-in)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Read-only side work (sweeps, research, reviews, audits) runs on the Claude API credit of the linked Console org first — `scripts/claude-api-agent.js`, `claude-api-safe.js` when Codex is skipped, `api-credit-audit.js`, evals from the user's terminal — with the plan as the fallback. Claude Code itself always stays on the plan. |
| `webGuide` | `false` | With `enabled` on and no key stored, offer the one-time auto-guide through the Console (workspace, spend limit, key). |
| `contextEditing` | `true` | The API agent loop clears old tool results once the prompt passes 100k tokens (keeps the last 3, frees at least 60k) to cut cache cost. Env `DEVOPS_API_CONTEXT_EDITING=0` disables. |

"Nutze mein API-Guthaben" → the two questions and the `--global` writes in
`deep-knowledge/api-credits.md` § Activation — never set these silently.

### `homeBackup` — daily backup of `~/.claude` to a private repo (opt-in, global only)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | A daily OS job (Task Scheduler / crontab) runs `scripts/home-backup.js run`: stage the allowlist, scan for secrets and private data, commit + push only when something changed and nothing was found. Pure node — zero model tokens. |
| `repo` | `''` | The private backup repo, `<owner>/<name>`. |
| `target` | `github` | `github` · `folder` (local, NAS, Google Drive for Desktop) · `rclone` · `command`. |
| `path` / `remote` / `command` | `''` | Destination of the `folder` / `rclone` / `command` target. |
| `keepDays` | `14` | Newest state plus older versions, one per day, from this many days; older ones are deleted — only after a successful delivery. |
| `keepWeeks` | `4` | Weekly anchors: the first state of each of the last N ISO weeks is kept on top of `keepDays`. `0` = off. |
| `onRoutineChange` | `ask` | Recurring routine created/changed: `ask` once per session, `auto` back up silently, `off` daily run only. |
| `portalInventory` | `true` | The backup run refreshes `~/.claude/key-portals.md` once a day: per project, which portals hold or issued a secret — never a value or a name (`scripts/secret-inventory.js`). |
| `inventoryRoots` | empty | Folders the secret inventory scans (folder + direct children). Empty: `wipWatch.roots`, else every project Claude Code worked in. |

Never set `enabled`, `target` or the destinations with `set`: "richte
Home-Backup ein" → `scripts/home-backup.js setup …` (creates/checks the target,
registers the job, writes the keys); "Home-Backup aus" → `home-backup.js
disable`. `keepDays`, `keepWeeks` and `onRoutineChange` may be set directly ("Routinen immer
automatisch sichern" → `set homeBackup.onRoutineChange auto --global`).
Runbook: `deep-knowledge/home-backup.md`.

### `shutdown` — keep the PC on while a long job runs (global only)

| Key | Default | Meaning |
|---|---|---|
| `busyProcesses` | empty | Comma-separated process-name or command-line fragments (case-insensitive substring), e.g. `ffmpeg, train_model.py`. Before an autonomous run powers the PC off (Step 8), before the watchdog's forced shutdown and before the bedtime watcher's shutdown (`scripts/bedtime-shutdown.js`, the Home pane's 🛏 button), `scripts/autonomous-busy-check.js` looks for them. Busy: poll every 10 min up to 6 h, then leave the PC on ("PC bleibt an: <name> läuft noch"). |

Lock-file convention: a job may instead write its PID into
`%LOCALAPPDATA%\dotclaude\busy\<job>.lock`; a lock whose PID is alive counts
as busy, a dead PID is ignored (stale). A wedged run is still
powered off by the watchdog unless the busy check reports a job; a run that
still makes progress is not (`scripts/autonomous-progress.js`, #1487).

### `wipWatch` — weekly WIP watch over your repos (opt-in, global only)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `false` | A weekly OS job runs `scripts/wip-watch.js run`: un-landed local branches, dirty or broken worktrees, old stashes under the roots → `~/.claude/wip-watch/report.json`, one notification only when something new turned up. Pure node — zero model tokens. |
| `roots` | empty | Comma-separated folders; each folder and its direct child repos are scanned. Empty: every project Claude Code has worked in on this machine. |
| `day` | `sun` | Weekday of the run (`mon` … `sun`). |
| `discardAfterWeeks` | `8` | Dirty worktrees and stashes untouched longer than this get "discard" instead of "secure" as suggestion. |

"WIP-Wächter an" → `scripts/wip-watch.js enable [--roots …] [--day …]`
(registers the job and sets `enabled`); "WIP-Wächter aus" → `wip-watch.js
disable`. `roots`, `day` and `discardAfterWeeks` may be changed with `set …
--global`; after a `day` change run `enable` again so the job moves. Runbook:
`deep-knowledge/wip-watch.md`.

"Session nach dem Ship nicht archivieren" → `ship.archiveAfterShip false`.
Background: `deep-knowledge/claude-desktop-app-setup.md` § Session archiving
after ship.

### `sessionEnd` — safety net for unsaved session work

| Key | Default | Meaning |
|---|---|---|
| `autosave` | `local` | When a turn ends in a session worktree (`.claude/worktrees/<name>`) holding uncommitted work or unpushed commits and no open PR, `stop.session.autosave` saves a snapshot commit (temporary index; your branch, index and files are never touched) on the local branch `parked/autosave/<name>` — one stable ref per worktree, so the park register lists it. `push` also pushes that ref (never force) and fast-forwards the session branch only if it already exists on origin; a branch that was never pushed or was deleted after a merge is never (re)created. `off` = nothing. Secrets (`.env*`, keys, credentials, dumps), build output, tooling files and files over 5 MB are left out (the notice says how many). Skipped: during a ship, a merge/rebase/cherry-pick in progress, protected branches (main/master/develop/trunk/release/*), the plugin cache, once per 10 min per worktree. Known gap: with an open PR nothing is saved. |
| `autosaveWaitSeconds` | `8` | How many seconds (1-40) the end of a turn waits for the autosave. A slower save (big tree, slow `gh`/network) is not abandoned: it finishes in a hidden background process that keeps a running marker, the turn ends with one line ("Saving open changes is still running — archive the session only after it finishes."), and archiving the session is blocked while the marker is live (stale after 10 min or a dead process). After a ship card the hook also confirms a finished save with one line. |
