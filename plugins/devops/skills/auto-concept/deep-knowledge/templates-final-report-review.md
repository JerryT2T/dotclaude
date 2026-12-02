# Concept templates, part 45 of 55: Shared systems — final report panel, the review button

## Final Report Panel (continued)

### The review button — "Abweichungen vom Konzept zeigen"

Why: after a large concept the user iterated in rounds, pressed implement and
only got the closing page. What the build really looks like — and whether it
matches what the last round decided — was never shown. The button turns the
closing page back into a normal concept: **a new round "Umsetzung"** in the SAME
concept, with the same controls (annotate, iterate, implement), showing the
finished build on an example. Pressing it ships nothing and closes nothing; the
round tabs lead back to the closing page.

- **Placement.** `#review-btn` (`.fr-review`) sits in the report body, in
  `.fr-results` directly under "▶ Selbst ausprobieren" (and its `.fr-try-auth`
  line): trying the build and checking it against the concept belong together.
  A quiet outline button next to the filled try-it button, its own line. No
  floating chrome, no pulse. Hidden on a closed or frozen report (`data-closed`,
  `data-baked`: after the review round the old closing page is history) and while
  a submission runs (`body.concept-submitted`). A report written without it gets
  it from `wireReviewButton()` (§ Panel chrome JS).
- **Label says the result**, not the act: "Abweichungen vom Konzept zeigen"
  (`{{final.review}}`); the tooltip (`data-tip`, never `title`) says what the
  round contains.
- **Click** posts one `review` submission (`submitReview()`, the same transport
  and bookkeeping as `submitRefine()`: `/decisions`, `submission_id`, durable ack,
  dimmer, `_submittedAt` / `_submittedAction`, queued copy under the shared
  pending key on failure, sheet frozen meanwhile). Payload: `action: "review"`,
  `iteration` (the final report's round), plus the comments / pins the user
  already made. Claude authors the review round (`step5-update-page.md`
  § Review round); the bridge reloads the page into it.

```html
<button type="button" id="review-btn" class="fr-review" data-tip="{{final.review_tip}}">{{final.review}}</button>
```

CSS: `templates-panel-state-3.md` (`section[data-final-report] .fr-review`).

#### The review round — what Claude authors

Template: that of the **last round before the final report** — never the final
report's `free` (gate `review-template-switch`). When that round was a Full analysis
(`data-analysis="full"`), the review is a Full analysis too (gate `review-not-full`):
briefing (what was built, why, what to look at), one topic per area of the build,
the deviations and green findings as decisions inside those topics, details as
usual — never a bare note list. Section markers `data-review` and
`data-review-from="<final report round>"`, tab label "Umsetzung". Three kinds of
content, in this order:

1. **The build on an example** (`d-rev-data`). Real project data when the app runs
   locally (probe the dev server / run the build's own CLI on a real input and show
   the result); otherwise a fixture with a visible "Beispiel" badge
   (`<span class="rv-badge">Beispiel</span>`). Never present a fixture as real.
2. **Auto-notes — strictly every deviation** (`d-rev-expect`). Expected = the last
   concept round's decisions (`{name}-decisions.json` / the baked
   `#concept-decisions` of the round before the implement) **plus** the
   implementation plan. For every decision and every plan line compare the build;
   each difference (different value, missing, added, done another way) is ONE
   `<aside class="rv-note" data-review-note data-kind="deviation" data-expected="…" data-actual="…">`
   placed beside the thing it concerns, saying expected → actual in one line each.
   No deviation → no note, and one line "Wie entschieden umgesetzt" at the top.
   Not the important ones only: all.
3. **Green findings** (`d-rev-green`). Anything found on the way that no decision
   or plan line covered (an extra fix, a changed neighbour, a new file the user
   never saw): `<aside class="rv-note rv-green" data-review-note data-kind="finding">`
   with a green marker (`--success-color`, plus the word "Zusatz" so colour is
   never the only signal) AND its own decision
   `data-decision="rv-<slug>" data-decision-mode="single"` with the two options
   `keep` ("Behalten", recommended when harmless) and `revert` ("Zurückbauen").

```css
.rv-note { margin: .75rem 0; padding: .6rem .8rem; border-radius: .5rem; border-left: 4px solid var(--warning-color, #d29922); background: var(--panel-bg, #161b22); }
.rv-note.rv-green { border-left-color: var(--success-color, #3fb950); }
.rv-note.rv-green::before { content: "Zusatz"; display: inline-block; margin-right: .5rem; padding: 0 .4rem; border-radius: 999px; font-size: .75rem; font-weight: 600; color: var(--success-color, #3fb950); border: 1px solid currentColor; }
.rv-badge { display: inline-block; padding: 0 .4rem; border-radius: 999px; font-size: .75rem; border: 1px solid var(--border-color, #30363d); }
```

From the review round the user iterates or implements as in any round; `revert`
answers rewrite the affected code on implement and a new closing page follows.

