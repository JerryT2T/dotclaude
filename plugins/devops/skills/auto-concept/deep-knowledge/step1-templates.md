# Concept steps 0.5–1 — mode question, count preferences, template authoring

Mode question, count preferences, per-iteration template choice, design authoring, form factors, content variants and mapping specs — execution detail of `SKILL.md` Step 0.5 and Step 1 (1a, 1a-ii, 1b, 1c), moved here verbatim. Each `##` section below is named by exactly one mandatory pointer in `SKILL.md`, at the place the text used to stand; read it completely before executing that step — it is as binding as the step itself.

## Step 0.5 · Asking, the do-batch start, count preferences

**Ask unless it is already obvious.** If the invocation prompt names the
mode, or it can be derived unambiguously — "design me the settings page"
→ design; "which auth library should we take" → decision; "concept for the
onboarding: the flow, the screens and which state library" → mixed; a
caller skill (e.g. `/do-run rethink`, auto-cleanup) that pins the
template → that — **skip the question and proceed.** Otherwise ask exactly
ONE `AskUserQuestion` with the three modes, **mixed first and marked
"(Recommended)"**, one line of description each (what the page will
contain). Whenever the prompt allows two readings, lean towards mixed —
a decision-only page hides the visual consequences, a design-only page
hides the trade-offs behind the visuals. Do NOT prefix this question with
"Erstmal in Ruhe durchlesen" — no inline result precedes it. A typed
"Other" answer is a real answer (`{PLUGIN_ROOT}/deep-knowledge/decision-format.md`).

**Started from do-batch (`--from=do-batch`).** The args carry the merged,
feasibility-checked plan of a collect run: the coverage list (`#1 … #N`
with dispositions), the plan, and the open decisions that made do-batch
route here instead of to do-run (do-batch Step 4.6). Iteration 1 is that
plan with every open decision as a decision item — conflicts ("#2 rot, #6
blau"), infeasible notes whose dependents need a new direction, analysis
requests; settled parts are shown as context, not re-asked. The `Bündel:`
section (bundles, owned files, interfaces, order) is shown as the plan's
structure and passed unchanged to the implement click. The mode
follows from the open decisions (all visual → design, none visual →
decision, both → mixed) — skip the question. Never drop a coverage line:
the list travels into the page unchanged. Implementation then runs through
the implement click (`auto-agents`), not through a second do-run.

*Unrelated surfaces → a staged concept (#1131).* When the open decisions span
two or more unrelated surfaces — the hand-off's `Flächen:` line names
separate groups, or the bundles with open design decisions share no file and
no design question — round 1 declares **one Etappe per surface group**
(`step1-stages.md` § Unrelated topics → Etappen, `stages` in `page.json`,
every round section with its `data-stage`), never one `data-design-set="topics"` round with the
different surfaces as sub-pages. Each Etappe runs its own round sequence;
the A→D order is a reading order, not a dependency. Closely related surfaces
(one screen family, variants of one component) may still share a round. The
coverage list and the `Bündel:` section travel unchanged; each Etappe's
implement click builds the bundles of its surface group, and the last
close-out ships them together (`step5-stages.md`).

### Count preferences — recommendations, not instructions

These keep the page scannable for the user. They are Claude's defaults,
not user instructions: an explicit count from the user always wins, and
Claude may deviate when the content genuinely demands it.

- **Decision concepts and analysis topics: prefer 7 alternatives**
  set against each other. Fewer when the problem honestly has fewer
  distinct answers — never pad with near-duplicates to reach seven. More
  than seven gets unreadable; fold minor variants into one card instead.
- **Design concepts: prefer 3 main designs**, each **clearly — even
  excessively — different** from the other two (unless the user asked for
  subtle variants). Show each design in its relevant states/screens
  (1a: "a screen is a logical state"). Fine-tuning within one direction is
  a later iteration's job, not designs 4 to 7.
- **Mixed concepts** combine both: 7 on the decision side, 3 on the design
  side.
- **Annotations: round 1 top 3 to top 7 per design; rounds 2+ at most 3 per
  changed screen** (unchanged screens and the overview get none; improved
  elements add an `.anno-bubble-improved` line, see templates-design-screens.md).
  Component-level questions
  are pinned onto the mock (Step 1a → Annotation layer); a view or a
  `decision` round never carries them.

## 1a · Per-iteration choice

A concept page is a **stack of iterations**, and each iteration independently
picks its own layout **template** — `decision`, `free`, or `design`. This
check runs every time an iteration is created (the first one, and every one
appended later via tune/rethink/iterate) — it is NOT a one-time, page-level
decision. Iteration 1 may be a decision round, iteration 2 a fullscreen
design round, iteration 3 a decision round again; nothing forces the page to
stay on one template throughout.

A `free` round that is a report or audit with several evaluable items opens
with an overview table carrying a recommendation column and jump links
(`templates-free.md` § Report / audit rounds).

## 1a · Design iteration authoring

   **`design` is almost always a click-dummy.** If a design has 2+ screens,
   the mockup's own buttons/links MUST be wired to navigate between screens
   (not just styled rectangles) — clicking "Continue" on screen 1 lands on
   screen 2, "Back" returns, etc. See `deep-knowledge/templates-design.md`
   § Template: design for the `data-screen-link` attribute pattern.

   **"Screen" is a logical state, not a full page.** A screen can be a
   distinct view (welcome → credentials → success), but it can also be a
   meaningful state of the same view (modal closed → modal open → form
   submitted, tab A → tab B, collapsed drawer → expanded drawer, empty
   list → populated list). Every state the user should be able to give
   feedback on separately becomes its own `<section data-screen>`.

   **A changed element is mocked in full, as it is today.** When a design
   reworks an existing element (a menu, a header, a panel), the mock shows
   every part that element has today — toggles such as dark mode, buttons,
   counters, sub-lists — not a reduced sketch of only the new idea. What the
   round does not mention changing is drawn exactly as today. A thin mock
   hides what would silently change: the reviewer approves the idea, and the
   implementation then drops or restyles parts nobody asked to touch. Read
   the element's current markup (engine docs or the app's source) before
   mocking it. With the dock's Live-Treue switch on, this widens to the whole
   view at live quality (`live-fidelity.md`).

   **Several competing visual directions** (e.g. 21 layout variants that
   don't fit a 340px card) are several **designs within the same `design`
   iteration**, each with its own `data-design` wrapper and its own 1..n
   screens (count preference: 3 main designs, distinctly different — see
   Step 0.5) — not variant cards, and not a second, duplicate "— visuell"
   pass through a `decision` iteration. See the Architecture spec
   (`docs/superpowers/specs/2026-08-03-concept-per-iteration-design-mode-design.md`)
   for the markup shape.

   **One visual topic per design set.** When a design concept has several
   independent visual topics (e.g. a sidebar layout AND an icon set), the
   designs of a round vary ONE of them; every other topic is held identical
   across the designs. Once the user has a favourite for a topic, it stays
   fixed and the next round varies the next topic. Bundling them forces the
   user, who already likes design 2's layout, to keep switching to designs 1
   and 3 just to compare their icons (seen in a 10-round title-icon concept).
   Do not add a second axis or a view to work around it — sequence the topics.
   Exception: topics that are genuinely coupled (a theme that restyles many
   elements at once) belong in one design together.

   **Two or more designs → overview attributes.** Every
   `section[data-design]` of a round with ≥2 designs carries
   `data-design-motto` (a 2–5 word slogan), (plain words, name the UI thing first — step2-generate.md "Variant copy") `data-design-traits` (exactly
   three `|`-separated traits that are genuine differences to the OTHER
   designs — never something they all share), `data-design-icon` (a built-in
   icon name or an entity-escaped inline SVG — pick it thematically per
   concept, it is how the user tells the designs apart) and optionally
   `data-design-color` (never the accent blue). The overview card is **always
   bottom-left**: `data-design-overlay` / `data-design-overlay-tone` are ignored
   (the gate warns when they are set — drop them). The iteration carries `data-design-set="alternatives"` whenever the
   designs are alternatives for the same thing (the usual case — one visual
   topic per round; only then the favourite ☆ exists) or `"topics"` when they
   show different topics. The engine builds the variant overview carousel,
   the header and the quick nav from them; the gate warns when one is
   missing. See `deep-knowledge/templates-design-views.md` § Variant
   overview (≥2 designs).

   **Designs that look alike → `data-ov-demo`.** When the designs of a round
   differ only by motion (transitions, hover) or by one element, their first
   screens are identical and the overview previews look the same (the gate warns:
   `overview-identical-first-screen`). Put `data-ov-demo="<selector>"` on those
   designs, naming the element that differs: the overview then shows it as a
   looping, zoomed demo instead of a static duplicate.

   **The overview previews of a round never look alike** — the overview is
   where the reviewer first tells the variants apart. The gate only compares
   markup, so a difference in CSS alone (colour, glow, animation) slips past
   it. Name the **smallest** element that differs: a full-width row zooms
   barely (about 1.07×) and the cards stay identical, one bar or button fills
   the card. When the difference is not the whole preview, the engine dims
   the rest around it (veil, `data-veil`). Before handing the page over, look
   at the overview of each variant once (screenshot, centre slide): two cards
   that read the same are a fix before the hand-over. Why: in a real round all
   three cards looked identical and the user had to open each variant to see
   what differed.

   **Sub-variants — a round varies the main design, or one sub-element alone.**
   When only a sub-element (one sub-page, one component) differs between the
   candidates and everything else would be copied, that sub-variant becomes the
   variants of THIS round: one design per take of that sub-element, refined on
   its own. The next round zooms back out to the main variants, unless the user
   wants to keep working on that part. An `alternatives` round whose designs share
   all screen labels and their first screen and differ only on one or two
   sub-pages is blocked by the gate (`design-round-subpage-only`, P34).
   Designs of an `alternatives` round have the same pages in the same order
   (page count and `data-nav-label`), so a reviewer can compare page by page: a
   variant switch keeps the page by its label. The gate warns otherwise (V9).

   **Etappen (stages) — optional for dependent stages.** In round 1 propose
   Etappen (e.g. use cases → structure → design → animation) only when content,
   UX or visual dependencies make that sensible (a later stage depends on the
   answers of an earlier one). For such dependent stages they are never
   mandatory: a concept without Etappen stays valid, and the user may merge
   stages. Unrelated topics are the other case and are staged by default:
   `step1-stages.md` § Unrelated topics → Etappen.

   *Declaring them:* `page.json` gets `"stages": [{ "id": "A", "name": "Use Cases" }, …]`
   (or `concept-build.js init … --stages "A:Use Cases,B:Struktur"`) — 1 to 7 entries, ids
   consecutive capitals A–G, name at most 24 characters. Optional `"icon": "🧭"` (emoji before
   the concept name in the ☰ panel head, default 🧭); the concept name is `page.json.title`, at
   most 32 characters. Every round section of a staged concept carries `data-stage="<id>"` — a
   final report that of the Etappe it closes; a reality-check round carries none and stays in
   the live Etappe. Stages may be worked in any order until they are built (the gate rules:
   validation-gate.md § Etappen). The build injects them, with each stage's state, as `<script
   type="application/json" id="concept-stages">` — never write that script by hand. Every
   Etappe offers the implement step; "Nächste Etappe" shows while another one is open
   (`step5-stages.md`).

   *Layout:* Claude arranges stages horizontally (tabs), vertically or combined per concept —
   whatever overwhelms the user least — and at the end always offers the most complete overview
   possible. The engine shows them only in the ☰ panel, as a stepper whose nodes carry each
   Etappe's kind glyph (read from its newest round); there is no Etappen glyph on the page
   itself (`templates-stages.md`).

   **Single-screen, single-design (exactly one `data-screen`):** no
   screen-nav, no per-screen feedback textarea — the dock shows ONLY the
   general-notes textarea. A static single-screen design needs no
   click-dummy wiring. Do NOT invent artificial "screens" to justify the
   template; if the artefact has no meaningful secondary states, one screen
   is correct.

   **Design system:** the mockup MUST follow the project's existing design
   system (colors, typography, component shapes, spacing) unless the user
   explicitly asks for a different style in the request. Check
   `design-tokens.*`, `theme.*`, `tailwind.config.*`, Figma tokens via
   the design MCP, or the existing UI code before inventing a look.

   **No captions in or under the mock.** A mock shows the UI and nothing
   else: no explanatory sentence, no "Neu: …" / "What's new" line, no
   summary paragraph below the mocked screen. Nobody reads them; in the
   overview they sit under the info panel as noise. What changed belongs
   in `data-design-improved` and the `.anno-bubble-improved` line, what to
   ask in an annotation.

   **Annotation layer — where component questions live:** every question
   about a *part* of a design (this list, that header, the empty state, the
   badge) is pinned onto that element as an annotation — pin, leader line,
   answer field — never lifted out into a view or a `decision` round. Per
   design pin in round 1 the **top 3 at least, top 7 at most**, ranked by how
   much the answer changes the design; below three the design is not being
   questioned enough, above seven the mock is wallpapered. From round 2 only
   the screens that changed get pins, **at most 3 each** (no floor — a small
   change may need one), never the overview; unchanged screens get none. See
   `step2-feedback.md` § Annotation Layer (optional). Skip the layer only when a design
   genuinely has nothing element-level to ask — a rare case, not the
   default.

   **Optional views:** alongside the ≥1 design, this same `design` iteration
   MAY also hold `section[data-view]` — fullscreen, non-visual questions
   with their own TOC entry, switched exactly like a design (see
   `deep-knowledge/templates-design-views.md` § Views (optional)).
   Two kinds ship as templates: `analysis` — the **one** Full analysis of the
   round (briefing, topics, right rail — never Lite inside a design round;
   § 1b · Analysis results and decisions — Full vs Lite), carrying every
   question of the round as a topic — and `mapping` (many items assigned to
   the schematic UI elements of a design or to matrix targets — an
   assignment, not a choice; § Views (optional) → View kind `mapping`, rules
   in § 1c below). The old `decision` / `comparison` views (Verwerfen /
   Miteinbeziehen bi-state cards) are abolished; the gate rejects them in a
   live round, and a round holds at most ONE analysis view — several
   questions are several topics, never several hidden pages. Any view, whatever its kind, MAY name the design it belongs
   to with `data-view-for="{designId}"` — the ☰ nav then nests it under that
   design instead of the flat views group. In **design** mode (Step 0.5) views are out of scope — the
   non-visual questions belong to a later `decision` iteration only when
   the user widens the mode. **Rule of thumb — view vs. its own
   `decision` iteration:** if the question is *about the artefact in front
   of the user* (they need to look at, or click through, the mock to answer
   sensibly) → a view inside this iteration. If the question stands on its
   own, independent of any one screen → its own `decision` iteration one
   round later. Views are never mandatory and never a substitute for the
   ≥1 design — an iteration that is only questions is a `decision`
   iteration, not a `design` one with zero designs.

## 1a · Variant overview and orthogonality

   **≥2 designs → the variant overview.** Each design carries
   `data-design-motto`, `data-design-traits` (exactly three genuine
   differences), `data-design-icon` and optionally `data-design-color`,
   `data-design-overlay` (anchor) and `data-design-overlay-tone="warm"`; the
   engine turns them into the overview carousel (overlay on a large live
   preview, questions as the last slide), the header and the quick nav. The
   iteration says `data-design-set="alternatives"` (same thing, different
   takes — the usual case) or `"topics"`. Only on `alternatives` the
   user may star one design as **Favourite** (`favorite` in the payload,
   optional, at most one): it is the starting point of the next round, and
   comments on the other designs are still applied; without one and with
   feedback on ≥ 2 designs the next round is ONE consolidated design, never
   a pick by Claude (step5-process.md § 5a → Favourite and user pins,
   merge-lock).

   **Orthogonality — a view never re-asks the design choice.** The call
   *between* the designs is made in the 💬 dock (per-design and per-screen
   textareas); that is the whole point of showing them side by side. A
   analysis topic therefore asks something that stays the
   same whichever design wins — a data model, a sync strategy, a library, a
   naming scheme. It never lists the designs, or the traits that
   distinguish them ("sidebar as in A" vs "tabs as in B"), as its
   alternatives; it never argues for or against one design in its prose;
   and it never pre-decides a design through its default selection.

## 1a · One design axis per round

   The designs of one `alternatives` round differ at exactly ONE declared
   node of the visual hierarchy (page > region/panel > element), named in
   `data-design-axis="…"` on the iteration section and in the round intro
   ("This round varies: …"). Everything else is held identical.

   - **Hierarchical.** Everything BELOW the axis node may differ freely, as
     much as the concept wants: axis = the whole page → anything below may
     differ; axis = a menu panel → its elements differ in any number;
     axis = one button → only the button differs and its surrounding panel
     is shown for review only. In doubt the axis is the whole page.
   - **Siblings are not varied together.** Independent regions or topics at
     the same level (the horizontal axis) never vary in one round: each
     becomes its own Etappe, built one after the other. Up to 7 Etappen;
     more than 7 → aggregate to a higher level (a region instead of its
     elements).
   - A design that differs at a second, unrelated node breaks the rule:
     the owner then answers a different topic per design and no design can
     be chosen. Gate V10 warns when the axis is not declared.

## 1a · Orthogonality test

   Test before authoring: if the alternatives would collapse into
   "Design 1 / 2 / 3" (variants carry a number and a name, never a letter), the view duplicates the dock — drop it. If an
   alternative only makes sense under one design, say so in ONE line on
   that alternative ("needed by Holotable") and leave the verdict on the
   design itself to the dock. The deterministic gate refuses the crudest
   form — an alternative labelled like a design of the same round
   (`deep-knowledge/validation-gate.md` P31); the rest is authoring
   discipline.

## 1a · Entangled questions and layout signatures

**Entangled questions split across iterations (the mixed mode, Step 0.5).**
If a concept's visual questions (which layout / design direction) and its
non-visual questions (which architecture / which library / which strategy)
are entangled, do NOT mix them into one layout. Split them: a `decision` iteration for the
non-visual call, a separate `design` iteration for the visual one. This is
the fix for the "same decision, written twice" failure — mockups do not fit
into 340px variant cards, so stop trying to fit them there. The split cuts
both ways: the `decision` iteration that follows a design round is bound by
the same orthogonality rule as a view (1a above). It does not open with a
recap of how the designs differed, does not carry variant cards that
restate those differences, and does not weigh in on which design should
win — the user already said that in the dock, and the design round's
per-design notes are the only place that verdict is read from. The
decision round's intro names the design the user picked in one clause at
most and then asks its own, design-independent question.

| Template | Layout signature |
|---|---|
| **design** | Fullscreen content, overlay decision panel (☰ FAB top right, collapsed by default), speech-bubble feedback dock on the 💬 FAB bottom right (same 60px circle as ☰; collapsed by default; general / per-design / per-screen / per-view comments), design switcher when ≥2 designs; both FABs carry a locale tooltip (`title` + `aria-label`, swapped open/close) and the 💬 FAB pulses once until first use so it is not an unlabelled circle; view segments alongside it when ≥1 optional view (`step2-feedback.md` § Views (optional)), device-view toggle bottom-left when ≥2 form factors |
| **decision** | Document column, variant cards, one decision per card in its mode (`decision-modes.md`; legacy: bi-state per variant); notes inline on the card; the 💬 dock (bottom right, same as design) holds the general note + attachments. With `data-analysis="full"` the round is the guided analysis flow instead (§ 1b · Analysis results and decisions — Full vs Lite) |
| **free** | Document column, Claude-authored freeform body, optional decision per section (a mode, or the legacy bi-state); notes inline; the 💬 dock holds the general note + attachments |

The ☰ panel and the 💬 feedback dock are the same overlays in all three —
both are page chrome, not part of the layout, and neither moves between
rounds (`deep-knowledge/templates-panel.md` § Panel Chrome (all templates)). What
differs per round is only what the dock holds and where the itemised
feedback is written: per-screen / per-design / per-view rows over a mockup,
inline textareas in a document round — the general note lives in the dock
in every round.

`design` is the canonical name; `prototype` is accepted as a legacy alias
(older pages/prompts) and is normalised to `design` — see
`deep-knowledge/templates-rounds.md` § `applyIterationTemplate()`.

## 1a · Why continuity

This is not a style rule. A `decision` round in a design concept swaps the
feedback surface underneath the reviewer: the dock folds down to its general
note and the itemised notes move into the cards. That happened on real
concepts — a reality-check round appended as `decision` in a three-round
design concept — and it reads as the page breaking (before #399 the dock
vanished outright, taking the typed note with it). Whatever you choose, **write it on the section**: an appended
round without `data-iteration-template` used to inherit whatever tab the
reader arrived from.

## 1a · Template projection

`applyIterationTemplate()` copies the active iteration's value onto
`<html data-template="...">` on every `showIteration()` call, so `<html
data-template>` always **mirrors the active iteration** rather than being a
page-level constant. This projection is what lets `collectDecisions` and all
existing template-scoped CSS/JS keep branching on `<html data-template>`
unchanged. See `deep-knowledge/templates.md` for the full layout reference.

## 1a-ii · Form factors

Before writing any mockup, decide which form factors the app or site being
designed actually ships on, and declare them on the iteration section:
`data-viewports="desktop tablet phone"` (the order is the click-cycle order),
plus `data-viewport-default` and `data-orientations` where they differ from
the defaults. Portrait and landscape are shown **side by side at once** in
tablet/phone mode, so a reviewer compares them without switching.

Derive the answer from evidence, not assumption — a responsive web app in
the repo, a mobile manifest, the user's own words ("app", "website",
"mobile-only"). When it is genuinely a desktop tool, declare nothing: the
toggle then never renders and the layout is exactly what it was before device
views existed. When it is phone-only, declare `data-viewports="phone"` and
the page opens straight into the phone frames.

Declaring device views constrains the mockup markup — no `<script>`,
`<canvas>`, `<style>` or `<iframe>` inside a screen, no `vh`/`vw` units, no
`position: fixed`, no `#id` selectors in mock CSS. See
`deep-knowledge/templates-design.md` § Responsive device views for what each of
those does once the screen is cloned into a frame.

## 1b · Content variants

The decision template has six content sub-variants that shape the variant
cards. Every question on any of them is authored in a decision mode
(`deep-knowledge/decision-modes.md`); the include / discard bi-state is abolished for
authoring (legacy pages only render it).

| Variant | When to use | Interactive elements |
|---------|------------|---------------------|
| **analysis** | Analysis results and the decisions that follow from them | The guided **Full** analysis (`data-analysis="full"`) — § 1b · Analysis results and decisions — Full vs Lite |
| **plan** | Implementation plans, roadmaps, migration strategies | `multi` for the steps in scope, `order` where sequence matters, effort tags, comments per step |
| **concept** | Architecture concepts, design proposals, feature specs | `single` across the alternatives (never N bi-states), comment fields |
| **comparison** | Technology comparison, option evaluation | Criteria matrix (Scorecard / Vergleichstabelle from `analysis-palette.md`), `single` for the winner, `slider` for a weight |
| **dashboard** | Status overviews, metric dashboards, health checks | Palette displays, filters, expandable sections; `verify` where a status needs confirming |
| **creative** | Brainstorming, ideation, mind maps | `multi` to keep ideas, `wording` for names, grouping |

Design and free templates have no sub-variants — their body is
content-specific (design = visual mockup(s); free = Claude-authored). Free
may embed a **Lite** analysis, design embeds a **Full** one as a view (§ 1b · Analysis results and decisions — Full
vs Lite).

These are **recommendations, not rigid categories**. Mix elements across
variants, create hybrid layouts, or invent new structures when the content
calls for it — but a question is always a decision in its mode.

## 1b · Analysis results and decisions — Full vs Lite

Before writing a single decision or analysis display, read
`deep-knowledge/decision-modes.md` and `deep-knowledge/analysis-palette.md`
completely (SKILL.md Step 1b-ii names both). Markup, payload and gate rules:
`templates-analysis.md` and `validation-gate.md` § Analysis & decision modes.

**Which variant.**

| Situation | Variant | Shape |
|---|---|---|
| The concept's content IS analysis results + the decisions that follow (an audit, a measurement, "where do the tokens go", a findings review) | **Full** — `data-analysis="full"` on a `decision` round | Briefing → one Themenfeld after another → one decision per stage → Closing |
| An analysis inside a design concept (variants, views) | **Full** — a `section[data-view][data-view-kind="analysis"][data-analysis="full"]` view | The same briefing, topics, right rail and chat flow as a standalone analysis page; the top bar shows one plain "Analyse" segment (no dropdown, no count). The view never asks about the UI of the round's own variants — detail → auto-note on the element, direction → its own variant (gate A13, `decision-modes.md` § Rules) |
| A few questions come up inside a `decision` / `free` round and need their finding beside them | **Lite** — `data-analysis="lite"` (a section in that round) | L1 + L3, one decision at a time with progress dots, **≤ 5 decisions** |
| More than 5 such questions | Full, as its own round | — |

Lite never gets topics or a briefing and never appears in a design round (gate
`lite-in-design`); a design concept's analysis is a differently built page
only in its host (a view), never in its shape.

**The briefing (Full).** Eyebrow = the analysis title only → one **huge
potential number** with its unit (`kpi`) → one claim sentence
(`data-briefing-what`) → the top-3 findings as cards (the `data-briefing-topic`
chips by `data-share`) → "N Fragen · Los geht's · ≈ X min" (`data-briefing-duration`)
with the button centred. Two sentences at most, no "was wir gemessen haben"
sub-header, no level numbers. A Full without what / why / potential fails the
gate (A1). **Topic page:** "Thema n von N", title, the topic's own display
(the first `data-viz` of its L2 long slot; without one, bars placing the topic
among all topics), its questions as a numbered list, a button — no
"roter Faden" block. **Closing:** a devops message ("Abschluss") introduces every question with a
"Nachschärfen" toggle (preset from the hesitation signal; no dwell bar — dwell stays an internal signal), then
the ☰ panel's "👉 Zur nächsten Runde" / "Jetzt umsetzen" buttons — no count, no
deviation summary.

**The chat flow (Full + Lite).** Every stage is a centred column (≈ 780 px) of
messages: the devops avatar (∞) left, your answer right-aligned. A question
stage is three messages that enter one after another on its first visit —
the finding (variable height), the question (question + one
"Davon hängt ab" line; it grows, never clips), the answer block (rows with label + consequence, ★
Empfohlen preselected); while they enter, the chat glides down only as far
as the newest message needs, never past the question, and a scroll of the
user's own stops it. Only the next stage peeks in below. The
right rail lists briefing, topics and questions (hover enlarges the label
under the mouse), the persistent composer sits at the bottom. Author for
that budget: the round's `.iteration-intro` is one heading + one sentence,
questions ≤ 100 characters (two lines), `data-stakes` ≤ 90 characters (one
line; gate A10 warns above either), option consequences one or two lines.

**Themenfelder.** A Full has **1–7** topics with **3–7** questions each, topic
titles **≤ 5 words** (gate A4 warns outside). Group by what the decisions
change, not by where the finding came from. A topic's colour is chosen by
Claude (assigned by the engine): strongly different per topic, never blue
(that is briefing / closing), never the note purple, never the concept variant
colours, never red, green or orange (status colours); `analysis-palette.md` § Style rules.

**Every decision** carries the anatomy of `decision-modes.md` § Anatomy: a
**Fragestellung** (below), Gilt für, the finding it rests on (L3), outcome label +
consequence per option, recommendation + why, preselection = recommendation.
The mode comes from `decision-modes.md` § Which mode?. Timing is never a
decision; deferring is the "Als Issue anlegen" link.

**Beyond the seven classic modes (Phase 2).** Reach for `picture`, `compare`,
`chain`, `place` or `points` only when the answer is seen, compared, routed,
located or weighed rather than worded (`decision-modes.md` § 8–12). `picture`
shows 2–4 sketches or real excerpts — never design variants (those are design
rounds). `compare` is at most 3 options × 3 criteria, one cell = one short
value. `chain` is a route of 2–6 steps per option. `place` needs the sketch
with a slot per option AND the list. `points` spends `3 × items + 1` points
(4 items = 13) in Fibonacci steps; `data-rec` is the preset allocation
(`speed:5 cost:3 risk:2 reach:3`). A slider can carry `data-stops` so the
consequence text follows the value.

**Fragestellung — never a bare question.** The reader must grasp the problem
without the analysis open:

- `data-situation` (REQUIRED, gate A9 warns) — the first sentence of the
  finding: what the found problem costs or changes **for the user**, with the
  number. "Every cached answer lives 24 h, though 80 % of hits come within 10 min."
  — not "Today 80 % of cache hits …" (state first, the reader has to work out why it matters).
- `data-question` — the real question.
- `data-context` — optional, one sentence about answering (e.g. "Klick auf die Skizze oder die Liste"); shown as a hint at the top of the answer block.
- The finding (`data-situation`, the L3 slots, `data-example`) is only the finding: it never refers to the answer block, its options or how to answer — that belongs in `data-context`.
- `data-stakes` — optional, "Davon hängt ab": what changes downstream.

**The finding message — what goes in, what stays out (gate A12).** The user
reads the opening of a finding and skims the rest (NN/g eyetracking: 20–28 %
of a page's words are read, the start most); a finding that opens with the
state, runs long or repeats the answer gets skipped. Analysis of 10 real
findings (2026-11): 7 opened with state or the user's own wish, 8 repeated an
option, none had an example, 54–76 words each.

| In the finding | Never in the finding |
|---|---|
| Sentence 1: the consequence for the user — what breaks, costs or annoys, with the number | Openers with the state ("Heute …", "Aktuell …"), the user's wish ("Du willst …") or own work ("Ich habe … gebaut") |
| Sentence 2 (optional): the evidence — the measurement, the cause, one fact | The answer: an option label, "Vorschlag:", "Ausweg:", "Empfehlung", "die Recherche spricht für …" — that is the options' and ★'s job |
| Sentence 3 (optional): why it matters now, or "Nach deiner Antwort zu … bleibt …" | How to answer (`data-context`), the scope (`data-applies`, shown above the question) |
| The display: the measured part, the item marked; up to 3 code names as labels | More than 1 code name in the text (file, function, flag, CSS var): say what it does; names go into the example |
| The example tab: the concrete case, before / after | Background the question does not need; the method of the analysis |

Budget: **≤ 40 words in ≤ 3 sentences and ≤ 220 characters (3 lines at stage
width)** across `data-situation` and the long slot's prose (display and example
not counted). The finding is ONE text block above the display: the engine merges
situation and prose into a single block, the display comes last, and no text ever
stands below it. **Example required whenever
something visible exists** (UI, text, code, output, transcript): a
`[data-example]` with before / after; only a decision with nothing visible
(pure strategy, budget) sets `data-no-example="<why>"`. Gate A12 warns on each
rule (`finding-length`, `finding-code`, `finding-first`, `finding-answer`,
`finding-example`); the author fixes every `finding-*` warning before the page
opens or reloads (`validation-gate.md` § A12) — the build passes, the page
does not go out with them.

**The finding is the first chat message.** One level only — the stage's own:
briefing → L1, topic page → L2, decision → its L3 (no L3: the topic's L2, else
L1). Its long slot is the *visual of the analysed part this question is about*,
not a generic chart: put the relevant number in a palette display and mark the
item the question refers to (`bars` takes `"hl": "<label>"` — the rest steps
back, the highlighted part pulses once). Tab **📊 Befund** = that slot; tab
**🖥 Beispiel** = a `[data-example]` with a concrete case from the real
application (screen excerpt, code, transcript) — a diagram only when there is
nothing visual. No evidence popups ("Belege"): deeper detail is requested by
the user through a note.

**Notes and "Keine passt".** Every decision ships its
`<textarea data-comment="{id}-note">`; the engine turns it into the storage
target of the persistent composer (one line, grows to 3, no tag; a sent note
stays on the stage as a chat message of that question). Every mode except slider / order / points
(single, multi, yesnoalt, verify, wording, picture, compare, chain, place) also gets the "Keine passt? Schreib deine Antwort unten ins
Notizfeld." link (sets `dm-{id}-none`, payload `none: true`, the note is then
the answer) — Claude reads such an entry as "own answer in `note`", never as
the preselected value. Each option may carry a `data-opt-preview` ("So sähe das
aus").

**Kurz / lang per level.** Only the long slot is shown (as the finding message);
the short slot is the one-sentence summary for places that need it.

| Level | Title (`data-title`) | Short | Long |
|---|---|---|---|
| L1 · Briefing / overall | the briefing's rail name | the potential as KPI or mini graphic + 1 sentence | the overall display (e.g. Wirkungsmatrix, Rangbalken per topic) + 2–4 sentences |
| L2 · Themenfeld (Full only) | the topic's name, ≤ 5 words | always the topic's **result**, never its progress | the display that shows what the topic's problem is made of (e.g. Wasserfall) + 2–4 sentences |
| L3 · this decision | the decision's rail name | the finding in a sentence (never the answer) | the finding: ONE text block ≤ 3 lines (`data-situation` + prose together ≤ 40 words / 3 sentences / 220 characters) above one palette display, plus the `[data-example]` (required when something visible exists) |

Short = one sentence (≤ 140 characters) + KPI or mini graphic, strongly
preferring the mini graphic whenever there is a number; no number →
Formatierter Text. Long = one palette display + 2–4 sentences, never scrolls.
Continuity lives in the first sentence of each finding ("Nach deiner Antwort zu
… bleibt …"), not in a separate thread block. Display choice, slot budgets and
custom-type rules: `analysis-palette.md`.

### Mechanic topics — round 1 is a simulator

When the topic is a mechanic, a model or a cause-and-effect system (energy
distribution, a budget with rates, a pipeline with throttles), the author — not a
keyword match — stamps `data-topic-kind="mechanic"` on the round's root section
(or on the `data-topic` it concerns). Round 1 then shows the thing to try, not a
questionnaire:

- **One `sim` per round** (`templates-analysis.md` § `sim`; `analysis-palette.md`
  § 11): controls for what the reader can change, live outputs with deltas, the
  formula of every output visible, tags for where a value surfaces. It carries
  the model, so the reader reacts by moving it and writing the correction in the
  note.
- **At most 3 text decisions**, only real either/or choices, each with a visual
  (a palette display or a picture). A question the sim already answers is not
  asked.
- **One line of prose per item**: the finding, the sim `text` and each option
  consequence are a single line.
- A Full analysis keeps its briefing; the topic count and the 3-question minimum
  of A4 do not apply to the mechanic topic.

Gate: A14 fails a broken sim spec, A15 warns when a mechanic round has no sim or
more than 3 decisions (`validation-gate.md` § Analysis & decision modes).

## 1c · Mapping spec rules

A mapping (`section[data-mapping]` in a `free` round, or a
`data-view-kind="mapping"` view in a `design` round) is rendered entirely by
the engine from one JSON spec — Claude writes the wrapper, the heading /
intro, the spec and (free rounds only) the note textarea; never a cell, a
state input or a control. Field table and grammar:
`deep-knowledge/templates-mapping.md` § Information Mapping (engine) → Spec. Rules:

- **A proposal is mandatory.** Pre-fill `proposal` for every matrix — the
  user corrects an assignment, they do not build one from zero. In a later
  round the proposal is the user's previous `assigned` (§ 5b).
- **Ids:** `^[a-z0-9_]+$` for every id (mapping, item, element, part, axis,
  column, context value — all engine-checked). `group` is a label, not an
  id: group strings are rendered verbatim as headers. Item ids matching
  `u\d+` are reserved for ad-hoc items and rejected by the engine. Mapping
  ids are unique page-wide (they become DOM ids and TOC anchors) and equal
  the wrapper's `id`; item / element / axis ids unique per mapping, part
  ids per element.
- **Count preferences (recommendations, like 7 / 3 in Step 0.5):** ≤ 60
  items, ≤ 20 targets per matrix, ≤ 4 context values per mapping. Beyond
  that, split into several mappings rather than one dense grid.
- **Tiers:** `tier: "after"` only for parts that are genuinely behind a
  click (detail sheet, expanded row); everything visible at first glance is
  `"first"`.
- **`accepts: "one"`** for single-value slots (badge, title);
  multi-value slots use `min` / `max`.
- **`elements`** when the targets are UI parts of a design (schematic view
  + matrix), **`axes`** when they are plain columns (matrix only); both may
  coexist in one spec, each matrix gets its own tab.
- A mapping subpage in a design round MAY name its variant with
  `data-view-for="{designId}"` — the ☰ nav nests it under that design.
- **Labels are content:** no `{{…}}` locale tokens, and never the literal
  `</script>` inside a label — the HTML parser would end the JSON block.
- **Note channel per home:** in a design round there is NO inline note —
  the dock's view note (`view-{id}`) is the mapping note. In a free round
  the inline `textarea[data-comment="map-{m}-note"][data-attachable]` inside
  the section is mandatory (gate rule M5).
