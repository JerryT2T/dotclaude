# Concept step 6 — disposition, cleanup procedure, completion card

Disposition, the cleanup procedure, durable-store disposal, safety rules and the completion card fields — execution detail of `SKILL.md` Step 6a and 6b, moved here verbatim. Each `##` section below is named by exactly one mandatory pointer in `SKILL.md`, at the place the text used to stand; read it completely before executing that step — it is as binding as the step itself.

## Disposition, cleanup procedure and disposition tables

**Review round first.** The closing page offers the button "Abweichungen vom Konzept zeigen" (`action: "review"`, `step5-update-page.md` § Review round). A concept that went through a review round closes out like any other: the disposition, the cleanup and the card below are unchanged, and `revert` answers the user did not implement are reported on the card as left open.

**Determine the disposition** in this order of preference:

1. The `finalize` payload's `disposition` field → use it directly.
2. Otherwise, the last legacy payload (`dispose-concept`, then
   `create-issues`, then `ship`) that carried a `disposition` field.
3. Otherwise (no payload carried a disposition — old session, user
   aborted, page closed before finishing the close-out): default to
   `{ mode: "discard", moveTo: null }`.

The default = `discard` is deliberate. Most concept sessions are one-shot
refinements whose outcome already landed in commits / GitHub issues /
the implement step. Persisting the HTML in git by default accumulates
silt in `docs/concepts/`. Power users opt in to `keep` or `gitignore`
in the sheet's files block.

**Cleanup procedure (always):** the finish signal goes out FIRST, before any
file move, store copy or state-file removal (#1175) — one command does the whole
`/reset` → `/progress finalize:done` → `/status closed` + `finished` → wait for
`/closed-ack` (20 s) → `/shutdown` sequence and exits 1, printing the reason, when
`/status` does not echo `closed`:

```bash
node {PLUGIN_ROOT}/scripts/concept-open.js close --state "$STATE"   --finished '{"state":"shipped","sub":"v0.360.0 auf Alpha, Concept abgeschlossen.","links":[{"label":"PR #1060","href":"https://github.com/o/r/pull/1060"}],"next":["Nach Beta heben"],"left":[]}'   --version v0.360.0 --pr 1060
```

`finished` is the result of `step5-finalize.md` § D (state `shipped` only after a
merged release). A failed `close` is fixed and re-run, never skipped: a skipped one
leaves the tab on "Wird abgearbeitet". Only then remove your state file (#417):

```bash
# Only YOUR concept (#417): other open concepts and another owner's file stay.
node {PLUGIN_ROOT}/scripts/concept-open.js release --state "$STATE" --owner "$OWNER"
```

**Then stop the watchers — before any card.** `TaskStop` the pulser, the
waker and the bridge-server background tasks by the task IDs their launches
returned. When an ID is unknown (a resumed session that re-armed them
elsewhere), wait for that task's exit notification instead
(`*_EXIT reason=STATE_GONE`, the bridge's own exit after `/shutdown`) — the
watchers see the state file gone within ~1 min. Every exit lands inside this
turn, before the card. One that still arrives after the card (a stray
duplicate watcher) is a silent turn: no text, no title change.

**Restore the session title** (Desktop app only — skip silently elsewhere; deferred is not unavailable — load both tools via `ToolSearch` first, `{PLUGIN_ROOT}/deep-knowledge/mcp-deferred-tools.md`):
`mcp__ccd_session_mgmt__get_session` `self`; strip every leading devops
prefix (`👉 ➜ 🧭 `, `⏳ `, `⏳ ➜ 🚀 `, … — the `SESSION_PREFIX`
and `LEGACY_PREFIXES` values). If part C shipped successfully, its ship card
is the closing artefact and no Step 6b card follows — set
`"🟩 ➜ 🚀 " + {stripped title}`. Otherwise set
`"⏳ ➜ 🤖 " + {stripped title}` — never the bare title: Claude keeps
working until the Step 6b card, and a turn that goes on with new work first
(a mid-turn message, a follow-up step) would otherwise leave the sidebar
without any state. The final card (Step 6b) then sets the outcome prefix
(`👉 ➜ 📦 `, …). A
title without any prefix is left untouched — the user renamed it meanwhile,
and that name wins.

Then `CronDelete <cron_id>` if the state file names a legacy one. `/shutdown` replaces the older `kill $SERVER_PID`:
on Windows the PID could already be reused by an unrelated process, and
swallowing `kill` errors hid that case. The HTTP endpoint targets the live
server by port and is a no-op when the server is already dead. Removing
the state file (`release`) is mandatory. A session that dies before it leaves a
state `ss.concept.resume` clears at the next start (the journal ends with
`finalize:done`); without that record it surfaces a phantom resume hint
pointing at a server that no longer exists. Even if `/shutdown` fails (server
already gone, port unbound), the watchdog terminates any surviving instance
once the heartbeats stop — but that is the safety net for a crashed session,
not the close-out path: the close-out stops every task itself, above, and
renders the card only after all of them are gone.

**Apply disposition on the concept files.** Files are named
`docs/concepts/{date}-{slug}.html` and `docs/concepts/{date}-{slug}-decisions.json`
— always include the `{date}-` prefix in patterns; bare `{slug}` does
NOT match. The **source folder** `docs/concepts/{date}-{slug}/` (round
fragments, `page.json`, `head.html`, briefs — `step2-build.md`) shares the
page's fate in every row below. `discard` → `rm -rf -- "docs/concepts/{date}-{slug}/"`.
`keep` keeps it, stages it with the page (moved alongside it under `moveTo`) and **commits** it with the page (#952): `git add -- <html> <decisions.json> <source-folder>/` then `git commit -m "docs(concept): keep {date}-{slug}" -- <same paths>` — mandatory, also when no ship ran; never leave a kept page untracked.
`gitignore` → also append `docs/concepts/{date}-{slug}/` (or `<moveTo>/{date}-{slug}/`)
and `git rm -r --cached` it. Check the path before `rm -rf`: it must be
exactly `docs/concepts/{date}-{slug}/` with both segments non-empty. After a ship (part C step 0 already staged and committed the git
half), only the on-disk moves and deletes below remain.

| `mode` | `moveTo` | Action |
|---|---|---|
| `discard` | (any) | `rm -f -- "<html>" "<decisions.json>"` and `rm -rf -- "<source-folder>/"` — `moveTo` is ignored. **After code landed** (part B built follow-ups, an `implement` round ran, or part C shipped): move instead of delete — § Keep the spec after code landed. |
| `keep` | null | No file change; `git add -- "<source-folder>/"`. Files remain at their original git-tracked path. |
| `keep` | set | `mkdir -p -- "<moveTo>"` then `git mv -- "<html>" "<moveTo>/"` (if tracked, else `mv -- "<html>" "<moveTo>/"`); same for the decisions JSON and the source folder. Files remain git-tracked at the new path. |
| `gitignore` | null | Files stay at original path. Append `docs/concepts/{date}-{slug}.*` and `docs/concepts/{date}-{slug}/` to `.gitignore` if not already covered. Run `git rm --cached -- "<html>" "<decisions.json>"` and `git rm -r --cached -- "<source-folder>/"` to untrack them if they were already added. |
| `gitignore` | set | `mkdir -p -- "<moveTo>"` then `mv -- "<html>" "<moveTo>/"`; same for the decisions JSON and the source folder. Append `<moveTo>/{date}-{slug}.*` and `<moveTo>/{date}-{slug}/` to `.gitignore` if not already covered. Run `git rm --cached -- "<original-html>" "<original-decisions.json>"` and `git rm -r --cached -- "<original-source-folder>/"` on the original tracked entries. |

**Keep the spec after code landed (#936).** A `discard` that follows built or
shipped code would delete the only record of what the user approved — the
mocks, rounds and decisions — minutes before they compare it with the result.
So when this concept wrote code (an `implement` round, part B, or a successful
part C), `discard` moves the three artefacts into the gitignored durable store
instead of deleting them:

```bash
spec=".claude/concepts/{date}-{slug}/spec"
mkdir -p -- "$spec"
mv -- "docs/concepts/{date}-{slug}.html" "docs/concepts/{date}-{slug}-decisions.json" "$spec/" 2>/dev/null
[ -d "docs/concepts/{date}-{slug}" ] && mv -- "docs/concepts/{date}-{slug}" "$spec/source"
```

The store then stays (no `rm -rf` of it in the durable-store table below), the
orphan sweep keeps it for 30 days instead of 7. The sweep runs by itself at
every session start (`ss.concept.resume`), so the kept spec needs no line on
the completion card — no 👉 hand-off, no `open` point (the card server drops
one, `open-admission.js` step 0f). It is outside git, so it never blocks a
ship and never reaches the repo. A concept that wrote no code discards as before.

**Drop the local exclude lines (#931).** If part C wrote this concept's paths
to the local exclude file (`step5-finalize.md` § Ship-safe local exclude),
remove exactly those three lines after the on-disk action above — and only
when the files are gone or now covered by `.gitignore`/the index (a
`gitignore` or `keep` disposition). Other lines in the file belong to the
user or to other sessions and stay:

```bash
x="$(git rev-parse --path-format=absolute --git-common-dir)/info/exclude"
[ -f "$x" ] && node -e "const fs=require('fs'),[f,...p]=process.argv.slice(1);fs.writeFileSync(f,fs.readFileSync(f,'utf8').split('\n').filter(l=>!p.includes(l.trim().replace(/^\//,''))).join('\n'))" "$x" \
  "docs/concepts/{date}-{slug}.html" "docs/concepts/{date}-{slug}-decisions.json" "docs/concepts/{date}-{slug}/"
```

The arguments carry no leading `/` on purpose: Git Bash rewrites a native
program's `/docs/…` argument into `C:/Program Files/Git/docs/…`, and the
filter would then match nothing.

**Also dispose of the durable store.** The bridge keeps every submission,
progress checkpoint and pasted image under
`.claude/concepts/{date}-{slug}/` (§ Durable store in `concept-server.py`).
It is deliberately gitignored and invisible, which is exactly why it needs an
explicit disposition step — otherwise pasted screenshots silt up forever in a
directory nobody looks at.

| `mode` | Store action |
|---|---|
| `discard` | `rm -rf -- ".claude/concepts/{date}-{slug}"` — journal and attachments go with the concept. Subject to the UNPROCESSED guard below. **After code landed:** keep the store — it now holds `spec/` (§ Keep the spec after code landed). |
| `keep` | Keep the store. If it holds attachments, copy them to `docs/concepts/{date}-{slug}-attachments/` and `git add` them, so the kept record is self-contained instead of pointing into an ignored directory. Skip when there are none. |
| `gitignore` | Leave the store in place — it is already outside git. No extra `.gitignore` entry is needed beyond the blanket `.claude/concepts/` rule. |

## UNPROCESSED guard command, orphan sweep, safety rules, reporting

```bash
store=".claude/concepts/{date}-{slug}"
if [ -e "$store/UNPROCESSED" ]; then
  echo "UNPROCESSED submission in $store — not deleting"
else
  rm -rf -- "$store"
fi
```

When the guard trips: keep the store, and report it as a `⏸ Rückfrage`-style
line in the completion card naming the directory, so the user can decide.
Never resolve it by deleting.

**Orphan sweep.** A store whose concept HTML no longer exists — the file was
deleted manually, a worktree was wiped, an older session never ran cleanup —
is an orphan. So is a `port-<n>/` store: a bridge started without `--html`
(older test runs did this, #342) anchors its store under that name, and no
`docs/concepts/port-<n>.html` ever exists, so the same rule catches it. Sweep
those whose `state.json` is older than 7 days, applying the same UNPROCESSED
guard to each:

```bash
for d in .claude/concepts/*/; do
  slug="$(basename "$d")"
  [ -e "docs/concepts/$slug.html" ] && continue          # live concept
  [[ "$slug" =~ -[0-9a-f]{8}$ ]] && continue               # page in a subfolder: the session start sweeps it
  [ -e "$d/UNPROCESSED" ] && continue                    # unseen work — keep
  days=7; [ -d "$d/spec" ] && days=30                    # kept spec (#936)
  [ -n "$(find "$d/state.json" -mtime +$days 2>/dev/null)" ] && rm -rf -- "$d"
done
```

A store with a `spec/` folder is a spec kept after code landed (§ Keep the
spec after code landed): it is swept after 30 days, not 7.

**Safety rules:**

- `moveTo` is treated as a project-relative path. Resolve it relative to
  the project root (NOT the worktree root if you happen to be in one).
  Reject any path that resolves outside the project root, contains
  `..`, or is absolute — fall back to the non-`moveTo` branch and
  surface a warning to the user.
- All path-bearing shell commands (`rm`, `mv`, `git mv`, `git rm`,
  `mkdir`) MUST use the `--` argument terminator AND double-quote
  every path interpolation, so `moveTo` values containing spaces or
  shell metacharacters land as a single literal argument. Never
  inline a raw `{path}` substitution.
- `.gitignore` patterns use the FULL filename including the date
  prefix (`docs/concepts/{date}-{slug}.*`), NOT bare `{slug}.*` — the
  shorter pattern silently fails to match the timestamp-prefixed
  files this skill produces.
- Never delete a file that does NOT match the
  `docs/concepts/{date}-{slug}.*` pattern or the `docs/concepts/{date}-{slug}/`
  source folder for THIS session's slug.
  Other concept HTML files in `docs/concepts/` belong to other
  sessions and MUST be preserved.
- The same applies to the store: `rm -rf` exactly
  `.claude/concepts/{date}-{slug}` and nothing else. A parallel concept
  session in another worktree has its own directory next to it, and a
  glob that catches it destroys a live bridge's state. Never
  `rm -rf .claude/concepts/*` outside the guarded orphan sweep above.
- `.gitignore` edits are append-only. Before appending, grep for an
  existing exact match (the full `docs/concepts/{date}-{slug}.*` line)
  — if it already exists, skip the append. Never rewrite or reorder
  the file.
- If `git rm --cached` errors because the file was never tracked,
  swallow the error and continue — the file is already in the right
  state for `.gitignore`.

**Reporting:** the completion card's `changes` array should include one
short line describing the disposition action that was applied (e.g.
"Concept-Files verworfen", "Concept-Files behalten unter docs/architecture/",
"Concept-Files in .gitignore aufgenommen"). Skip this line for the
default `discard` path when the user explicitly aborted the session
without ever opening the final-report panel.

## 6b · Variant and card fields

| Situation | Variant |
|-----------|---------|
| Concept was the primary task (read-only result) | `analysis` |
| Concept submitted decisions → Claude executed code changes in Step 5b | `ready` (code edits happened) |
| Concept discarded / user aborted | `aborted` |

Pass: `variant`, `summary` (e.g. "Concept auth-middleware-redesign finalized"),
`lang`, `session_id`, `changes` (what the concept covered and which decisions
were acted on), and `state` when files changed. Do **not** pass `concept` here —
the concept is closed; that field belongs to the mid-concept cards only (Step 3
§ Completion cards while the concept is open).
