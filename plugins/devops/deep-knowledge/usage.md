# Usage Data — Live Token Usage

Live token usage (5h + weekly windows, burn rate) for the completion card's battery line and for budget questions. Former `auto-usage` skill (skill restructure PR 3).

## How it reaches you

Not a skill any more. The **automatic path is the MCP tool**
`mcp__plugin_devops_dotclaude__get_usage` (server
`dotclaude`): it reads the fresh statusLine file first, falls back
to the headless fetch, never opens a login window, and returns percentages,
reset times, deltas, staleness (`cached` / `ageMinutes` / `stale`), a
pre-rendered meter and the delegation `budget` class.
`render_completion_card` applies the same logic by itself — there is **no
pre-card usage step**; never refresh usage "silently before the card".
Skills that need numbers (auto-agents, do-run burn) call `get_usage`.

`prompt.knowledge.dispatch` points at this document when the user asks for
usage by hand: "refresh usage", "wie viel hab ich verbraucht", "token budget",
or the old `/auto-usage`.

**A manual request:** call `get_usage` first and relay its meter. Only when it
reports the scraper profile as not logged in (`failureReason`, or the card's
"Edge fetch offline (not logged in)" line), or the user explicitly wants a
login or `weeklySonnet`, run the scraper by hand (Step 1a).

**Login windows.** The card and `get_usage` never open one (`--no-login`).
The SessionStart/prompt budget refresh (`hooks/lib/budget.js`) runs the
scraper with `--login-prompt`: a signed-out profile (e.g. Google revoked the
claude.ai session) gets ONE maximized login window pulled to the foreground —
machine-wide, never one per session, at most once per 4 h while ignored. A
manual run (no flag) may reopen it after 30 min.

## Cloud container

In a claude.ai cloud container (`CLAUDE_CODE_REMOTE=true`) there is no status
line and no Edge. `scripts/cloud-usage.js` makes one minimal call of the
ordinary CLI and reads the `rate_limit_event` it prints; `get_usage`, the card
and `refresh-usage-headless.js` go through it by themselves.

- **By hand:** `node "{PLUGIN_ROOT}/scripts/cloud-usage.js"` (`--json`,
  `--force`, `--max-age-min <n>`). Steps 1a to 1d below do not apply, and no
  login is ever needed.
- **Cost:** about 670 input and 4 output tokens on Haiku and 1 to 2 s per call
  (measured 2026-12-26). A reading is reused for 5 minutes.
- **What it knows:** the week, and the 5-hour window when the account has one.
  Not the plan (`plan unknown`, thresholds of Max) and no Fable share.
- **When it is read:** by `get_usage` and `task-queue.js` on demand; by session
  start and prompts only detached in the background. The first `[budget]` line
  of a new container therefore says "usage unknown"; a later prompt carries the
  figure.
- **A failed reading is unknown.** The last real reading stays, marked cached
  with the reason; without one there is no number at all, never 0 %.

## Project overrides (former skill extension)

A consumer extension written for the old skill —
`{project}/.claude/skills/auto-usage/reference.md` (or `SKILL.md`), or the same
under `~/.claude/skills/auto-usage/` — applies only to the manual path: the
dispatch pointer names such a file when one exists; read it and merge
(project > global > this document). `get_usage` and the card never read it.

## Step 1 — Fetch data

### 1·0. Native source first (no scrape)

`~/.claude/usage-live.json` is kept **minute-fresh by the native statusLine
writer** ([statusline-usage.js](../scripts/statusline-usage.js), registered by
`ss.statusline.ensure`) — it maps Claude Code's `rate_limits` JSON onto the
usage schema with **no browser and no extra Claude turn**. If the file's
`timestamp` is recent (≤ a couple of minutes), just **read it — you are done**;
skip the Edge scrape entirely. Only when it is stale/absent (pre-first-API
response, an unsupported login, `weeklySonnet` needed, or a host without
the statusLine writer) fall through to the Edge scraper below. The
`dotclaude` MCP server applies this same warm-read-first logic
automatically in `get_usage` / `render_completion_card`.

**Automatic path is zero-interaction.** The MCP fallback always runs the scraper
with `--no-login`, so the completion card **never opens a login window** — a
logged-out profile just serves statusLine/cached data. A one-time login is
offered **only** on a manual run (the command in 1a omits `--no-login`). The
card itself renders only the 5h + weekly numbers, which the native statusLine
source already provides token-free; `weeklySonnet` is a manual-summary extra,
not a card field.

### 1·1. Edge CDP fetcher (fallback)

The script spawns a **dedicated, isolated Edge instance** with its own
`user-data-dir` under `~/.claude/edge-usage-profile`. It is completely
independent from the user's main Edge — separate cookies, separate
processes, no tabs touched. It fetches usage via a cookie-authed in-page
call to the internal API (`GET /api/organizations/{id}/usage` +
`/rate_limits`) — the settings page became an SPA overlay (2026-05) that
never renders headless, so DOM parsing is only a single-grab last resort.
Runs headless; the hidden instance is reused across runs.

The script path is `{PLUGIN_ROOT}/scripts/refresh-usage-headless.js` (use the plugin root, NOT a relative path).

### 1a. Run the scraper (manual run — login allowed)

The **manual** path (the user explicitly asked for usage / a login /
weeklySonnet) deliberately omits `--no-login`: a one-time login window may
open here. The automatic card path uses `--no-login` and never does.

```bash
node "{PLUGIN_ROOT}/scripts/refresh-usage-headless.js" --quiet --summary
```

Exit codes:
- `0` → success. Usage written to `~/.claude/usage-live.json`.
- `2` → **scraper profile is not logged in**. On this manual run a visible Edge window has been opened at `https://claude.ai/login`. **Tell the user inline**, e.g.:
  > ⚠️ Der Usage-Scraper hat ein eigenes Edge-Profil unter `~/.claude/edge-usage-profile`. Dieses ist noch nicht bei Claude eingeloggt — ein Edge-Fenster wurde gerade geöffnet. Bitte einmal einloggen (Cookies bleiben danach im Scraper-Profil persistent). Danach funktioniert der Scraper dauerhaft headless im Hintergrund.
  After the message, use cached data for this turn (see 1c).
- `3` / `4` / `5` → scrape/launch failure. Fall through to 1b.

### 1b. Browser fallback (optional)

If the scraper fails repeatedly, use the Playwright tools:
```
browser_navigate → https://claude.ai/settings/usage
```
Parse the page text using the same percentage/reset patterns from Step 2.

### 1c. Cached data (automatic)

The script already falls back to `~/.claude/usage-live.json` with a `[cached Xm ago]` label when scraping fails and a cache exists. You don't need to do anything extra — just read the file.

### 1d. No data

Only after 1a–1c all fail: show `[no data]` with the specific reason.

## Step 2 — Parse and store

Write results to `~/.claude/usage-live.json`:

```json
{
  "session": { "pct": 42, "resetInMinutes": 192 },
  "weekly": { "pct": 18, "resetInMinutes": 2885 },
  "timestamp": "2026-03-27T10:30:00Z",
  "_cached": false
}
```

## Step 3 — Compute burn rate

Used by the completion card's battery line:

```
burn_ratio = token_pct / elapsed_pct

5h window:  elapsed_pct = (300 - resetInMinutes) / 300 * 100
Weekly:     elapsed_pct = (10080 - resetInMinutes) / 10080 * 100

ratio < 0.5  → 🔋 + "Viel Spielraum"
ratio 0.5-1.3 → 🔋 (no hint)
ratio > 1.3  → 🪫 + "Hoher Verbrauch — neue Session oder Sonnet empfohlen"
```

## Rules

- **Never touch the user's main Edge.** The scraper always spawns a dedicated, isolated Edge instance with its own user-data-dir (`~/.claude/edge-usage-profile`). It reaps **only that profile's** instances — matched by the `--user-data-dir` on the live command line, not by a stored PID (which dies on Windows when Edge re-execs into its singleton, the bug that let orphan instances pile up). The user's main Edge is never matched.
- **Login windows only on manual runs.** The automatic card path passes `--no-login`, so it **never** opens a window (a logged-out profile just serves cache). On a manual run (Step 1a, no `--no-login`) a one-time login is expected, opened at most once: on first run (or after a profile wipe) the scraper profile has no cookies, so the script opens a visible login window, writes a sticky `edge-usage-login-pending.json` marker, and exits code `2`. While that marker is fresh (≤ 30 min) **no** session opens another window — so parallel sessions can't stack login windows. Tell the user inline — do NOT retry silently.
- **Silent after first login — until claude.ai ends the session.** A successful scrape clears the marker immediately; once the profile has cookies, all subsequent runs are invisible and reuse the one hidden instance. claude.ai can still sign the scraper profile out server-side: the API then answers 403 `account_session_invalid` and redirects to `/login?from=logout&reauth=1` (observed 2026-10-01 after ~2 weeks). From then on every automatic run serves cache, sessions after it change nothing, and the data ages until someone runs `refresh usage` once. The login window waits until the reaped hidden scraper has released the profile and relaunches once if it vanishes (`openLoginWindow`); when the user still sees none, check for an `edge-usage-profile` Edge process — it may sit behind other windows. "Not logged in" always means **the scraper's own profile** (`~/.claude/edge-usage-profile`), never the user's Claude login — say it that way; the card's stale note does (local time, plain reason).
- **A flat weekly % is not a stale cache.** Before calling a usage display stale (Home, band, card), check two facts: the `timestamp` in `~/.claude/usage-live.json` (Home re-scrapes on open, so it matches the moment the pane opened) and the API's `seven_day.utilization_precise`. The weekly share of a large plan moves slowly: on 2026-12-19 Ultra sat at 56 % for six hours and the API itself said 56.2 % — the display was right. Only a timestamp older than the open, or a figure that differs from the API, is a refresh defect.
- **Transient render failures never open a window.** A slow/unrendered page returns a scrape error (cache fallback), not code `2`. Only an explicit `/login` redirect or login UI counts as logged-out.
- **Playwright fallback is acceptable** — if the scraper fails, opening a browser tab via Playwright to scrape is fine.
- **Delta computation**: Read `usage-live.json` before and after refresh. Delta = new_pct - old_pct.
- **Script path**: Always use `{PLUGIN_ROOT}/scripts/refresh-usage-headless.js`, never a relative path.
