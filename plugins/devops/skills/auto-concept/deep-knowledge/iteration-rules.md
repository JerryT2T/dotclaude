# Iteration Tabs (single file, many iterations)

Every concept page is a stack of iteration tabs. The **tab bar lives at the
top of the right-side decision panel** (a compact vertical chip list inside
the panel's scroll box `.panel-nav-scroll`, together with the section TOC;
the status line and the submit foot below it are pinned and never scroll
away — templates-common-structure.md § Common Structure "Panel anatomy"). It must NEVER
render inside the left-hand content area — the content area is reserved for
the actual concept. Each
chip represents exactly one iteration; the active one is interactive, all
earlier ones are frozen (disabled inputs showing the user's submitted
selections, read-only comments).

| Situation | Action | Result |
|-----------|--------|--------|
| First generation | Write the file with `<section data-iteration="1" data-active>` and one tab "{{iteration.tab}} 1" | Tab 1 active |
| Feedback loop iteration (Step 5c) | Append `<section data-iteration="N+1" data-active>` to the same file, remove `data-active` from the previous section, freeze it, add a new tab and make it active | New tab "Iteration N+1" auto-active, old tab selectable and read-only |
| Fundamental rework ("nochmal neu") | Same as a feedback iteration — just another tab. The full history stays visible. | Another tab appended |
| Implement submission diverted by the reality check (Step 5b step 0) | Append `<section data-iteration="N+1" data-reality-check data-reality-head="{sha}" data-active>` — an ordinary iteration in every mechanical respect, with the `.reality-banner` explainer first and one flat decision card per drift item. Tab label `{{iteration.reality_tab}}` ("Realitäts-Check" / "Reality check") with `data-reality-check` on the chip, NEVER "Iteration N+1". Freeze the previous section as usual. NO `phase: "implemented"` — no code was written. | New tab "Realitäts-Check" auto-active, both submit buttons live. Implementing from it skips the check and writes code, so two forced rounds can never follow each other. See `reality-check.md` |
| Implementation finished (Step 5b implement branch) | Append `<section data-iteration="N+1" data-final-report data-active>` with the Abschlussbericht structure. Add a new tab carrying `data-final-report` and label `{{iteration.final_tab}}` ("Abschlussbericht" / "Final report") — NEVER "Iteration N+1". Freeze the previous section the same way. | New tab "Abschlussbericht" auto-active. Right panel switches to `panel-final-report` (no iterate/implement buttons). At most one final-report section per concept session. |
| Close-out from final report (`action: "finalize"`) | Do NOT append a new section. Rewrite the existing final-report HTML in place: every routed Fund gets `data-routed` plus an `.oq-issue-link` `<a>` (📌) or an `.oq-done` note (⚡); every 🧪/👉 `<li>` gets `data-mode` with the user's choice; a successful ship adds the done banner `.fr-banner` under the heading and turns "▶ Selbst ausprobieren" into "▶ Live-Version öffnen"; `data-closed` on the section. Keep `data-active` on the final-report section. | Same final-report tab stays active; routed Funde become read-only audit entries. `refreshCloseout()` drops the 🧭 group once every Fund carries `data-routed`; after `data-closed` the panel shows only the 🧪/👉 items with their mode. |

**Rules:**
- **Never create a second page** for iterations of the same concept — every
  round is one fragment in the concept's source folder, built into the same
  page, then POST `/reload` (see Step 5c and `step2-build.md`). "Append a
  section" / "write the file" in this document and the table above means:
  write `rounds/NN.html` and run `concept-build.js build`. The chip, the
  freeze attributes and `data-active` come from the build.
- The active iteration is the only one that accepts input. Submit sends
  decisions for the active iteration only.
- **A freeze removes `data-active` from the section and nothing else.** Every
  other `data-*` — `data-iteration`, `data-iteration-template`,
  `data-final-report`, `data-reality-check` — survives verbatim into the frozen
  round. `data-reality-check` in particular is read back by the implement gate
  to decide that this round already WAS the check; dropping it during a rewrite
  re-arms a question the user has already answered.
- Freeze previous iterations visually: disabled tri-state buttons showing
  which state the user submitted, read-only comment fields with the text
  the user entered. Users can click back to earlier tabs to review their
  own past feedback at any time.
- **Veil + floating bar on every past tab (all templates).** Entering a
  non-live tab locks it behind the shared `#content-dimmer` (the "veil";
  `showIteration()` → `lockFrozenView()`) and unhides `#frozen-bar`, a fixed
  pill in the status toast's spot above the notes field, reading "🕘 Runde N · frühere Runde, schreibgeschützt"
  with a `#frozen-bar-back` button to the live round. The veil is
  click/Escape-to-lift so the round can be read in full; the bar stays up
  after the lift — it is the signal that survives the reflex click. Lock
  discipline: **every** tab switch relocks (another past round → that one is
  veiled, the previous one is veiled again the next time it is opened; the
  live round → the dimmer is hidden and every past round is locked). So at
  most ONE past round is unlocked at any time, and zero while the live round
  is shown. The bar is page-level chrome outside `section[data-iteration]`
  and must be copied verbatim into every template skeleton (see templates-common-structure.md
  § Common Structure; gate entry 30b).
  - **Exemption for `design` iterations:** freezing must NOT disable
    navigation — the user still has to be able to revisit the mockups. The
    `disabled`-everything sweep MUST skip `.design-switch-item`,
    `.screen-nav-item`, `.screen-nav-design-heading`, `[data-screen-link]`,
    `#feedback-close`, and — for the optional annotation layer, when the
    iteration uses one — `.anno-pin` and `[data-anno-summary]` (the
    collapsed question row is a second, fully equivalent way to open the
    same bubble; it is a real `<button>` living inside
    `section[data-iteration]` and the click handler treats it exactly like
    the pin, so exempting the pin but not the summary leaves the layer
    half-navigable on a frozen tab). `#panel-toggle`, `#feedback-toggle` and
    `#anno-toggle` live OUTSIDE `section[data-iteration]` entirely (they are
    page-level chrome, not descendants of the iteration section the sweep
    walks) — their entries here are decorative, kept only so this list
    reads as the complete "controls that must survive freezing" set; the
    sweep itself never reaches them and needs no exemption for them.
    **When the iteration uses views (optional, see
    templates-design-views.md § Views (optional)), also skip `.view-switch-item` and
    `.screen-nav-view-item`** — switching to/between views must keep working
    on a frozen tab exactly like switching designs/screens does. Textareas
    (including annotation answers and view notes) still go `readonly`
    (never `disabled`, so their submitted text stays legible and copyable)
    and submit stays unarmed — only navigation controls are exempt, not the
    form/comment surface. A view's own `[data-decision]` bi-state radios are
    NOT exempt — they freeze `disabled` exactly like every other decision
    card on the page (see § Freezing Design Iterations below for how their
    submitted state is restored).
    See § Freezing Design Iterations below.
- Only the active tab runs the heartbeat / submit UI ("music"). Clicking
  an older tab shows its frozen snapshot but does not re-arm submit.
- **A tab switch never costs the user a comment.** This is a hard rule, not
  a quality goal: switching to an older round and back is the single most
  common way people re-read what they already said, and it used to come home
  to an empty feedback dock. Three properties make it safe, and all three are
  gate entries (49–53, `validation-gate.md`):
  1. keys are namespaced per round (typed text `text:i3:d1-s1`, choices
     `input:i3:…`, `range:i3:…`, `select:i3:…`), so a round never opens with
     the answers of the one before it and the shared dock cannot show — or
     persist — one round's notes under another's;
  2. a frozen round is never persisted (`persistable()` excludes it, and the
     dock while `body.viewing-frozen`), so browsing history cannot overwrite
     the live round;
  3. the dock is **not emptied on submit** — the round stays live until the
     next section is appended, and its comments are the only on-screen record
     of what was sent. `markDockSubmitted()` makes it read-only, nothing more.
  On top of that, every autosave is mirrored to the bridge's fsynced draft
  store (`POST /draft`), which is what survives a power cut, a wiped browser
  profile, and a Claude that has stopped answering mid-round.
- Tab bar must stay compact — vertical chip list in the panel header.
  Falls back to horizontal scroll only when the panel collapses to the
  bottom on narrow screens.

See `templates-rounds.md` § Iteration Tabs for the reference HTML/CSS/JS.

## The panel tree ("Kompass")

The bar, the head's rounds list and the section TOC are built by
`buildSectionNav()` (templates-section-nav.md § Section Navigation) from the flat chip
list and the sections — never by hand:

- **The bar is hidden; the head is the round switcher.** `nav.iteration-tabs`
  stays exactly as appended (one plain `<button class="iteration-tab">` per
  round), but `.iteration-tabs { display: none }` hides it — the user never
  sees it. `buildIterationTree()` reads it and calls `buildRoundsChip()`,
  which shows a 🕘 chip in the pinned head (count of PREVIOUS rounds, hidden
  when there are none) and, on click, a toggled list of those rounds directly
  under the head line — each row tagged `{{nav.archived}}`, dimmed, showing
  the round's generated summary — and clicking a row calls the same
  `showIteration()` a tab click always did.
- **`#section-nav` holds only the live round now.** `buildSectionNav()`
  builds it fresh, in the scroll box, from the visible iteration's sections —
  there is nothing else in that box to be "the one open node" against; a
  frozen tab's TOC lists that round's own sections, with the submitted
  bi-states next to them, same as the live one.
- **Other chips still carry a generated summary** (`.iteration-tab-summary`,
  "14 Einträge · 3 verworfen") computed from that round's
  `section[id][data-nav-label]` and its `eval-*` radios — it is never shown
  on the (hidden) chip itself, only read by `buildRoundsChip()` for the head
  list. Reality-check and final-report chips keep their glyph labels and get
  no summary. The chip's original label is stamped on `data-tab-label`
  first — the frozen bar, the "you are here" head and the status line read
  it from there.
- **The TOC groups around the selected variant.** When ≥2 variant sections
  exist and exactly one is left "Miteinbeziehen" while every other one is
  "Verwerfen" (or, absent that signal, whichever variant was under the
  reading line before the rebuild), that variant renders OPEN with its own
  nested sub-sections, every other variant collapses into one "Weitere
  Varianten · N · k verworfen" row, and context sections stay flat in
  document order. Without an unambiguous selection, `details.nav-group`
  appears only when the round has ≥2 kinds (variant = has an `eval-{id}`
  group, context = everything else, or a `data-nav-group="…"` override on
  the section) AND more than 12 entries. One-open applies among the groups
  (never the selected-variant node, which nothing may close); the scroll spy
  opens the group of the entry under the reading line and never closes one;
  a group the user closed stays closed for 4 s and until the active entry
  changes.
- **"+N weitere" is overflow-only.** After render, `applyNavOverflow()` hides
  the TOC's tail only if `.panel-nav-scroll`'s `scrollHeight` exceeds its
  `clientHeight`, and the toggle expands it in place — never a fixed
  cut-off on a round that already fits. It never hides the top-level entry
  or group that holds the active entry (the first one when none is active):
  when that group alone is taller than the box, the box scrolls instead.

The append checklist above is unchanged by all of this: the page author
appends one chip string and one section, and the tree is re-derived.

## Freezing Design Iterations

A frozen `design` iteration (`data-iteration-template="design"`, legacy
alias `prototype`) is navigable, not inert. When freeze logic walks the
section applying `disabled` to every interactive descendant, it MUST
explicitly skip these selectors so the user can still browse the mockups
and revisit their own submitted notes:

- `.design-switch-item` — the design switcher segments (switching between
  competing designs must keep working)
- `.screen-nav-item` — per-screen navigation entries in the panel
- `.screen-nav-design-heading` — the design-level entries those items are
  nested under; disabling them while their children stay live makes the
  nav half-navigable
- `[data-screen-link]` — click-dummy navigation INSIDE the mockup. These
  are ordinary `<button>`s living inside `section[data-iteration]`, so a
  naive sweep hits them and kills exactly the walkthrough the frozen tab
  exists to preserve
- `#panel-toggle` — the ☰ FAB that opens the panel/switcher. Lives OUTSIDE
  `section[data-iteration]` (page-level chrome), so the sweep never reaches
  it in the first place; listed here only for completeness.
- `#feedback-toggle` — the 💬 FAB that opens the feedback dock. Same
  outside-the-section caveat as `#panel-toggle` above — decorative entry.
- `#feedback-close` — the dock's minimise control
- `.anno-pin` — the (optional) annotation layer's pins, when the iteration
  uses one. Freezing must not strand the user unable to reopen a bubble to
  re-read their own past answer.
- `[data-anno-summary]` — the annotation layer's collapsed question row (the
  truncated-question button shown instead of the full pin+bubble in some
  layouts). It is a real `<button>` inside `section[data-iteration]` and the
  click handler treats it as fully equivalent to `.anno-pin` for opening a
  bubble — exempt it alongside the pin, or the row goes dead on a frozen tab
  while the pin next to it keeps working.
- `#anno-toggle` — the annotation layer's eye pill. It must keep toggling
  the layer on a frozen tab exactly as it does on the live one. Also lives
  OUTSIDE `section[data-iteration]`, same decorative caveat as
  `#panel-toggle`/`#feedback-toggle` above.
- `.view-switch-item` — the view segments in the top-centre switcher, when
  the iteration uses views (optional, templates-design-views.md § Views (optional)).
- `.screen-nav-view-item` — the view entries in the panel's second nav
  group. Their (non-interactive) `.screen-nav-views-heading` label needs no
  exemption — it was never disabled in the first place.

Everything else in a frozen `design` iteration follows the same rule as any
other frozen iteration: comment textareas become `readonly` (so the
submitted text stays visible but not editable), and the submit block is
inert — no re-arming iterate/implement from a frozen tab. `readonly`, not
`disabled`, is important here: a `disabled` textarea's value can render as
unreadable/greyed-out in some browsers, defeating the "revisit past
feedback" purpose that exists for every template. This applies to
annotation answer textareas (`textarea[data-annotation]`) the same as to
every other comment field — they go `readonly`, never `disabled`, and their
submitted answer is what the reader sees when they reopen the pin's bubble.

**The feedback dock needs explicit handling — in EVERY template.** The
dock is page chrome (templates-panel.md § Panel Chrome (all templates), #399): its
general-notes textarea, and on a design round its per-screen / per-design /
per-view textareas, live OUTSIDE `section[data-iteration]`, so the freeze
sweep never reaches them — a frozen tab would otherwise show an empty,
editable field and imply the user submitted nothing. Freezing ANY iteration
therefore also requires embedding the submitted comments in the frozen
section. A `decision` / `free` round carries just the general note; a
`design` round the general note plus its keyed rows:

```html
<!-- decision / free round -->
<script type="application/json" data-frozen-feedback>
  {"general": {"text": "…", "attachments": []}}
</script>

<!-- design round -->
<script type="application/json" data-frozen-feedback>
  {"general": {"text": "…", "attachments": []}, "designs": {"dispatch": "…"}, "screens": {"d1-s1": "…"}, "views": {"nav-model": "…"},
   "favorite": "dispatch", "userPins": [{"id": "up-1", "design": "dispatch", "screen": "d1-s1", "x": 40, "y": 20, "target": "h1", "text": "…"}]}
</script>
```

`favorite` / `userPins` (rounds with ≥2 designs, § Variant overview) are
optional keys: `wireDesignOverview()` reads them on a frozen tab to mark the
favourite card and render the pins read-only. A decision / free round writes
`userPins` too (entries with an `anchor`, templates-free-pins.md § Document pins);
`wireDocumentPins()` renders them read-only in that round's tab.

Write `general` exactly as the payload delivered it (`comments.general`, the
`{ text, attachments }` object); a bare string is still accepted for pages
frozen before #399. `applyDockFreezeState()` (templates-panel.md § Panel Chrome
(all templates) → Feedback dock) reads that blob whenever
`body.viewing-frozen` is set, fills the dock read-only, and restores the live
iteration's unsent text when the user switches back — on a document page
through the dock block's own `iteration:changed` listener, on a design page
through § Layout JS's handler (which primes the dock on a document round of
the same concept too). `views` follows the same rule as `designs`/`screens`
— present (possibly `{}`) whenever the iteration uses views, keyed by view
id, and only needed because the view-level dock textarea lives OUTSIDE
`section[data-iteration]` just like the general/design/screen ones.

**A frozen view's own `[data-decision]` bi-state and notes need no blob at
all.** Unlike the dock, a view's bi-state groups and their adjacent
`textarea[data-comment="{decisionId}-note"]` live INSIDE
`section[data-iteration]` (§ Views (optional), templates.md) — so the
generic freeze sweep already reaches them exactly the way it reaches every
other decision card on the page: the freeze step sets the `checked`
attribute on the radio matching the user's submitted `evaluation` and adds
`disabled` to both radios, and sets the note textarea's submitted value with
`readonly` (never `disabled`). Reopening a frozen tab and clicking into that
view shows the exact submitted bi-state and note, already rendered, with no
JS read step — same "no JSON blob, no JS read step" shortcut the annotation
layer gets, for the same DOM-location reason.

**The (optional) annotation layer needs no such blob.** Unlike the dock,
`[data-anno-layer]` and its `.anno` pins live INSIDE
`section[data-iteration]` (§ Annotation Layer (optional), templates.md), so
the freeze sweep already reaches their textareas the same way it reaches
every other comment field on the page. A frozen annotation's answer is
simply whatever text is already sitting in
`textarea[data-annotation]` in that section's static HTML — set it to the
user's submitted answer and mark it `readonly` (never `disabled`, same rule
as above), and it renders correctly the moment the user reopens that pin's
bubble on the frozen tab. No JSON blob, no JS read step, no extra freeze
step beyond "same as every other comment textarea".

**Mappings (§ Information Mapping):** a `[data-mapping]` — a
`data-view-kind="mapping"` view in a design round or a `section[data-mapping]`
block in a free round (templates-mapping.md § Information Mapping (engine)) — is
rendered by the engine at load time, so the freeze sweep finds only its
wrapper, its JSON spec and (free rounds) its note textarea in the static
HTML. The rules:

- **Its controls are `<button>`s** (view toggle, tabs, group collapse,
  palette filters, chips), so the
  `section[data-iteration]:not([data-active]) input { pointer-events: none }`
  rule on frozen inputs does not kill them — like `.view-switch-item`, they
  keep working on a frozen tab and need no entry in the exemption list
  above. **The exemption list is unchanged.**
- **The renderer disables the cells itself** from `submitted`: on a section
  without `data-active` it sets `data-map-frozen="true"`, renders every cell
  checkbox `disabled`, the slot-note textareas `readonly`, omits the tools
  (↺ / + item / ⧉) and the chip ×, and keeps toggle, tabs, collapse, search
  and filters browsable with their UI state in memory. Claude never
  hand-edits a cell.
- **Claude writes `submitted` at Step 5c** into the spec of every mapping in
  the round being frozen — `"submitted": {cells, order, adhoc, slotNotes}`
  taken from the payload's `mappings[]` entry (`cells` = `assigned` keyed by
  matrix key, `order`, `adhoc` = `adhocItems`, `slotNotes`). The authored
  note textarea goes `readonly` with its submitted text like every other
  comment field (design rounds: the dock's `views` blob above covers the
  view note).
- **A frozen mapping without `submitted`** — or with a `submitted` whose
  `cells` lacks any matrix key of the spec — shows the `map.frozen_missing`
  banner (`div.map-error[role=alert]`) over the proposal and fails the
  deterministic gate (validation-gate-phase2.md § Mappings, M9). Silently
  presenting the proposal as the user's decision is the one outcome this
  construct must never produce.
- **State inputs never leak between rounds.** The `.map-state` inputs
  (`map-{m}-cells-…`, `map-{m}-order-…`, `map-{m}-adhoc`, `map-{m}-ui`) are
  `readonly` on a frozen section and their persisted keys are
  iteration-namespaced (`text:i{N}:…`), so `restoreState()` — which applies
  only the live round's keys — never overwrites the baked submission.

**The panel itself switches to `#panel-frozen`** on any non-live tab — a short
"this is an earlier round, it is read-only" note plus a back-link to the live
iteration. It applies to every template, not just `design`. Without that block
the panel's lower half is simply empty on a frozen tab, and the only way back
is guessing which chip is live — which is not the last one once a final report
exists. See templates-common-structure.md § Common Structure.

## Iteration append checklist

When appending a new iteration section (Step 5c of `SKILL.md`), verify
**before** posting `/reload`:

0. ☐ The new section carries `data-iteration-template` and it is the
      concept's template (`SKILL.md` § Step 1a · Template continuity). Never
      omit it: the fallback is the concept's base template, so an omission
      does not fail loudly — it just renders the round in a layout you did
      not choose.
0a. ☐ Question sweep: every decision / question is checked against the
      prompt, all earlier rounds, the design variants shown in the concept
      and the auto-notes (pins, notes). Settled → context ("Fest steht: …"),
      not a question; a real gap → ask only the open remainder
      (`decision-modes.md` § Rules, "Settled stays settled").
1. ☐ All new form elements live inside the new
      `<section data-iteration="N">`.
2. ☐ Each form element has either a `name`, `id`, or `data-*` attribute
      that `collectAllFormFields()` can use as a key.
3. ☐ No new `data-*` attributes are introduced without checking the
      collection function picks them up (the catch-all should, but
      verify — see `validation-gate.md` § Generic Form Collection).
4. ☐ Locally test: open the page, submit, inspect `#concept-decisions`.
      Every input/select/textarea in the active iteration MUST appear in
      the JSON. If any is missing → the catch-all is broken, fix BEFORE
      reload.
5. ☐ The round being frozen carries the user's comments in its own fragment
      (`concept-build.js bake` writes them) —
      textarea values plus the `data-frozen-feedback` blob for the dock
      (every template: at least `general`, § Freezing Design Iterations). Do
      not rely on `localStorage` to render a frozen round: the append bumps
      the live round, so its keys move to a new namespace and the frozen tab
      would come back blank.
6. ☐ Before rebuilding the page, confirm the bridge holds the round's
      comments: `GET /draft?slug={slug}` must list them under `recovered`.
      That is the copy that survives if the rewrite goes wrong.
7. ☐ The new chip is ONE plain `<button class="iteration-tab" role="tab"
      data-iteration="N+1" aria-selected="true">{{iteration.tab}} N+1</button>`
      string-appended at the end of `nav.iteration-tabs` (previous chip →
      `aria-selected="false"`) — **no `{{iteration.active_suffix}}` / "·
      aktiv" / "· active" text on it.** The bar is hidden chrome now
      (§ Tab Bar CSS); `stripActiveSuffix()` would strip an authored suffix
      before it ever reached the head, but the chip should not carry one to
      begin with. Nothing else changes in the bar: no `.iteration-tab-summary`,
      no `.nav-group`, no hand-built rounds chip/list — the Kompass tree is
      rebuilt by `buildSectionNav()` on load (see § The panel tree below).
      On a built page `concept-build.js build` generates exactly this chip —
      verify only.

## Procedure on every iteration — coverage gate (Step 5c, Step 2.5)

Before appending the new iteration section, insert this verification step
between "freeze previous" (step 2 of the SKILL.md procedure) and "append
new section" (step 3):

On a built page (`step2-build.md`) 2.5 and 2.6 hold by construction —
every build copies the current engine; what follows applies to a page
assembled any other way.

**2.5. Verify form collection coverage.** Read the existing JS for
`collectDecisions()` (or its template-specific variant). Confirm it uses
a generic `querySelectorAll('input, select, textarea')` scoped to
`[data-active]`. If it uses hand-listed selectors instead, fix it NOW
before appending the new iteration — otherwise the new section's fields
will silently fail to upload at submit time.

This gate exists because hand-listed selectors written for iteration N
will not pick up new fields introduced in iteration N+1, and the failure
is silent: the user sees the panel turn green, but Claude receives a
truncated payload.

**2.6. Engine drift check.** Run `validation-gate.md` over the existing
page before appending. The page's shared engine — Attachments JS/CSS,
§ Layout CSS chrome rules, tab-switch JS — is a copy of whatever
templates.md said on generation day, and every later round re-uses it
unchanged. If any engine entry fails (44 attachments, 46 / 47 design-mode
chrome, 48 scroll boxes, 56 panel anatomy, tab-switch), re-sync that whole block verbatim
from templates.md FIRST, then append.

Same shape of failure as 2.5, one level down: the defect is not in the
iteration being added, it is in the machinery the iteration is being added
to. Left alone it survives every update to the plugin, because nothing
re-reads templates.md for an existing page unless this step does. See
`validation-gate.md` § Engine drift on iteration append.
