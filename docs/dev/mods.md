# Claude Code mods in devops (developer guide)

Not shipped: the marketplace ships `./plugins/devops` only, so this file never
reaches a consumer. Decided in a three-round concept (2026-11-10/11, page
discarded at close-out); every decision and its why is recorded below.

A **mod** is a Claude Code plugin hooks module: `hooks/hooks.json` names a
TypeScript/JavaScript module under `modules`, which exports
`register(on, options)` and runs in-process with the engine interface `$`
(panes, bands, status line, toasts, prompt and tool-call hooks, side
completions, timers, store). Classic command hooks talk to the model only
through text; a mod reaches the UI and the engine directly.

## Ground rule: quality and determinism first

The owner's standing condition for this work: **mods must not lower the
quality or the determinism of the plugin.** Everything below follows from it.

- The plugin works fully **without** the mod. Classic hooks, guards, skills and
  the MCP servers stay the source of truth and keep running unchanged.
- A mod that fails is skipped silently by the engine, Anthropic can switch
  mods off remotely, and the Desktop consent path still has open bugs (below).
  So no mod is ever a required dependency.
- No model-generated text replaces exact content (prompts, pastes, tool output).
- `stop.flow.guard` stays the only authority on the completion card.
- **Load is not render** (learned 2026-11-21, #1176). The Desktop host can load
  the mod and still never draw a host-placed slot such as `PromptHint`. Every
  user-visible devops element in a host slot needs a fallback in a slot the
  mod is known to draw (the band, `AbovePrompt`) until that slot is proven
  drawn in the session, and render evidence is recorded apart from the load
  marker (`hint: true` on the session's row). Why: the user saw no
  "● devops" for weeks while every check said the mod was loaded.
- **A state that ends on its own keeps a visible end state** (learned
  2026-11-29). When a mode stops by itself (expiry, a cap, a timeout) while
  something still waits for the person, the band shows that end state with the
  next step; it hides the row only when nothing is left to do. A frozen card
  never keeps claiming a live state its live source no longer carries. Why: the
  collect mode expired after 8 h, the band dropped Go / Off without a word and
  the hint card went on saying "sammelt — 1 Eintrag" while three notes waited.
- **Probe a slot on the real window before saying the API cannot do it**
  (learned 2026-11-29). The typings do not say where a host draws a slot. A
  throwaway mod under `~/.claude/dev-mods/<session>/` loads when the turn ends
  and one question to the person settles it; delete it afterwards. Why: "a mod
  cannot write into the app's footer line" was an unchecked assumption, the
  person remembered otherwise, and the probe found `SessionMode` in exactly
  that line (facts in § Decisions, Status element).

## Stages

| Stage | Content | Gate |
|---|---|---|
| 0 | This document | — |
| 1 | **Display-only mods**, module inside the devops plugin, alpha-gated: agent pane, budget + context band, toast (and sound where an asset ships cleanly) on a waiting permission / finished run, ship/CI pane, branch-hygiene status with a cleanup button, notice toasts **in addition to** the hook text | `claude-mods` feature, `minChannel: alpha` |
| 2 | Five spikes, in this order: 1 fork cache hit, 2 Desktop load (#105936), 3 title writer, 4 concept wake, 5 branch side-session button | Spike 1 ships with stage 1; 2–5 are issues |
| 3 | Mods with control effect, each only after its spike passes: cache keep-alive, session titles, concept timers, return recap, deterministic paste / tool-output redirect | One spike per item |

Tracked in milestone 1 "[New] Claude Mods": #1100 Desktop load (spike 2),
#1101 cache keep-alive + payoff check, #1102 titles (spike 3), #1103 concept
timers (spike 4), #1104 branch cleanup side session (spike 5), #1105 return
recap, #1106 deterministic paste / tool-output redirect.

Stage 1 changes no hook, guard or skill output; the diff under
`plugins/devops/hooks/` is the generated `modules` entry in `hooks.json` plus
the generator change.

## Decisions (with the why)

| Topic | Decision | Why |
|---|---|---|
| Packaging | Module **inside** the devops plugin (one `hooks.json` holds `hooks` and `modules`) | The docs allow both keys; a separate companion plugin could run a different version than the hooks after a marketplace update |
| Channel | `alpha` only, via `features.json` | A silently failing mod must not reach beta or stable users |
| Guard fast path | **Dropped** | The dispatcher runs every module even after a block for bookkeeping (`hooks/dispatch/dispatch.js`); the gain was milliseconds |
| Completion card | Stays with `stop.flow.guard` | The guard is a quality gate (validation owed, undeclared background work, wrong claims), not just a renderer |
| Card band (2026-11-15) | The band **mirrors** the card's template part (title, time, heading, ≤ 3 points, buttons) copied from `render_completion_card`'s own result (`#dc-card-data` on Desktop, the markdown heading on the terminal); the `answer` stays inline only | The band reaches only terminal + Desktop (no VS Code, mobile, web/cloud), so the transcript card stays the source; copying keeps the guard's authority, rebuilding would not |
| Card buttons in the band | A press sends the card's own button prompt with `$.prompt.submit({ asUser: true })` and removes the card from the band (one press = one prompt) | Native button, one click; the card from the press's turn is spent |
| Working state | `AbovePrompt.isWorking` → the ⏳ emoji of the card, turning continuously (one full turn per 8 s, SMIL in an interactive `Svg`; terminal: ⏳ text) + running step (`update_plan` / `TodoWrite`, `n/m · text`) + the tool running now (`Bash · description`); no card while working; the rail shows the context ring only | The app's spinner row says only the current step word; the plan position is what the person asks for; a constant, slow turn says "something is happening" |
| Interactive `Svg` size | Every `Svg` with `isInteractive` gets explicit `width` / `height` | The sandboxed frame takes no size from the markup: without it the band drew ~150 px of empty space |
| Text size in a pane (2026-11-29) | Anything that must be larger or smaller than the app's own text is **drawn**: `textSvg` (title 22 px, labels 16 px), `chipSvg` (action chips 16 px), `switchSvg`, the stroked icons | **Verified on a real Desktop 2026-11-29**: free `Text` knows five steps of which `body` and `heading` look alike and `title` is about 20 px; text **inside a `Button`** (plain or native) takes none of them, nor `bold`, `dimColor`, `underline` or a colour. The Home title at the largest step read like body text |
| Pressable drawing (2026-11-29) | `pressImg` in `home.tsx`: the `Svg`, and over it an absolute `Box` holding a `Button plain` whose label is `blankLabel(width)` (braille blanks, U+2800, about 8 px each). The Button keeps the key a press is addressed by. Since 2026-12-03 the Button sits in a `Box flexShrink={0}` inside the clipping overlay: squeezed to the drawing's width, the native button cut its over-long blank label with a visible `…` on every drawn chip ("14 Öffnen …", "Abbrechen …") | A `Button` holds strings and `Text` only, no image. **Verified on a real Desktop 2026-11-29**: a Button of plain spaces over the image took no press, a Button *under* the image took none either, a Button of braille blanks over it does (switch, icons, 130–160 px chips). A Box-and-glyph switch drew as two clumsy squares. Not in the footer line: there an absolute Box is no overlay |
| Home head (2026-11-29, concept 20261129-0215-devops-ui-nachschaerfen, Etappe B; edge 2026-12-22, concept 20261222-1145-nutzungsbalken-lesbar) | Neutral ground in both states; a 3 px edge on the left is green while devops runs in the project, grey while it is off (`edgeSvg`: a tall drawing cut by an `overflow="hidden"` Box, since a Box has no one-sided border). Drawn title "devops" without a dot; after it, small, whose state it is (`scopeText`: `in <project>`, or `in dieser Sitzung` / `in allen Projekten` when switched off there) and a gear that opens the settings tab; right a drawn switch without a border (green while on) that opens the level menu, with "aus" before it while off. Tabs are the app's own buttons, the open one filled (`variant="primary"`). What can be drawn above "PROJEKTE" is one notch larger (16 px labels and chips, 16 px bars, 26 px icons); the tab buttons, the word "aus", the level menu and the bed row keep the app's own text size; the project list is untouched | The owner's batch note 3 and round 4 (favourite `schalter`, two pins); the tab look and the switch build were picked on the real window from a throwaway probe mod |
| Band layout (concept 20261115-1417-band-redesign, r2-d2) | With a card (Desktop): left the card part, a divider (`Box width=1`), right a 30-cell status rail (ring, Compact, cleanup — nothing else: #1170 moved the usage bars out of it, the 34-cell bars column beside the ring had halved the card column and clipped its last button); the time sits in a `position: absolute` box at the band's top-right corner, the sender mark "devops" (`card-mark`) in one at the bottom right (`railCornerTaken`: under the time instead when a folded cleanup row with its button is the rail's last row); the idle row ends on the same word, and every toast opens with it (`marked`). **B2 (batch feedback, Desktop): the band's last row, directly above the input, is always the status row** (`devops-status-row`: the status word, then only the bars that are relevant now, `bandBarsRelevant` = the card's `budgetBars` rule: Wk/Fb when the marker is not white or the reset is near, 5h from 50 % or within 60 min of its reset; none relevant → none drawn; Home keeps `bandBars`, all bars always, per the later "show all on Home" decision) — also idle with nothing else due; it replaces the former `devops-hint-fallback` row and the bars row under the zones. The terminal has no columns: the same parts in one column, unchanged (it still steps aside when idle with nothing due, and keeps its glyph bar line). **Type scale**: the API's `Text` has `size` names (caption/footnote/body/heading/title) and `weight` but no pixel values, so the card title, heading and time are drawn as `Svg` images with `<text>` at exactly 16 px / 500, 16 px / 500 and 12 px tabular-nums in the card's font stack (`cardTextSvg`, `format.ts`), primary / secondary colours switched by `prefers-color-scheme`; the width is an *estimate* (`estimateTextWidth`, the engine cannot measure text, `Svg` takes pixel `width`/`height` only) and text wider than 560 px falls back to `Text size=heading` so it wraps instead of clipping. Points stay `Text size=body` (dimmed) with a violet `›`. **Compact button**: the same native `Button` as "Aufräumen" (label only, default variant) — the earlier amber `Text`-child pill drew square and in another font (round-4 review); the amber ring carries the urgency | Card look as close as the mod API allows. **Remaining gaps**: image text is not selectable, ignores the app's theme tokens (colours are fixed, light/dark by the frame's colour scheme, which may differ from the app theme), and its width is an estimate; `Text size` names stay mapped by name only for the points; the divider / absolute time box and all of the above are unverified on a real Desktop screen (the engine test harness has no renderer) |
| Context ring | Percent = tokens ÷ the effective auto-compact threshold (100 % = the session compacts now), from the measured `context.window` / `tokens`, never a model constant: `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` and the user's own window (`autoCompactWindow` / `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, process env over settings `env`) lower it, the default keeps a 13 000-token summary buffer (min. 10 % of the window) | Robust to Anthropic changing window sizes; honours the user's own limit |
| Compact gating | Ring amber + a "Kompaktieren" button from 80 % only while work is open: `.claude/concept-active.json`, unshipped changes (dirty tree or commits ahead of the default branch) or open plan steps; after a card with a 🟩 heading (shipped / released / finished) it stays grey without a button until a new Edit/Write/NotebookEdit or a plan with open steps (a squash-merged branch stays "ahead" of main forever); an open concept page always counts; never a button while working. The button calls `$.session.compact()` (`$.prompt.submit` refuses a `/` text; `$.command.run` is not needed) | Compacting right after a ship burns tokens for nothing |
| Cleanup visibility | Block shows when (a) inactive unmerged work exists: report `atRisk` entry with state unlanded/partial or dirty, `live !== true`, `idleDays` ≥ 1 (missing = inactive); or (b) open + landed leftovers > `cleanup.nudgeThreshold` (default 50, project `<main>/.claude/devops-config.json` over `~/.claude/devops-config.json`). Collapsed by default to `🧹 N Altlasten ▸` + button; ▸ opens the breakdown (agent worktrees · safety copies · branches · broken worktrees) and the rule line; state per session. "N" is the status line's / nudge's number | Same counting source as the nudge; the old age/count mechanism stays the rule |
| Cross-session cleanup | Starting a plan writes `~/.claude/devops-cleanup-run.json` (repo, session, start); other sessions hide the block for that repo until the orphan report is newer than the run's end, or 2 h after the start; a second plan for the repo is refused with a toast | One run per repo machine-wide; no double click from a parallel session |
| Learn offer | A finished run appends its inactive-unmerged counts per cause to `~/.claude/devops-cleanup-history.json`; the same cause with ≥ 3 leftovers in 2 runs offers `devops learn` (Cleanup pane + toast; a press submits the prompt naming the cause). Merged leftovers and age/count removals never reach the history | Unmerged work left behind repeatedly is a workflow bug; merged piles are expected |
| Hint cards | A mode-activation card (batch `👉 📚 Batch` only; the test card's steps are its CTA and stay open) shows its heading plus a round `?` icon (`helpSvg`); on a pointer surface (Desktop, editor) hovering it overlays the points as an opaque absolute card (`Box display none` + `hover { display: flex }` inside the keyed `hints` Box — the engine refuses a reveal scoped to a hidden keyed Box), nothing moves; touch and the terminal keep a press toggle, collapsed by default, per session. Unverified on a real Desktop: whether the overlay is clipped by the band's bottom edge. Decision, ship and concept cards keep their CTA points open | The hints are not decisions; they cost vertical space |
| Status element (concept 20261115-2350-devops-status, 2026-11-16; B2 2026-11-21; moved to the footer line 2026-11-29, concept 20261129-0215-devops-ui-nachschaerfen) | The state is the **word `devops` itself**: while active free `Text`, bold with the bright text colour (the look of "Fable 5.2", no green), dim when not — no dot, no "active" text; the reason of an inactive state is written dim after it (in the band's fallback row: a hover overlay on the word). In the footer line the word is **not** the button: a mini chip `›` right after it takes the press. It lives **in the app's footer line** (`ui.render` on `SessionMode`, the dim mode labels right of the prompt footer, graphical surfaces only; `await next(e)` keeps the engine's modes in the row): a plain row (no `flexWrap`: the slot cuts what does not fit instead of wrapping) holding the word (with the fresh benefit note, dim), then the usage, then the engine's modes. The usage items are **numbers only**, `Wk 83%` (no space before `%` since 2026-12-04) (the owner's pick, "④ nur Zahl"), the marker level as text colour (yellow / red, white = dim), one `Text` each in `footerBarEl` — the single place that draws an item. Only the bars `bandBarsRelevant` finds due appear (Wk / Fb when the marker is not white or the reset is near, 5h from 50 % or within 60 min of its reset; none due → no usage anywhere). Because the slot cuts and the mod cannot measure width, the overflow rule is fixed (`footerUsageInline`, one rule for both hooks): up to `FOOTER_USAGE_INLINE_MAX = 2` items stay inline after the word at the tight gap (`columnGap` 1; the slot holds roughly 170–200 px: three short words fit, three 60 px chips do not; "devops ›" + "Wk 76%" + "Fb 100%" is about 165 px, every two-item pair at most 16 characters — the owner asked for both in that row, 2026-12-03, before it was 1); 3 items, a fresh benefit note or an engine mode label (`focus`, …) in the row move the usage as ONE group (never split) to the line under the input — the Desktop branch of the `PromptHint` hook then draws exactly that group next to the engine's row and nothing else of devops, and the footer row holds the word only. Otherwise the `PromptHint` row is the engine's, unchanged. **Seen on a real Desktop 2026-12-04**: with `Wk 79 %` + `Fb 100 %` the last item was cut to `Fb 100…` although the row had room; since then the items drop the space before `%` and the row, the word box and the usage group carry `flexShrink` 0, so none of our parts gives up width. The slot's own width is the app's and cannot be set from the mod; if the last item is still cut, set the constant back to 1. A press on the mini chip opens the devops Home pane (`toggleInfo` → `toggleHome`); no "Home öffnen" label, no ⏻ (the opt-out is the Home pane's ⏻ menu). The `PromptHint` hook draws no word, ⏻ or note on Desktop any more (no own line under the input); the terminal keeps the engine's line with `● devops` as the hint's `tail` and its glyph bar line. The band has no permanent last row on a graphical surface: its fallback row (word + relevant bars, `devops-status-row`) appears only on a host that never draws the footer row, so an idle band with nothing due stays away. The status line (`$.ui.status`) carries the state as text (`🟢 active`) only until the footer row (terminal: the hint) was drawn once in the session, then it is cleared | `$.ui.status` takes one plain string: no colour, no press. The owner asked for the word in the footer line next to the model name instead of an extra line (batch note N2, rounds 1–2 of the concept). **Verified on a real Desktop 2026-11-29**: a tree drawn in the `SessionMode` slot sits in the line of "Fable 5.2 · …", a `Button plain` is pressable there but is **always drawn as a grey chip**, whatever its `Text` says (weight, dim and colour of a Button's text are ignored); free `Text` is grey too at `weight="medium"` and bright only as `bold` with a `color`; an absolute `Box` is no overlay there but an element of its own at the row's start, so a bright word cannot carry the press itself (hence word + mini chip, the owner's pick); a plain `Svg` (also `isInteractive`) and a Box-drawn bar are **not** drawn there, only `Text` is; and the slot does **not wrap** — with a glyph item, a text item and more on one row everything stayed on one line and the last item was cut off (hence number-only items and the fixed overflow rule; `footerBarEl` is the only place to change). The first footer draw sets `hint: true` on the session's row in `~/.claude/devops-mods-loaded.json` — the load marker alone proves load, not render |
| Not active | Red only when the plugin's hooks do not run or its MCP server is not connected. Hooks: after every main tool call the mod stats `~/.claude/devops-hook-telemetry.jsonl`; once one record as new as its call was seen in the session, 5 calls in a row without one = not running, and one fresh record clears it. Without that first proof a stale file says nothing (`DEVOPS_HOOK_TELEMETRY=off`, an unwritable file), so hooks that never ran in the session are not detected. MCP: `$.mcp.connect('dotclaude')` at session start, when the card opens, at a turn's start at most every 5 min, and after every tool call while the dot is red. A negative answer at session start is asked again after 5, 15 and 30 s before the dot turns red (#1364): the server boots in 3–4 s and an idle session has no turn or tool call that would ask again. `unlisted` (the session does not know that name) and a call that cannot answer change nothing. Both start as active | The owner's rule: no other trigger (no hook time limits, credit, delegation, cloud version). Unknown is never "not active"; a false red is worse than a missed one (independent check, 2026-11-16). **Unverified against the real engine**: that `'dotclaude'` is the name `$.mcp.connect` knows the server by (the tests stub the call) |
| Last benefit | After every main tool call the mod stats `~/.claude/devops-savings.jsonl`; a `narrowed` (token guard) or `delegated` (local-llm) row newer than the last one seen **and written during that call** (an older line, or one another session wrote, found late is noted and never announced) reads beside the dot for 90 s, short and a little cheeky ("Zack: bis zu 78 k Tokens gespart, Suche eingegrenzt."), two wordings picked by the event's own time. What the log held at session start is never announced. A `blocked` row is no benefit yet: the identical call may still go ahead | The owner asked for the last benefit named clearly, almost like an ad. Only observed benefits qualify, so the line never claims a saving that a retry undid |
| Info card | A press on `● devops` (or `/devops`) toggles a card as the band's first row, left-aligned, right above the prompt. Read once per opening, from local files only, no model call, no prompt, no write: headline = estimated net tokens of 7 days (`blocked` − `released`, never below 0, labelled "estimate · net"); rows only when their log has data: searches narrowed (measured upper bound, whole log), branches shipped + test runs reused (`ship-timings.jsonl`), API credit used instead of the plan (only with runs), guard interventions and the hooks' own output in tokens (`devops-hook-telemetry-daily.json`, characters ÷ 4, dispatcher rows left out). A file over the engine's 4 MiB read limit drops its row. `/devops` answers one short line, since a command's output can enter the conversation | The owner: estimates are fine, it is about dimensions; the API credit is usually off, so it is no headline. The own consumption stays next to the saving: in the week of the concept it was larger than the guard's net estimate (≈ 905 k against ≈ 541 k tokens) |
| Home pane: redraws and tiles (2026-11-22) | The pane asks for a redraw only when a fresh snapshot loaded (every 20 s at most, by one `$.clock.after` while it is open); 👉/⏳/🟩 and "→ Batch" are buttons that call the app's `ccd_window` `open_session_in`, and on its refusal (any session this one did not start, or the cursor in a text field) hand the session's `claude://` deep link to the OS (`rundll32 url.dll,FileProtocolHandler` / `open` / `xdg-open`), which the app opens for any session (2026-11-29, verified on Windows); 🧹 runs the band's branch cleanup (`startCleanup('plan')`, an Opus subagent), no session; the all-projects 🧹 of SITZUNGEN spawns one background Opus subagent (`cleanupAllPrompt`) that removes only what provably landed in every repo of orphan-report.json and reports the rest, its chip reads „räumt auf …“ without a press until `$.agent.list` no longer shows it running (2026-12-06; it used to fill the prompt box and wait for an Enter, and a side session cannot start from a mod); "＋ Batch" fills the prompt box with a complete start request (`batchPrompt`), the person's Enter sends it and Claude calls `start_session` in that typed turn (2026-11-26) | Each draw used to call `$.ui.invalidate` unconditionally, a render loop that reset every hover state: the pane flickered under the pointer. A session's `link` as a `Link` hands the click to the OS, not the app. The cleanup start through `start_session` kept failing for the owner after #1190 (a mod's MCP call is no tool call, so the hook exemptions never applied). The Desktop app (6.28899) starts a session only on a turn the person typed in it (`assertCanStartSideSession` → `turnMayStart`): a mod's own `start_session` is refused as an automated event, a plugin `prompt.submit` (even `asUser`) counts as a CLI-started turn of origin `plugin`, and the `own_initiative` fallback cannot carry a `cwd` ("A proposal card cannot carry a host, folder…"), so both former attempts failed for the owner. A draft already in the box is never overwritten. The batch row finds its session by title (newest live batch-titled session of the project), since the press no longer learns the id. **Unverified in the real pane**: the fill and the Enter turn |
| Home pane: bedtime row (2026-11-22; chip 2026-11-29; banner 2026-12-03) | Since 2026-12-03 the confirm question and the armed state are banners under the tabs; while armed the tab-row chip is hidden and the amber banner ("Ins-Bett-Modus läuft", whom it waits for) carries its own native "Abbrechen" (`home-bed-cancel`). The Übersicht has two sections whose heads name their scope: SITZUNGEN · alle Projekte (👉/⏳/🟩 with count and state word) and PROJEKTE · je Projekt (this session's project first, the only row whose 🧹 is a press); section heads are drawn 12 px caps on every tab. Before that: the bed is a chip in the tab row, icon plus a word for what a press does (`bedControl`): "Ins Bett" opens a row under the tabs, on every tab, asking "PC herunterfahren, sobald keine Sitzung mehr arbeitet?" with Nein / Ja, ins Bett (a second chip press or 20 s without an answer closes it); "Startet …" / "Bricht ab …" while the script runs; "Abbrechen" (amber) while armed. The former bare 26 px icon took a press only on its three braille blanks (about 24 px) and told its states by colour and "🛏 ⏳ …" alone, which the owner could neither hit nor read. "Ja, ins Bett" then runs `scripts/bedtime-shutdown.js start` through `$.process.run`: a **detached watcher**, no session and no model call. The row then shows whom it still waits for (from `~/.claude/bedtime-shutdown.json`, rewritten every 30 s) and turns the chip into "Abbrechen" (`… cancel`, which also aborts a shutdown already counting down). The watcher powers off only after no session was active for 4 min (`scripts/sessions-active.js`), nobody touched mouse or keyboard for 5 min and no busy job runs; after 10 h it stands down and the PC stays on | The owner asked for a bedtime button that reuses do-run's shutdown path. A button that sends `/do-run` into a session would hang the power-off on tokens and on a session staying awake; the script is the same mechanism without either. "Active" is the process's own `status` in `~/.claude/sessions/<pid>.json`, not a transcript mtime: an open concept page or a heartbeat is not work, a long test run is. A state not updated for 3 min shows the button again. The watcher is started through WMI (`Win32_Process.Create`), so it is a child of the WMI host and not of the `$.process.run` call: `detached: true` alone does not leave a caller's job object. `start` answers ok only once the watcher has claimed the state. Measured 2026-11-22 from a Bash call: parent `WmiPrvSE.exe`, same logon session, and the idle time it reads matches the caller's. **Unverified in the real pane**: the press itself |
| Home pane: drive line (2026-12-31, #1466) | Übersicht shows one amber line per drive that holds a project and has less than `disk.minFreeGB` (20) free, with its three largest measured groups (`diskLines`). Read through `scripts/disk-space.js --json` at most every 5 min; that script starts a detached lowest-priority measurement when a low drive has no size newer than a day | A drive with 3 of 232 GB left was noticed only because a session ran `df`. Report only: there is no press on the line |
| Home pane round 2 (2026-11-27, concept 20261127-2035-devops-home-neu, mock r2d1) | Head card: `devops` + state dot (no text while on; "Aus · diese Sitzung / in <Projekt> / überall" when off), the band's bars via `bandBars` (every window the account has) at full card width, ⏻ opening an absolute overlay menu (Diese Sitzung · Projekt · Alle Projekte, ✓ on the levels that are off, Einschalten while off; `HomeCtx.switchOpt` → `pressOpt` with scope session/project/global). Tabs Übersicht · Einstellungen · Statistik with 🛏 and ↻ right. Action chips are neutral Buttons (emoji + count + verb), 0 = dim text; 🟩 archives via `ccd_session_mgmt` `archive_session` after a confirm, falling back to opening the oldest finished one. Project chips open that project's newest session of the state. Einstellungen is a grouped list; Ausgabestil reads/writes `scripts/output-style.js` (user level). First-run tour: five steps, marker `~/.claude/devops-home-tour.json`, restart under Hilfe | Engine rules found on the way: a `Button` holds only strings and `Text` (no `Box`, no `Svg`), so the bed press is the 🛏 glyph and the bed SVG draws in the bed row only; a hover tooltip Box must be **unkeyed** inside a visible keyed Box. No full-pane click catcher is possible for the menu, so head, ⏻, tabs, 🛏, ↻ and chips close it. The tour has no scrim (no z-order control); the step's element gets a ring. **Unverified in the real pane**: overlay placement, sizes, tour position |
| Home pane close-out limits (2026-11-27) | Tour scrim: an absolute Box (`top/left/right/bottom` 0, `backgroundColor="#0000008c"`) is drawn after the in-flow children and before the tour card; it dims the ringed element too (no way to draw one in-flow element above a later sibling) and takes no click. Bed icon stays the 🛏 glyph in a plain Button: a Button holds strings and `Text` only, and a layered invisible Button over the `Svg` is impossible because `ButtonProps.plain` "A desktop draws its native button either way". The ⏻ menu does not close on a click in empty pane space: a Box has no `onPress` and the only focus signal, `ui.focus`, fires on a ring move between elements, not on a click on nothing; the menu closes on any button press, a tab switch and the ⏻ itself | The typings give no outside-click, blur or opacity hook; revisit when `BoxProps` gains `onPress` or the engine reports a pane blur |
| Locales | One string table in `format.ts` (en, de, es, fr, pt, ja, zh) for the band, status line, toasts and Cleanup pane, picked from the Claude Code `language` setting (project/local/user settings), English otherwise | The band speaks the user's language |
| Notices | Toast **plus** the existing hook text | The hook text is also what the model reads (restart hint, MCP stale sentinel) |
| Budget | `session.measure` rate limits, stamped `measuredAt`; a `usage-live.json` reading newer than that stamp wins Wk and Fable (`budgetForBand` → `liveIsNewer`). The Home pane starts a login-free scrape (`scripts/usage-refresh.js` → `maybeRefreshUsage` with `maxAgeMinutes`) on open and on the first draw after a mod reload (figures > 2 min old), on ↻ (> 1 min) and every 10 min while open, then reloads after 30 s and 75 s | A session's measure freezes while it idles: its Home showed 16 % / 11 % while the app said 17 % / 14 % after an out-of-cycle reset (2026-12-12). The engine reports no app focus or window visibility, so open / reload / ↻ are the moments Home sees |
| Long prompts | Original stays verbatim; a Haiku lint may only ask 1–3 clarifying questions, advisory, never on machine turns | Shortening a 3k prompt saves ≈ 1.6 % of a 200-step session and drops hedges and negations |
| Large pastes / tool output | Deterministic head + tail + file path, never Haiku; never for `/do-run`, `AUTOSTART`, `<command-name>` prompts; test, git and CI output exempt. Decision + excerpt in `hooks/lib/paste-redirect.js` (6a); the mod's `prompt.submit` rewrites a ≥ 8k-token typed paste via `next({...e, text})` (6b) and its `tool.call` hook replaces a ≥ 8k-token Bash stdout after `await next(e)` (6c), both through the one writer `scripts/paste-redirect-write.js` (original byte-exact under `.claude/redirects/`, read back before the excerpt is used). One decision path with `pre.tokens.guard`: a call the guard released on an identical retry is marked (`lib/token-guard-release.js`) and its output stays whole. At the harness default `BASH_MAX_OUTPUT_LENGTH` (30 000 chars ≈ 7.5k tokens) 6c cannot trigger — the same cap that keeps the guard's Bash branch silent; it acts once a user raises the limit | `ss.run.task` and `prompt.run.contract` read the prompt text; an excerpt can hide the failing test |
| Branch cleanup button | Starts an **Opus subagent** via `$.agent.spawn` (no session, no main-context cost, works over Remote Control): it plans read-only, the plan shows in the `devops-cleanup` pane with a toast, and only the pane's **Apply plan** button starts a second Opus subagent that executes exactly that plan (re-checking each action) | No mod API starts a session, and `start_session` is refused over Remote Control; `$.agent.spawn` takes a model but no effort, so the run uses the model's default effort |
| Return recap | Warm cache: one `$.model.fork`; cold: the last completion card, no model call | A cold fork costs a full cache write |
| Cache keep-alive (stage 3) | Adaptive, conservative start: 2 h cap, at most 2 sessions machine-wide, never opens a new 5-h window, cancels on any input, disables itself after the first ping that reads < 95 % from cache, every ping logged | See the math below; the owner asked for a conservative start |
| Version skew (2026-11-28) | The band remembers the plugin version it was loaded with and, when `plugin.json` on disk changes mid-session, toasts once per new version: "devops aktualisiert A → B: Diese Leiste läuft noch mit A — Session neu starten" (`versionSkew`, `checkSkew` at session start, prompt submit and card pickup). A band-vs-card mismatch after an update (a button twice, one missing) is that skew, not a new bug: fix it forward in the band, never by bending the card to an old band | An in-place update leaves the loaded mod and the MCP server on the old code while the offline renderer (`--render-card`), new hooks and scripts run the new one — a 0.411.2 card carried its own Archivieren, the 0.411.1 band did not yet hide it, both showed |
| Payoff check | Scheduled task after 30 measured pauses, at the latest after 14 days: hit rate, plan usage per ping vs. saved cold starts, real return rate → continue / raise to 8 h / switch off, reported to the plugin developer | The owner wants proof the keep-alive pays off |

## No 5h window (2026-11-27)

A verified Ultra account has no 5-hour limit, yet the band drew an empty "5h –"
bar: B2 (#1194) made every bar unconditional and so bypassed the plugin's one
rule for this, `plan.js` `fiveHourWindow` (no window delivered now and
`fiveHourSeen` never set → no row anywhere), which the card, the `[budget]`
line and do-run already follow. The mod mirrors it in `format.ts`
(`fiveHourNoneFromLive`, read from `usage-live.json` even when the file is
older than the 15-minute freshness, because "never had a window" is a fact, not
a reading) and `budgetForBand` marks the budget `fiveHourNone`; `bandBars`
then leaves the 5h bar out. A measured engine value or a delivered / seen window
always brings the bar back; an unknown state (no file) keeps the "–" bar. The
plan name never decides. Lesson: a display that "always" shows a window must
still ask the shared rule whether that window exists.

## Cache keep-alive math

Prices (Opus 5.5 and 5.6, platform.claude.com pricing, 2026-12): input $4/MTok,
1-h cache write 2× ($8), cache read **0.05×** ($0.20). A cache hit refreshes
the entry at no extra cost (prompt-caching docs).

For a cached prefix of P tokens:

- cold return after the entry lapsed: write `2 P`
- warm return: read `0.05 P`
- one ping per ~55 min while idle: `0.05 P` per hour

Keeping a pause of H hours warm pays off when the probability of returning
within H exceeds **H / 39** (`0.05 H / 1.95`): 3 % for 1 h, 8 % for 3 h, 21 %
for 8 h, 31 % for 12 h. A forgotten pause costs at most `2.5 %` of one cold
start per hour (20 % for 8 h). With a 5-minute TTL (Claude Code drops to it in
usage overage) a pause needs ~13 pings per hour and never pays off → the mod
pings only while the 1-h TTL is active.

Unknown: how cache reads weigh against the subscription limits. One public
measurement (single account) put a cached token at ≈ 1/67 of a new one; a bug
report claims the opposite. Hence the per-ping log and the self-disable rule.

## Stability evidence (2026-11-10)

- Mods shipped in 2.1.287 on 2026-10-01. The docs carry no "experimental"
  label; the claude.dev tutorial says the API can change between releases.
  Version gates at .289 … .318, all additive so far.
- Issues: #105936 (Desktop Code tab: "Turn them on" → mod never loads; the same
  mod loads in a terminal with `--plugin-dir`), #102330 (Windows: consent
  question loops), #100083 (a fork cache miss under a specific condition).
- Failing hooks are skipped silently (debug log only); hook time limit 10 s.
- Anthropic can disable installed mods remotely.
- Version skew on the dev machine: Desktop engine 2.1.321, `claude` CLI 2.1.302.

| Surface | Hooks | Drawing |
|---|---|---|
| CLI | yes | yes |
| Desktop Code tab | yes | yes (terminal-only elements excluded) |
| Desktop WSL session | no | no |
| VS Code | yes | extension ≥ 2.1.299 |
| `claude -p`, Agent SDK | yes | no |
| Cloud session | only if the plugin reaches it | no |
| Remote Control viewer (claude.ai/code, mobile, Desktop view of an RC session) | yes (on the machine) | no — only the local terminal draws (anthropics/claude-code#99217, #101256, #111514) |
| Claude Projects thread on this machine | yes | yes since the Desktop thread side panel draws the band (seen 2026-12-19); before that no surface was attached. The band draws its compact form there (below) |
| Claude Projects main chat (coordinator) | no — a cloud session without the local plugin | no |

**Projects threads (checked 2026-11-24 and 2026-11-27).** Measured: the devops
mod loads in local thread sessions and never draws there; every band marker
came from a normal Code-tab session. The mod types (2.1.330) know only the
`terminal`, `desktop`, `vscode` and `mobile` surfaces and say that under a host
that attaches no surface nothing drawn shows. Web research found no official
setting that lets a mod draw in a thread or a Remote Control view, and no issue
about Projects threads; the only route is modifying the Desktop app, which we
do not do. In a thread the plugin speaks through the thread tools (progress
checklist, card widget, thread title). Re-check when one of the issues above
closes.

**Compact band in a Projects thread (2026-12-19).** The Desktop thread side
panel (~450 px) now draws the band. Seen there in the full layout: the card
title image shrank to unreadable size (its width is a fixed pixel estimate),
the time box overlapped the rail, the 30-cell rail and divider took a third of
the width, the bars' reset labels overlapped, and heading + Ship repeated the
thread's own card widget right above. So once a session is known as a thread
(a wake / relay prompt in `turn.start`, `isThreadPrompt`, or any
`mcp__hearthbot__*` tool call; the `devops.inThread` atom), the Desktop band is
one wrapping row `slim`: the running step (hourglass + step, ≤ 48
characters), then right the ring chip, the 📋 / 🧹 chips and Compact. The
thread panel raises no `SessionMode` row, so the plain status line
(`$.ui.status`) is its bottom bar: there it carries the usage as numbers
(`threadStatusText`: `Gesamt 58 % · Fable 24 %`, ▲/▼ when off pace, a fresh benefit note
first, no 🟢 and no "aktiv"; inactive keeps 🔴 + reason). Unlike the footer it
lists every window with data (`threadBars`), not only the due ones: it is the
thread's only usage display, so a calm week read a bare "devops aktiv" (2026-12-20),
refreshed on every `session.measure`. Since 2026-12-22 that status line is only
the stand-in before the first draw: the footer's look ("devops ›" with the Home
chip, usage coloured by marker level via `footerBarEl`) leads the `slim` row
(`threadWordRow`), and the status line is cleared once it drew. The row the
thread panel draws under its prompt ("Opus 5.6 Mittel") is the panel's own, no
mod reaches it (mods reference § Render sites: `SessionMode` is Terminal and
Desktop only; Remote Control views draw nothing of a mod). As a trial the same
word + usage also go to `BesidePrompt` (2.1.331+, not documented for threads);
that slot draws only Box, Text and Client, so the word there is not pressable.
Once it draws (`besideDrawn`), the slim row drops its copy.
No card part (title, heading, points, buttons, time), no rail, no bars row.
Recap, concept offer, info card, batch and cleanup run rows stay, without the
fixed info width. The mod cannot measure width, so the switch is the thread
signal, not the panel size.

**Band marker is not a health signal.** `devops-band-active.json` is written
only while a client asks the band to draw, i.e. while a person has that
session open in the Code tab. Sessions that run unwatched (a thread, a
background session, a session in another window tab) write none, so a day
without marker rows is not a broken band.

## Red-team findings and how they are handled

| # | Finding | Handling |
|---|---|---|
| 1 | Haiku paste rewrite loses exact content, `ss.run.task` would restore the excerpt | Dropped; deterministic head/tail + path, exemptions above |
| 2 | Card from engine state would remove the stop-guard gate | Card stays with `stop.flow.guard` |
| 3 | A stand-down marker can race or go stale at SessionStart | Not used in stage 1 (no stand-down); stage 3 keys it by session id with a heartbeat and the devops version, default "hooks run" |
| 4 | A ping might not hit the cache | Spike 1; never pass `effort` to `$.model.fork`; self-disable after the first miss |
| 5 | Two writers for the session title | Spike 3 before any title work |
| 6 | Guard fast path skips dispatcher bookkeeping | Dropped |
| 7 | Tool-output rewrite can hide the failing test | Deterministic only, test/git/CI exempt |
| 8 | Night pings open a 5-h window, many open sessions ping | Machine-wide cap, never open a new window, cancel on input |
| 9 | Two budget sources | One source (above) |
| 10 | Toast loses the model-visible notice | Toast is additive |
| 11 | Version skew between plugins | Module lives inside the devops plugin |
| 12 | Reload resets module variables | Timers and due times in `$.state`, idempotent scheduling |
| 13 | Concept watchers wake Claude by exiting | Spike 4 (`$.prompt.submit`) |
| 14 | Prompt lint clashes with headless runs | Advisory only, skipped on machine turns |
| 15 | vitest does not pick up mod tests | `claude plugin test` via an npm script |

## Spike 1 — fork cache hit

Command `/mods-spike-fork` (alpha only). It runs one `$.model.fork` with the
prompt `Reply with the single word: ok` and **no** `effort`, prints a one-line
summary and appends a row to `~/.claude/devops-mods-spike.jsonl` (capped at
500 rows): `ts`, `ms`, `isAnswered`, `reason`, `cache_read_input_tokens`,
`cache_creation_input_tokens`, `input_tokens`, `output_tokens`,
`context_tokens`, `cache_read_share`, `five_hour_before/after`,
`weekly_before/after`.

How to run: on an alpha-pinned machine, run any turn, wait about 50 minutes
without input, then run `/mods-spike-fork`. **Passive (no command, no model call):** the mod arms a main turn that starts ≥ 50 min after the last one ended (`turn.start`), reads the usage of that turn's first request from `turn.step` (passed through unchanged) and appends a row with `mode: "passive"`, `pause_min`, the cache fields, `cache_read_share` = read / (read + write + uncached input) and `pass`. **Pass:** `cache_read_share`
≥ 0.95 and the 5-h / weekly before/after difference about 0. A fail blocks
#1101.

## Spike results (run by Claude, 2026-11-17)

Run autonomously in one Desktop Code-tab session (bypass mode) and once in the
CLI — no step by the owner. Engine: Desktop **2.1.325** (`AI_AGENT=claude-code_2-1-325`,
SDK 0.3.325), CLI **2.1.302**; Windows 11 Home 10.0.26300. Probe: a throwaway dev
mod `spike-wake` (`$.clock.after` → optional `$.model.fork` → `$.prompt.submit`,
every step appended to a JSONL log); raw logs in the session-group notes
(`mods-spikes/`), not in the repo.

| Spike | Result | Evidence |
|---|---|---|
| 2 Desktop load (#1100, anthropics/claude-code#105936) | **Pass — not reproduced on 2.1.325.** The installed devops module loaded at this session's start: its row is in `~/.claude/devops-mods-loaded.json` (`sid b6ca49a2…`, 23:20:33Z); the marker file holds 30 Desktop sessions of 2026-11-15/16 the same way. A dev mod written under the session's `dev-mods` folder in bypass mode turned mods on without a prompt; the engine's notice at the next turn: "mods … loaded: they load and reload by themselves as their files change". | Note: at `session.start` the Desktop engine reports `surface: null` and `isInteractive: false` (the surface attaches later), so those two marker fields cannot tell Desktop from headless. No workaround needed; nothing surfaced to alpha users |
| 3 Title writer (#1102) | **No mod-side title API.** The 2.1.325 types (24 261 lines) have no rename / title noun on `$` (`$.session` = messages, cwd, root, model, turns, id, repo, surfaces, usage, version, compact, send, append, authorize, identity, abort). `$.session.append` takes `user` / `system` text rows only, never a `custom-title` entry. The one title channel is `ClassicResult.sessionTitle` on `classic.UserPromptSubmit` / `classic.SessionStart` — the same `hookSpecificOutput.sessionTitle` command hooks already have, which `prompt.flow.title-work` uses since 0.9.0 and the app adopts only while its title is empty or app-generated | Part B rejected; Part A shipped (below) |
| 4 Timer wake (#1103) | **Pass, idle, both engines.** Desktop: armed at `turn.complete` 23:25:23.277Z, fired 23:26:53.274Z (90.0 s), `$.prompt.submit` resolved 0.8 s later with `origin {kind: plugin, name: spike-wake}`, and a new turn started. CLI (`claude -p --plugin-dir … --input-format stream-json`): armed 23:49:14.787Z, fired 30.0 s later, submit resolved in 1.2 s, the next `turn.start` carried the prompt. The model reads it wrapped as `The spike-wake plugin sent a message:\n<text>` (so a matcher must use `includes`, not `startsWith`); `turn.start`'s `origin` is null for it. `--max-turns` in `-p` drops the submit (`{drop: "the run reached its --max-turns limit"}`) | Busy case: see the row below |
| 4 busy | **Pass: held, then delivered.** Desktop: a timer armed at the wake turn's `turn.start` fired 20 s later (00:07:08.390Z) while that turn was still running; the submit waited and the engine started its turn 1.5 s after the running turn completed (`turn.start` 00:08:35.252Z), never in the middle of one | So a wake never interrupts work; it can arrive late by up to one turn |
| 1 Fork cache hit (#1101) | **Pass.** One `$.model.fork` (no `effort`; the result reports the session's `medium`) from a `$.clock.after` timer 55 min after the last main turn (armed 00:08:33.707Z, fired 01:03:33.708Z; the last main request ended ≈ 00:09, so ≈ 54 min idle): `cache_read_input_tokens` 428 533, `cache_creation_input_tokens` 0, `input_tokens` 16, `output_tokens` 42 → **read share 1.000** of a 428 488-token context, 3.4 s. Rate limits: the 7-day window read 29 % before and 30 % after (integer percent: one rounding step, not a measured cost); no 5-h reading was reported | Gate ≥ 95 % met → keep-alive may proceed (wiring, band and payoff check are follow-ups). The plan-usage cost of a cached read stays unmeasured at integer resolution — the reason for the per-ping log and the payoff check |

The probe's own JSONL log lost a row twice (two hooks appending within
milliseconds, read-modify-write); the devops spike log is the capped one-call
writer, so this is an artefact of the throwaway mod only.

**Watcher / mod handshake (#1103, designed on the passing idle spike; not built yet).**
`concept-watch.js` stays the source of truth and keeps running in every session.
A mod that wants to wake the session instead writes its stand-down beat
(`hooks/lib/mod-standdown.js`, job `concept-wake`, devops version, 90 s
heartbeat) while its `$.clock` due time for the page sits in `devops.wake`. The
watcher reads `hooksRun(sid, 'concept-wake', version)` before it exits to wake
Claude: a valid beat → it keeps watching and lets the mod's `prompt.submit` be
the wake; no beat, a stale one, another version → it exits as today. Either way
exactly one wake: the mod claims its due entry before it submits, the watcher
only exits when the mod is not there. A mod that unloads releases the job, so
the next watcher check takes over within one heartbeat.

## Stage 1 implementation

| Part | Where |
|---|---|
| Module | `plugins/devops/hooks/mods/index.tsx` (+ `gate.ts`, `format.ts`), listed in `hooks.json` as `"modules": ["./mods/index.tsx"]` |
| Adding modules | `hooks/dispatch/manifest.json`, then `node plugins/devops/hooks/dispatch/build-hooks-json.js` (hooks.json is generated) |
| State contract | `plugins/devops/types/index.d.ts` (`devops.agents`, `devops.budget`, `devops.hygiene`, `devops.ship`, `devops.shells`, … `devops.health`, `devops.echo`, `devops.info`), named in `plugin.json` `"types"`. `claude plugin validate plugins/devops` refuses a `$.state` key the contract does not name (it caught a missing `devops.settled`) |
| Status element + info card | `on('ui.render', { component: 'SessionMode' })` (terminal: `PromptHint` tail) and the `devops-info` row of the band in `index.tsx`; the figures and texts are pure functions in `format.ts` (`benefitFrom`, `overheadFrom`, `apiFrom`, `shipsFrom`, `statusText`, `echoText`, `infoRows`) |
| Load marker | `session.start` writes the session (id, surface, interactive, time) into `~/.claude/devops-mods-loaded.json` (last 30). `hooks/session-start/ss.mods.load.js` keeps the sessions it saw in `~/.claude/devops-mods-seen.json` and, at the next startup / resume / clear (never on compact), shows one line once per session that ran ≥ 1 min without a marker — a silent load failure (#105936) becomes visible. Alpha-gated like the module |
| Gate | `hooks/mods/gate.ts` mirrors `features.js`: reads `features.json`, `~/.claude/plugins/.channels.json` and `installed_plugins.json` via `$.fs`, fails closed, cached per session. Closed gate → every hook passes through, no command is registered, nothing is drawn |
| Agent pane | `/devops-agents`, and opened once by itself at the session's first background subagent (closed, it stays closed): subagents with type, model, elapsed, status (`agent.spawn`, `classic.SubagentStop`, `$.agent.list()`). Live: a `$.clock.every` timer (5 s) bumps `devops.tick` while a subagent runs and stops itself after. Content-equal rows (status, type, model, description) merge into one with a `×n` column after the status, the latest run's elapsed |
| Budget band | The Wk / Fable / 5-h bars, always in this order. Desktop: always all of them in the status row (see Status element; `bandBars`, no due-rules), except 5h on an account that has no 5-hour window (below); terminal: the card rules (`budgetBars`, only when due) as one glyph line; Wk and 5-h from `session.measure`, the scoped Fable share from `usage-live.json` `scoped[]` (expired, stale or malformed reads give no bar); the context is the ring (see Band layout). Display only, writes nothing |
| Card band | Same band: while working the hourglass + step + tool (`devops.progress`, reset by a typed prompt's `turn.start`); after a card its template part with buttons (`devops.card`, spent by the next typed prompt or a press; only a typed prompt spends it: a textless continuation, the app's no-output nudge (meta turn with text), a `<task-notification>` and plugin-sent prompts keep it, `startsTypedTurn` in `format.ts`). Subagent tool calls and refused card calls never set it. Each CTA point shows at most 120 characters and the title 60, cut with `…` (the UI Text has no line clamp, so the clamp counts characters); the full text opens on hover (Desktop overlay) or behind a `▸` (terminal). A batch hint card's heading takes the live note count of `batchView()`, so the count shows once. The idle row keeps the batch chip left; the expanded 🧹 breakdown is its own right-aligned column of rail width |
| Band marker | While the band draws (`AbovePrompt` render, at most once per 60 s) the mod writes `~/.claude/devops-band-active.json`: `{"sessions": {"<sessionId>": {"at": <epoch ms>, "remoteControl": true\|false\|null}}}` (merged, entries older than 24 h dropped). A reader treats a session as having the band when its `at` is within 30 min. `remoteControl` is always `null`: the mod API names no Remote Control state, and the card tool treats null as "no Remote Control" (minimal widget: answer + heading); only `true` keeps the full card |
| Toasts | Waiting permission request (`classic.Notification`), subagents and background Bash runs that ran ≥ 120 s (Bash: start time per `tool_use_id` from `tool.call`, end from the `<task-notification>` that reaches `prompt.submit`; call and prompt pass through unchanged), and the hook lines Claude is asked to show verbatim (hook output passes through unchanged) — both formats: the line after a `[name] … verbatim` header (branch nudge, version notice) and a line followed by its `… verbatim, once.` instruction; once per session, never on a `compact` / `resume` SessionStart. Concept watchers (`concept-watch.js`, `concept-tick.js`, `concept-server.py`) toast only when they fail, at any length. No sound: no asset ships cleanly |
| Ship pane | `/devops-ship`: `.claude/.ship-checkpoint.json` of this branch plus one bounded `gh pr view` (8 s) on open or Refresh |
| Branch hygiene | Count from `~/.claude/orphan-report.json` (same rules as `ss.orphan.nudge.js`: open branches, dirty worktrees and undecided safety copies ≥ 3 days, `park-register` `isUndecided` mirrored; the session's own worktree left out) in the band (the status line no longer names it, see Status element); a report 24–72 h old adds "as of N h", older hides the line; the band's "Aufräumen" button runs the plan/apply subagents above, one run at a time machine-wide (see Cleanup visibility) |
| Backlog hint | The cleanup block's sibling for issues: `~/.claude/backlog-report.json` (written by `scripts/backlog-scan.js`, started detached by `ss.orphan.nudge.js` when the repo's entry is older than 6 h; the metric is `scripts/lib/backlog-metric.js`: open issues now vs. the mean of the daily open count over 30 days, due at ≥ +25 % and ≥ +5, never with less than 7 days of history). `backlogFrom` in `format.ts` reads the due entry (≤ 72 h old, path prefix); the band shows `📋 N offene Issues ▸`, expanded the trigger line and "Backlog abarbeiten", which sends that do-run trigger phrase as the person's prompt. The same hint shows as the start nudge's `📋 Backlog:` line and as a 📋 point + button on the completion card wherever the card offers Aufräumen (`mcp-server/lib/backlog-hint.js`); the band hides the card's copy of the button (icon `list-check`) |

| Archive button | A green card (`🟩` heading: shipped, released, finished analysis), a `👉 🚀` release card and a `🎊` promotion card (`isPromotedCard`, 2026-11-27: every promote offer also offers the close) add "🗄 Archivieren" to the card's buttons while nothing runs (`archiveOffered`). The press calls the Desktop app's own `archive_session {session_id:"self"}` through `$.mcp.call('ccd_session_mgmt', …)` — no model turn. Probe 2026-11-17 (Desktop 2.1.325): a dev mod's `$.mcp.call('ccd_session_mgmt', 'get_session', {session_id:'self'})` answered with this session. The app keeps its guards (still working, pinned, busy side session) and answers `isError` with the reason → toast (`archiveRefusal`). The call is the mod's, not a tool call, so the shell gate `pre.session.archive` does not see it: the press is the person's own request, the same one that gate lets through for a prompt. Server unreachable (call throws) → "Archiviere diese Session." goes out as the person's prompt and the model archives under that gate. Side sessions follow the app's rule: finished ones and those sharing the worktree are archived with it |
| Paste / tool-output redirect (#1106) | `pasteMaybeRedirect` / `outputMaybeRedirect` / `parseRedirectOutput` in `format.ts` (cheap pre-filters, strict reading of the writer), `redirectText` in `index.tsx`; anything unconfirmed (refusal, timeout, garbage, closed gate) keeps the text whole |
| Return recap (#1105) | `classic.SessionStart` (not `compact` / `clear`) after a gap ≥ 15 min (`seconds_since_last_response`, else the last main turn's end): under 55 min one `$.model.fork` with `RECAP_PROMPT` and no `effort`; else, or when the fork fails, the last completion card's text (`devops.recap.card`, written when the card tool answers). Shown once as the band's first row with ✕; the next typed prompt spends it. Detached, so it never holds the start |
| Wake timers (#1103) | `/mods-spike-wake [minutes]`: due time in `devops.wake` (`scheduleWake` / `pendingWakes` / `claimWake`), re-armed at every `session.start` (a reload drops `$.clock` timers, `$.state` stays), claimed before the prompt goes, so it fires once; logged to the spike log as `mode: "wake"`. `concept-watch.js` is unchanged: the watcher/mod handshake is designed on this tested base |
| Keep-alive policy (#1101) | `keepalivePolicy` (every limit, first match wins), `breakEvenRate`, `readShare`, `disablesAfter` in `format.ts`, one engine test per limit. Not wired: no fork runs on its own until Spike 1 passes |
| Title plan (#1102 Part A) | `hooks/lib/title-plan.js` (pure: prompt + what the hook read → instruction + `sessionTitle`), `hooks/lib/fixtures/title-work-parity.json` (180 cases recorded before the extraction, byte-identical after), stand-down marker `hooks/lib/mod-standdown.js` (session id + job + devops version + 90 s heartbeat, default "hooks run"), unwired |

Limits: where an organization manages Claude Code, `classic.*` events do not
reach plugin mods, so the permission / notice toasts and the agent stop status
are missing there. Engine tests and `claude plugin validate` ran on CLI
2.1.302; loading in the Desktop engine (2.1.321) is spike 2 (#1100).

## Testing

Mods are tested with the engine itself: `claude plugin test <plugin folder>`
runs every `*.test.ts` beside the module (`import { expect, test } from
'claude-code/testing'`); the engine's events are answered by `on(...)` stubs
and their shapes are checked strictly. vitest only collects
`plugins/**/*.test.js`, so the mod tests have their own npm script:
`npm run test:mods` (`.github/scripts/run-mod-tests.js`; skips with a
message and exit 0 when no `claude` CLI is on PATH). CI runs it on shard 1 of
`.github/workflows/ci-suite.yml`. Tests: `plugins/devops/hooks/mods/mods.test.tsx`.

## Batch collect (concept 20261115-2125-batch-ux, note #3)

While `/do-batch` collects, the classic hook `prompt.batch.collect.js` blocks every
prompt, and the harness draws each block as a red "a hook blocked your input"
panel. On Desktop (alpha, mod loaded) the mod files the note itself and the panel
goes away; the hook stays untouched as the fallback everywhere else (terminal
without the mod, cloud, mod not loaded, every failure).

| Part | Decision |
|---|---|
| Hook | `on('prompt.submit')` in `hooks/mods/index.tsx` (`fileBatchNote`), before the existing task-notice toast logic |
| Writer | `scripts/batch-note.js`, run with `$.process.run(['node', …])`, request JSON on stdin, one JSON line on stdout. It wraps `hooks/lib/batch-state.js` (`classify`, `isModeActive`, `isForeignSession`, `appendNote`, `assetsDir`), so mod and hook share one write path and one note format |
| Confirmation | Toast `💾 Note #N saved` (localised, 7 languages: `toastNote`) plus a standing band row `📚 Batch · N` while collection is armed for this session (`batchViewFrom`, read from `.claude/batch-mode.json` + `batch.md`, cached 2 s). No red |
| Drop reason | `💾 #N` — the shortest neutral text (`batchDropReason`) |
| Row buttons (2026-11-17) | Beside `📚 Batch · N`: **Go** (primary, only with ≥ 1 note) submits `go` with `asUser: true`, so the classic hook fires the merge exactly as when typed; during a running turn the engine holds it until that turn ends (Spike 4 busy), the row shows `go queued` until the next turn starts (one press = one prompt). **Off** runs `scripts/batch-off.js` (the skill's Step 5: watchdog stop + `deactivate`, refuses another session's collection) with no model turn; notes stay in `batch.md`, a toast says so, anything but `ok` toasts "type aus" and leaves the mode. The count itself (`▸`) folds the note list open — first line of each note, 12 shown, then `+N more` — the zero-token stand-in for `status`. The only buttons the band shows while working: Go is meant to cost the merge turn, Off and the list cost none. Typing `go` / `aus` / `status` stays equal everywhere, and without the mod (terminal, remote, cloud) nothing changes |
| Ended on its own (2026-11-29) | A collection that ran out (expiry or note cap) with notes waiting stays visible: `batchViewFrom` returns the view with `ended: 'expired' \| 'full'` (still null without notes, for another session, or when the mode is off). The band row reads `Sammeln beendet · N Notizen warten` (`batchEnded` / `batchEnded1`, 7 locales) with **Go** (unchanged, submits `go`) and **Weiter sammeln** (`batchResume`: `scripts/batch-on.js` re-arms the mode with a fresh window — a full collection gets room for as many further notes as its cap allowed — and starts the watchdog; no model turn, notes kept, refuses another session's collection; a failure toasts "type /do-batch on" and changes nothing); no **Off** (nothing runs any more). An ended view is not armed: `fileBatchNote` passes the prompt on, so the classic hook handles it. A batch hint card's frozen heading ("sammelt — 1 Eintrag") is replaced by the ended wording with the live count while the view is `ended` |
| Notes carry only the person's text (2026-11-29) | `batch-note.js` cuts every `<system-reminder>…</system-reminder>` block (leading or embedded, also the HTML-escaped `&lt;system-reminder>` form) from the prompt before filing and trims; a prompt that is empty afterwards and has no attachment is refused (`empty`), so it passes on. The classic hook `prompt.batch.collect.js` applies the same rule through the shared `stripHarnessBlocks` in `hooks/lib/batch-state.js` before it files a note (also the `/do-batch <text>` residue); the execute-marker path and `[Anhang]` / `[Anhang-Datei]` lines are not touched. Nothing left and no attachment: nothing is filed and the prompt passes on |
| Title after Off | A mod has no title API (Spike 3), so the `👉 ➜ 📚` batch head outlives Off until the next real prompt: `prompt.flow.title-work` passes `batchArmed` (`isModeActive(cwd)`) and `nextTitle` strips a batch head once the mode is known off (also after an expiry) |
| Attachments | The mod reads each image / document with `$.prompt.media` (4 MiB slices, 12 MiB cap per item) and hands base64 to the writer, which writes `.claude/batch-assets/<stamp>-<k>.<ext>` and appends `[Anhang-Datei] <path>` lines to the note. `@file` mentions that exist on disk get the same line, pasted text is plain text of the prompt (the engine expands pastes) and is filed verbatim |

**Robustness contract** (the owner's condition: notes incl. attachments must never be lost):

- The prompt is dropped **only** after the writer confirmed: exit code 0, stdout
  parsed to `ok: true` with a positive integer note number (`parseWriterOutput`),
  every attachment written and size-checked. Anything else — non-zero exit, a
  timeout (20 s) or missing `node` (the call rejects), garbage output, a media
  read that fails or exceeds the cap, a mod exception, the gate closed — returns
  `next(e)`. `fileBatchNote` never throws and the shared `.catch` of the handler
  only ever passes the prompt on; it can never drop.
- The writer refuses (exit 1, reason in the JSON) when collection is off,
  expired or full, when another session owns the notes (#841), and for
  everything `classify` does not call `collect`: machine prompts, expanded or
  typed slash commands, the execute marker (`go …`), `/do-batch off|go|status`.
  Attachment placeholders (`[Image #1]`, `@file`) are neutralised for that probe
  only.
- Order inside the writer: images first (exclusive create, size verified), the
  note last in one `appendNote`, confirmed by the count. **One image failing
  aborts the whole filing** and removes the copies already written; the hook then
  takes the whole prompt. Chosen over "keep the text, name the missing image"
  because a note that silently reads "like the image" without the image is the
  loss this feature exists to prevent.
- No dedupe: the mod sends no idempotency key, so two identical prompts (a
  "ja" typed twice) are two notes. A content key cannot tell a retry from a
  deliberate repeat, and the engine raises one `prompt.submit` per Enter. The
  writer still honours an explicit `key` for other callers. The residual risk is
  a writer killed between the append and its stdout line: the hook then files a
  second copy — a duplicate, never a loss.
- Concurrent sessions or writers: notes are appended (`appendFileSync`, no
  read-modify-write), assets use exclusive create with the next free index.
- No double filing when the mod succeeded: the dropped prompt never reaches the
  hooks beneath.

Only `origin.kind` `composer` and `bridge` (the person typing) are collected;
`e.command`, `isMeta`, and a leading `/` skip the writer without spawning it.

**B3.0 spike — still open, to be checked in the Desktop app.** Not verifiable
from the CLI: how the app renders a `prompt.submit` `{ drop: reason }`. The
engine types say only "a hook's text is shown to the user as the reason" and
"a broken plugin never blocks one". If the app wraps the reason in the same red
blocked-input panel, the shortest-neutral reason above plus the toast and band row
are the whole answer; if it shows the reason quietly, nothing changes. Record the
observed rendering here after one real submit with collection armed (alpha
channel, mod loaded — mind the Desktop load bug #105936: without the mod the
classic hook runs and the panel stays).

Tests: `batch:` cases in `hooks/mods/mods.test.tsx` (`npm run test:mods`: collect
→ drop + toast + band count, writer refusal / timeout / bad output / missing node
→ next, never-note prompts → next, foreign session → next, `@file` and pasted
text, unreadable image → next) and `scripts/batch-note.test.js` (vitest: filing,
images, long text, refusals, image-write failure leaves no half note, key
idempotency, 8 concurrent writers).

## Probe: a check in the mod instead of a hook process (2026-12-21)

Concept 20261221-2315-mods-in-threads (not kept in the repo), decision "move one
harmless check and measure". Moved: the `limit` rule for `list_sessions`
(`hooks/mods/checks.ts`), a token saver that protects neither work nor data.
`pre.session.list.limit.js` stays registered for sessions without the mod.

- Measure: `node plugins/devops/scripts/mod-check-report.js`. Before: 1158 hook
  processes for this call, median ≤ 200 ms (of which the rule itself ≤ 10 ms;
  the rest is the node start and the other modules). The mod's side needs real
  sessions after the release.
- A refused call never starts the hook process. A call that passes still does,
  because other modules match it: the full gain exists only when EVERY module
  of an event and tool has moved.
- Moving more, protective gates above all, needs the person's approval on a
  concept page with these numbers (their note on the decision): #1411.

## Sources

- Mod API types of the running build (`.claude-plugin/types/` once a mod has
  loaded) — the authority over any doc.
- code.claude.com/docs/en/plugins/mods/ (overview, reference, api, troubleshoot, admin)
- claude-mods.com and karanb192/awesome-claude-code-mods (293 listed mods; none
  for CI status, branch hygiene, session titles or sound)
