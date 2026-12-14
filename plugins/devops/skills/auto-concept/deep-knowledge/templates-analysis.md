# Concept templates, part 46 of 55: Template: analysis — Full + Lite contract, decision modes, collect

## Analysis presentation (Full + Lite) — engine fit

Analysis results and the decisions that follow from them are **not a fourth
template**. They are a content variant of the existing ones, so `decision`,
`free` and `design` stay byte-compatible and every payload branch, freeze,
bake and bridge path keeps working:

| Variant | Where it lives | Marker | Payload branch |
|---|---|---|---|
| **Full** | a whole round: `data-iteration-template="decision"` plus `data-analysis="full"` on the iteration section; **or, inside a design round, a view** (`section[data-view][data-view-kind="analysis"][data-analysis="full"]`) | `section[data-iteration][data-analysis="full"]` / `section[data-view][data-analysis="full"]` | `collectDecisionDecisions()` (every `[data-decision]`, mode-aware) / the design branch's view decisions |
| **Lite** | embedded, only in a `decision` / `free` round (never in a design round) | `[data-analysis="lite"]` | the host branch (free: appended) |

Rules of thumb (authoring guidance lives in `step1-templates.md`): a concept
whose content IS analysis results + decisions → Full. **An analysis inside a
design concept is always Full** (briefing, topics, right-hand rail, the same
chat flow as a standalone analysis page; the top bar shows one plain
"Analyse" segment, no dropdown, no count). A few questions that come up inside
a `decision` / `free` round (≤ 5) → Lite. More than 5 → Full. Gate A5d warns
on a Lite design view (`lite-in-design`).

**Wave status.** Wave 1 is the contract and the collect code; wave 2 (below,
§ Styling, § Engine UI) is the visual layer: the chat flow, the right rail, the
persistent composer, the decision-mode widgets and the `CONCEPT_VIZ` palette renderers.
The visual layer only enhances the authored markup — collect, bake, freeze and
the gate never depend on it.

## Markup contract

### Full

```html
<section data-iteration="1" data-iteration-template="decision" data-analysis="full" data-active>

  <!-- Briefing: eyebrow (the analysis title) -> huge potential number -> one claim sentence -> top-3 topic cards -> "N Fragen · Los geht's · ≈ X min". Required: what, why, potential; the why line is not shown under the hero (#1369), it stays for the gate. -->
  <section id="briefing" data-analysis-briefing data-nav-label="Briefing">
    <p data-briefing-what>1-2 sentences: what was analysed and found.</p>
    <p data-briefing-why>One sentence: why it matters now.</p>
    <div data-briefing-potential data-viz="kpi"
         data-viz-spec='{"value":"≈ 51 M","unit":"Tokens","label":"saved per month"}'>≈ 51 M Tokens</div>
    <!-- One chip per topic; data-share (0-100) is the topic's part of the potential
         and sets the thickness of its connector line. -->
    <a data-briefing-topic="t-cache" data-share="60">Cache</a>
    <a data-briefing-topic="t-hooks" data-share="40">Hooks</a>
    <p data-briefing-duration>≈ 6 min</p>
    <!-- L1: the overall analysis, reopenable after the briefing. -->
    <div data-alevel="1" data-title="Briefing">
      <div data-slot="short"><div data-viz="kpi" data-viz-spec='{"value":"≈ 51 M","unit":"Tokens"}'></div></div>
      <div data-slot="long">
        <div data-viz="bars" data-viz-spec='{"items":[{"label":"Cache","value":31},{"label":"Hooks","value":20}],"unit":"M"}'></div>
        <p>2-4 sentences.</p>
      </div>
    </div>
  </section>

  <!-- A topic (Themenfeld): 1–7 per Full, 3–7 questions each, title ≤ 5 words. -->
  <section id="t-cache" data-topic data-nav-label="Cache">
    <div data-alevel="2" data-title="Cache">
      <div data-slot="short">…</div>   <!-- L2 short = always the group's result -->
      <div data-slot="long">…</div>
    </div>

    <!-- One decision per stage. Section id = data-decision = data-nav-label's key. -->
    <section id="d-ttl" data-nav-label="Cache lifetime" data-decision="d-ttl" data-decision-mode="single"
             data-label="Cache lifetime" data-rec="short"
             data-rec-why="Measured: 80 % of hits happen within 10 min."
             data-applies-to="all hooks" data-finding="f-ttl">
      <p data-applies>Gilt für: alle Hooks</p>
      <p data-situation>Today 80 % of cache hits fall within 10 min, yet every entry lives 24 h.</p>
      <h3 data-question>How long may a cached answer live?</h3>
      <p data-context>Optional: one sentence about answering — a hint at the top of the answer block, never part of the finding.</p>
      <p data-stakes>Token use of every hook and how fresh their answers are.</p>
      <div data-options>
        <label data-opt="short" data-recommended>
          <input type="radio" name="dm-d-ttl" value="short" checked>
          <span data-opt-label>Expire after 10 minutes</span>
          <span data-opt-consequence>Saves ≈ 31 M tokens, answers stay fresh.</span>
        </label>
        <label data-opt="long">
          <input type="radio" name="dm-d-ttl" value="long">
          <span data-opt-label>Keep for a day</span>
          <span data-opt-consequence>Saves more, but stale answers are possible.</span>
        </label>
        <label data-opt="none">…</label>
      </div>
      <textarea data-comment="d-ttl-note" placeholder="Note (optional)"></textarea>
      <input type="hidden" name="dm-d-ttl-none" value="">      <!-- "1" = "Keine passt", the note is the answer (the engine adds it when missing) -->
      <input type="hidden" name="dm-d-ttl-hes" value="">       <!-- hesitation record {ms,revisits,median[,sharpen]} written by the engine -->
      <input type="hidden" name="dm-d-ttl-touched" value="">   <!-- "1" once the stage was open ≥ 3 s or edited -->
      <input type="hidden" name="dm-d-ttl-issue" value="">     <!-- "1" = "Als Issue anlegen" -->
      <input type="hidden" name="dm-d-ttl-epic" value="">      <!-- optional epic name for that issue -->
      <!-- L3: the finding this decision rests on (the first chat message: tab "Befund"; a [data-example] makes the second tab "Beispiel"). -->
      <div data-alevel="3" data-title="Cache lifetime">
        <div data-slot="short">…</div>
        <div data-slot="long">
          <div data-viz="bar" data-viz-spec='{"value":80,"max":100,"label":"hits within 10 min","unit":"%"}'></div>
          <p>Prose joins data-situation into ONE block of at most 3 lines, shown above the display.</p>
        </div>
        <!-- Beispiel: a concrete case from the real application (screen excerpt / code / transcript); a diagram only when there is nothing visual. -->
        <div data-example><pre>…</pre></div>
      </div>
    </section>
  </section>
</section>
```

Attribute reference:

| Attribute | On | Meaning |
|---|---|---|
| `data-analysis="full\|lite"` | iteration section (Full) / any container or view (Lite) | variant marker; the gate and the engine key on it |
| `data-analysis-briefing` | one `section` per Full | the briefing screen; REQUIRED children `data-briefing-what`, `data-briefing-why`, `data-briefing-potential` (non-empty) |
| `data-briefing-topic="<topic id>"` + `data-share` | `a` in the briefing | connector target of the "Striche und Verbindungen"; share of the potential in % |
| `data-briefing-duration` | briefing | the time the bar names beside "Los geht's" |
| `data-topic` | `section[id][data-nav-label]` | a Themenfeld; 1–7 per Full, 3–7 questions each, title ≤ 5 words (gate warns outside) |
| `data-alevel="1\|2\|3"` + `data-title` | block | analysis level: 1 briefing/overall, 2 topic, 3 this decision. `data-title` equals the rail / topic-page name exactly. Lite has L1 + L3 only. The stage shows ONE level as its first message (brief → L1, topic → L2, decision → L3, falling back to L2, then L1) |
| `data-slot="short\|long"` | child of a level | short = 1 sentence + KPI or mini graphic (formatted text only when there is no number); long = one palette display; its prose is merged with `data-situation` into ONE text block (L3 finding: ≤ 3 lines / 220 characters) shown ABOVE the display, never below it; never scrolls |
| `data-example` | inside a level (next to / inside the long slot) | the "Beispiel" tab of the finding message: a concrete case from the real application; required at L3 whenever something visible exists (gate A12) |
| `data-ui-ok="<why>"` | decision | waives gate A13 (`analysis-ui-question`: an analysis view of a design round must not ask about the UI of the round's variants) for a false positive; the reason is the value and is required |
| `data-no-example="<why>"` | decision | opt-out of the L3 example when nothing visible exists (pure strategy, budget); the reason is the value |
| `data-opt-preview` | inside an option | optional "So sähe das aus" line of that option |
| `data-viz="<type>"` + `data-viz-spec='<json>'` | any element in a slot | palette display (below) |
| `data-decision="<id>"` + `data-decision-mode` | the decision element | id (`[a-z0-9_-]+`) and mode (below). It is also `section[id][data-nav-label]` in Full so the TOC lists it |
| `data-label` | decision | the rail tooltip / closing name |
| `data-rec` | decision | recommended option, ALWAYS preselected (value shapes below) |
| `data-rec-why` | decision | the reason, shown in the ★ tooltip |
| `data-applies-to` | decision | "Gilt für" text; the visible quiet line carries `data-applies` — the engine shows it above the question, not in the finding |
| `data-finding="<id>"` | decision | the finding it rests on (the L3 block inside) |
| `data-finding-quant="true\|false"` | decision | overrides the gate's guess whether the finding is quantitative |
| `data-situation` | inside a decision | Ausgangslage: 1–2 sentences above the question, what the analysis found for it (gate A9 warns when missing) |
| `data-stakes` | inside a decision | optional "Davon hängt ab" line below the context, ≤ 90 characters (gate A10) |
| `data-question`, `data-context`, `data-options`, `data-opt`, `data-opt-label`, `data-opt-consequence`, `data-recommended` | inside a decision | question (a real question, ≤ 100 characters), one answering hint (answer block, never in the finding), answer rows (outcome verb + consequence line), the ★ option |

### Lite

```html
<!-- Only in a decision / free round: the section directly in the body
     (a design round embeds a Full analysis view instead, see above). -->
<section id="q-sync" data-analysis="lite" data-nav-label="Quick questions">
  <div data-alevel="1" data-title="Quick questions">…</div>          <!-- optional overall -->
  <section id="q1" data-nav-label="Sync" data-decision="q1" data-decision-mode="yesnoalt"
           data-label="Sync" data-rec="yes" data-rec-why="…" data-applies-to="…">…</section>
</section>
```

Lite is the same chat flow without topic pages and without an empty start
stage: it opens on its first question, L1 + L3, progress dots, ≤ 5 decisions.
It never lives in a design round: there the analysis is a Full view (below).

### Full inside a design round

Such a view is the same page as a standalone analysis, not a stripped copy: same
backdrop, and every stage (not only the briefing) clears the fixed variant bar. A
change to the analysis page is checked in both places. Messages held back by the
reading pace always show that more is coming (typing dots).

```html
<section data-view="analysis" data-view-kind="analysis" data-analysis="full" data-nav-label="Analysis" hidden>
  <section data-analysis-briefing>…</section>   <!-- exactly the Full markup above -->
  <section id="t1" data-topic data-nav-label="…">…</section>
</section>
```

The markup is the Full contract unchanged (briefing, topics, decisions,
`data-alevel`); only the host differs: a `section[data-view]` instead of the
iteration section. The engine boots every top-level `[data-analysis]`
(`conceptAnalysis.init`), so the view becomes the full chat flow with
briefing, topic pages and right rail. The view's decisions are collected by
the design branch's view-decision loop, which dispatches mode-aware decisions
to `collectModeDecision()` below. Several analysis views are allowed; the top
bar still shows one "Analyse" segment that opens the next open one.

## Decision modes

Twelve modes (seven classic, five Phase-2 forms in § Phase 2 answer forms), one typed value each. A decision WITHOUT `data-decision-mode`
is the legacy include/discard bi-state (`§ Bi-State Variant Evaluation`) and
keeps its `evaluation` payload untouched.

| Mode | When Claude uses it | Control convention (inside the decision) | `data-rec` | `value` |
|---|---|---|---|---|
| `single` | one answer out of 2-5 content alternatives | `input[type=radio][name="dm-{id}"][value="{opt}"]` | option id | option id (string) |
| `multi` | several of a list apply | `input[type=checkbox][name="dm-{id}.{opt}"]` per option | space-separated option ids | option ids in document order (string[]) |
| `yesnoalt` | a proposal that can be accepted, refused, or answered differently | radios `dm-{id}` with values `yes` `no` `alt`, plus `input[type=text][name="dm-{id}-alt"]` | `yes` \| `no` \| `alt` | `{ answer, alt }` — `alt` only for `answer: "alt"` |
| `slider` | a quantity / threshold on a scale | `input[type=range][name="dm-{id}"][min][max][step][value]`; `data-unit` on the decision | number | number (`null` when empty) |
| `order` | a priority or sequence | `input[type=hidden][name="dm-{id}"]` = comma-joined ids; the sortable list is rendered from it | comma-joined ids | ids in the chosen order (string[]) |
| `verify` | Claude states something and the user confirms it | radios `dm-{id}` values `ok` `partial` `wrong`, plus `input[name="dm-{id}-fix"]` | verdict | verdict string; the correction in entry `fix` |
| \`picture\` / \`compare\` / \`chain\` / \`place\` | seen, compared, routed, located — see § Phase 2 answer forms | radios \`dm-{id}\` like \`single\`, with media / cells / steps / slots inside the options | option id | option id (string) |
| \`points\` | a budget split over 2-8 items | hidden \`dm-{id}.{item}\` per item (0-8 points) | \`item:points\` pairs | \`{ item: points }\` |
| \`wording\` | a name / phrasing, with suggestions | radios `dm-{id}` with the suggestion ids (+ `custom`), each `data-text="…"`; `input[type=text][name="dm-{id}-text"]` for `custom` | suggestion id | the final wording (string); entry `choice` = suggestion id or `custom` |

Label rules for options: outcome verbs, no polarity-only labels ("An" /
"Aus"), no double negation, one consequence line per option
(`data-opt-consequence`). Timing is never a decision (default: implement
now); the discreet "Als Issue anlegen (ggf. mit Epic)" link sets
`dm-{id}-issue` (and `dm-{id}-epic`).

Common to every decision:

- ONE note: `<textarea data-comment="{id}-note">` is the storage target of the persistent composer at the bottom of the stage (the engine hides the textarea; briefing, topic page and closing get a hidden note of their own). The composer carries no tag or label: a sent note becomes a chat message of the open stage and stays there (only "Keine passt" also moves on), so it is tied to its question and finding by where it sits.
- "Keine passt? Schreib deine Antwort unten ins Notizfeld." (every mode but `slider` / `order` / `points`): a text link under the answer block; sets `dm-{id}-none` = `"1"`, clears the pick and focuses the composer. Payload `none: true`, `value` empty, `deviates: true` — the note carries the answer.
- `dm-{id}-touched` (hidden): `""` until the stage was open ≥ 3 s or the user changed something, then `"1"`. A decision whose value is `""` stays **untouched**: the payload says so and the review lists it last.
- The recommendation is the preselection: the markup ships the `data-rec` option checked / the slider at the value / the order as recommended. A user who only presses "Weiter" after ≥ 3 s has decided "keep the recommendation".

## Payload

`collectDecisionDecisions()` (and the design / free branches for embedded
Lite) emit, per mode-aware decision (the legacy bi-state keeps
`{ id, label, evaluation, note }`):

```json
{ "id": "d-ttl", "label": "Cache lifetime", "mode": "single", "value": "short",
  "rec": "short", "deviates": false, "untouched": false, "note": "",
  "appliesTo": "all hooks", "finding": "f-ttl", "issue": false, "epic": "", "none": false,
  "hesitation": { "ms": 4200, "noteWords": 0, "revisits": 0, "flagged": false } }
```

`value` per mode: `single` `"opt"` · `multi` `["a","c"]` · `yesnoalt`
`{"answer":"alt","alt":"text"}` · `slider` `42` · `order` `["b","a","c"]` ·
`verify` `"partial"` (+ `"fix":"…"`) · `wording` `"Final text"` (+
`"choice":"s2"` or `"custom"`). `deviates` is `value !== rec` after
normalisation; `untouched` is `touched !== "1"`. In a design round the entry
also carries `view` (and `design` for a view tied to a variant). Untouched
decisions are still reported with their preselected value — Claude treats them
as "not looked at", not as "agreed".

**Hesitation.** `hesitation.ms` is the dwell on the decision, counted only while
the stage is visible AND the window focused (timestamps, back-and-forth
summed); `noteWords` the words of the note;
`revisits` the returns to the stage plus every change of the answer after the
first. `flagged` is true only when BOTH dwell > 2× the median of this
analysis and ≥ 20 s AND ≥ 2 revisits/changes — and never for a decision the user
already clarified themselves: an own note > 12 words or an own answer ("Keine
passt", custom wording, own alternative, fix text) (`hesitationFlag()` below). The closing preset its "Nachschärfen" toggles from
it; the user's toggle (`sharpen`) overrides the rule. Consumers: `step5-process.md`
§ Hesitation signal.

**Bake / freeze.** Every value above lives in a named form control, so the
existing machinery carries it: `collectAllFormFields` ships it in `allFields`,
`concept-build.js bake` writes it back (radio `checked`, checkbox `checked`,
text / hidden / range `value`, textarea body) and `freeze` disables the
controls. When a payload has `decisions[]` with modes but no matching
`allFields` keys, `bake` derives the control values from the typed
`decisions[]` (`modeFields()` in `scripts/concept-build.js`); `allFields` wins
where both name a key. A frozen round therefore renders its answers exactly as
submitted.

## Collect (engine code)

`collectModeDecision(el)` is the single reader of the control convention above;
the three payload branches call it (`typeof collectModeDecision === 'function'`
guarded, so an older page is unaffected).

```javascript
function collectModeDecision(el) {
  const id = el.dataset.decision;
  const mode = el.dataset.decisionMode;
  const n = 'dm-' + id;
  const ctl = [...el.querySelectorAll('input, textarea, select')];
  const named = name => ctl.filter(c => (c.name || '') === name);
  const text = name => { const c = named(name)[0]; return c ? String(c.value || '').trim() : ''; };
  const picked = name => named(name).find(c => c.type === 'radio' && c.checked) || null;
  const noteId = id + '-note';
  const noteEl = el.querySelector('[data-comment="' + noteId + '"]')
    || (el.parentElement && el.parentElement.querySelector('[data-comment="' + noteId + '"]'));
  const rec = (el.dataset.rec || '').trim();
  const entry = { id, label: el.dataset.label || id, mode };
  let deviates = false;
  if (mode === 'multi') {
    const ids = ctl.filter(c => c.type === 'checkbox' && (c.name || '').indexOf(n + '.') === 0 && c.checked)
      .map(c => c.name.slice(n.length + 1));
    entry.value = ids;
    deviates = ids.slice().sort().join(' ') !== rec.split(/\s+/).filter(Boolean).sort().join(' ');
  } else if (mode === 'yesnoalt') {
    const p = picked(n);
    const answer = p ? p.value : '';
    entry.value = { answer, alt: answer === 'alt' ? text(n + '-alt') : '' };
    deviates = answer !== rec;
  } else if (mode === 'slider') {
    const raw = text(n);
    const num = raw === '' ? NaN : Number(raw);
    entry.value = Number.isFinite(num) ? num : null;
    deviates = entry.value !== Number(rec);
  } else if (mode === 'order') {
    const ids = text(n).split(',').map(s => s.trim()).filter(Boolean);
    entry.value = ids;
    deviates = ids.join(',') !== rec.replace(/\s+/g, '');
  } else if (mode === 'points') {
    const pts = {};
    ctl.filter(c => (c.name || '').indexOf(n + '.') === 0).forEach(c => { pts[c.name.slice(n.length + 1)] = Math.max(0, Math.round(Number(c.value) || 0)); });
    entry.value = pts;
    const want = {};
    rec.split(/[\s,]+/).filter(Boolean).forEach(t => { const k = t.split(':'); want[k[0]] = Math.max(0, Math.round(Number(k[1]) || 0)); });
    deviates = Object.keys(pts).concat(Object.keys(want)).some(k => (pts[k] || 0) !== (want[k] || 0));
  } else if (mode === 'verify') {
    const p = picked(n);
    entry.value = p ? p.value : '';
    entry.fix = text(n + '-fix');
    deviates = entry.value !== rec;
  } else if (mode === 'wording') {
    const p = picked(n);
    const choice = p ? p.value : '';
    entry.choice = choice;
    entry.value = choice === 'custom' ? text(n + '-text') : (p ? (p.dataset.text || '').trim() : '');
    deviates = choice !== rec;
  } else {
    const p = picked(n);
    entry.value = p ? p.value : '';
    deviates = entry.value !== rec;
  }
  entry.rec = rec;
  entry.deviates = deviates;
  entry.none = text(n + '-none') === '1';
  if (entry.none) { entry.value = mode === 'multi' ? [] : mode === 'points' ? {} : ''; entry.deviates = true; }
  entry.untouched = text(n + '-touched') !== '1';
  entry.note = ((noteEl && noteEl.value) || '').replace(/\u2063[a-z0-9]+/g, '').trim();   // drop the message-attachment markers
  entry.appliesTo = el.dataset.appliesTo || '';
  entry.finding = el.dataset.finding || '';
  entry.issue = text(n + '-issue') === '1';
  entry.epic = text(n + '-epic');
  // Hesitation: the page writes { ms, revisits, median[, sharpen] } into dm-{id}-hes.
  let hs = {};
  try { hs = JSON.parse(text(n + '-hes') || '{}') || {}; } catch (e) { hs = {}; }
  const hz = { own: typeof ownAnswer === 'function' && ownAnswer(entry), ms: Math.max(0, Math.round(Number(hs.ms) || 0)), noteWords: typeof noteWordCount === 'function' ? noteWordCount(entry.note) : String(entry.note).split(/\s+/).filter(Boolean).length, revisits: Math.max(0, Math.round(Number(hs.revisits) || 0)), flagged: false };
  hz.flagged = typeof hs.sharpen === 'boolean' ? hs.sharpen : (typeof hesitationFlag === 'function' && hesitationFlag(hz, Number(hs.median) || 0));
  entry.hesitation = hz;
  return entry;
}

/** Words of a note. */
function noteWordCount(note) {
  return String(note || '').split(/\s+/).filter(Boolean).length;
}

/** An answer the user wrote or chose themselves: "Keine passt", custom wording, an own alternative (yesnoalt), a fix text (verify). */
function ownAnswer(entry) {
  if (!entry) return false;
  if (entry.none || entry.choice === 'custom') return true;
  const v = entry.value;
  if (entry.mode === 'yesnoalt' && v && v.answer === 'alt' && String(v.alt || '').trim()) return true;
  return entry.mode === 'verify' && !!String(entry.fix || '').trim();
}

/** Hesitation flag. An own note (> 12 words) or an own answer counts as clarified - never flagged (the user already
 *  dealt with it there). Otherwise BOTH of: dwell over 2x the analysis median and >= 20 s, AND >= 2 revisits / changes. */
function hesitationFlag(hz, medianMs) {
  if (hz.own || hz.noteWords > 12) return false;
  const slow = hz.ms >= 20000 && hz.ms > 2 * (medianMs || 0);
  const back = hz.revisits >= 2;
  return slow && back;
}

/** One entry per simulator (data-viz="sim"): its control values and the outputs they give. State is the hidden dm-{simId}.{ctl} inputs. */
function collectSimStates(scope) {
  const root = scope || document, seen = {}, out = [];
  if (!window.CONCEPT_SIM) return out;
  root.querySelectorAll('[data-viz="sim"][data-sim]').forEach(el => {
    const id = el.getAttribute('data-sim');
    if (seen[id]) return;
    seen[id] = 1;
    try {
      const st = window.CONCEPT_SIM.state(JSON.parse(el.getAttribute('data-viz-spec')), id, el.closest('section[data-iteration]') || root);
      out.push({ id, label: el.dataset.label || id, mode: 'sim', value: { controls: st.controls, outputs: st.outputs }, rec: '', deviates: false, none: false, untouched: !st.moved });
    } catch (e) { /* a broken spec shows its text and has no state */ }
  });
  return out;
}

function collectModeDecisions(scope) {
  if (window.conceptAnalysis && typeof window.conceptAnalysis.flush === 'function') window.conceptAnalysis.flush();
  return [...(scope || document).querySelectorAll('[data-decision][data-decision-mode]')].map(collectModeDecision).concat(typeof collectSimStates === 'function' ? collectSimStates(scope) : []);
}
```

## Display palette (`data-viz`)

Every graphic is `data-viz="<type>"` plus `data-viz-spec='<json>'` and is
rendered by a registry function — `window.CONCEPT_VIZ[type](el, spec, ctx)`
with `ctx = { size: "short" | "long" }` — never hand-drawn per concept. An
unknown type or an unparsable spec renders `spec.text` as formatted text (the
one pure text type, `data-viz="text"`), so a page never shows an empty slot.
The gate treats `text` as "no visual".

Core types every engine build must provide (the full ≥ 30 type catalogue with
"Nimm sie, wenn …" / "Nicht, wenn …" lines is authored in the palette guide):

| Type | Spec |
|---|---|
| `text` | `{ "text": "…" }` |
| `kpi` | `{ "value": "≈ 51 M", "unit": "Tokens", "label": "…", "delta": "-12 %" }` |
| `bar` | `{ "value": 80, "max": 100, "unit": "%", "label": "…" }` |
| `bars` | `{ "items": [ { "label": "…", "value": 31 } ], "unit": "M" }` |
| `spark` | `{ "points": [3, 5, 4, 8], "label": "…" }` |
| `donut` | `{ "parts": [ { "label": "…", "value": 60 } ] }` |
| `compare` | `{ "before": { "label": "…", "value": 10 }, "after": { "label": "…", "value": 4 }, "unit": "s" }` |
| `flow` | `{ "steps": [ { "label": "…", "value": "…" } ] }` |
| `sim` | simulator, below |

### `sim` — a simulator for a mechanic, a model, a cause-and-effect system

Core type, not a decision mode: it has no `data-decision`, no `data-rec`, no answer
to preselect. The reader moves controls, watches the outputs change and answers in
the round note or the few text decisions next to it.

```html
<div data-viz="sim" data-sim="pips" data-label="Pip model" data-viz-spec='{
  "text": "Pips per component; outputs follow the formulas shown.",
  "controls": [
    { "id": "em", "label": "EM", "type": "steps", "min": 0, "max": 4, "value": 2, "group": "Pips" },
    { "id": "cool", "label": "Cooling", "type": "steps", "min": 0, "max": 4, "value": 2, "group": "Pips" },
    { "id": "boost", "label": "Boost", "type": "range", "min": 0, "max": 100, "step": 5, "value": 50 }
  ],
  "consts": { "base": 10 },
  "outputs": [
    { "id": "heat", "label": "Heat", "unit": "/s", "formula": "base * (1 + em) - cool * 3", "tags": ["HUD", "Overheat"] },
    { "id": "dps", "label": "Damage", "unit": "DPS", "formula": "heat * 2 + boost / 10" }
  ],
  "bar": { "output": "heat", "max": 60, "label": "Heat" },
  "budget": { "total": 6, "controls": ["em", "cool"] }
}'>The simulator needs JavaScript.</div>
```

| Key | Meaning |
|---|---|
| `data-sim` | simulator id (letters, digits, `_`; unique on the round), names the state `dm-{simId}.{ctl}` |
| `text` | one line of context, shown as plain text |
| `controls[]` | `id` (letters, digits, `_`), `label`, `type` `steps` (pips, integer, at most 12 wide) or `range` (`step`), `min`, `max`, `value` (the default), optional `group` (a heading over neighbouring controls). At most 12 |
| `consts` | named numbers a formula may read, shown under the outputs |
| `outputs[]` | `id`, `label`, `unit`, `formula`, `tags` (where the value surfaces), `delta` (default true: the live change against the defaults). At most 12; evaluated in order, a formula may read controls, consts and EARLIER outputs |
| `bar` | `{ "output", "max", "label" }`: a meter for one output |
| `budget` | `{ "total", "controls": [ids of steps controls] }`: their sum never exceeds `total`; a click over it is refused |

**Formulas** are data, never code. Grammar: numbers, known ids, `+ - * / ^`, unary minus,
parentheses and `min max abs round floor ceil sqrt clamp(x, lo, hi)`; at most 240
characters, 160 tokens, 20 levels. An unknown id, an unknown function, any other
character or a name such as `constructor` / `__proto__` makes the whole spec invalid
(the page shows `text` instead, and the gate fails it, A14). A division by zero or any
non-finite result shows as a dash. The formula of every output stays visible under its
value, so a wrong model can be spotted.

**State** lives in hidden `dm-{simId}.{ctl}` inputs on the round's section. Author one `<input type="hidden" name="dm-{simId}.{ctl}" value="{default}">` per control in the round (the bake writes the answers into the fragment's named inputs, so without them a frozen round loses the values; gate A15 `sim-state-inputs`), and give the sim id the round prefix (`r3_pips`: ids repeat across rounds otherwise). They persist
by name (`templates-persistence.md`), ship in `allFields` and are read by
`collectSimStates()` (entry `mode: "sim"`, `value: { controls, outputs }`). The sim is
authored once. **Default: the topic's L2 long slot** (`data-alevel="2"` →
`data-slot="long"`; the topic page draws a clone as its graphic); only without a
topic, in the round body. The clone reuses the same hidden inputs, so no copy of the state exists.
Every text goes in through `textContent`. Controls are labelled buttons / range
inputs (arrow keys move the pips); the outputs are an `aria-live="polite"` region.
Stamp the round `data-topic-kind="mechanic"` when the topic is a mechanic (round-1
rule: `step1-templates.md` § 1b · Mechanic topics).

## Phase 2 answer forms

Five more modes. All sit in the same answer block (raised surface, rows or
cards, ★ Empfohlen on the recommendation, recommendation preselected, "Keine
passt?" link, hesitation tracking) and use the control convention of the
table above; four of them are plain radio decisions, so collect, bake, freeze
and the gate's preselection check treat them like `single`.

```html
<!-- picture: 2-4 images; a sketch (inline SVG) or a real excerpt (img / pre). Never variant prototyping. -->
<div data-options>
  <label data-opt="flat"><input type="radio" name="dm-d-x" value="flat" checked>
    <span data-opt-media><svg viewBox="0 0 160 90">…</svg></span>
    <span data-opt-label>Flat list</span><span data-opt-consequence>One line per hook.</span></label>
  <label data-opt="real"><input type="radio" name="dm-d-x" value="real">
    <span data-opt-media><pre>real excerpt of the app</pre></span>…</label>
</div>

<!-- compare: max 3 options x 3 criteria; the option is the column, a cell is one criterion -->
<label data-opt="a"><input type="radio" name="dm-d-x" value="a">
  <span data-opt-label>Cache</span>
  <span data-opt-cell data-crit="Tokens">-31 M</span>
  <span data-opt-cell data-crit="Freshness">10 min</span></label>

<!-- chain: every option is one route; its steps render as a chain -->
<label data-opt="r1"><input type="radio" name="dm-d-x" value="r1">
  <span data-opt-label>Via the bridge</span>
  <ol data-opt-steps><li>Hook</li><li data-step-new>Bridge</li><li>Tool</li></ol></label>

<!-- place: a sketch with slots AND the list; both select the same value -->
<div data-place-sketch><svg viewBox="0 0 200 120">
  <rect data-slot-for="top" x="10" y="8" width="180" height="26"/>
  <rect data-slot-for="side" x="10" y="42" width="48" height="70"/></svg></div>
<div data-options> …radios with the same ids (top, side)… </div>

<!-- points: one hidden input per item, its preset = the recommendation -->
<div data-options>
  <div data-opt="speed"><span data-opt-label>Speed</span><span data-opt-consequence>…</span>
    <input type="hidden" name="dm-d-x.speed" value="5"></div> …
</div>
```

| Mode | `data-rec` | `value` | Engine |
|---|---|---|---|
| `picture` | option id | option id | cards in a grid; media above the label |
| `compare` | option id | option id | the options become columns; `data-crit` names the row. Gate warns above 3 options or 3 cells |
| `chain` | route id | route id | `[data-opt-steps]` renders as arrow-linked steps; `data-step-new` marks a new step |
| `place` | slot id | slot id | `[data-slot-for="<opt id>"]` on the sketch selects the radio; the list row and the slot highlight each other |
| `points` | `item:points` pairs, space separated (`speed:5 cost:3 risk:2 reach:3`) | `{ "speed": 5, "cost": 3, … }` (0 for unspent) | buttons 1 · 2 · 3 · 5 · 8 per item (click again = 0); budget `pointsBudget(n) = 3n + 1` (2 → 7, 3 → 10, **4 → 13**, 5 → 16); a live "Übrig: x von y" line; a step that would exceed the budget is disabled |

`points` has no "Keine passt" link (the value is always an answer) and its
inputs are named `dm-{id}.{item}`; the recommendation preset must be on
Fibonacci steps and within the budget (gate error `decision-preselect`).
Gate warnings: `picture-count` (not 2–4), `picture-media` (option without
`[data-opt-media]`), `compare-size` (> 3 × 3), `chain-steps` (route without
`[data-opt-steps]`), `place-sketch` / `place-slot` (no sketch, or a slot that
names no option), `points-count` (not 2–8 items).

**Slider live consequences.** `data-stops='[{"at":4,"text":"…"},{"at":8,"text":"…"}]'`
on a slider decision: the line under the scale shows the text of the last stop
at or below the value (the first stop below the first). The ★ marker stays.

**"Davon hängt ab".** The one-line `data-stakes` of the fixed-height question
message carries the full text as its tooltip.

**Closing → next analysis.** A Full closing offers "Continue with: …" only when
another analysis follows on the same page and is visible (document order); the
link opens that analysis at its first stage. No such analysis, no link. (The
design round's question views are no entries of the analysis; they are not
linked.)

**Engine safety nets.** Missing `dm-{id}-none` / `-hes` hidden inputs and a
missing `{id}-note` textarea are added by the engine; `concept-build.js bake`
injects `-none` / `-hes` into a fragment that lacks them, so `none: true` and
the hesitation survive the freeze. Author them anyway (gate warning
`decision-note`); a Lite round needs an `id` (gate warning `lite-id`).
