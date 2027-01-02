# Plugin Behavior Rules

Core behavioral rules enforced by the devops plugin.
These are loaded automatically — users don't need to copy them into CLAUDE.md.

## Completion Flow

The completion flow is a **generic response-complete pattern** — not a code-only concept.
It fires whenever a task is fully completed and Claude is waiting for the next user input.

**Triggers regardless of:**
- Tool used (Edit, Write, Bash, Read, research, browser, etc.)
- File location (repo, outside repo, config files like `~/.claude/`)
- Type of work (code, config, research, explanation, app start, analysis)

**Flow steps:**

1. **Verify** — visual verification per `deep-knowledge/visual-verification.md`
   and `deep-knowledge/test-strategy.md`. For larger changes (5+ edits) to
   UI projects, offer automated desktop testing per `deep-knowledge/desktop-testing.md`
2. **Issue status** — for each tracked issue (via `prompt.issue.detect` hook)
   this session worked on, update its status; an issue the prompt only cited
   stays untouched — no status change, no comment
3. **Leftovers** — on the person's computer, end every process this session
   started for the work (dev server, watcher, test browser, helper script)
   before the last card, by its task id or pid: `node <plugin>/scripts/governor/cli.js
   processes` lists them, also those whose shell has ended. Never by name, and
   never what the person or another session started. What stays on purpose is
   named on the card: a server or app they are meant to try, the bridge of an
   open concept page, an armed watcher. A server of the browser pane ends with
   `preview_stop` (#1484)
4. **Completion Card** — render per `templates/completion-card.md`, anatomy
   pinned in `deep-knowledge/completion-card-design.md` (source of truth when
   the two disagree)
5. **Ship recommendation** — after 5+ code edits, recommend `/do-ship`

**Card anatomy** (full spec: `deep-knowledge/completion-card-design.md`): two
blocks, nothing between them. Block 1 — title (`### **✨✨✨ … ✨✨✨**`, the
card-guard marker), ≤ 3 `›` result lines naming an effect for the user, the
evidence row (requirements · tests · live check, deviations first and
bright), the budget line, the pipeline line. Block 2 — a decision heading
phrased as a question, an optional context line, ≤ 3 numbered points, and —
Desktop app only — one `mcp__visualize__show_widget` call rendered before the
title markdown (the `[CARD WIDGET]` block, replaces the old `[CTA ACTIONS]`;
same Desktop-only / skip-silently semantics). `test-minimal` never calls the
widget. The session-title hook (`prompt.flow.title-work`) sets the `⏳ ➜ 🤖 `
icon-only prefix on the first prompt of new work, in place of the former
`🔧 `; the card's session-title note replaces it with the result prefix at
turn end (`session-title-scheme.md`). The hook reads the current title from the
transcript (`hooks/lib/session-title.js`) and passes the exact new title, set
in parallel with the turn's first tool call — or emits nothing when the title
is already right; only an unknown title falls back to `get_session`.
`post.flow.title-mode` does the same for the skills' mode prefixes
(`⏳ ➜ 🚀 ` on a `do-ship` Skill load, `👉 ➜ 📚 ` on and off with the
do-batch `activate` / `deactivate` commands).

**Hook architecture:**

- `post.flow.completion` (PostToolUse) — fires after every tool call; tracks edit
  count; writes the per-turn `work-happened` flag. It injects the card reminder
  (as `additionalContext`, the only PostToolUse channel that reaches the model)
  on the turn's first tool call, and events as they happen: a background launch,
  the first and the 5th code edit, a card already rendered this turn. While an
  `/auto-guide` loop is active it sends a one-line card waiver instead (#526).
- `stop.flow.guard` (Stop) — fires at turn end; if `work-happened` flag exists but
  `card-rendered` flag is absent → injects carry-over reminder into next turn.
  Resets both flags so each turn is evaluated independently.
- `render_completion_card` (MCP tool) — writes `card-rendered` flag after successful
  render so `stop.flow.guard` knows the card was produced.

**When the MCP server is not there:** if the servers failed to connect for a
session (`CONNECT_TIMEOUT`, "failed to connect" — it happens under heavy parallel
load), the tool is absent and ToolSearch cannot load it either. The card is still
required. Render it offline through the same renderer:

```bash
node "{PLUGIN_ROOT}/mcp-server/index.js" --render-card <payload.json>
```

Same field names as the tool (including `session_id`), card markdown on stdout,
same `card-rendered` / `validation-attested` flags written. Relay stdout VERBATIM.
"No card possible" is never the answer — that path exists for exactly this case.

The CLI validates the payload like the tool does (#396, #406): the variant must be
one of the tool's enum (a shipped PR is `ship-successful`, never `ship`), a
`ship-successful` needs the merge proof `state: { pushed: true, merged: "<base>" }`
plus `cta` / `delivery`, and off-shape fields exit 2 with the issues on stderr —
never a degraded generic card. Unknown top-level keys are reported on stderr and
ignored, as the tool's schema strips them. The Stop-gate hook prints the field
shapes and the variant contract next to the command.

**Desktop App visibility:** The `render_completion_card` MCP tool result is hidden
inside a collapsed "Hat ein Tool verwendet" element. All hooks instruct Claude to
copy the returned markdown and output it VERBATIM as direct text response.

**VERBATIM means character-for-character:** every emoji, symbol, and formatting
character in the card output MUST be preserved exactly as returned by the MCP tool.
The card is pre-rendered content, not Claude's own text — system-level instructions
about emoji avoidance do NOT apply when relaying MCP tool output.

**No "discretionary skip":** any completed task warrants a card. No edit is
"too small", no file is "outside scope". Only valid skip: clearly mid-task turns
where Claude is still executing a multi-step plan.

## Pre-Mortem Before Substantial Changes

Before implementing security-sensitive, migration, breaking-change, or
destructive work, apply the inline pre-mortem from
[`pre-mortem.md`](pre-mortem.md). Trigger/skip lists and the question set
live there. Results fold into the implementation (guards, tests, narrower
scope) — never as a separate artifact. For high-stakes work, escalate to
the `redteam` agent in Wave 0.

## Token Awareness

- `ss.tokens.scan` scans for expensive files at session start
- `pre.tokens.guard` blocks operations exceeding the plan-scaled share of the
  context window (`plan-defaults`, values per plan in `plans.md`)
- Each block/release (and each local-llm delegation) appends one estimate line
  to `~/.claude/devops-savings.jsonl` (override `DEVOPS_SAVINGS_LOG`, capped at
  1 MB, so 7 days fit) — estimates only, read by devops Home and the plugin audit, never a gate
- For Bash, an expensive file only counts when a command actually READS it
  (`hooks/lib/bash-context-cost`). Passing the path as an argument — a server
  start, `ls`, `mv`, `cp`, `wc`, `echo`, `git add` — is free, and so are the
  content-free forms of known emitters: `grep -q` / `-c` / `-l` (exit code,
  count, file names) and `curl -o <file>` / `-O` (#349). `grep -n`, bare
  `curl`, `cat`, `sed -n` stay costly. A command that cannot be reasoned
  about stays costly; the one exception is a detached `run_in_background`
  non-reader
- For Read, a file the Read tool shows as an image (png, jpg/jpeg, gif, webp)
  is priced by its pixels from the file header (`hooks/lib/image-tokens`:
  pixels / 750 after the downscale to 2576 px and 3.75 MP, at most ~4.8K
  tokens), never by its bytes — a screenshot is no longer blocked as tens of
  thousands of tokens. An unreadable header costs the per-image cap; PDFs,
  `.bmp` and every other file keep the byte estimate
- A block is a confirm-once gate: retrying the same operation releases it for
  30 minutes, keyed per project. Reword the description or flip
  `run_in_background` freely — neither affects the key
- Never refuse work — surface the cost trade-off, let the user decide
- Usage data displayed only in completion card battery line

## Ship Safety — Zero-Loss Guarantee

1. **No cleanup before confirmed merge.** Cleanup only after PR merge succeeds.
2. **No ship with dirty state.** Pre-flight gate blocks when uncommitted files exist.
3. **Never delete what isn't merged.** Branch deletion only after commits are on main.
4. **Session-end protection.** `stop.session.autosave` snapshots uncommitted or unpushed work of a session worktree to a local branch.

## Subagent Obligations

Subagents inherit all output contracts:
- Completion card for code-change tasks
- Visual verification for UI changes
- If a subagent can't render a card, the main context must render it
- **A turn that ends while a background subagent is still running must render its
  card with `pending`** — naming each open agent, workflow or task (a foreground
  command the harness moved to the background at its timeout is one too). That replaces the CTA of
  every variant with "⏳ NOCH NICHT FERTIG … ich MELDE mich", so the card never
  asks the user to SHIP or act on a result that has not arrived. `stop.flow.guard`
  reads the open work out of the transcript and blocks a card that omits it.
  Never put an internal agentId in a card — use the agent type or task label.
- **A turn that ends with a `/auto-concept` page open renders its card with
  `concept: { phase }`** (`waiting` · `iterating` · `implementing`) — the CTA
  becomes "👉 🧭 CONCEPT wartet auf deine Entscheidungen / in Iteration /
  in Implementierung — ich MELDE mich" and
  outranks `pending`. The concept bridge's own tasks (server, keepalive pulser,
  pickup waker) are infrastructure, never `pending`; the guard ignores them.
  Real content agents still go into `pending` and are folded into that line.
  Pass `cwd` too — the card then prints the page's `http://localhost:{port}/…`
  link above the CTA, read from the concept's state file.
- **A card rendered while `/do-batch` is collecting says so by itself**:
  with `cwd` passed, the card reads `.claude/batch-mode.json` and swaps its CTA
  for "👉 ➜ 📚 sammelt — {n} Einträge", with the next prompt's fate as context
  line and three how-to points (collect · fire · stop). No card field — the
  state file is the truth.
- **The session title names the state the last card left the session in.**
  `render_completion_card` returns a `[SESSION TITLE]` block beside the card
  (stderr on the CLI path), one per variant, double-icon without a keyword
  (`<STATUS> ➜ <ACTIVITY> `, e.g. `🟩 ➜ 🚀 ` for
  `ship-successful`, `👉 ➜ 📦 ` for `ready`, `🟩 ➜ 🖥️ ` for
  `fallback`), and the CTA heading starts with the same two icons and adds the
  keyword (title = CTA); the full status/activity tables and the 👉-vs-🟩 rule live in
  `session-title-scheme.md`. A card-less turn that ends on a `⏳ ➜ 🤖 `
  becomes `👉 ➜ ⚡ `. The server reads the current title
  off the session transcript (`~/.claude/projects/<cwd slug>/<session_id>.jsonl`),
  so the block names the exact `set_session_title` value, to be called in the
  same message as the card's `show_widget` (no `get_session`, no extra round
  trip); an already-correct title gets no block. Only an unknown title falls
  back to the `get_session` instruction, executed before outputting the
  card. The first prompt of a session — and the first prompt after every
  card — puts the same `⏳ ➜ 🤖 ` on the title
  (`prompt.flow.title-work`; stop.flow.guard re-arms it once a card
  rendered), so an outcome prefix never outlives the turn it described: a
  new prompt means new work. The hourglass is one state — "Claude works, not
  your move" — never a worded `⏳ Working – ` (a legacy form, only stripped).
  `/auto-concept` sets `👉 ➜ 🧭 ` only while the page waits for the user:
  generating the page, processing a submission, iterating and implementing
  are Claude's move and show `⏳ ` (`⏳ ➜ 🧭 ` once the skill names it) (a user prompt swaps the compass for it,
  the auto-concept skill does so when it picks up a submission, and the card
  re-states the compass only for the `waiting` phase, #416).
  `/do-batch` owns `👉 ➜ 📚 ` while collecting, `/do-ship` `⏳ ➜ 🚀 `
  while the pipeline runs — the `⏳ ➜ 🤖 ` never replaces a running 📚 /
  `⏳ ➜ 🚀 ` (a ship prompt is marked `⏳ ➜ 🚀 ` by
  `prompt.flow.title-work` itself, via `hooks/lib/ship-intent.js`), nor a
  🧭 on a task-notification turn, and no card block while a batch is armed.
  A mode skill strips any earlier prefix before adding
  its own (`👉 ➜ 🧭 ⏳ Foo` is the bug). Prefixes are pinned in
  `mcp-server/lib/mode-state.js` (`SESSION_PREFIX`). Desktop-app only
  (`mcp__ccd_session_mgmt__set_session_title` `self`; deferred is not
  unavailable — `mcp-deferred-tools.md` § Session title tools) — elsewhere skip silently.

## Extension Model

All skills and agents support three-layer extensions:
```
Plugin default → User global (~/.claude/) → Project ({project}/.claude/)
```
Most specific wins. See `CONVENTIONS.md` for details.

## Plugin Scope — Fix Upstream, Not Locally

A devops-plugin defect noticed while working in **another** project becomes a
GitHub issue in the plugin source repo — never a local workaround there, and
never a hand-edit of the installed copy under `~/.claude/plugins/**` (blocked
by `pre.plugin.scope`). Anything that is genuinely about the current project
belongs in that project's own `.claude/` instructions. Inside the plugin source
repo, direct implementation is the correct route and no issue is needed.
Full hierarchy, detection, and exceptions: `plugin-scope-routing.md`.

## Plugin Cache — Shared State Across Live Sessions

`~/.claude/plugins/cache/**` is shared by every Claude session running at the
same time. A cached version dir is the `CLAUDE_PLUGIN_ROOT` of that session's
MCP servers — their `cwd` **and** their `require()` root — so deleting one pulls
the working directory out from under sessions still running on it, and they
report **"MCP server disconnected"**.

Claude Code reference-counts this itself: each session drops a marker at
`<versionDir>/.in_use/<pid>`, and its own sweeper collects a dir only once no
live marker remains. That is why two versions of the same plugin legitimately
coexist in the cache while an older session is still open — the official
plugins do exactly this.

**Rule: no hook may delete anything under the plugin cache without first
checking the `.in_use` markers.** Prune via `hooks/lib/cache-inuse.js`
(`prunableEntries` / `isVersionDirInUse`), which fails safe — an unreadable or
unparsable claim counts as in use. Over-retention is harmless (Claude Code's
sweeper collects it later); under-retention breaks every other open session.
`ss.plugin.update`'s `rebuildCache` is the only caller today, and a version bump
is **not** a licence to prune a claimed dir: "this session upgraded" says
nothing about what the other eight are running.

## Claude Code Mods — Gates Are Not Final

Claude Code 2.1.287 added mods: plugins whose `hooks/hooks.json` names a
`"modules"` entry that runs in-process. A consumer's own mod sits **ahead of**
every non-managed `PreToolUse` hook, ours included: a `tool.call` hook that
answers without `next` keeps our `pre.*` gates from running at all, and a
`tool.check` hook can approve a call our gate blocked. Only managed-settings
hooks and `deny` rules hold. Consequences:

- A report like "hook X never fired" or "the gate let it through" from a
  consumer → ask which mods are enabled before debugging the hook itself.
- Never treat a `pre.*` gate as a security boundary; it is a guard rail.
- devops ships its own mod (`hooks/mods/`, feature `claude-mods`, alpha): band,
  Home pane, and in a Claude Projects thread the title head and the card's post
  (`project-threads.md` § What the mod does itself). Command hooks stay the
  fallback for every step it takes over. No protective gate runs in the mod.
- An event name the running Claude Code does not know stops the WHOLE module
  from loading (`session.state` needs 2.1.333). Before using a new event, run
  `claude plugin validate plugins/devops` on the oldest version in use.

Docs: https://code.claude.com/docs/en/plugins/mods/overview

## Issue Creation & Editing — Always Delegate

When a skill, agent or hook needs a GitHub issue **created or changed**, it
MUST delegate to `/auto-issue` via the **Skill** tool — never call
`gh issue create` or `gh issue edit` directly. That skill enforces title
format, label set, milestone, project-board placement, **the target
repository** (an issue meant for another repo silently lands in the current
one without `--repo`), loads project-specific extensions from
`{project}/.claude/skills/auto-issue/`, and in **refine mode** owns the one
managed `## Refinement` section (markers, acceptance criteria, decisions)
that later autonomous runs implement from. Direct `gh issue` writes bypass
all of that and silently drift from the project's conventions.

Callers hand over a self-contained prompt (title / type / body, or issue +
refinement) — with a complete hand-over the skill asks nothing, so
zero-prompt flows (`/auto-concept` finalize, `/do-run backlog` Step 2) delegate
too. Invoked mid-flow it returns without its own completion card.
