# Claude Desktop App Setup (Windows)

Windows-specific reference for Claude Desktop App launcher configuration and bypass-permissions mode.
Referenced by `project-setup.md` Step 7 and any skill that touches permission mode.

## Which path applies to you?

```
Are you launching Claude Code from the Claude Desktop App (Electron)?
  YES → Read this document in full. The Desktop App controls the permission mode.
  NO  → You launch `claude.exe` directly from a terminal, shortcut, or scheduled task.
        The CLI-level flags in your launcher matter; see "CLI-launcher robustness" below.
        This doc is still worth reading for the Desktop App bypass-flags reference.
```

Confirm your launcher:

```powershell
Get-CimInstance Win32_Process -Filter "Name = 'claude.exe'" |
  Where-Object { $_.ExecutablePath -like "*claude-code*" } |
  Select-Object -ExpandProperty CommandLine
```

If the output contains `--permission-mode acceptEdits` and the parent is
`Claude.exe` from `Program Files\WindowsApps\Claude_*`, the Desktop App is
your launcher. Any `--dangerously-skip-permissions` flag on a shortcut or
`.cmd` wrapper is silently overridden.

---

## The three bypass-permissions toggles

The Desktop App stores its prefs in:
- `%APPDATA%\Claude\claude_desktop_config.json`
- Mirror (Store sandbox): `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json`

All three keys live under `preferences`:

| Key | Shape | What it gates |
|-----|-------|---------------|
| `bypassPermissionsOptInByAccount` | `{ "<acctId>": true }` | Account-level opt-in (warn-dialog acknowledgement) |
| `bypassPermissionsGateByAccount` | `{ "<acctId>": true }` | Per-folder gate (per-folder warn acknowledgement) |
| **`bypassPermissionsModeEnabled`** | **boolean** | **Master switch — without this, every session is downgraded `bypassPermissions → acceptEdits` at start** |

The first two can be set through in-app flows (warning dialogs). The master
switch is only reachable via **Settings → Bypass permissions mode** in the
Desktop App UI. If it is `false` (or absent), the other two are irrelevant —
the session is always downgraded.

Read the current state:

```powershell
(Get-Content $env:APPDATA\Claude\claude_desktop_config.json -Raw |
  ConvertFrom-Json).preferences |
  Get-Member -MemberType NoteProperty |
  Where-Object { $_.Name -match 'bypass|permission' }
```

---

## Smoking-gun log line

`%APPDATA%\Claude\logs\main.log` records a downgrade on every affected session:

```
[info] [CCD] Downgrading session local_xxxx bypassPermissions → acceptEdits at start — bypassPermissionsModeEnabled pref is off
```

Check for recent occurrences (last 200 lines):

```powershell
Get-Content "$env:APPDATA\Claude\logs\main.log" -Tail 200 |
  Select-String "bypassPermissionsModeEnabled pref is off"
```

Any match means the master switch is off and every CLI session is running in
`acceptEdits` mode regardless of CLI-level flags.

---

## Fix procedure

### Preferred: UI toggle

1. Open the Claude Desktop App.
2. Go to **Settings → Bypass permissions mode**.
3. Enable the toggle.
4. Start a new Claude Code session — the downgrade line will no longer appear.

### Fallback: JSON patch (use only when the UI is unreachable)

Race-safe procedure — the app overwrites the file on exit, so patch order matters:

1. Quit the Desktop App completely (check system tray).
2. Open `%APPDATA%\Claude\claude_desktop_config.json`.
3. Under `preferences`, set `"bypassPermissionsModeEnabled": true`.
4. Apply the identical change to the Store mirror path:
   `%LOCALAPPDATA%\Packages\Claude_pzs8sxrjxfjjc\LocalCache\Roaming\Claude\claude_desktop_config.json`
   (path may vary by Store version — search for `claude_desktop_config.json`
   under `%LOCALAPPDATA%\Packages\`).
5. Restart the Desktop App.
6. Verify: `Get-Content "$env:APPDATA\Claude\logs\main.log" -Tail 50 | Select-String "Downgrading"` should return nothing.

Patching only one of the two paths is insufficient — the App reconciles them
on startup and may restore the old value.

---

## Session archiving after ship

The workflow expects the Desktop app's own archive triggers to stay out of the
way: set **`auto_archive_inactive_days = 0`** (never). An inactivity timer
archives sessions that never shipped — one waiting on a manual login, for
example. `auto_archive_on_pr_close` cannot replace it either: it never fires
for a local-only repo (no remote, the ship is a local merge, there is no PR).

Shipping is the only automatic archive trigger: after the card of a successful
ship (`ship-successful` / `released`, really merged) the session archives
itself (`mcp__ccd_session_mgmt__archive_session {session_id:"self"}`, which
also cleans up the session's worktree). The card stays the last visible
output — `render_completion_card` adds a `[SESSION ARCHIVE]` block, and
`post.flow.completion` releases that one call after the card widget instead
of ending the turn there.

Never archived: any other card (analysis, fallback, paused, ship-blocked,
ready, test), a ship with an explicit keep (`--keep`, follow-up signals →
`state.kept`), pending agents / tasks / workflows, open points or user tests
still on the card, an open concept or batch mode, and while an autonomous run,
its lockout or a ship queue still works in the repo. A Desktop-created worktree
alone does not keep the session.

Fail closed: the work tree must be clean — no tracked change and no untracked
file (`git status --porcelain --untracked-files=all` empty) both at render
time and again right before the call is released. Ignored files are accepted:
they are the user's local config. The card needs a `cwd`, and the hook only
releases the call when it saw a merged `ship_release` in this session itself
and the card was rendered for this session's work tree. Any other
`archive_session` call on the session itself is denied
(`pre.session.archive`) unless the user's own prompt asks for an archive;
archiving another session by its id is untouched. A new user prompt drops any
leftover hand-over.

In a Claude Projects thread none of this runs: a thread is resolved, not
archived (`project-threads.md` § Resolved, not archived).

Turn it off with the devops setting `ship.archiveAfterShip false`
(`deep-knowledge/devops-config.md`).

---

## CLI-launcher robustness (Direct CLI, no Desktop App)

For users who invoke `claude.exe` directly, the Desktop App has no influence.
The `--dangerously-skip-permissions` flag on the launcher is what matters.
Common failure mode: a `.cmd` wrapper that uses `start ""` detaches the
process and can drop argv inheritance for child worktree tabs.

A robust setup:

- Create a version-stable junction:
  `%APPDATA%\Claude\claude-code\current\` → newest installed version directory.
- A Logon scheduled task refreshes the junction after auto-updates:
  ```powershell
  # Example task action (adjust paths)
  $target = (Get-ChildItem "$env:LOCALAPPDATA\AnthropicClaude" -Directory |
    Sort-Object Name -Descending | Select-Object -First 1).FullName
  cmd /c mklink /J "$env:APPDATA\Claude\claude-code\current" $target
  ```
- Point shortcuts and taskbar pins directly at
  `current\claude.exe --dangerously-skip-permissions`, not through a `.cmd`
  wrapper with `start ""`.

This setup survives auto-updates without relinking shortcuts manually.

## Account copy of a plugin

The Desktop Code tab loads a plugin from the claude.ai account copy under
`Claude-Data/.../rpm/<org>/<user>/plugin_<id>/`, also when a newer Claude Code
install exists. Hook output names that copy's origin as `devops@inline`.

**A plugin cannot trigger the claude.ai sync, but it can replace the files on this
machine.** `ss.plugin.update` mirrors a newer Claude Code install over the copy
(`hooks/lib/desktop-copy.js`), effective from the next session. The app re-downloads
only when the server reports a newer `updatedAt` than `manifest.json` (app 4.16336,
tested 2026-11-05), so the mirror holds until a real sync. This is undocumented app
behaviour and may break with an app update. Cloud sessions gain nothing from it.

Two steps of the real sync sit outside a plugin's reach, and neither has a documented trigger:

| Step | Observed behavior |
|---|---|
| claude.ai syncs the marketplace from GitHub | "Sync automatically" did not follow a push: 17 h lag on 2026-11-04, see anthropics/claude-code#93825. Cause found 2026-11-29: the Claude GitHub App lacked access to the repository. Toggling "Sync automatically" off and on shows "Grant access" (Zugriff gewähren); granting it is the fix. If the prompt persists with access granted, the marketplace was added under a since-renamed GitHub account (Jerry0022 → JerryT2T): remove it and add it again under the current owner. "Check for updates" is only the one-off manual trigger. |
| The Desktop app downloads the synced version | The local copy can stay old with every indicator green, see anthropics/claude-code#90329. |

Whether an app restart alone picks up an already synced version is untested.

**Settings that do not help in the Code tab** (tested 2026-11-04, Windows, new session each):

| `enabledPlugins` entry | Result |
|---|---|
| `"devops@synced": false` | No effect: the account copy still loads. |
| `"devops@inline": false` | The account copy is gone and the Claude Code install does not load either, so the session has no devops at all. Never recommend it. |

**By install type:**

- Claude Code install, terminal: `ss.plugin.update` keeps it current.
- Account copy in the Desktop app: `ss.plugin.update` mirrors the Claude Code install
  over it. Without a local install `ss.catalog.remote` warns when it trails GitHub `main`.
- Cloud sessions: run the account copy only, so `ss.catalog.remote` warns when it
  trails GitHub `main` (recognised by `CLAUDE_CODE_REMOTE=true`, not yet observed in a
  real cloud session).

**Version line, always lokal first, then Cloud:** `ss.project.setup` prints
`ℹ devops: lokal X · Cloud Y updaten (Desktop nutzt schon lokal), unkritisch →
„Cloud updaten“`, without the bracket in the CLI. A CLI session knows Y only after a
Desktop session mirrored once (`~/.claude/plugins/.desktop-mirror.json`). The line says
nothing about the channel; on the cooldown path `ss.plugin.update` compares the install
with the newest remote tag its own pin sees and prints `⚠ devops: lokal X hinter <channel>,
Y ist draußen → „devops update“`, delivered with the next prompt.

**Once a Claude Project thread ran on this machine** the lag is no longer "unkritisch":
cloud threads run the account copy. The marker is `~/.claude/devops-thread-seen.json`
(`hooks/lib/thread-seen.js`, copied from the thread flag by `ss.project.setup`); the line
then reads `… Cloud Y hinkt hinterher — Cloud-Threads laufen damit, nicht unkritisch`, and
the session starts the claude.ai update itself (`hooks/lib/cloud-update.js`, switch
devops-config `cloud.autoUpdate`, `auto-update` § "Cloud updaten" → Automatic path).
Automatic: the decision, the claim (one updater at a time, once per version) and the
instruction to click Customize → Plugins → Manage marketplaces → dotclaude → Check for
updates with the session's browser tool. Guided (`auto-guide`, reply „Cloud updaten“, #1233):
a login, a captcha or a blocked step. Out of reach: the sync itself (claude.ai runs it on its own schedule; 17 h were observed).
