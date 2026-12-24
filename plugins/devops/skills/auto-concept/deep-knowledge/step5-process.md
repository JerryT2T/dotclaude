# Concept step 5a–5b — reading a submission and the iterate / implement / finalize branches

Round marking, reading a submission, checkpoints and the iterate / implement / finalize branches — execution detail of `SKILL.md` Step 5, 5a and 5b, moved here verbatim. Each `##` section below is named by exactly one mandatory pointer in `SKILL.md`, at the place the text used to stand; read it completely before executing that step — it is as binding as the step itself.

## Step 5 · The cycle

Feedback is processed **iteratively**, not as a one-shot. The cycle:

```
User submits → Claude reads → Claude processes → Claude updates page → User can act again
```

## Mark the round as work

A submission usually arrives as the waker's task notification, not as a user
prompt, so `prompt.flow.title-work` leaves the compass alone on that turn —
the swap is yours. Once the wake is confirmed real (`/pending` is `true` with
a new `_version`, Step 5d § re-confirm) and before Step 5a, Desktop app only:
`mcp__ccd_session_mgmt__get_session` `self`; if the `title` starts with
`👉 ➜ 🧭 `, `mcp__ccd_session_mgmt__set_session_title` `self` with
`"⏳ ➜ 🧭 " + {title without that prefix}` — the concept's own
working prefix, never a bare `⏳ ` (a bare hourglass reads as generic work,
and a card-less turn while the round's agents still run then gets renamed to
Interrupted). Any other title is left as it is. A
stale wake changes nothing. Deferred is not unavailable: when the tools sit in the
deferred-tools list, load both once with `ToolSearch`
`select:mcp__ccd_session_mgmt__get_session,mcp__ccd_session_mgmt__set_session_title`,
then call them. Skip silently only when the tools are truly missing or fail.
When the `post.concept.title` hook already handed over this rename (it
fires on the first tool call after the submission landed, also after the
waker's pickup, #930/#956), the title
is already `⏳ ➜ 🧭 ` and this step finds nothing to change.

This round then MUST end with its completion card (`concept` field + `cwd`,
phase per the table in Step 3) — that card is what turns `⏳ ` back into
`👉 ➜ 🧭 ` when the page waits again. A round that ends without a card leaves
the sidebar on the hourglass while the page waits for the user.

## Bring main in before the round

A concept lives for hours or days while main keeps moving, and the next round
or the implementation should build on what landed meanwhile. So every real
submission (`iterate`, `next-stage`, `implement`) merges main into the branch
**before 5a**, synchronously. A stale wake changes nothing and merges nothing.
`finalize` skips it: the ship does its own sync.

```bash
node "{PLUGIN_ROOT}/scripts/git-sync.js" --explain
```

The waker's turn is no user prompt, so no prompt hook does this for you, and
the throttled background sync at turn end is no substitute. Read the output as
in `{PLUGIN_ROOT}/skills/do-batch/deep-knowledge/merge.md` § Sync main:

- `=` — nothing to merge, say nothing and go on.
- `– skipped:` is not "up to date". Fix the named cause (commit the WIP, finish
  the operation) and run it again. Two causes you cannot fix do not hold the
  round up, name them in it instead: a `/do-ship` running elsewhere, and a
  failed fetch (offline, no remote).
- `⚠` / `✗` — a conflict. Resolve it now per `{PLUGIN_ROOT}/deep-knowledge/merge-safety.md`, never with
  `--ours` / `--theirs`: it has to be solved sooner or later anyway, and the
  round must not be planned on a base it cannot merge with.

What the merge brought in counts for this round: check the plan against it. On
`implement` this runs before the reality check (`reality-check.md`), which then
judges the drift against the plan on the merged working tree.

## 5a · Read and parse

1. Read the JSON from `#concept-decisions`
2. Parse into structured decisions and comments
3. **Open every attachment — any file type, not just images.** A `decision`/
   `free` template comment may carry `attachments: [{id, name, mime, size,
   path}]` inline; a `design` template iteration instead carries a
   top-level `attachments` object keyed by slot (`general`, `design-{id}`,
   `{screenId}`, `view-{id}`, `anno-{id}`, `{decisionId}-note}` — see
   `deep-knowledge/templates-design-wiring.md` § Decision schema (design branch) — walk
   every key and treat each entry the same as an inline one. Both shapes
   are already persisted by the bridge at
   `.claude/concepts/{date}-{slug}/attachments/<id>` (§ Bridge server §
   Attachment HTTP contract). Read every one with the Read tool before
   acting on the comment it belongs to: text/code/markdown/JSON files read
   directly, images render inline, and for a format the Read tool cannot
   open (an archive, a binary office format) at least surface the filename
   and size to the user in your response rather than silently skipping it.
   A comment (or a design slot) can also be attachment-ONLY with an empty
   `text`; that is a complete remark, not an empty one, and skipping it
   because the text is blank silently discards the user's point.

**"That submission was an accident" (#1289).** The bridge keeps one current
submission. While an unprocessed `finalize` waits it answers every other
action with `409 finalize_in_flight` (nothing journalled, the page re-freezes
the close-out and says so), so a stray click can no longer replace a running
close-out. When the user still says a submission was an accident:
- **It was refused (409)** → nothing to undo; carry on with the close-out.
- **It replaced the one you are working on** (an older bridge, or a payload
  sent with `supersedes`) → the replaced one is not lost: it is in
  `.claude/concepts/<slug>/journal.jsonl` (`type: "submission"`, its
  `version`). Re-POST that payload to `/decisions` with a NEW `submission_id`
  (the bridge ignores a known id) and `"supersedes": <current version>`, POST
  `/status {"phase": "implementing"}` for the version it returns, then `/reload`.
  The accidental one stays in the journal; never `/reset` it away by hand.
- **Discard on purpose** (the user wants the accidental round dropped and
  nothing in flight) → `POST /reset` with its version, as after any processed
  round.

**Favourite and user pins (design rounds with ≥2 designs):** the payload
always carries `favorite` (a design id or `null`) and `userPins[]`
(`templates-design-wiring.md` § Decision schema). A favourite can only be
set on a round marked `data-design-set="alternatives"`; on a `topics` or
unmarked round `favorite` is always `null` — read the comments per topic
instead, there is no starting point to pick.

- **`favorite` set** → that design is the **starting point** of the next
  round: build on it, keep its structure. Comments on the OTHER designs are
  still applied — a liked detail of a non-favourite moves into the
  favourite; a criticism of it is a thing to avoid. Never drop a remark
  because it was written on a design that lost.
- **`favorite` null** → no starting point was chosen. Read the feedback
  (comments, annotation answers, pins) per design:
  - feedback on **≥ 2 designs** → **merge-lock**: the next round is ONE
    consolidated design, mandatory, labelled "So würde ich es bauen" (en:
    "How I would build it"). Its section carries `data-consolidated`, each
    adopted part `data-source-design="<design>" data-source-quote="<the
    owner's comment, verbatim>"` (rendered as a source mark), and a
    `data-decision="d-confirm"` (confirm · pick design 1 · pick design 2 …,
    NOT preselected) which keeps #submit-implement-btn locked until answered
    (templates-stages-free-js.md § Consolidation round). An `implement`
    payload from a page without the lock in this situation does NOT
    implement: append the consolidation round instead and say why.
  - feedback on **at most one** design → keep every design on (refined per
    its notes) and say so in the round's intro.
- **`userPins[]`** are the user's own Ctrl + click comments, each tied to a
  spot: read them **per screen**, `design` + `screen` name the page, `x` / `y`
  (percent of the screen's content box, from the top-left) and `target`
  (`#id` or `tag.class "text…"` of the element hit) name the place. Treat a
  pin exactly like a screen note about that element; when the next round
  changes the element, the pin is answered. `view` / `orient` (only on notes
  set in a phone or tablet view) say which layout the reviewer saw: apply the
  remark to that layout, and to the others only where it holds there too.

- **Document rounds (`decision` / `free`)** carry `userPins[]` as well
  (`[]` when none): same fields plus `anchor` — `{ section, kind, index,
  ref, text }`, the paragraph / list item / table row (`p` / `li` / `tr`) the
  note sits on, in the section with that id (`''` = the round itself).
  `screen` repeats the section id, `design` is `''`, `x` / `y` are percent of
  the block's box, `target` names it. Treat a pin as a note on exactly that
  passage — quote `anchor.text` when answering — and answer it in the next
  round like an inline note; `attachments` apply as for every other note.
  A baked frozen round keeps them in `data-frozen-feedback.userPins`
  (read-only).

**Coverage check:** before processing decisions, verify every named form
field that exists in the just-frozen iteration HTML appears in the
`decisions` payload (specifically the `allFields` catch-all). If a field
is in the DOM but missing in the payload, flag it to the user immediately
("the JS missed these fields, please re-submit after I fix the collection
function"). See `deep-knowledge/validation-gate.md` § Generic Form
Collection for the required pattern.

**Mappings:** `mappings[]` (`deep-knowledge/templates-mapping.md` § Information
Mapping (engine)) is typed and always present (`[]` when the round has
none) — read it before `decisions[]`. Its `diff` is what changed against
your proposal, `assigned` (keyed by matrix key) is the full truth,
`unassigned` / `violations` are what the user left open in the mapping
(handled per branch below — they never become report open points on their
own, § Open points admission gate); `note` is the mapping note
(dock view note in a design round, inline textarea in a free round),
`slotNotes` the per-target remarks, `adhocItems` the labels the user added.
The mapping's cells are generated inputs and are not part of the coverage
check above — the jsdom suite covers them; `allFields` carries only the
compact state strings.

### Hesitation signal (analysis rounds)

An analysis decision entry carries `hesitation: { ms, noteWords, revisits, flagged }`
(`templates-analysis.md` § Payload). It is a hint about where the user struggled,
never an answer. `flagged` is the page's rule (both of: dwell over twice the
analysis median and ≥ 20 s, and ≥ 2 revisits/changes — never for a question the user clarified
themselves with a note over 12 words or an own answer: "Keine passt", custom wording, own alternative) after the
user's own "Nachschärfen" toggle in the closing. Consumers read it like this:

- **iterate** — a flagged question is asked again in the next round, adapted
  (other wording, a concrete example, fewer options); do not repeat it verbatim.
- **implement** — a flagged question about the topic itself (not just its phrasing)
  goes into the concept / implementation with special attention: a note in the
  affected task, a stricter check, no silent default.
- An unflagged entry with `untouched: true` stays "not looked at", as before.

## 5b · Checkpoint duty

**Checkpoint duty (all branches except `iterate`).** `implement` and the
issues / ship parts of `finalize` create real, externally-visible artifacts,
and any of them can be cut short mid-flight — a usage limit, a crash, a PC
restart.
POST a checkpoint to the bridge as each artifact comes into existence:

```bash
curl -s -X POST -H "Content-Type: application/json" \
  -d '{"action":"ship","step":"pr-opened","status":"done","version":<captured _version>,"artifacts":{"branch":"feat/x","pr":42}}' \
  http://localhost:$PORT/progress
```

Use `step` values that name what now exists in the world — `branch-created`,
`code-written`, `committed`, `pr-opened`, `merged`, `issues-created` (with the
numbers in `artifacts`) — not internal phases. A resumed session replays these
to learn how far the dead run got.

**Namespace the `action` for finalize parts:** `finalize:issues`,
`finalize:implement`, `finalize:ship`, `finalize:cleanup` — never a bare
`"ship"`. A bare `"ship"`
checkpoint is indistinguishable from a legacy stand-alone ship submission, and
a resumed session that reads it as one verifies the PR, calls the job done and
never runs part C — leaving the concept files, the durable store and
`.claude/concept-active.json` behind as a phantom resume hint.

**And on the receiving end: verify, never trust.** When you resume a run that
has checkpoints (`ss.concept.resume` hands you the mandate, or `GET /recovery`
shows them), establish the real state before acting — `git rev-parse --verify`
for a branch, `gh pr view <n> --json state,mergedAt` for a PR, `gh issue view`
for issues, and read the files for code changes. Then continue from what you
observed. Never re-create an artifact that exists, never re-merge a merged PR,
never re-run a completed step. The checkpoint records what the previous run
*believed* it had done, and it died for a reason.

## 5b · iterate steps 3–5

3. **If the submitted section carries `data-reality-check`, advance the
   baseline** before appending — the user has just answered that drift, and a
   decision they made is never asked again (nor is anything the prompt,
   a variant or a note already settled; `decision-modes.md` § Rules):
   ```bash
   node "{plugin-root}/scripts/concept-drift.js" --capture \
        --state "{session-cwd}/.claude/concept-active.json" --owner {owner} --sha <section's data-reality-head>
   ```
   The commit to pin is the one that round was generated from, and the round
   carries it itself in `data-reality-head` — so this works from a resumed
   session that never saw the check run.
   Skipping this is the one way the gate can feel like a loop: iterate once more
   after a reality check, click implement, and the same already-answered cards
   come back. The state file is not code and not an external system — this stays
   inside the iterate guarantee.
4. **Mappings:** the next round's proposal is the user's `assigned` — never
   re-propose what they moved away from; acknowledge the `diff` entries in
   the round intro (what moved, what you take from it). `unassigned` items
   and open `violations` are questions for the intro, not silent
   re-assignments. **Ad-hoc items:** promote every `adhocItems` label to a
   declared item with a fresh regular id in the next round's spec and
   rewrite every `u{n}` reference in `assigned` / `order` to the new id —
   reserved `u\d+` ids never appear in an authored spec.
5. **Live-Treue:** `fidelity: "live"` in the payload makes the next round's
   designs live rounds. The switch is sticky per Etappe, so every payload
   carries its current state and the session keeps none. Before the round
   brief, collect the `liveSource`: the files, the commit, the copied assets
   and a screenshot, as `live-fidelity.md` § Live-Treue rounds
   describes. A next round that is not a design round ignores the flag.
   `"off"` or a missing field means a sketch round as before. A design
   follow-up that would show the live app as boxes or a cut-out may suggest
   the switch in ONE line of the round intro, once per concept. Claude never
   turns it on itself: the cost is the user's choice.
6. Proceed to Step 5c (append next iteration with refined options that
   reflect the Miteinbeziehen/Verwerfen choices)

## 5b · next-stage

Payload: `action:"next-stage"`, `stage:"B"` (the live stage), `next:"D"` — any Etappe whose
state is `open` and that is not the live one (states: `step5-stages.md`). The user picks it in
the ☰ panel: that Etappe's tab in the Leiste and the question in its pane, or "Nächste Etappe ›" (the next open
Etappe in list order). It behaves like `iterate` — concept page only, **no code, files or
external systems change** — with one difference: the next round belongs to `next`.

1. Run iterate steps 3–5 above (reality-check baseline, mappings, ad-hoc items), bake the
   submitted round as usual. `untouched: true` = the user passed the live Etappe over without
   one change: its preselected options are Claude's recommendations, not answers. Decide
   nothing from them; when that Etappe is reopened, its next round asks them again.
2. Write the next round fragment with `data-stage="<next>"`; all later rounds stay in that
   stage until the user moves again. An Etappe that already has rounds is reopened this way:
   its new round continues from ITS newest round (read that fragment), not from the round
   just submitted. Refuse a `next` that is built, closed (`issue` / `dropped`) or undeclared:
   the gate blocks such a round, so answer in a round of the live stage and say why.
3. `concept-build.js build` — it recomputes `current` and every stage's `state` in the
   injected `#concept-stages`, so nothing else needs updating. (`page.json` keeps the stage
   list and a closed stage's `state`; do not store a separate "current".)
4. Then the usual 5c tail: `/reload` before `/reset` (the server counts `next-stage` as a
   reload-required action, like `iterate`).

## 5b · implement steps 1–4

0. **Merge-lock check.** A design-round submission with `favorite: null` and
   feedback on ≥ 2 designs (§ 5a → Favourite and user pins) is not
   implemented, even as an `implement` payload: append the consolidation
   round (`data-consolidated`) as in iterate steps 3–5 and stop. Only a
   consolidated round whose `d-confirm` was answered is built.

1. **Summarize** what was selected/rejected/commented. **Mappings:** the
   assignment IS the spec — generate the component / view / data projection
   per target with exactly the assigned items in `order`, never quietly
   defaulting what the user left open. An `unassigned` item is a decision the
   user made in the mapping (it goes nowhere) — build without it and say so in
   the Zusammenfassung; it enters the report's open points only when it passes
   the § Open points admission gate as `deferred` (the user parked it — name
   the mapping and round). A `violation` (an empty required slot, an
   over-full one) that keeps a target from being built is a **shortfall**
   reported with its reason, never re-labelled as a follow-up.
2. **Execute** the decisions as real changes — **through the `auto-agents`
   skill, the single execution path of every implementing skill.** An
   implement order is the one place in a concept session where code gets
   written, it is usually multi-domain, and the main session has a second job
   while it runs (heartbeat, `/status` POSTs, checkpoints). So invoke the
   Skill `auto-agents` with `--from=auto-concept --mode=background` and the
   brief: the concept file path, the submitted round, and the decisions the
   work must honour — not a paraphrase. `auto-agents` applies the delegation
   tiers, shows its agent cards, splits the approved work by domain
   (`devops:builder` per area, `devops:designer`),
   runs independent parts in parallel and lets
   `devops:qax` verify; `{PLUGIN_ROOT}/deep-knowledge/agent-orchestration.md`
   stays the authority on who owns what. The implement click is the yes its
   parallel tier needs — it does not ask again, and neither does this session
   (#1240): no question or decision card about whether, where or how to
   implement, even when an earlier brief said "concept only" (the click is
   newer) or another open concept or thread touches the same files (build
   this one, keep the overlap easy to swap, name it in the PR and the final
   report). Its result comes back here:
   `done` feeds the final report, `open` shortfalls go into the
   *Zusammenfassung* per the rule below, and a `needs-decision` becomes the
   next round (Step 5c) instead of the final report. Its `ship` field is
   ignored — shipping from a concept is the close-out sheet's part C.

   **The approved scope is built in full.** Everything the submitted round
   carried as accepted — every Miteinbeziehen finding, every approved plan
   step, every feedback item on a design round — is part of this order.
   Nothing accepted may be deferred into the final report's open points
   (§ Open points admission gate): a part that could not be built is a
   shortfall: a Fund with data-oq-origin="shortfall" that says why, never
   re-labelled as a deferred or found follow-up.

   **Every implement: verbatim brief, acceptance table, independent check
   (#1004).** A brief written from the orchestrator's memory shortens what
   the user said ("7 variants, not boring" became a counter), and builders
   that grade themselves report "nothing left out" next to their own
   assumptions. So for every implement — plan, analysis, design alike:

   - **Verbatim brief file.** Before dispatch, build
     `docs/concepts/{name}/briefs/implement.md` from **every** baked round,
     later rounds overriding earlier ones: a link to `{name}-decisions.json`,
     every comment, annotation answer and pin quoted word for word (with the
     round it comes from), and a checklist with one line per accepted item.
     Agents get this file path plus the checklist lines they own — never a
     summary of it. A design implement's parity checklist (below) is the
     checklist of this file, not a second list. On a staged concept the
     brief is `briefs/implement-<id>.md`, built from that Etappe's baked
     rounds only (`step5-stages.md`).
   - **Every checklist line carries its source quote (#1110).** The quote
     sits next to the line, word for word, and the acceptance of that line is
     judged against the quote, not against the line. On a conflict the quote wins. A quote
     that points at an existing element ("wie bei X", "like X", "genauso wie
     Y") makes the line name X's actual mechanism, read from the code with
     file:line — never a generic one such as "tooltip" (a sun whose label
     rises under it on hover is not a tooltip).
   - **A moved role is two lines (#1111).** A decision that moves a role, link
     or label from A to B ("statt A … B", "instead of A, B") yields two
     checklist lines, both carrying the quote: B gains the role, its link and
     its hover behaviour; A loses the role, its link and its label.
   - **Acceptance table per agent.** Each implementing agent returns one row
     per checklist line it owns: item → `done` / `partial` / `not done` →
     evidence (file:line, test, screenshot). A line without evidence counts
     as `not done`.
   - **Independent check.** Before the final report, a `devops:qax` that
     built nothing compares the checklist and every quoted pin against the
     diff and, for visible items, against screenshots of the real result
     (never mock data). Its verdict wins over the builders' tables. It gets
     the quotes, not only the checklist, and reports each line as quote →
     observed behaviour → verdict; for a moved role it records per visible
     object its hover label and link target.
   - **Gaps are shortfalls.** Every `partial` / `not done` line becomes a Fund
     with data-oq-origin="shortfall" and its reason (§ Open points admission gate).
   - **Runtime prerequisites per package (#1361).** Before dispatch, the
     brief lists for each package what it needs to run for a real person, not
     only for its tests: a signed-in user, client ids or secrets, admin
     switches, a launcher or tray entry, seed data. A prerequisite that lives
     in another package of this order is a dependency (wave order). One that
     lives in an **open Etappe** of a staged concept, or in no package at all,
     is never left to chance: stub it in this order (a minimal local stand-in,
     named in the report) or put it in front of the person before dispatching.
     A built stage that cannot be used without an unbuilt one is the failure
     this prevents (`step5-stages.md` § Etappen · build and close out one at a time).
   - **Side sessions do not skip the close-out (#1361).** When the work runs
     in other sessions (side sessions, threads, worktree agents), this session
     stays the coordinator: it collects their results, runs the independent
     check above on the merged result, and appends the final report itself,
     with before/after screenshots of each concept screen against the built
     one and the review button („Abweichungen vom Konzept zeigen“). Green
     tests in each session are not the report.
   - **First run on fresh data before „fertig“ (#1361).** The final report
     walks the owner's first run: start the app the way the person will
     (launcher, not the dev command), on fresh data (empty profile, new
     database, no seeded test user), through the concept's main flow. Each
     step it passes is evidence; each step it cannot pass (no sign-in, no
     launcher, private values on a shared screen, a screen unlike the mock)
     is a shortfall. Where a fresh start is not possible here (no device, an
     external account), the report names the step as a 👉 point instead of
     claiming it works.

   **Design concepts: build to the mocks, prove parity (#935).** A design
   concept's approved behaviour lives in its round fragments — the mock
   markup, CSS and keyframes — and in the user's own words on them ("mega
   Animation", "perfekt beim Scrollen"). A prose brief that summarises the
   decisions loses exactly that; an 8-round concept shipped without half its
   animations and with the search above the hero instead of below it. So for
   a design implement:

   - **Parity checklist first.** Before dispatch, derive one line per approved
     decision or behaviour from **every** round's payload (`#concept-decisions`
     of each `rounds/NN.html`, positive remarks included, later rounds
     overriding earlier ones). Each line names the round fragment it comes
     from; an animation line names its keyframes, duration and easing; a
     layout line names order and placement. Write it to
     `docs/concepts/{name}/parity.md`.
   - **Geometry lines for fixed elements (#1229).** An element whose size or
     position the **last approved round's mock** or a user remark fixes (a
     decorative planet 580 px wide with only its rim at the left edge) gets a
     geometry line with numbers: selector, measured box (`width`, `height`,
     `left`, `top`) at the reference viewport, source round. Read the box by
     opening that round's fragment at the reference viewport and calling
     `getBoundingClientRect()`; never derive it from words. The last approved
     mock wins over the wording of earlier rounds ("bigger" in round 2 does not
     beat 580 px in round 4), so a "1.3x the other planet" is not a value.
     Only elements the last approved round or a user remark fixes get a line,
     not every box. The reference viewport is the one the concept declared (else
     the widest one it was reviewed at); no other viewport is measured. The
     line goes into `parity.md` and into the brief of the agent that owns it.
   - **Binding spec in every brief.** Each implementing agent gets the
     checklist lines it owns plus the fragment paths as the binding spec
     (`{PLUGIN_ROOT}/deep-knowledge/agent-orchestration.md` § Agent Prompt
     Template, item 12) — never a paraphrase of them.
   - **Parity QA.** The `devops:qax` step checks every line mock vs.
     implementation — paired screenshots at the declared viewports and
     sampled animation frames (`agents/qax.md` § Design parity). Nothing is
     `met` without that evidence.
   - **Fix rounds re-checked.** Every fix brief after a failed line is checked
     against the checklist before it goes out ("centred and consistent" must
     not move the search above the hero), and the touched lines are re-run
     through parity QA after it lands.
   - **Evidence in the report** — `templates-final-report.md` § Prüftiefe
     (design implement): one line per checklist item with status and
     evidence; `partial` / `unmet` lines are shortfalls.

   Doing it inline is the exception and needs a reason: a change small enough
   that one dispatch costs more than it saves (a one-line fix, a copy change)
   — `auto-agents`' Inline tier, which a caller may apply without loading the
   skill. Take that exception when it applies, and name it in the final report.

   What the decisions mean per template — this is the brief you hand the
   agents, not a second implementation path:
   - For plans: implement the approved steps
   - For concepts: develop the chosen variant, archive alternatives
   - For comparisons: proceed with the implicitly-selected winner (all
     others marked Verwerfen)
   - For free-template findings: apply the Miteinbeziehen findings as fixes
   - For design iterations: build the designed UI/flow with the feedback applied
   **Optional — live counter.** While implementing, POST the progress after
   each approved requirement so the panel's "Umsetzung n/m" bar advances
   (`m` = number of requirements in the approved scope, `n` = done so far):
   ```bash
   curl -s -X POST -H "Content-Type: application/json" \
        -d "{\"phase\":\"implementing\",\"progress\":{\"done\":$N,\"total\":$M},\"version\":$NOTED_VERSION}" \
        http://localhost:$PORT/status
   ```
   The bridge validates `progress` (`0 <= done <= total`, `total >= 1`, ints;
   anything else is dropped) and echoes it to the browser as `_progress` on
   `GET /decisions`. Without it the bar is indeterminate — never required.
3. **Signal completion to the panel.** Right after the implementation work
   is done — and BEFORE the final-report append + `/reload` in Step 5c — POST
   the implemented phase so the submit panel's third progress step lights
   up while the user is still looking at it. Pass the `_version` noted in
   Step 5a so a stale worker cannot pin "implemented" onto a newer
   submission:
   ```bash
   curl -s -X POST -H "Content-Type: application/json" \
        -d "{\"phase\":\"implemented\",\"version\":$NOTED_VERSION}" \
        http://localhost:$PORT/status
   ```
   The server responds 409 if a newer `POST /decisions` has landed since
   Step 5a — in that case the user re-submitted and our implement work is
   superseded, so skip the rest of Step 5b (no /reload, no /reset) and
   loop back to Step 5a to fetch the new payload.

   The browser polls `/decisions` every 5 s and reads `_phase` from the
   response — so the ✓ next to "Implementierung abgeschlossen" appears
   within ~5 s. The subsequent `/reload` (Step 5c) replaces the panel
   with the final report shortly after.
4. After the implementation is done, append a **Final Report**
   (`Abschlussbericht`) section instead of a regular iteration. This is the
   closing artefact of the concept session — see Step 5c §
   "Final-report append (implement only)" for the structure.

## 5b · finalize payload and zero-prompt invariant

The final-report panel is a **single close-out sheet**, not a wall of buttons
and not a step chain, so one submission carries every close-out decision the
user made:

```json
{ "action": "finalize",
  "issues":    { "create": true, "items": [ … ] },
  "implement": { "run": true,    "items": [ … ] },
  "ship":      { "run": true },
  "tests":     [ { "id": "t1", "text": "…", "mode": "guide", "guide": "web" } ],
  "handoffs":  [ { "id": "h1", "text": "…", "mode": "self",  "guide": null } ],
  "disposition": { "mode": "discard", "moveTo": null } }
```

`ship.run` is no longer a toggle on the sheet: the footer carries two buttons,
"Abschließen & shippen" (`ship.run: true`) and "Nur abschließen, nicht
shippen" (`ship.run: false`). Whichever was clicked IS the ship answer, and
both submit `finalize`. `tests[]` (what Claude could not verify — 🧪) and
`handoffs[]` (manual follow-ups — 👉) share one item shape,
`{ id, text, mode: "skip"|"guide"|"self", guide: "web"|"desktop"|"inline"|null }`;
`guide` is only meaningful with `mode: "guide"`. Both arrays are optional —
an older page omits them, treat that as empty. Processing: `step5-finalize.md`
§ E · Tests and hand-offs.

`issues.items` and `implement.items` are **disjoint** and carry the same item
shape: the sheet gives every open point one of three routes — file it, build
it now, drop it — so a point is never in both buckets and a dropped one is in
neither.

**Zero-prompt invariant.** The user committed against the sheet's live plan,
which listed every consequence by name, in execution order, before they
clicked. Asking a follow-up question — for issue body, labels, milestone,
ship confirmation, anything — is
a UX regression equivalent to the old "paste the JSON from the console"
anti-pattern. Every field needed is in the payload OR derivable from the
concept HTML in `docs/concepts/{date}-{slug}.html`. If a field is genuinely
missing AND the project requires it, fall back to a sane default (silent) —
never an `AskUserQuestion`. The only justified interruptions are a hard `gh`
failure or a ship-pipeline gate failure that need the user's eyes.
