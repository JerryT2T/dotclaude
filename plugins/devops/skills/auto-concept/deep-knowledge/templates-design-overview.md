# Concept templates, part 17 of 55: Template: design — variant overview JS

## Variant overview JS — `wireDesignOverview()`

The engine half of § Variant overview (≥2 designs). `buildDesignUI()` calls
`buildDesignOverview()` on every (re)build of a round's chrome; every
`show*()` of § Layout JS ends in `updateDesignChrome()`; `restoreState()`
ends in `refreshDesignOverview()`. Below two designs `buildDesignOverview()`
removes what it built, puts `#anno-toggle` back where the markup put it and
returns — the single-design page is untouched.

- **Engine store.** The favourite and the user pins of the LIVE round live in
  one hidden `textarea#design-ov-store[data-engine-store="design-overview"]`
  inside `section[data-iteration][data-active]`, holding
  `{"favorite": id|null, "pins": [...]}`. Being a textarea with an id, it is
  persisted by `saveState()` (`text:i{N}:design-ov-store`), mirrored to the
  bridge draft and restored by `restoreState()` like any note — exactly the
  path annotation answers take. It starts EMPTY (not `{}`), so a `saveState()`
  that runs before the restore cannot blank the stored value (the empty-value
  guard of § State Persistence), and every write stamps `data-touched`.
  `collectAllFormFields()` skips it (`data-engine-store`); the design branch
  of collectDecisions types it into `favorite` / `userPins`.
- **Frozen rounds** read the same two keys from the round's
  `data-frozen-feedback` blob (`favorite`, `userPins`, written by
  `concept-build.js bake`): the overlay star and the quick nav's ★ show the
  favourite, the pins render read-only, nothing can be changed.
- **Favourite only for alternatives.** ☆/★, `F`, the quick nav's ★ and the
  favourite dimming exist only while the iteration carries
  `data-design-set="alternatives"` (`favOn()`); unmarked or `topics` → no
  star anywhere and `designOverviewState().favorite` is always `null`.
- **Carousel.** The overview is one slide per design plus a trailing
  questions slide (`section[data-view]`s). The current slide sits large in
  the centre; its neighbours peek in cut off at the edges (`data-pos`
  `prev` / `next`) as plain bordered tiles — no cut-off preview, just the
  variant's icon (`.design-ov-side`: the quick-nav icon, no frame of its
  own), vertically centred just outside the hover chevron so the chevron
  points at it; the name shows under it on hover, wrapped, never cut. A
  click on a neighbour or `←` / `→` only turns the carousel (no ‹ ›
  buttons); the centre preview opens its design (click / `Enter` / `↓`) and
  glows on hover — it never scales, and the stage clips sideways only and
  keeps `--dz-ov-glow` free above and below, so the glow is never cut. The
  centre tile carries no badge: the quick nav highlights the centred variant
  (`data-ov-focus`, its pages stay folded, a small ▾ hints at them; the
  analysis tile highlights "Analyse"). Everything is sized from the viewport
  (CSS container units on the stage), so the overview never scrolls.
- **Pins on the overview.** Ctrl + click (or the armed pin button) on the
  centre preview places an own pin there (#887): the preview is an inert
  clone, so the spot is measured on the clone, the design opens on the
  previewed page and the note editor sits at the same place. In a phone or
  tablet view the hit element is looked up in the default frame instead (the
  layouts differ); where it cannot be shown there, a line says so.
- **Pins in device views** (#1426). Each frame hosts its own notes, percent
  of the frame's content, with `view` + `orient` on the pin; a note shows
  only where it was set.
- **Header = the eye only.** `#design-header` holds nothing but the
  annotation eye (`.design-header-eye`), bare and dimmed until pointed at —
  no breadcrumb, no back item, no title, no ★, no box. Back to the overview:
  the ☰ menu's "Übersicht" entry or `Esc`; the favourite shows as the quick
  nav's ★ and toggles with `F` / the overlay ☆.
- **Eye counter** (`#anno-eye-count`, § Annotation Layer JS): the automatic
  notes of the CURRENT page that are neither answered nor opened yet; the
  overview and question views own none and count 0.
- **Overlay** on the current preview: kicker `icon · N · name` (+ ☆/★) —
  N is the variant's Digit1-9 hotkey, shown the same way (`N · name`) in
  the quick nav chips and the ☰ variant rows — motto, the three traits.
  Semi-transparent at rest, opaque on hover / focus. Always bottom-left;
  `data-design-overlay` is deprecated and ignored. Tint from
  `data-design-overlay-tone="warm"`. The eye (`#anno-toggle`, top left)
  hides it with every other annotation; there is no separate
  overlay toggle. A NEW variant carries the "Neugedacht" chip; a variant
  CHANGED this round carries no extra line (the overview card is
  motto + traits only; user's call, 2026-11-02). `data-design-improved`
  still feeds the annotation bubbles. No chip for a changed variant.
- **Big cards, filled from inside.** The centred variant is always the big
  16:10 card (≈ 78 % of the stage width), framed and rounded, its
  neighbours peeking in at the edges — never a preview that covers the
  whole stage (an earlier "bleed" turned every full-app round into a
  fullscreen picture and lost the cards; user note, Kleingarten concept
  round 2). Inside the card the clone is scaled by what it shows
  (`fitPreviews()`, `data-fit` on the preview): a **full-app screen**
  (content ≥ 700 of the 1000px virtual width) is **cover**-scaled — it
  fills the card edge to edge, centred, capped at 2.5× — while a narrower
  widget or phone mock is **contain**-scaled (whole, centred, up to 2.5×).
  The card takes the design's own computed background (colour + image,
  first non-transparent from the screen up), so the area the clone does not
  reach reads as the app, not as a foreign panel.
- **Demo.** `data-ov-demo="<selector>"` (optional, on the design section):
  the slide zooms onto that element and loops `ov-demo-play` on it every few
  seconds instead of the full still (see views.md attribute table).
- **Two preview modes, both showing what differs.** (a) Full-app screen
  (`data-screen-fit="full"`): cover, edge to edge - and the engine pans to
  the DIFF BOX (elements whose tag + class + text another variant's first
  screen lacks, `diffBox()`) or the `data-ov-demo` element, clear of the
  bottom-left info card; never a top crop onto an empty hero / search bar.
  (b) Component / element: contained, scaled up to 4x so it fills >= 2/3 of
  the card. Console warnings: variants' previews identical, `data-ov-demo`
  matching nothing or the whole screen (then ignored), difference that
  cannot clear the info card. Authoring: the variants' difference belongs
  ABOVE THE FOLD of the first screen, away from the bottom-left corner.
- **Veil.** When that focus box (demo element or diff box, plus 14 px) covers
  under 55 % of the card, the preview gets `data-veil="true"` and
  `--dz-ov-fx/-fy/-fw/-fh`: the rest of the card is dimmed behind a feathered
  edge, so the difference reads at a glance (centre slide only).
- **Chip click / same digit.** The ACTIVE variant's quick-nav chip - and
  its own digit hotkey - turn to the next
  page of that design (last → first; a single-page design: back to the
  overview); the ▾ caret lists the pages; other chips switch the design.
- **Component vs view zoom (`data-ov-fit`).** Optional on the design
  section: `component` (one widget, not a whole app view) or `view`. The
  attribute wins; without it `fitPreviews()` measures — narrow tight content
  (< 700px of the 1000px canvas) that is not a phone / tablet device view
  (`data-viewports`, `[data-device]`) counts as a component. A component is
  scaled at most 1.5x, centred, and may stay smaller than the card; a view
  fills the card edge to edge.
- **Preview fit** is measured through no ancestor transform (`fitPreviews()`
  divides by the wrap's ancestor scale — a side card's rects read at its
  `scale(.74)` made the fit too large and cropped the real content).
- **Previews** are clones of each design's first screen (`prefixClone`-style
  id namespacing, every `data-comment` / `data-field` / `data-screen-link` /
  `data-tip` stripped, `inert`, inside `[data-device-clone]` so neither
  `saveState()` nor `collectAllFormFields()` sees a cloned control).
- **Quick-nav band.** The quick nav is centred; its `max-width` is measured
  against the eye's real right edge and the ☰ FAB on every render, so the
  two never overlap. Too little room → pages fold into the "2 / 7 ▾" chip,
  then (overview / view) the designs shrink to their icons.
- **"Analyse".** The analysis segment is one plain label (en "Analysis"):
  no dropdown, no count badge. A click opens the analysis (the next open one
  when there are several); the analysis itself is the Full page.
- **Hotkeys** never fire while focus is in a real text entry
  (`isConceptTextEntry()`, § Design JS — a focused dock button does not
  count); digits, arrows, `Enter` and `Tab` also work while the ☰ panel is
  open (`Esc` belongs to the panel then). No own-note arming while it is
  open. `Tab` advances the page only while nothing is focused, so the
  focus order stays reachable; `Shift`+`Tab` is never taken.

```javascript
(function wireDesignOverview() {
  const DESIGN_TEMPLATES = new Set(['design', 'prototype']);
  const hasDesign = DESIGN_TEMPLATES.has(document.documentElement.dataset.template || '')
    || !!document.querySelector('section[data-iteration][data-iteration-template="design"],'
                              + 'section[data-iteration][data-iteration-template="prototype"]');
  if (!hasDesign) return;

  const L = {
    overview: '{{design.overview}}', back: '{{design.overview_back}}',
    count: '{{design.overview_count}}', open: '{{design.overview_open}}',
    notes: '{{design.overview_notes}}', fav: '{{design.favorite}}',
    favBadge: '{{design.favorite_badge}}', favSet: '{{design.favorite_set}}',
    favUnset: '{{design.favorite_unset}}',
    hintSet: '{{design.favorite_hint_set}}', next: '{{design.next_screen}}',
    chNew: '{{design.change_new}}', chChanged: '{{design.change_changed}}',
    chSame: '{{design.change_same}}', chPreview: '{{design.change_preview}}',
    chDot: '{{design.change_dot}}',
    qLabel: '{{design.questions}}', qOpen: '{{design.questions_open}}',
    qProgress: '{{design.questions_progress}}', qAllDone: '{{design.questions_all_done}}',
    qSubmit: '{{design.questions_submit_hint}}', qJump: '{{design.questions_jump}}',
    qOpen1: '{{design.questions_open_one}}', qSubmit1: '{{design.questions_submit_hint_one}}',
    pagesOf: '{{design.pages_of}}',
    keysTitle: '{{design.keys_title}}', keysDesign: '{{design.keys_design}}',
    keysView: '{{design.keys_view}}', keysNext: '{{design.keys_next}}',
    keysRound: '{{design.keys_round}}', keysNotes: '{{design.keys_notes}}',
    keysViewport: '{{design.keys_viewport}}', keysMenu: '{{design.keys_menu}}',
    keysHide: '{{design.keys_hide}}', keysTheme: '{{design.keys_theme}}',
    keysPin: '{{design.keys_pin}}', keysClick: '{{design.keys_click}}',
    keysClose: '{{design.keys_close}}', ctrl: '{{design.key_ctrl}}',
    upinHint: '{{design.upin_hint}}', upinArm: '{{design.upin_arm}}',
    upinTap: '{{design.upin_tap_hint}}', upinPlaceholder: '{{design.upin_placeholder}}',
    upinKeys: '{{design.upin_keys}}', upinDelete: '{{design.upin_delete}}',
    upinLabel: '{{design.upin_label}}', upinOutside: '{{design.upin_outside}}',
    upinUnmapped: '{{design.upin_unmapped}}', upinShowDesktop: '{{design.upin_show_desktop}}',
    submit: '{{panel.submit_iterate}}',
    views: '{{design.nav_views_heading}}', anno: '{{anno.toggle_hide}}',
    prev: '{{design.overview_prev}}', nextDesign: '{{design.overview_next}}',
    countPlain: '{{design.overview_count_plain}}', overlay: '{{design.overview_overlay}}',
    keysCarousel: '{{design.keys_carousel}}', keysOverlay: '{{design.keys_overlay}}',
    space: '{{design.key_space}}', chRethought: '{{design.change_rethought}}',
    chImproved: '{{design.change_improved}}', keysDock: '{{design.keys_dock}}', keysDockNext: '{{design.keys_dock_next}}', keysDockClose: '{{design.keys_dock_close}}',
    keysLevel: '{{design.keys_level}}'
  };
  // Never the accent blue: the icons are drawn in it (one uniform tint), the
  // background must stay distinguishable (§ Variant overview — authoring).
  const PALETTE = ['#5f8b6a', '#e8622c', '#8250df', '#d29922', '#db61a2', '#1f9e89', '#b0563a', '#6e7781', '#c2408f'];
  const ICONS = {
    leaf: ['M5 21c0-9 6-15 15-16-1 9-7 15-16 16z', 'M5 21l8-8'],
    rocket: ['M9 15l-3-3 6-7c2-2 5-3 8-3 0 3-1 6-3 8l-7 6z', 'M5 15c-1 2-1 4-1 5 1 0 3 0 5-1', 'M15 9h.01'],
    gauge: ['M4 18a8 8 0 1 1 16 0', 'M12 18l4-6'],
    grid: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
    map: ['M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z', 'M9 4v14', 'M15 6v14'],
    cube: ['M12 3l8 4.5v9L12 21l-8-4.5v-9z', 'M12 12l8-4.5', 'M12 12v9', 'M12 12L4 7.5'],
    chart: ['M4 20V10', 'M10 20V4', 'M16 20v-7', 'M3 20h18'],
    bolt: ['M13 2L4 14h7l-1 8 9-12h-7z'],
    heart: ['M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z'],
    compass: ['M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z', 'M15.5 8.5l-2 5-5 2 2-5z'],
    layers: ['M12 3l9 5-9 5-9-5z', 'M3 13l9 5 9-5'],
    sparkles: ['M12 3l2 5 5 2-5 2-2 5-2-5-5-2 5-2z', 'M19 15l1 2 2 1-2 1-1 2-1-2-2-1 2-1z'],
    shield: ['M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z'],
    book: ['M4 5a2 2 0 0 1 2-2h14v16H6a2 2 0 0 0-2 2z', 'M4 19V5'],
    user: ['M12 12a4 4 0 1 0 0-8a4 4 0 1 0 0 8z', 'M4 21c0-4 4-6 8-6s8 2 8 6'],
    home: ['M3 11l9-8 9 8', 'M5 10v10h14V10'],
    sun: ['M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z', 'M12 2v2', 'M12 20v2', 'M2 12h2', 'M20 12h2', 'M5 5l1.5 1.5', 'M17.5 17.5L19 19', 'M5 19l1.5-1.5', 'M17.5 6.5L19 5'],
    moon: ['M20 14A8 8 0 1 1 10 4a6 6 0 0 0 10 10z'],
    flame: ['M12 22c4 0 7-3 7-7 0-5-5-7-5-12-3 2-5 5-5 8-1-1-2-2-2-4-2 2-2 5-2 8 0 4 3 7 7 7z'],
    palette: ['M12 3a9 9 0 1 0 0 18c1 0 2-1 2-2s-1-2 0-3 2 0 4 0 3-2 3-4c0-5-4-9-9-9z', 'M7.5 11.5h.01', 'M10 7.5h.01', 'M15 7.5h.01'],
    game: ['M6 9h12a4 4 0 0 1 0 8c-2 0-3-2-6-2s-4 2-6 2a4 4 0 0 1 0-8z', 'M8 11v4', 'M6 13h4', 'M15.5 12.5h.01', 'M17.5 14h.01'],
    list: ['M8 6h12', 'M8 12h12', 'M8 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
    question: ['M9 9a3 3 0 1 1 4 2.8c-.8.4-1 1-1 1.7V15', 'M12 18h.01'],
    pin: ['M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z', 'M12 10h.01']
  };
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SVG_TAGS = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect']);
  const SVG_ATTRS = new Set(['viewBox', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2',
    'width', 'height', 'points', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
    'transform', 'opacity', 'fill-rule', 'clip-rule']);
  const CLONE_STRIP = ['data-comment', 'data-field', 'data-annotation', 'data-screen-link', 'data-tip',
    'data-attachable', 'autofocus', 'tabindex', 'title', 'for', 'aria-controls', 'aria-describedby', 'aria-labelledby'];

  const body = document.body;
  // The page builds itself up in stages on load (CSS § Intro): content,
  // header, quick nav, then the FABs. The class goes again afterwards, so
  // a later tab switch or display toggle never replays it.
  // Staged entrance: the header islands, the quick nav and the FABs come LAST
  // and only on the very first open of this page in this browser (later
  // opens keep them in place); then the glow pulses once. A new round pulses
  // the glow too (see the round handler below).
  let firstOpen = true;
  try {
    const seenKey = 'concept-chrome-seen:' + location.pathname;
    firstOpen = !localStorage.getItem(seenKey);
    if (typeof _guardedSetItem === 'function') _guardedSetItem(seenKey, '1');
  } catch (e) { /* private mode: treat as first open, harmless */ }
  const pulseChromeGlow = () => {
    body.classList.add('chrome-glow');
    setTimeout(() => body.classList.remove('chrome-glow'), 3200);
  };
  window.pulseChromeGlow = pulseChromeGlow;
  body.classList.add('dz-intro');
  if (firstOpen) body.classList.add('dz-intro-first');
  setTimeout(() => {
    body.classList.remove('dz-intro', 'dz-intro-first');
    if (firstOpen) pulseChromeGlow();
  }, firstOpen ? 3000 : 2200);
  const header = document.getElementById('design-header');
  const quick = document.getElementById('design-quick');
  const hint = document.getElementById('upin-hint');
  const sheet = document.getElementById('design-keys');
  const annoToggle = document.getElementById('anno-toggle');
  const annoHome = annoToggle ? { parent: annoToggle.parentNode, next: annoToggle.nextSibling } : null;

  const visibleIteration = () => document.querySelector('section[data-iteration]:not([hidden])');
  const designsOf = it => (it ? [...it.querySelectorAll(':scope > section[data-design]')] : []);
  const viewsOf = it => (it ? [...it.querySelectorAll(':scope > section[data-view]')] : []);
  const overviewOf = it => (it ? it.querySelector(':scope > [data-design-overview]') : null);
  const isLive = it => !!(it && it.hasAttribute('data-active'));
  const activeDesignOf = it => (it ? it.querySelector(':scope > section[data-design][data-design-active="true"]') : null);
  const activeScreenOf = d => (d ? d.querySelector('section[data-screen][data-screen-active="true"]') : null);
  const mode = () => (body.dataset.overviewActive === 'true' ? 'overview'
    : body.dataset.viewActive === 'true' ? 'view' : 'design');
  const on = () => body.dataset.overview === 'true' && document.documentElement.dataset.template === 'design';

  function el(tag, cls, text) {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }
  function svgFromPaths(paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach(d => {
      const p = document.createElementNS(SVG_NS, 'path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    });
    return svg;
  }
  // An author-supplied inline <svg> is parsed as XML and rebuilt from an
  // allowlist — never inserted as markup: `dataset.designIcon` is the DECODED
  // attribute, so innerHTML would be a script sink on the concept page.
  function sanitizedSvg(raw) {
    let doc;
    try { doc = new DOMParser().parseFromString(raw, 'image/svg+xml'); } catch (e) { return null; }
    const root = doc && doc.documentElement;
    if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return null;
    const copy = src => {
      if (!SVG_TAGS.has(src.localName)) return null;
      const out = document.createElementNS(SVG_NS, src.localName);
      [...src.attributes].forEach(a => { if (SVG_ATTRS.has(a.name)) out.setAttribute(a.name, a.value); });
      [...src.children].forEach(c => { const k = copy(c); if (k) out.appendChild(k); });
      return out;
    };
    const svg = copy(root);
    if (!svg) return null;
    if (!svg.getAttribute('viewBox')) svg.setAttribute('viewBox', '0 0 24 24');
    if (!svg.getAttribute('fill')) svg.setAttribute('fill', 'none');
    if (!svg.getAttribute('stroke')) svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    return svg;
  }
  function iconEl(raw, opts = {}) {
    const span = el('span', 'dz-icon');
    span.setAttribute('aria-hidden', 'true');
    if (opts.size) span.dataset.size = opts.size;
    if (opts.kind) span.dataset.kind = opts.kind;
    if (opts.color) span.style.setProperty('--dz-color', opts.color);
    const v = String(raw || '').trim();
    if (ICONS[v]) span.appendChild(svgFromPaths(ICONS[v]));
    else if (/^<svg[\s>]/i.test(v)) {
      const svg = sanitizedSvg(v);
      if (svg) span.appendChild(svg); else span.appendChild(svgFromPaths(ICONS.grid));
    } else if (v) span.textContent = [...v].slice(0, 2).join('');
    else span.appendChild(svgFromPaths(ICONS.grid));
    return span;
  }
  // A variant is shown as number + name, never a letter: drop a leading letter marker
  // ("A · ", "B: ", "C - ") from existing pages; "A-Klasse" has no separator + space, so it stays.
  function variantName(raw, fallback) {
    const s = String(raw || '').trim();
    const t = s.replace(/^[A-Z]\s*[·:]\s*|^[A-Z]\s*[.\-–]\s+/, '').trim();
    return t || s || fallback;
  }
  function metaOf(d, idx) {
    const traits = String(d.dataset.designTraits || '').split('|').map(t => t.trim()).filter(Boolean).slice(0, 3);
    return {
      id: d.dataset.design,
      n: idx + 1,
      label: variantName(d.dataset.navLabel, d.dataset.design),
      motto: (d.dataset.designMotto || '').trim(),
      traits,
      icon: d.dataset.designIcon || '',
      color: (d.dataset.designColor || '').trim() || PALETTE[idx % PALETTE.length],
      // The card is ALWAYS bottom-left; `data-design-overlay` is deprecated
      // and ignored. Only the tint (`data-design-overlay-tone`) is authored.
      anchor: 'bl',
      tone: d.dataset.designOverlayTone === 'warm' ? 'warm' : '',
      improved: improvedPhrase(d.dataset.designImproved)
    };
  }
  // `data-design-improved`: a few words on what improved this round. Capped
  // so the line never outgrows the info box — cut at a word boundary.
  function improvedPhrase(raw) {
    const t = String(raw || '').replace(/\s+/g, ' ').trim();
    if (t.length <= 44) return t;
    const cut = t.slice(0, 44);
    const sp = cut.lastIndexOf(' ');
    return (sp > 20 ? cut.slice(0, sp) : cut).replace(/[\s,;:.–-]+$/, '') + '…';
  }
  // A view's short nav title — the layout's viewNavTitle() (§ Views
  // (optional) → Nav title); the full question stays in the tooltip.
  const viewTitle = v => (typeof window.viewNavTitle === 'function'
    ? window.viewNavTitle(v) : (v.dataset.navLabel || v.dataset.view));
  function setTip(node, label, key) {
    node.dataset.tip = label;
    node.dataset.tipTier = 'info';
    if (key) {
      node.dataset.tipKey = key;
      // ←|A → "ArrowLeft A": aria-keyshortcuts lists alternatives space-separated.
      const ARIA = { '←': 'ArrowLeft', '→': 'ArrowRight', '↑': 'ArrowUp', '↓': 'ArrowDown' };
      node.setAttribute('aria-keyshortcuts', key.replace('⇧', 'Shift').replace(L.ctrl, 'Control')
        .split('|').map(p => ARIA[p] || p).join(' '));
    }
  }
  // A control whose name is on screen gets no tooltip that repeats it
  // (ui-defaults: no tooltip that merely restates visible text): only its
  // hotkey, or no tooltip at all. Uniform per kind — every named
  // segment / page with a hotkey shows the keycap, every one without none.
  // The tooltip component needs a non-empty data-tip, so the label is an
  // invisible word joiner and data-tip-key-only marks the case (the tip then
  // reads "Hotkey: [key]", never a bare keycap).
  const KEY_ONLY = String.fromCharCode(0x2060);
  function keyTip(node, key) {
    delete node.dataset.tipKey;
    node.removeAttribute('aria-keyshortcuts');
    if (!key) { delete node.dataset.tip; delete node.dataset.tipKeyOnly; return; }
    setTip(node, KEY_ONLY, key);
    node.dataset.tipKeyOnly = 'true';
  }
  // Under 900px the quick nav shows icons only (CSS), so the name is no
  // longer on screen and goes back into the tooltip.
  const quickNarrow = () => !!(window.matchMedia && window.matchMedia('(max-width: 900px)').matches);

  // Quick-nav controls act on pointerdown, not on click. A click needs the
  // SAME node under pointerdown and pointerup, and the quick nav is rebuilt
  // (renderQuick: innerHTML = '') whenever a panel / dock closes or an
  // answer flips — a blur / change between the two events swallowed the
  // first click (the "needs two clicks" bug). The click listener stays for
  // the keyboard (Enter / Space on a focused button) and is skipped when
  // the pointerdown already acted.
  function press(node, fn) {
    let at = 0;
    node.addEventListener('pointerdown', e => {
      if (e.button > 0 || e.isPrimary === false) return;
      at = Date.now();
      fn(e);
    });
    node.addEventListener('click', e => {
      if (at && Date.now() - at < 900) { at = 0; return; }
      fn(e);
    });
  }
  const roman = n => (typeof window.romanNumeral === 'function' ? window.romanNumeral(n) : String(n));

  // ── Engine store: favourite + user pins ────────────────────────────────
  const EMPTY = () => ({ favorite: null, pins: [] });
  function storeOf(it) {
    return it ? it.querySelector(':scope > textarea[data-engine-store="design-overview"]') : null;
  }
  function ensureStore(it) {
    if (!isLive(it) || storeOf(it)) return;
    const ta = document.createElement('textarea');
    ta.id = 'design-ov-store';
    ta.dataset.engineStore = 'design-overview';
    ta.hidden = true;
    ta.setAttribute('aria-hidden', 'true');
    ta.tabIndex = -1;
    it.appendChild(ta);
  }
  function normalise(st) {
    const out = EMPTY();
    if (!st || typeof st !== 'object') return out;
    if (typeof st.favorite === 'string' && st.favorite) out.favorite = st.favorite;
    if (Array.isArray(st.pins)) {
      out.pins = st.pins.filter(p => p && typeof p.id === 'string' && typeof p.screen === 'string' && !p.anchor)
        .map(p => ({ id: p.id, design: String(p.design || ''), screen: p.screen,
          x: Number(p.x) || 0, y: Number(p.y) || 0, target: String(p.target || ''), text: String(p.text || ''),
          // Device views only; no `view` means desktop (older notes).
          ...(p.view === 'phone' || p.view === 'tablet'
            ? { view: p.view, orient: p.orient === 'landscape' ? 'landscape' : 'portrait' } : {}) }));
    }
    return out;
  }
  function frozenBlob(it) {
    const node = it && it.querySelector(':scope > script[type="application/json"][data-frozen-feedback]');
    if (!node) return null;
    try { return JSON.parse(node.textContent); } catch (e) { return null; }
  }
  function readState(it, raw) {
    if (!it) return EMPTY();
    if (!isLive(it)) {
      const blob = frozenBlob(it) || {};
      return normalise({ favorite: blob.favorite, pins: blob.userPins });
    }
    const ta = storeOf(it);
    let st = EMPTY();
    if (ta && ta.value) { try { st = normalise(JSON.parse(ta.value)); } catch (e) { st = EMPTY(); } }
    return raw ? st : withOrphans(it, st);
  }
  // Safety net (#993): a note the reviewer typed is never dropped. A pin whose
  // textarea (`upin-ta-<id>`, in the DOM or in the stored draft) holds text but
  // which has no record in the store is rebuilt from that text — screen unknown
  // (''), so it travels as a general note in the payload. Ids deleted on purpose
  // (`forgetPin`) and the document pins' ids are skipped.
  const forgottenPins = new Set();
  function withOrphans(it, st, skipId) {
    if (!isLive(it)) return st;
    const found = new Map();
    it.querySelectorAll('textarea[id^="upin-ta-"]').forEach(t => {
      // A note's own editor sits inside a device frame (a clone) and counts.
      if ((t.closest('.upin') || !t.closest('[data-device-clone]')) && !t.readOnly) found.set(t.id.slice(8), t.value);
    });
    if (typeof STORAGE_KEY !== 'undefined') {
      let blob = {};
      try { blob = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (e) { blob = {}; }
      const pre = 'text:i' + it.dataset.iteration + ':upin-ta-';
      Object.keys(blob).forEach(k => {
        if (k.startsWith(pre) && !found.has(k.slice(pre.length))) found.set(k.slice(pre.length), blob[k]);
      });
    }
    if (!found.size) return st;
    const docPins = [...document.querySelectorAll('textarea[data-engine-store="doc-pins"]')].map(t => t.value).join('');
    found.forEach((text, id) => {
      const t = String(text || '').trim();
      if (!t || id === skipId || forgottenPins.has(id) || st.pins.some(p => p.id === id) || docPins.includes('"' + id + '"')) return;
      st.pins.push({ id, design: '', screen: '', x: 0, y: 0, target: '', text: t });
    });
    return st;
  }
  // A pin removed on purpose must not come back through the safety net: drop
  // its typed text from the stored draft and report the clear to the bridge.
  function forgetPin(it, id) {
    forgottenPins.add(id);
    if (typeof STORAGE_KEY === 'undefined' || !it) return;
    const key = 'text:i' + it.dataset.iteration + ':upin-ta-' + id;
    try {
      const blob = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
      if (!(key in blob)) return;
      delete blob[key];
      if (typeof _guardedSetItem === 'function') _guardedSetItem(STORAGE_KEY, JSON.stringify(blob));
      if (typeof _draftCleared !== 'undefined') _draftCleared.push(key);
      if (typeof queueDraftSync === 'function') queueDraftSync();
    } catch (e) { /* storage unavailable */ }
  }
  function writeState(it, st) {
    const ta = storeOf(it);
    if (!ta) return false;
    ta.value = JSON.stringify(normalise(st));
    ta.setAttribute('data-touched', 'true');
    // The `input` listeners of § State Persistence (saveState → bridge
    // draft) and § Layout JS (note markers) do the rest.
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    if (typeof _userInteracted !== 'undefined') { try { _userInteracted = true; } catch (e) {} }
    refresh();
    return true;
  }
  // The favourite exists only where the designs are alternatives for the
  // same thing: `data-design-set="alternatives"` on the iteration. Unmarked
  // or `topics` → no ☆/★, no F, no header ★, no dimming, payload null.
  const favOn = it => !!(it && it.dataset.designSet === 'alternatives' && designsOf(it).length >= 2);
  window.designOverviewState = function(it) {
    const r = it || document.querySelector('section[data-iteration][data-active]');
    const st = readState(r);
    st.favorite = validFavorite(r, st);
    return st;
  };
  function validFavorite(it, st) {
    return favOn(it) && st.favorite && designsOf(it).some(d => d.dataset.design === st.favorite) ? st.favorite : null;
  }
  function toggleFavorite(designId) {
    const it = visibleIteration();
    if (!isLive(it) || !favOn(it) || body.classList.contains('viewing-frozen') || !designId) return;
    const st = readState(it);
    st.favorite = validFavorite(it, st) === designId ? null : designId;
    writeState(it, st);
  }

  // ── Round changes: what this round changed against the one before ──────
  // Design and screen ids repeat across rounds (templates-design.md § Views
  // (optional)), so a screen is matched by id inside the same design of the
  // nearest earlier design round and compared by a markup signature that
  // ignores what the build or the runtime toggles (ids, hidden / disabled /
  // readonly / checked, data-*, aria-*) and every overlay layer. A screen
  // new to its design counts as changed; a design new to the round is "new"
  // as a whole. Round 1 has nothing to compare against: no marks at all.
  const SIG_SKIP = /^(id|name|for|hidden|disabled|readonly|checked|selected|tabindex|inert|title|role|data-.*|aria-.*)$/;
  const SIG_DROP = '[data-anno-layer], .device-stage, .upin-layer, .upin, script, template, textarea';
  const sigCache = new WeakMap();
  function signature(sec) {
    if (sigCache.has(sec)) return sigCache.get(sec);
    const parts = [];
    const walk = n => {
      if (n.nodeType === 3) {
        const t = n.nodeValue.replace(/\s+/g, ' ').trim();
        if (t) parts.push('"' + t);
        return;
      }
      if (n.nodeType !== 1 || n.matches(SIG_DROP)) return;
      const attrs = [...n.attributes].map(a => a.name).filter(k => !SIG_SKIP.test(k)).sort()
        .map(k => k + '=' + (k === 'class'
          ? [...n.classList].filter(c => !/^upin/.test(c)).sort().join(' ') : n.getAttribute(k)));
      parts.push('<' + n.localName + ' ' + attrs.join(' '));
      n.childNodes.forEach(walk);
      parts.push('>');
    };
    sec.childNodes.forEach(walk);
    const s = parts.join('');
    sigCache.set(sec, s);
    return s;
  }
  function previousDesignRound(it) {
    const n = Number(it && it.dataset.iteration);
    let best = null;
    document.querySelectorAll('section[data-iteration]').forEach(s => {
      const k = Number(s.dataset.iteration);
      if (k < n && designsOf(s).length && (!best || k > Number(best.dataset.iteration))) best = s;
    });
    return best;
  }
  const changeCache = new WeakMap();
  function changesOf(it) {
    if (!it) return null;
    if (changeCache.has(it)) return changeCache.get(it);
    const prev = previousDesignRound(it);
    let out = null;
    if (prev) {
      out = { round: Number(it.dataset.iteration), designs: {} };
      designsOf(it).forEach(d => {
        const id = d.dataset.design;
        const old = designsOf(prev).find(x => x.dataset.design === id);
        const entry = { isNew: !old, screens: [] };
        if (old) d.querySelectorAll('section[data-screen][id]').forEach(sec => {
          const was = old.querySelector(`section[data-screen][id="${CSS.escape(sec.id)}"]`);
          if (!was || signature(was) !== signature(sec)) entry.screens.push(sec.id);
        });
        out.designs[id] = entry;
      });
    }
    changeCache.set(it, out);
    return out;
  }
  window.designRoundChanges = changesOf;

  // "Something new here" dots on every menu entry that leads to a changed
  // page, until the user has opened that page once. Seen pages are a
  // per-viewer convenience: localStorage, keyed by page and round, never
  // persisted anywhere Claude reads.
  const SEEN_KEY = 'concept-seen:' + location.pathname;
  function seenSet() {
    try { return new Set(JSON.parse(localStorage.getItem(SEEN_KEY) || '[]')); } catch (e) { return new Set(); }
  }
  function markSeen(keys) {
    const s = seenSet();
    const fresh = keys.filter(k => !s.has(k));
    if (!fresh.length) return;
    fresh.forEach(k => s.add(k));
    if (typeof _guardedSetItem === 'function') _guardedSetItem(SEEN_KEY, JSON.stringify([...s].slice(-500)));
  }
  function unseenOf(it) {
    const ch = isLive(it) ? changesOf(it) : null;
    const seen = seenSet();
    const screens = id => {
      const e = ch && ch.designs[id];
      return e && !e.isNew ? e.screens.filter(s => !seen.has(ch.round + '/' + id + '/' + s)) : [];
    };
    const design = id => {
      const e = ch && ch.designs[id];
      if (!e) return false;
      return e.isNew ? !seen.has(ch.round + '/' + id + '/*') : screens(id).length > 0;
    };
    return { screens, design };
  }
  function setDot(node, show) {
    if (!node) return;
    let dot = node.querySelector(':scope > .dz-new-dot');
    if (show && !dot) {
      dot = el('span', 'dz-new-dot');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', L.chDot);
      node.appendChild(dot);
    } else if (!show && dot) dot.remove();
    if (show) node.dataset.changed = 'true'; else delete node.dataset.changed;
  }
  function paintChanges(it) {
    const u = unseenOf(it);
    document.querySelectorAll('#screen-nav .screen-nav-design-heading').forEach(h => setDot(h, u.design(h.dataset.designId)));
    document.querySelectorAll('#screen-nav .screen-nav-item').forEach(b =>
      setDot(b, u.screens(b.dataset.designId).includes(b.dataset.screenId)));
  }
  function noteVisit(it) {
    if (!isLive(it) || mode() !== 'design') return;
    const ch = changesOf(it);
    const d = activeDesignOf(it);
    const sec = activeScreenOf(d);
    if (!ch || !d || !sec) return;
    markSeen([ch.round + '/' + d.dataset.design + '/' + sec.id, ch.round + '/' + d.dataset.design + '/*']);
  }

  // ── Overview previews ──────────────────────────────────────────────────
  // Centre preview → { design, screen, prefix, open }, for Ctrl+click pins (#887).
  const ovPreviews = new WeakMap();
  function cloneScreen(first, prefix) {
    const wrap = el('div', 'design-ov-scale');
    // Mock CSS may be scoped under its design (`[data-design="d1"] .fog`): the copy lives outside it.
    const own = first && first.closest('section[data-design]');
    if (own) wrap.dataset.design = own.dataset.design;
    wrap.dataset.deviceClone = 'overview';
    wrap.setAttribute('inert', '');
    wrap.setAttribute('aria-hidden', 'true');
    if (!first) return wrap;
    [...first.children].forEach(child => {
      if (child.hasAttribute('data-anno-layer') || child.classList.contains('device-stage')
          || child.classList.contains('upin-layer')) return;
      const c = child.cloneNode(true);
      c.querySelectorAll('[data-anno-layer], .device-stage, .upin-layer, script').forEach(n => n.remove());
      [c, ...c.querySelectorAll('*')].forEach(n => {
        if (n.id) n.id = prefix + n.id;
        const name = n.getAttribute('name');
        if (name) n.setAttribute('name', prefix + name);
        CLONE_STRIP.forEach(a => n.removeAttribute(a));
        n.classList && n.classList.remove('upin-host');
      });
      wrap.appendChild(c);
    });
    return wrap;
  }
  // ── Overview carousel ──────────────────────────────────────────────────
  // One slide per design, the questions as the last slide. The current one
  // sits large in the centre, its neighbours peek in at the edges. A click
  // on a neighbour (or an arrow, ← / →) only turns the carousel; the centre
  // preview opens its design. No page chips, no notes row, no second
  // navigation: the pages live in the quick nav.
  let ovIndex = 0;
  const slidesOf = it => { const ov = overviewOf(it); return ov ? [...ov.querySelectorAll('.design-ov-slide')] : []; };
  function wireSlide(slide, onOpen) {
    // Capture: a neighbour swallows the click before any control inside it.
    slide.addEventListener('click', e => {
      if (slide.dataset.pos === 'cur') return;
      e.preventDefault();
      e.stopPropagation();
      goSlide(slidesOf(visibleIteration()).indexOf(slide));
    }, true);
    if (onOpen) slide.addEventListener('click', e => {
      if (slide.dataset.pos === 'cur' && !(e.target.closest && e.target.closest('button'))) onOpen();
    });
  }
  // The design's own background: first non-transparent colour / image walking
  // from the shown screen up through the design root and its ancestors.
  function designBackground(d, screen) {
    const out = { color: 'var(--bg-primary, #0d1117)', image: 'none' };
    let gotColor = false, gotImage = false;
    // A mock often paints its backdrop on a wrapper INSIDE the screen (hero,
    // stage div), while the screen itself is transparent: the first
    // descendant (two levels deep) covering most of the screen counts first.
    const start = screen || d;
    const sr = start.getBoundingClientRect();
    const big = [...start.querySelectorAll(':scope > *, :scope > * > *')].find(n => {
      const r = n.getBoundingClientRect();
      return sr.width && sr.height && r.width * r.height >= 0.5 * sr.width * sr.height;
    });
    const chain = [];
    for (let n = big; n && n !== start; n = n.parentElement) chain.unshift(n);
    chain.reverse();
    for (let n = start; n; n = n === d ? null : n.parentElement) chain.push(n);
    for (const n of chain) {
      if (gotColor && gotImage) break;
      const cs = getComputedStyle(n);
      // A fully transparent colour (transparent, rgba(… , 0), color(… / 0)) is no background.
      const bc = cs.backgroundColor || '';
      const clear = !bc || bc === 'transparent' || /[,/]\s*0(?:\.0+)?\s*\)$/.test(bc);
      if (!gotColor && !clear) { out.color = bc; gotColor = true; }
      if (!gotImage && cs.backgroundImage && cs.backgroundImage !== 'none') { out.image = cs.backgroundImage; gotImage = true; }
    }
    return out;
  }
  function buildSlide(it, d, m) {
    const slide = el('article', 'design-ov-slide');
    slide.dataset.designId = m.id;
    slide.dataset.anchor = m.anchor;
    slide.style.setProperty('--dz-color', m.color);
    const preview = el('div', 'design-ov-preview');
    preview.setAttribute('role', 'button');
    preview.tabIndex = -1;
    preview.setAttribute('aria-label', L.open + ': ' + m.label);
    preview.setAttribute('aria-keyshortcuts', String(m.n));
    // An unchanged first page would show the same picture round after round
    // while the change sits on page 4: the preview then shows the first
    // CHANGED page, and opening the slide lands there too.
    const screens = [...d.querySelectorAll('section[data-screen][id]')];
    const ch = changesOf(it);
    const delta = ch && ch.designs[m.id];
    let shown = screens[0] || d.querySelector('section[data-screen]');
    if (delta && !delta.isNew && delta.screens.length && shown && !delta.screens.includes(shown.id)) {
      shown = screens.find(s => s.id === delta.screens[0]) || shown;
    }
    const open = () => (shown && shown !== screens[0] ? window.showDesign(m.id, shown.id) : window.showDesign(m.id));
    // `data-ov-demo="<selector>"` (optional, on the design): the slide shows
    // a zoomed, looping demo of THAT element instead of the full still. The
    // screen shown is the one holding the element (else the usual one).
    const demoSel = String(d.dataset.ovDemo || '').trim();
    let demoScreen = null;
    if (demoSel) {
      try { const t = d.querySelector(demoSel); demoScreen = t && t.closest('section[data-screen]'); } catch (_) { demoScreen = null; }
      if (demoScreen) { preview.dataset.demo = demoSel; shown = demoScreen; }
    }
    // Zoom class (#1): the author's `data-ov-fit="component|view"` wins; a
    // phone / tablet device view is never a component (fitPreviews() measures
    // the rest).
    const ovFit = String(d.dataset.ovFit || '').trim().toLowerCase();
    if (ovFit === 'component' || ovFit === 'view') preview.dataset.ovFit = ovFit;
    if (/phone|tablet|mobile/i.test(String(d.dataset.viewports || '')) || d.querySelector('[data-device]')) preview.dataset.ovDevice = 'true';
    preview.appendChild(cloneScreen(shown, 'ov' + m.n + '-'));
    // The design's own background (colour + image) paints the card behind
    // the scaled clone (.design-ov-preview reads the two variables).
    const bg = designBackground(d, shown);
    slide.style.setProperty('--dz-ov-bg', bg.color);
    slide.style.setProperty('--dz-ov-bg-img', bg.image);
    ovPreviews.set(preview, { design: m.id, screen: shown, prefix: 'ov' + m.n + '-', open });
    // No "Open ↗" button: the centre preview itself is the control (click /
    // Enter / ↓) and answers a hover with a glow, never with scaling.
    const kind = delta ? (delta.isNew ? 'new' : delta.screens.length ? 'changed' : 'same') : '';
    if (kind) slide.dataset.change = kind;
    preview.addEventListener('keydown', e => {
      if (e.key === 'Enter' && slide.dataset.pos === 'cur') { e.preventDefault(); open(); }
    });
    slide.appendChild(preview);
    slide.appendChild(sideLabelOf(iconEl(m.icon, { color: m.color })));
    // Overlay: kicker (icon name + ☆/★), motto, three traits, and for a
    // changed variant the "Verbessert …" line — at the anchor the author
    // picked, in the tint the author picked.
    const ov = el('div', 'design-ov-overlay');
    ov.dataset.anchor = m.anchor;
    if (m.tone) ov.dataset.tone = m.tone;
    if (kind === 'new') {
      const chip = el('span', 'design-ov-change', L.chRethought);
      chip.dataset.kind = kind;
      ov.appendChild(chip);
    }
    const kick = el('div', 'design-ov-kicker');
    // `icon · N · name` — N is the Digit1-9 hotkey of this variant.
    kick.append(iconEl(m.icon, { color: m.color }));
    if (m.n <= 9) kick.append(el('span', 'design-ov-num', m.n + ' ·'));
    kick.append(el('span', 'design-ov-name', m.label));
    const star = el('button', 'design-ov-star');
    star.type = 'button';
    star.dataset.designId = m.id;
    star.hidden = true;
    star.setAttribute('aria-pressed', 'false');
    star.addEventListener('click', e => { e.stopPropagation(); toggleFavorite(m.id); });
    kick.appendChild(star);
    ov.appendChild(kick);
    if (m.motto) ov.appendChild(el('h3', 'design-ov-motto', m.motto));
    if (m.traits.length) {
      const ul = el('ul', 'design-ov-traits');
      m.traits.forEach(t => ul.appendChild(el('li', '', t)));
      ov.appendChild(ul);
    }
    // No "Verbessert …" line under the traits (user's call, 2026-11-02): the
    // overview card is motto + traits only; the phrase still reaches the
    // annotation bubbles via data-design-improved.
    slide.appendChild(ov);
    wireSlide(slide, open);
    return slide;
  }
  // Side-tile label: only a neighbour (a plain bordered tile) shows it — the
  // variant's icon alone, exactly the quick-nav icon (no frame, no name: the
  // quick nav names it), vertically centred right where the hover chevron
  // points. The centre tile carries no badge: the quick nav marks it.
  function sideLabelOf(icon) {
    const b = el('span', 'design-ov-side');
    b.setAttribute('aria-hidden', 'true');
    b.append(icon);
    return b;
  }
  function buildQuestionsSlide() {
    const slide = el('article', 'design-ov-slide design-ov-qslide');
    slide.dataset.questions = 'true';
    slide.setAttribute('aria-label', L.qLabel);
    slide.appendChild(el('div', 'design-ov-qcard'));
    slide.appendChild(sideLabelOf(iconEl('question', { kind: 'plain' })));
    wireSlide(slide, null);
    return slide;
  }
  // Places every slide relative to the current one (`--dz-off`, `data-pos`).
  // Three or more slides wrap around (the questions peek in left of design
  // 1); two stay linear. Only the current slide's controls are tabbable.
  function layoutCarousel(it) {
    const ov = overviewOf(it || visibleIteration());
    if (!ov) return;
    const slides = [...ov.querySelectorAll('.design-ov-slide')];
    const n = slides.length;
    if (!n) return;
    ovIndex = ((ovIndex % n) + n) % n;
    slides.forEach((s, i) => {
      let off = i - ovIndex;
      if (n >= 3) { if (off > n / 2) off -= n; else if (off <= -n / 2) off += n; }
      s.style.setProperty('--dz-off', String(off));
      s.dataset.pos = off === 0 ? 'cur' : off === -1 ? 'prev' : off === 1 ? 'next' : 'far';
      s.setAttribute('aria-hidden', String(off !== 0));
      s.querySelectorAll('button, .design-ov-preview').forEach(b => { b.tabIndex = off === 0 ? 0 : -1; });
    });
    ov.dataset.index = String(ovIndex);
    markQuickFocus(it || visibleIteration());
    syncDockDesign(it || visibleIteration());
  }
  // The dock offers the centred variant's own note (#960): the overview is
  // where variants are compared, so the remark belongs here too. Same
  // textarea as on the design page (one `data-design-comment` per design),
  // only its `hidden` state and the label follow the carousel; the questions
  // tile has no design, so the row hides (CSS keys on data-ov-dock-design).
  function syncDockDesign(it) {
    const cur = mode() === 'overview'
      ? overviewOf(it)?.querySelector('.design-ov-slide[data-pos="cur"]') : null;
    const id = cur && cur.dataset.questions !== 'true' ? cur.dataset.designId || '' : '';
    document.body.dataset.ovDockDesign = String(!!id);
    if (!id) return;
    document.querySelectorAll('[data-design-comment]').forEach(ta => { ta.hidden = ta.dataset.designComment !== id; });
    const label = document.getElementById('dock-design-label');
    const sec = it && it.querySelector(`section[data-design="${CSS.escape(id)}"]`);
    if (label) label.textContent = (sec && sec.dataset.navLabel) || id;
  }
  // On the overview the quick nav names the tile in the centre: that
  // variant's segment (or "Fragen" on the questions tile) is highlighted —
  // the variant only, its pages stay folded; a small caret hints that it
  // opens onto them. Painted in place, no re-render: turning the carousel
  // must not rebuild the nav under the pointer.
  function markQuickFocus(it) {
    if (!quick) return;
    const cur = mode() === 'overview'
      ? overviewOf(it)?.querySelector('.design-ov-slide[data-pos="cur"]') : null;
    const id = cur ? cur.dataset.designId || '' : '';
    const onQ = !!(cur && cur.dataset.questions === 'true');
    quick.querySelectorAll('.design-quick-seg[data-design-id]').forEach(s => {
      if (s.parentNode && s.parentNode.classList.contains('design-quick-group')) return;
      s.dataset.ovFocus = String(!!id && s.dataset.designId === id);
    });
    quick.querySelectorAll('.design-quick-q').forEach(q => { q.dataset.ovFocus = String(onQ); });
    quick.querySelectorAll('.design-quick-star[data-state]').forEach(st => {
      const seg = st.closest('.design-quick-seg[data-design-id]');
      if (seg) quickStarState(st, seg.dataset.designId, st.dataset.state === 'on');
    });
  }
  function goSlide(i) {
    const it = visibleIteration();
    if (i < 0 && slidesOf(it).length) i = (i % slidesOf(it).length) + slidesOf(it).length;
    const hadFocus = !!(document.activeElement && document.activeElement.closest && document.activeElement.closest('.design-ov-slide'));
    ovIndex = i;
    layoutCarousel(it);
    if (hadFocus) overviewOf(it)?.querySelector('.design-ov-slide[data-pos="cur"] .design-ov-preview, .design-ov-slide[data-pos="cur"] button')?.focus();
  }
  const stepSlide = dir => goSlide(ovIndex + dir);
  window.designOverviewGo = goSlide;
  // Arriving on the overview centres the design the user came from.
  document.addEventListener('overview:changed', () => {
    if (mode() !== 'overview') return;
    const it = visibleIteration();
    const d = activeDesignOf(it);
    const i = d ? slidesOf(it).findIndex(s => s.dataset.designId === d.dataset.design) : -1;
    if (i >= 0) ovIndex = i;
    layoutCarousel(it);
    const ov = overviewOf(it);
    // The staged entrance is the first arrival only (boot / restore); a
    // way back from a variant is the zoom-out of § Page transitions.
    if (ov && body.dataset.dzNav !== 'out') {
      ov.dataset.enter = 'true';
      clearTimeout(ov._enterTimer);
      ov._enterTimer = setTimeout(() => { ov.dataset.enter = 'false'; }, 1600);
    }
  });

  // The info box has no toggle of its own any more: the header eye hides it
  // with every other annotation (body.anno-hidden), so a second "layers"
  // button next to it was redundant. data-overlay stays "on" — an older
  // stored "off" (concept-ov-overlay:<path>) is ignored, it had no way back.
  const overlayShown = true;
  function paintOverlay() {
    document.querySelectorAll('.design-ov').forEach(o => { o.dataset.overlay = 'on'; });
  }

  // ── Header: the eye, nothing else ──────────────────────────────────────
  // No breadcrumb, no back item, no title, no ★: the page stays calm. The
  // way back to the overview is the ☰ menu's "Übersicht" entry (and Esc),
  // the current variant shows in the quick nav, the favourite as its ★
  // there. Only the annotation eye stays top left, as a bare control —
  // #design-header is its slot (placeEye(), § Panel Chrome JS adopt).
  const H = {};
  function buildHeader() {
    if (!header || H.main) return;
    H.main = el('div', 'design-header-main');
    H.eye = el('span', 'design-header-eye');
    H.main.append(H.eye);
    header.append(H.main);
  }

  // ── Variant switch that keeps the page ────────────────────────────────
  // Comparing variants means looking at the SAME page in each: on design A
  // page 2, key 2 / the quick-nav segment / the ☰ panel opens the page of
  // design B with the same data-nav-label, else the one at the same position,
  // from the overview too. A design without that page opens on its first page,
  // and the wanted page stays remembered while the user does not move on: page
  // III of A → a two-page B → back to A is page III again (#1069). A question
  // view tied to a design (data-view-for) maps by its position among that
  // design's views. From a free view the design opens where it was last left
  // (plain showDesign()).
  let wantedPage = null;
  const screenLabel = s => (s.dataset.navLabel || '').trim().toLowerCase();
  function alignedScreen(cur, target) {
    const from = activeScreenOf(cur);
    const held = wantedPage && from && wantedPage.landed === from.id;
    const idx = held ? wantedPage.idx : [...cur.querySelectorAll('section[data-screen][id]')].indexOf(from);
    const label = held ? wantedPage.label : (from ? screenLabel(from) : '');
    const screens = [...target.querySelectorAll('section[data-screen][id]')];
    const same = s => !!s && !!label && screenLabel(s) === label;
    const sec = same(screens[idx]) ? screens[idx] : (label && screens.find(same)) || screens[idx];
    wantedPage = !sec && idx > 0 && screens[0] ? { idx, label, landed: screens[0].id } : null;
    return sec || screens[0];
  }
  // The ACTIVE variant's chip and its own digit hotkey do the same: turn to
  // the next page of that design (last → first); a single-page design goes
  // back to the overview.
  function stepActiveDesign(it, cur) {
    const pages = [...cur.querySelectorAll('section[data-screen][id]')];
    if (pages.length > 1) {
      const at = pages.indexOf(activeScreenOf(cur));
      window.showScreen(pages[(at + 1) % pages.length].id);
    } else if (overviewOf(it)) window.showOverview();
  }
  window.stepActiveDesign = stepActiveDesign;
  function showDesignAligned(id) {
    const it = visibleIteration();
    const target = designsOf(it).find(d => d.dataset.design === id);
    if (!target) return;
    const md = mode();
    const cur = activeDesignOf(it);
    if ((md === 'design' || md === 'overview') && cur && cur !== target) {
      const sec = alignedScreen(cur, target);
      window.showDesign(id, sec ? sec.id : undefined);
      return;
    }
    if (md === 'view') {
      const v = it.querySelector(':scope > section[data-view][data-view-active="true"]');
      const from = v && v.dataset.viewFor;
      if (from && from !== id && designsOf(it).some(d => d.dataset.design === from)) {
        const own = f => viewsOf(it).filter(x => x.dataset.viewFor === f);
        const match = own(id)[own(from).indexOf(v)];
        if (match) { window.showView(match.dataset.view); return; }
        const first = target.querySelector('section[data-screen][id]');
        window.showDesign(id, first ? first.id : undefined);
        return;
      }
    }
    window.showDesign(id);
  }
  window.showDesignAligned = showDesignAligned;

  // ── Questions (views) ──────────────────────────────────────────────────
  // A question view counts as answered once the user left anything in it: a
  // note (inline or in the dock) or a bi-state they actually clicked
  // (`data-touched`, set by the change listener of § Submit). The default
  // "include" alone is not an answer.
  function viewAnswered(v) {
    // A lite analysis view answers for itself (every decision touched): paging through it by
    // click / key / scroll is not answering it.
    if (typeof v.__anAnswered === 'function') return !!v.__anAnswered();
    if (v.dataset.interacted === 'true') return true;
    const filled = ta => !!(ta && (ta.value || '').trim());
    if ([...v.querySelectorAll('textarea')].some(filled)) return true;
    if (v.querySelector('input[data-touched]')) return true;
    return filled(document.querySelector(`#feedback-dock [data-view-comment="${CSS.escape(v.dataset.view)}"]`));
  }
  function questionsOf(it) {
    return viewsOf(it).map(v => ({ v, id: v.dataset.view, title: viewTitle(v), done: viewAnswered(v) }));
  }
  window.designOpenQuestions = it => questionsOf(it || visibleIteration()).filter(q => !q.done);
  function goQuestion(id) {
    if (typeof closePanel === 'function') closePanel();
    window.showView(id);
  }
  function progressBar(done, total) {
    const bar = el('div', 'design-quick-qbar');
    const fill = el('i');
    fill.style.width = (total ? Math.round((done / total) * 100) : 100) + '%';
    bar.appendChild(fill);
    return bar;
  }
  // Every question entry carries its hotkey (⇧ + its number) as a keycap
  // only — the title is on screen — like the designs' digits.
  function questionItem(q, onPick, n) {
    const item = el('button', 'design-quick-qitem');
    item.type = 'button';
    item.dataset.done = String(q.done);
    item.append(el('span', 'design-quick-qstate', q.done ? '✓' : ''), el('span', 'design-quick-qtitle', q.title));
    if (n >= 1 && n <= 9) keyTip(item, '⇧+' + n);
    item.addEventListener('click', onPick);
    return item;
  }

  // ── Quick nav ──────────────────────────────────────────────────────────
  // One row: the designs, then the questions. On a design page the active
  // design fans its pages out inside its own segment and every other design
  // shrinks to its icon (name in the tooltip); on the overview and on a
  // question view every design keeps its name and no pages show. When the
  // row does not fit between the header and the ☰ FAB, the pages fold into
  // one "2 / 7 ▾" chip that opens downwards. The questions segment counts the
  // unanswered views and carries their list as a tab hanging off it.
  // 0 = everything named, 1 = the active design's pages folded into the
  // "2 / 7 ▾" chip, 2 = every design an icon (overview / view).
  let quickLevel = 0;
  const quickCompact = () => quickLevel > 0;
  // The quick nav is centred; its band ends a gap before the header's REAL
  // right edge and before the ☰ FAB. Offsets, not getBoundingClientRect():
  // the intro animation translates / scales both, a rect read mid-animation
  // would size the band wrong for good.
  function fitQuickBand() {
    const vw = document.documentElement.clientWidth || window.innerWidth || 0;
    if (!vw || !quick) return;
    const GAP = 12;
    let half = vw / 2;
    if (header && header.offsetWidth) half = Math.min(half, vw / 2 - (header.offsetLeft + header.offsetWidth) - GAP);
    const fab = document.querySelector('.panel-fab');
    if (fab && fab.offsetWidth) half = Math.min(half, fab.offsetLeft - vw / 2 - GAP);
    quick.style.maxWidth = Math.max(0, Math.floor(2 * half)) + 'px';
  }
  // The header can grow later (the Live-Treue chip moves in): re-measure then.
  window.designFitQuickBand = fitQuickBand;
  let quickFavOn = false;
  // The variant the reader is looking at: the open design, or the centred
  // overview slide.
  function quickChipFocused(id) {
    const it = visibleIteration();
    if (mode() === 'design') { const d = activeDesignOf(it); return !!d && d.dataset.design === id; }
    const cur = overviewOf(it)?.querySelector('.design-ov-slide[data-pos="cur"]');
    return !!cur && cur.dataset.designId === id;
  }
  // Frozen round: the favourite is read-only (toggleFavorite refuses too).
  const quickFrozen = () => !isLive(visibleIteration()) || body.classList.contains('viewing-frozen');
  // The focused chip's star names its F hotkey, like the overlay ☆; on a
  // frozen round it is aria-disabled. Other chips' stars just open the variant.
  function quickStarState(st, id, on) {
    const tip = on ? L.favUnset : L.favSet;
    const focused = quickChipFocused(id);
    const ro = focused && quickFrozen();
    st.setAttribute('aria-label', tip);
    st.dataset.tip = tip;
    if (focused) { st.dataset.tipKey = 'F'; st.setAttribute('aria-keyshortcuts', 'F'); }
    else { delete st.dataset.tipKey; st.removeAttribute('aria-keyshortcuts'); }
    if (ro) st.setAttribute('aria-disabled', 'true'); else st.removeAttribute('aria-disabled');
  }
  function quickSeg(m, named, u, fav) {
    const seg = el('button', 'design-quick-seg');
    seg.type = 'button';
    seg.dataset.designId = m.id;
    seg.style.setProperty('--dz-color', m.color);
    if (!named) seg.dataset.iconOnly = 'true';
    seg.appendChild(iconEl(m.icon, { color: m.color }));
    // `<icon> N · Name`: N = the Digit1-9 hotkey (hidden on icon-only chips).
    if (m.n <= 9) seg.appendChild(el('span', 'design-quick-n', m.n + ' ·'));
    seg.appendChild(el('span', 'design-quick-name', m.label));
    // The current variant always shows its favourite state — ☆ empty or ★
    // full (CSS reveals the empty one on the active / centred chip only), so
    // the chip says whether it is THE favourite. Clicking it toggles, like F.
    if (quickFavOn) {
      const on = fav === m.id;
      const st = el('span', 'design-quick-star', on ? '★' : '☆');
      st.dataset.state = on ? 'on' : 'off';
      st.setAttribute('role', 'button');
      st.setAttribute('aria-pressed', String(on));
      st.dataset.tipTier = 'info';
      quickStarState(st, m.id, on);
      // Only the focused variant's star toggles. On any other chip the ★ just
      // marks the favourite: a click opens that variant and keeps the star.
      st.addEventListener('click', e => {
        e.stopPropagation(); e.preventDefault();
        if (!quickChipFocused(m.id)) showDesignAligned(m.id);
        else if (!quickFrozen()) toggleFavorite(m.id);
      });
      seg.appendChild(st);
    }
    const key = m.n <= 9 ? String(m.n) : '';
    if (named && !quickNarrow()) keyTip(seg, key); else setTip(seg, m.label, key);
    // A click on the ACTIVE variant's chip turns to the design's next page
    // (last → first); the ▾ caret lists them. A single-page design: back to
    // the overview, that variant centred. Other chips switch the design.
    // `press` fires on pointerdown, before the star's own click handler can
    // stop it: a press that starts on the ☆/★ only toggles the favourite.
    press(seg, e => {
      if (e && e.target && e.target.closest && e.target.closest('.design-quick-star')) return;
      if (typeof closePanel === 'function') closePanel();
      const it = visibleIteration();
      const cur = mode() === 'design' ? activeDesignOf(it) : null;
      if (cur && cur.dataset.design === m.id) { stepActiveDesign(it, cur); return; }
      showDesignAligned(m.id);
    });
    if (u) setDot(seg, u.design(m.id));
    return seg;
  }
  function quickGroup(d, m, u, fav) {
    const g = el('span', 'design-quick-group');
    g.style.setProperty('--dz-color', m.color);
    const head = quickSeg(m, true, null, fav);
    head.dataset.active = 'true';
    g.appendChild(head);
    const screens = [...d.querySelectorAll('section[data-screen][id]')];
    if (screens.length < 2) return g;
    const cur = activeScreenOf(d);
    const idx = screens.indexOf(cur);
    const fresh = u.screens(m.id);
    g.appendChild(el('span', 'design-quick-sep'));
    // Active state, dot and the Tab keycap are painted by paintQuick(), in
    // place, on every page switch — the buttons themselves stay.
    const pageBtn = (sec, i, cls) => {
      const b = el('button', cls);
      b.type = 'button';
      b.dataset.screenId = sec.id;
      b.append(el('span', 'design-quick-num', roman(i + 1)), el('span', 'design-quick-name', sec.dataset.navLabel || sec.id));
      // The page already on screen is one level up: back to the overview.
      press(b, () => {
        if (typeof closePanel === 'function') closePanel();
        if (sec.dataset.screenActive === 'true' && mode() === 'design') {
          if (overviewOf(visibleIteration())) window.showOverview();
          return;
        }
        window.showScreen(sec.id);
      });
      return b;
    };
    if (!quickCompact()) {
      screens.forEach((sec, i) => g.appendChild(pageBtn(sec, i, 'design-quick-page')));
      return g;
    }
    const wrap = el('span', 'design-quick-morewrap');
    const chip = el('button', 'design-quick-more');
    chip.type = 'button';
    chip.setAttribute('aria-haspopup', 'true');
    chip.setAttribute('aria-expanded', 'false');
    chip.append(el('span', '', (idx + 1) + ' / ' + screens.length), el('span', 'design-quick-caret', '▾'));
    setDot(chip, fresh.length > 0);
    setTip(chip, L.pagesOf.replace('{label}', m.label));
    chip.addEventListener('click', () => {
      wrap.dataset.open = wrap.dataset.open === 'true' ? 'false' : 'true';
      chip.setAttribute('aria-expanded', wrap.dataset.open);
    });
    const list = el('div', 'design-quick-vlist');
    list.setAttribute('role', 'menu');
    screens.forEach((sec, i) => {
      const b = pageBtn(sec, i, 'design-quick-vitem');
      b.setAttribute('role', 'menuitem');
      list.appendChild(b);
    });
    wrap.append(chip, list);
    g.appendChild(wrap);
    return g;
  }
  // "Analyse" is one plain segment (no dropdown, no count badge, no "?" mark):
  // a click opens the analysis - the first open one, a click while inside
  // one the next open one (wrapping; all answered -> in order). The analysis
  // itself is the Full page (briefing, topics, rail), nothing is listed here.
  function nextQuestion(it) {
    const qs = questionsOf(it);
    if (!qs.length) return null;
    const open = qs.filter(q => !q.done);
    const pool = open.length ? open : qs;
    if (pool.length === 1) return pool[0];
    const cur = mode() === 'view' ? it.querySelector(':scope > section[data-view][data-view-active="true"]') : null;
    const at = cur ? qs.findIndex(q => q.v === cur) : -1;
    for (let i = 1; i <= qs.length; i++) {
      const cand = qs[(at + i + qs.length) % qs.length];
      if (pool.includes(cand)) return cand;
    }
    return pool[0];
  }
  window.designNextQuestion = () => { const q = nextQuestion(visibleIteration()); if (q) goQuestion(q.id); return q ? q.id : null; };
  function quickQuestions(it, qs, md) {
    const open = qs.filter(q => !q.done);
    const wrap = el('span', 'design-quick-qwrap');
    const btn = el('button', 'design-quick-q');
    btn.type = 'button';
    btn.dataset.state = open.length ? 'open' : 'done';
    const viewOn = md === 'view' ? it.querySelector(':scope > section[data-view][data-view-active="true"]') : null;
    btn.dataset.active = String(!!viewOn);
    btn.appendChild(el('span', 'design-quick-name', L.qLabel));
    if (!open.length) btn.appendChild(el('span', 'design-quick-qok', '✓'));
    // The label is on screen: no tooltip repeating it, the state goes to assistive tech only.
    btn.setAttribute('aria-label', L.qLabel + ': ' + (open.length ? (open.length === 1 ? L.qOpen1 : L.qOpen.replace('{n}', String(open.length))) : L.qAllDone));
    press(btn, () => {
      const q = nextQuestion(visibleIteration());
      if (q) goQuestion(q.id);
    });
    wrap.append(btn);
    return wrap;
  }
  // The quick nav is rebuilt only when its SHAPE changes (mode, which
  // variant fans out, fold level, favourite, the questions and their done
  // state, narrow layout). A page switch, a dot that goes, a question view
  // that changes only repaint the existing buttons (paintQuick) — a rebuild
  // under the pointer was the flicker on every quick-nav click.
  let quickKey = '';
  let quickMd = '';
  function quickShape(it, md, d, fav, qs) {
    return [it.id || '', md, d ? d.dataset.design : '', quickLevel, fav || '', favOn(it) ? 'f' : '', quickNarrow(), quickFrozen(),
      metas.map(m => m.id).join(','), d ? [...d.querySelectorAll('section[data-screen][id]')].map(s => s.id).join(',') : '',
      qs.map(q => q.id + ':' + q.done).join(',')].join('|');
  }
  function paintQuick(it) {
    if (!quick || !it) return;
    const md = mode();
    const d = md === 'design' ? activeDesignOf(it) : null;
    const u = unseenOf(it);
    quick.querySelectorAll('.design-quick-designs > .design-quick-seg[data-design-id]').forEach(s => setDot(s, u.design(s.dataset.designId)));
    if (d) {
      const screens = [...d.querySelectorAll('section[data-screen][id]')];
      const cur = activeScreenOf(d);
      const idx = screens.indexOf(cur);
      const fresh = u.screens(d.dataset.design);
      quick.querySelectorAll('.design-quick-page, .design-quick-vitem').forEach(b => {
        const i = screens.findIndex(s => s.id === b.dataset.screenId);
        const isCur = i >= 0 && screens[i] === cur;
        b.dataset.active = String(isCur);
        if (isCur) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
        setDot(b, fresh.includes(b.dataset.screenId));
        // Every page names its key, one kind for all: the page on screen ↑
        // (a click on it goes one level up), the next Tab, the previous ←.
        // A page further away has no key and so no tooltip.
        keyTip(b, i < 0 ? '' : isCur ? '↑|W'
          : i === (idx + 1) % screens.length ? 'Tab' : i === idx - 1 ? '←|A' : '');
      });
      const chip = quick.querySelector('.design-quick-more');
      if (chip && chip.firstElementChild) {
        chip.firstElementChild.textContent = (idx + 1) + ' / ' + screens.length;
        setDot(chip, fresh.length > 0);
      }
    }
    const viewOn = md === 'view' ? it.querySelector(':scope > section[data-view][data-view-active="true"]') : null;
    const qb = quick.querySelector('.design-quick-q');
    if (qb) qb.dataset.active = String(!!viewOn);
    quick.querySelectorAll('.design-quick-qitem[data-view-id]').forEach(item => {
      item.dataset.active = String(!!viewOn && viewOn.dataset.view === item.dataset.viewId);
    });
    markQuickFocus(it);
  }
  function renderQuick(it) {
    if (!quick) return;
    if (!it || !metas.length) { quick.innerHTML = ''; quickKey = ''; return; }
    const md = mode();
    const d = md === 'design' ? activeDesignOf(it) : null;
    const fav = validFavorite(it, readState(it));
    const qs = questionsOf(it);
    quickFavOn = favOn(it);
    const shape = quickShape(it, md, d, fav, qs);
    if (shape === quickKey && quick.firstChild) { quickMd = md; paintQuick(it); return; }
    const u = unseenOf(it);
    const row = el('div', 'design-quick-row design-quick-designs');
    metas.forEach(m => {
      if (d && d.dataset.design === m.id) {
        const g = quickGroup(d, m, u, fav);
        // The pages fan out only when a variant is ENTERED (from the overview
        // or a question) — a sideways switch just swaps the group in place.
        if (quickMd && quickMd !== 'design') g.dataset.fan = 'true';
        row.appendChild(g);
      } else row.appendChild(quickSeg(m, md !== 'design' && quickLevel < 2, u, fav));
    });
    // On the overview a variant with several pages carries a small caret:
    // shown on the highlighted one only (markQuickFocus), it hints that the
    // variant opens onto its pages.
    if (md === 'overview') {
      row.querySelectorAll('.design-quick-seg[data-design-id]').forEach(seg => {
        const dd = designsOf(it).find(x => x.dataset.design === seg.dataset.designId);
        if (dd && dd.querySelectorAll('section[data-screen][id]').length >= 2) {
          seg.appendChild(el('span', 'design-quick-subcaret', '▾'));
        }
      });
    }
    if (qs.length) row.appendChild(quickQuestions(it, qs, md));
    // One swap, no empty frame in between.
    quick.replaceChildren(row);
    quickKey = shape;
    quick.dataset.compact = String(quickCompact());
    quick.dataset.level = String(quickLevel);
    fitQuickBand();
    // Measured right away (the read forces layout): a requestAnimationFrame
    // never fires in a background tab, which left the row overflowing.
    // clientWidth, not the rect: the intro bounce scales the quick nav.
    if (quickLevel < 2 && row.scrollWidth > quick.clientWidth + 1) {
      quickLevel = d && quickLevel === 0 ? 1 : 2;
      renderQuick(it);
      return;
    }
    quickMd = md;
    paintQuick(it);
  }
  function buildQuick(it) { quickLevel = 0; quickKey = ''; renderQuick(it); }

  // ── Page transitions: the motion names the direction ───────────────────
  // Every show*() ends in updateChrome(); comparing where the user was with
  // where they are now picks one short motion (CSS § Page transitions):
  // overview -> variant zooms in from the tile, variant -> overview zooms
  // out, a sideways step (next / previous page, variant or question) slides.
  // No change, no motion — and without a direction nothing animates at all.
  let navPos = null;
  function navPosOf(it, md) {
    const d = md === 'design' ? activeDesignOf(it) : null;
    const v = md === 'view' ? it.querySelector(':scope > section[data-view][data-view-active="true"]') : null;
    return {
      it, md, d: d ? designsOf(it).indexOf(d) : -1,
      s: d ? [...d.querySelectorAll('section[data-screen][id]')].indexOf(activeScreenOf(d)) : -1,
      v: v ? viewsOf(it).indexOf(v) : -1
    };
  }
  function navDirection(a, b) {
    if (!a || a.it !== b.it) return '';
    if (a.md === b.md && a.d === b.d && a.s === b.s && a.v === b.v) return '';
    if (b.md === 'overview') return 'out';
    if (a.md === 'overview') return 'in';
    if (a.md === 'design' && b.md === 'design') return (a.d !== b.d ? b.d > a.d : b.s > a.s) ? 'next' : 'prev';
    if (a.md === 'view' && b.md === 'view') return b.v > a.v ? 'next' : 'prev';
    // The quick nav lists the variants first, the questions after them.
    return b.md === 'view' ? 'next' : 'prev';
  }
  let navTimer = 0;
  function playNav(it, md) {
    const pos = navPosOf(it, md);
    const dir = navDirection(navPos, pos);
    navPos = pos;
    window.designNavDirection = dir;
    if (!dir) return;
    if (dir === 'out') {
      // Land on the variant the user came from without the carousel sliding
      // there first: positions are set with transitions off for one beat.
      const ov = overviewOf(it);
      const cameFrom = activeDesignOf(it);
      const i = cameFrom ? slidesOf(it).findIndex(s => s.dataset.designId === cameFrom.dataset.design) : -1;
      if (i >= 0) ovIndex = i;
      if (ov) {
        ov.dataset.instant = 'true';
        clearTimeout(ov._instantTimer);
        ov._instantTimer = setTimeout(() => { ov.dataset.instant = 'false'; }, 60);
      }
    }
    body.dataset.dzNav = dir;
    clearTimeout(navTimer);
    navTimer = setTimeout(() => { delete body.dataset.dzNav; }, 320);
  }
  window.addEventListener('resize', () => {
    if (!on()) return;
    quickLevel = 0;
    quickKey = '';
    renderQuick(visibleIteration());
  });
  document.addEventListener('pointerdown', e => {
    document.querySelectorAll('.design-quick-qwrap[data-open="true"], .design-quick-morewrap[data-open="true"]').forEach(w => {
      if (!w.contains(e.target)) w.dataset.open = 'false';
    });
  });
  // Never forget the questions: every arrival on the overview (the boot
  // included) pulses the questions segment while any of them is open.
  document.addEventListener('overview:changed', () => {
    if (mode() !== 'overview') return;
    const q = quick && quick.querySelector('.design-quick-q[data-state="open"]');
    if (!q) return;
    q.dataset.pulse = 'false';
    void q.offsetWidth;
    q.dataset.pulse = 'true';
    q.addEventListener('animationend', () => { q.dataset.pulse = 'false'; }, { once: true });
  });

  // ── Questions slide (overview) + submit hint ────────────────────────────
  function renderQuestionsCard(it) {
    const card = overviewOf(it)?.querySelector('.design-ov-qcard');
    if (!card) return;
    const qs = questionsOf(it);
    const dgs = qs.map(q => analysisDigest(q.v));
    // Progress counts the decisions of an analysis view (its digest), a
    // plain view as one: "0 of 1" for a whole analysis said nothing.
    let total = 0, done = 0;
    qs.forEach((q, i) => {
      const decs = dgs[i] ? dgs[i].groups.flatMap(g => g.decs) : null;
      total += decs ? decs.length : 1;
      done += decs ? decs.filter(d => d.done).length : (q.done ? 1 : 0);
    });
    card.innerHTML = '';
    card.dataset.state = done < total ? 'open' : 'done';
    const head = el('div', 'design-ov-qhead');
    head.append(el('span', 'design-ov-qmark', '?'), el('strong', '', L.qLabel));
    card.append(head, el('p', 'design-ov-qprogress', done < total
      ? L.qProgress.replace('{done}', String(done)).replace('{n}', String(total))
      : L.qAllDone), progressBar(done, total));
    qs.forEach((q, i) => {
      const item = questionItem(q, () => goQuestion(q.id), i + 1);
      // A lone entry that only repeats the tile's heading stays out of sight.
      if (dgs[i] && q.title === L.qLabel) item.hidden = true;
      card.appendChild(item);
      if (dgs[i]) card.appendChild(questionDigest(q, dgs[i]));
    });
  }
  // An analysis view hands the overview its digest (templates-analysis-js.md
  // `__anDigest`): the tile previews the claim, the potential and every
  // decision — its finding while open, its answer once decided — instead of a
  // bare title. Each decision row opens the analysis right at that decision.
  function analysisDigest(v) {
    const root = v.matches('[data-analysis]') ? v : v.querySelector('[data-analysis]');
    if (!root || typeof root.__anDigest !== 'function') return null;
    try {
      const dg = root.__anDigest();
      return dg && dg.groups.some(g => g.decs.length) ? dg : null;
    } catch (_) { return null; }
  }
  function questionDigest(q, dg) {
    const box = el('div', 'design-ov-qdigest');
    if (dg.kpi || dg.what) {
      const brief = el('div', 'design-ov-qbrief');
      if (dg.kpi) {
        const k = el('div', 'design-ov-qkpi');
        k.append(el('strong', '', dg.kpi.value));
        if (dg.kpi.unit) k.append(el('span', 'design-ov-qkpi-unit', dg.kpi.unit));
        if (dg.kpi.label) k.append(el('small', '', dg.kpi.label));
        brief.append(k);
      }
      if (dg.what) brief.append(el('p', 'design-ov-qwhat', dg.what));
      box.append(brief);
    }
    const topics = el('div', 'design-ov-qtopics');
    dg.groups.forEach(g => {
      if (!g.decs.length) return;
      const t = el('section', 'design-ov-qtopic');
      if (g.color) t.style.setProperty('--c', g.color);
      const done = g.decs.filter(d => d.done).length;
      const th = el('div', 'design-ov-qtopic-head');
      if (g.label) th.append(el('span', 'design-ov-qtopic-name', g.label));
      th.append(el('span', 'design-ov-qtopic-n', done + '/' + g.decs.length));
      t.append(th);
      g.decs.forEach(d => {
        const row = el('button', 'design-ov-qdec');
        row.type = 'button';
        row.dataset.state = d.state;
        row.dataset.done = String(d.done);
        const txt = el('span', 'design-ov-qdec-text');
        txt.append(el('span', 'design-ov-qdec-label', d.label));
        if (d.line) txt.append(el('span', 'design-ov-qdec-line', d.line));
        row.append(el('span', 'design-quick-qstate', d.done ? '✓' : ''), txt);
        row.addEventListener('click', () => {
          goQuestion(q.id);
          try { d.go(); } catch (_) { /* the analysis opens on its own stage */ }
        });
        t.append(row);
      });
      topics.append(t);
    });
    box.append(topics);
    return box;
  }
  // Decision states inside the analysis views: a flip re-renders the tile.
  function digestKey(it) {
    return questionsOf(it).map(q => {
      const dg = analysisDigest(q.v);
      return dg ? dg.groups.map(g => g.decs.map(d => d.state).join(',')).join(';') : '';
    }).join('|');
  }
  function renderSubmitHint(it) {
    const ready = document.getElementById('panel-ready');
    const split = ready && ready.querySelector('.submit-split');
    if (!split) return;
    let hintEl = document.querySelector('.submit-open-questions');
    const open = on() && isLive(it) && !body.classList.contains('viewing-frozen')
      ? questionsOf(it).filter(q => !q.done) : [];
    if (!open.length) { if (hintEl) hintEl.hidden = true; return; }
    // ABOVE the call to action: the journey row (#journey, in .panel-status)
    // carries the submit button, so the hint opens that block; without a
    // journey row it sits right before the split button.
    const journey = document.getElementById('journey');
    const anchor = journey && journey.parentNode ? journey : split;
    if (!hintEl) hintEl = el('p', 'submit-open-questions');
    if (hintEl.nextSibling !== anchor || hintEl.parentNode !== anchor.parentNode) anchor.parentNode.insertBefore(hintEl, anchor);
    hintEl.hidden = false;
    hintEl.textContent = '';
    hintEl.appendChild(el('span', '', '⚠ ' + (open.length === 1 ? L.qSubmit1 : L.qSubmit.replace('{n}', String(open.length))) + ' '));
    const jump = el('button', 'link-btn', L.qJump);
    jump.type = 'button';
    jump.addEventListener('click', () => goQuestion(open[0].id));
    hintEl.appendChild(jump);
  }
  function refreshQuestions() {
    if (!on()) return;
    const it = visibleIteration();
    renderQuick(it);
    renderQuestionsCard(it);
    renderSubmitHint(it);
    layoutCarousel(it);
  }

  // ── ☰ panel: icon prefix + hover keycap per design row ─────────────────
  function decorateNav(metas) {
    // The overview is the first top-level item, so it is the first ☰ row too.
    // Its own class, not .screen-nav-design-heading: every design-row loop
    // (active state, note markers, keycaps) must keep seeing designs only.
    const nav = document.getElementById('screen-nav');
    if (nav && !nav.querySelector('.screen-nav-overview-item')) {
      const row = el('button', 'screen-nav-overview-item');
      row.type = 'button';
      const label = el('span');
      label.append(iconEl('grid', { size: 's' }), document.createTextNode(L.overview));
      const k = el('kbd', 'app-kbd screen-nav-kbd', 'Esc');
      k.setAttribute('aria-hidden', 'true');
      row.append(label, k);
      row.addEventListener('click', () => {
        if (typeof closePanel === 'function') closePanel();
        window.showOverview();
      });
      const group = el('div', 'screen-nav-group screen-nav-overview-group');
      group.appendChild(row);
      nav.insertBefore(group, nav.firstChild);
    }
    document.querySelectorAll('#screen-nav .screen-nav-design-heading').forEach(h => {
      const m = metas.find(x => x.id === h.dataset.designId);
      if (!m) return;
      if (m.color && h.parentElement) h.parentElement.style.setProperty('--nav-rail', m.color);
      const label = h.firstElementChild;
      if (label && !label.querySelector('.dz-icon')) label.insertBefore(iconEl(m.icon, { size: 's', color: m.color }), label.firstChild);
      // `icon N · name`, same digit as the hotkey.
      if (label && m.n <= 9 && !label.querySelector('.screen-nav-n')) {
        const ic = label.querySelector('.dz-icon');
        const num = el('span', 'screen-nav-n', m.n + ' ·');
        num.setAttribute('aria-hidden', 'true');
        label.insertBefore(num, ic ? ic.nextSibling : label.firstChild);
      }
      if (!h.querySelector('.screen-nav-kbd') && m.n <= 9) {
        const k = el('kbd', 'app-kbd screen-nav-kbd', String(m.n));
        k.setAttribute('aria-hidden', 'true');
        h.insertBefore(k, h.querySelector('.has-notes'));
        h.setAttribute('aria-keyshortcuts', String(m.n));
      }
    });
  }

  // ── Shortcut sheet ─────────────────────────────────────────────────────
  function kbdNode(spec) {
    const frag = document.createDocumentFragment();
    spec.split('+').forEach((k, i) => {
      if (i) frag.appendChild(document.createTextNode(' + '));
      // `|` separates alternative keys (←/→|A/D): one cap each, "or" between.
      k.split('|').forEach((alt, j) => {
        if (j) frag.appendChild(document.createTextNode(' / '));
        frag.appendChild(el('kbd', 'app-kbd', alt));
      });
    });
    return frag;
  }
  function buildSheet() {
    if (!sheet || sheet.firstChild) return;
    sheet.appendChild(el('h2', '', L.keysTitle));
    const dl = el('dl');
    const rows = [['Esc', L.overview], ['1–9', L.keysDesign], ['⇧+1–9', L.keysView], ['Tab', L.keysNext],
     ['←/→|A/D', L.keysCarousel], ['↑/↓|W/S', L.keysLevel], ['Enter', L.open], [L.space, L.keysDock], ['F', L.fav], ['Alt+1–9', L.keysRound], ['N', L.keysNotes], [L.ctrl + '+Enter', L.keysDockNext], [L.ctrl + '+' + L.space, L.keysDockClose],
     [L.ctrl + '+' + L.keysClick, L.keysPin], ['M', L.keysMenu], ['H', L.keysHide], ['T', L.keysTheme], ['?', L.keysTitle]];
    // V only where there is a device view to switch to.
    if (document.getElementById('viewport-toggle') && body.dataset.singleViewport !== 'true') rows.splice(9, 0, ['V', L.keysViewport]);
    rows.forEach(([k, label]) => {
      const dt = el('dt');
      dt.appendChild(kbdNode(k));
      dl.append(dt, el('dd', '', label));
    });
    sheet.appendChild(dl);
    const close = el('button', 'design-keys-close', L.keysClose);
    close.type = 'button';
    close.addEventListener('click', () => toggleSheet(false));
    sheet.appendChild(close);
  }
  // `?` shows the sheet AND the hotkey badges on the page (wireChromeHotkeys):
  // one key for "every hotkey", never a held Alt (it focuses the browser menu).
  function toggleSheet(force) {
    if (!sheet) return;
    const open = typeof force === 'boolean' ? force : sheet.hidden;
    sheet.hidden = !open;
    if (typeof window.conceptKeyBadges === 'function') window.conceptKeyBadges(open);
    if (open) sheet.querySelector('.design-keys-close')?.focus();
  }
  if (sheet) window.conceptKeySheet = toggleSheet;

  // ── Build / teardown ───────────────────────────────────────────────────
  let metas = [];
  // The device switch (#viewport-toggle and its per-mode icons,
  // § Responsive device views) rides next to the eye in the same quiet
  // corner; without the header it goes back to its own bottom-left spot.
  function placeDevices(inHeader) {
    const vt = document.getElementById('viewport-toggle');
    if (!vt) return;
    if (!vpHome) vpHome = { parent: vt.parentNode, next: vt.nextSibling };
    const modes = document.getElementById('viewport-modes');
    if (inHeader && H.main) {
      if (vt.parentNode !== H.main) H.main.appendChild(vt);
      if (modes && modes.previousSibling !== vt) vt.after(modes);
    } else if (vt.parentNode !== vpHome.parent) {
      vpHome.parent.insertBefore(vt, vpHome.next);
      if (modes) vt.after(modes);
    }
  }
  let vpHome = null;
  function placeEye(inHeader) {
    placeDevices(inHeader);
    if (!annoToggle || !annoHome) return;
    if (inHeader && H.eye) { if (annoToggle.parentNode !== H.eye) H.eye.appendChild(annoToggle); }
    else if (annoToggle.parentNode !== annoHome.parent) annoHome.parent.insertBefore(annoToggle, annoHome.next);
  }
  window.buildDesignOverview = function() {
    const it = visibleIteration();
    document.querySelectorAll('[data-design-overview]').forEach(n => { if (!it || n.parentNode !== it) n.remove(); });
    const old = overviewOf(it);
    if (old) old.remove();
    const all = designsOf(it);
    if (!all.length) {
      metas = [];
      if (quick) quick.innerHTML = '';
      placeEye(false);
      disarm();
      return;
    }
    // Header and quick nav on every design round; the overview carousel
    // (and with it Esc-to-overview) only where there is something to
    // compare; the favourite only where the round says they are alternatives.
    metas = all.map(metaOf);
    ensureStore(it);   // pins live in the store — single-design rounds too
    if (all.length >= 2) {
      const ov = el('div', 'design-ov');
      ov.dataset.designOverview = '';
      ov.hidden = true;
      ov.setAttribute('role', 'region');
      ov.setAttribute('aria-roledescription', 'carousel');
      ov.setAttribute('aria-label', L.overview);
      ov.dataset.overlay = overlayShown ? 'on' : 'off';
      const stage = el('div', 'design-ov-stage');
      const track = el('div', 'design-ov-track');
      all.forEach((d, i) => track.appendChild(buildSlide(it, d, metas[i])));
      if (viewsOf(it).length) track.appendChild(buildQuestionsSlide());
      stage.appendChild(track);
      ov.appendChild(stage);
      it.insertBefore(ov, all[0]);
      if (ovIndex >= track.children.length) ovIndex = 0;
    }
    buildHeader();
    buildQuick(it);
    buildSheet();
    decorateNav(metas);
    updateChrome();
    requestAnimationFrame(fitPreviews);
  };
  // Fit the clone's CONTENT, not its 1000px virtual canvas: a phone mock
  // (max-width ~420px) scaled by box/1000 shrank to an unreadable strip in
  // the middle of a wide card. The content's horizontal extent is measured
  // at scale 1 (union of the first two levels), then scaled to fill the box
  // and centred; wide desktop mocks still fall back to box/1000.
  function fitPreviews() {
    document.querySelectorAll('.design-ov-preview').forEach(p => {
      const w = p.clientWidth;
      const wrap = p.querySelector('.design-ov-scale');
      if (!(w > 0) || !wrap) return;
      wrap.style.setProperty('--dz-ov-scale', '1');
      wrap.style.setProperty('--dz-ov-x', '0px');
      wrap.style.setProperty('--dz-ov-y', '0px');
      // Rects are measured through every ancestor transform: a side slide
      // sits at scale(.74), so its content read 26 % smaller and the preview
      // was fitted 26 % too large — cropped to a corner that no longer showed
      // what differs between the variants. k = that ancestor scale.
      const box0 = wrap.getBoundingClientRect();
      const k = wrap.offsetWidth && box0.width ? box0.width / wrap.offsetWidth : 1;
      const origin = box0.left;
      const originTop = box0.top;
      // Two unions: everything down to three levels, and the same without
      // full-width CONTAINERS (the screen section, a centring wrapper) — a
      // 520px widget inside a 1000px section was fitted as if it were 1000px
      // wide and sat small in a sea of empty tile. The tight union wins when
      // it found anything.
      const all = { l: Infinity, r: -Infinity, t: Infinity, b: -Infinity };
      const tight = { l: Infinity, r: -Infinity, t: Infinity, b: -Infinity };
      const add = (u, r) => {
        u.l = Math.min(u.l, (r.left - origin) / k); u.r = Math.max(u.r, (r.right - origin) / k);
        u.t = Math.min(u.t, (r.top - originTop) / k); u.b = Math.max(u.b, (r.bottom - originTop) / k);
      };
      wrap.querySelectorAll(':scope > *, :scope > * > *, :scope > * > * > *').forEach(n => {
        const r = n.getBoundingClientRect();
        if (!r.width || !r.height) return;
        add(all, r);
        if (!(n.firstElementChild && r.width / k >= 0.9 * (wrap.offsetWidth || 1000))) add(tight, r);
      });
      const u = tight.r > tight.l ? tight : all;
      if (!(u.r > u.l) && wrap.firstElementChild && p.offsetParent && !p.dataset.emptyWarned) {
        p.dataset.emptyWarned = 'true';
        console.warn('[concept] overview preview measures empty: the mock has content but no size in the 1000×625 clone (templates-design.md § Mock authoring constraints)', (ovPreviews.get(p) || {}).design || '');
      }
      const PAD = 24;
      const content = u.r > u.l ? Math.min(1000, u.r - u.l + 2 * PAD) : 1000;
      const from = u.r > u.l ? Math.max(0, u.l - PAD) : 0;
      const tall = u.b > u.t ? u.b - u.t + 2 * PAD : 0;
      const fromY = u.b > u.t ? Math.max(0, u.t - PAD) : 0;
      const h = p.clientHeight;
      // Inside the CARD (never the whole stage): a full-app screen (content
      // >= 700 of the 1000px canvas) COVERS the card — the larger of the
      // width / height fit, capped at 2.5× — so the card's space is used; a
      // page taller than the card keeps its top (the app header) and crops
      // at the bottom. A narrower widget / phone mock is CONTAINED (whole,
      // up to 2.5×). The card's own background (the design's) fills what
      // the content does not reach. The info card sits bottom-left on top.
      const authorFit = p.dataset.ovFit;
      const full = authorFit ? authorFit === 'view' : content >= 700;
      // Component vs full view (#1): a COMPONENT (not a whole app view) is
      // shown at most 1.5x, centred, and may stay smaller than the card; a
      // full view fills the card as before. The author's `data-ov-fit`
      // wins; without it, tight content narrower than a full view (< 700px) that
      // is not a phone / tablet device view counts as a component.
      const component = authorFit ? authorFit === 'component'
        : !full && !p.dataset.ovDevice;
      p.dataset.fit = full ? 'cover' : 'contain';
      // Contain (component / element): the whole mock, as large as the card
      // allows - cap 4x, so a small widget still fills >= 2/3 of the card
      // instead of sitting small in a sea of empty tile. Cover (full app)
      // stays capped at 2.5x.
      let scale = Math.min(full ? 2.5 : component ? 1.5 : 4, tall ? (full ? Math.max(w / content, h / tall) : Math.min(w / content, h / tall)) : w / content);
      let cx = from, cy = fromY, cw = content, ch = tall || h / Math.max(scale, 0.01);
      let topAnchor = full && tall * scale > h + 0.5;
      // `data-ov-demo`: zoom onto the differing element instead — fitted
      // (contain, up to 4×) to its own box, centred.
      const demo = p.dataset.demo && demoTarget(wrap, p.dataset.demo);
      let focus = null; // content-space box that MUST stay visible and clear of the info card
      if (p.dataset.demo && !demo && p.offsetParent && !p.dataset.demoWarned) {
        p.dataset.demoWarned = 'true';
        console.warn('[concept] data-ov-demo selector matches nothing in the preview clone (ids are namespaced there - use a class / attribute selector):', p.dataset.demo, (ovPreviews.get(p) || {}).design || '');
      }
      if (demo) {
        const r = demo.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          const dl = (r.left - origin) / k, dt = (r.top - originTop) / k, dw = r.width / k, dh = r.height / k;
          // A demo target that is (nearly) the whole screen shows nothing the
          // plain fit does not: fall back to the normal fit + diff focus.
          const huge = dw >= 0.9 * (wrap.offsetWidth || 1000) && dh >= 0.8 * (tall || dh);
          if (huge) {
            if (!p.dataset.demoWarned) {
              p.dataset.demoWarned = 'true';
              console.warn('[concept] data-ov-demo target is the whole screen - ignored; name the element that differs:', p.dataset.demo);
            }
          } else {
            const DP = 32;
            scale = Math.max(0.05, Math.min(4, w / (dw + 2 * DP), h / (dh + 2 * DP)));
            cx = dl; cy = dt; cw = dw; ch = dh;
            topAnchor = false;
            p.dataset.fit = 'demo';
            focus = { l: dl, t: dt, r: dl + dw, b: dt + dh };
          }
        }
      }
      if (!focus) focus = diffBox(p, wrap, origin, originTop, k);
      wrap.style.removeProperty('--dz-ov-scale');
      wrap.style.removeProperty('--dz-ov-x');
      wrap.style.removeProperty('--dz-ov-y');
      let offX = (w - cw * scale) / 2 - cx * scale;
      let offY = topAnchor ? -cy * scale : (h - ch * scale) / 2 - cy * scale;
      // The part that differs between the variants must be on screen and NOT
      // under the bottom-left info card (a cover crop from the top showed an
      // empty hero; the card then hid the one difference).
      if (focus) {
        const pr = p.getBoundingClientRect();
        const k2 = p.clientWidth && pr.width ? pr.width / p.clientWidth : 1;
        const ovEl = p.parentElement && p.parentElement.querySelector('.design-ov-overlay');
        const orr = ovEl ? ovEl.getBoundingClientRect() : null;
        const ovr = orr && orr.width > 0 ? { l: (orr.left - pr.left) / k2, r: (orr.right - pr.left) / k2, t: (orr.top - pr.top) / k2, b: (orr.bottom - pr.top) / k2 } : null;
        const cover = p.dataset.fit === 'cover';
        const fw = (focus.r - focus.l) * scale, fh = (focus.b - focus.t) * scale;
        if (cover && content * scale > w + 1) {
          offX = Math.min(-from * scale, Math.max(w - (from + content) * scale, w / 2 - (focus.l + focus.r) / 2 * scale));
        }
        const hit = () => ovr && offX + focus.l * scale < ovr.r && offX + focus.r * scale > ovr.l;
        const availB = hit() ? Math.max(0, ovr.t - 8) : h - 8;
        if (cover) {
          const want = fh <= availB - 8 ? (availB - fh) / 2 - focus.t * scale : 8 - focus.t * scale;
          offY = Math.min(-fromY * scale, Math.max(h - (fromY + tall) * scale, want));
        } else if (hit() && offY + focus.b * scale > ovr.t - 8) {
          offY = Math.max(8 - focus.t * scale, offY - (offY + focus.b * scale - (ovr.t - 8)));
        }
        const bottom = offY + focus.b * scale, top = offY + focus.t * scale;
        if ((hit() && bottom > ovr.t) || top < -1 || bottom > h + 1 || fw > w + 1) {
          if (p.offsetParent && !p.dataset.focusWarned) {
            p.dataset.focusWarned = 'true';
            console.warn('[concept] overview preview: the differing part does not fit beside the info card - move the difference up / out of the bottom-left or name it with data-ov-demo', (ovPreviews.get(p) || {}).design || '');
          }
        }
      }
      // Veil: the differing part covers well under the card → dim the rest
      // around a feathered focus box (CSS `.design-ov-preview[data-veil]`).
      const VP = 14;
      const vl = focus ? Math.max(0, offX + focus.l * scale - VP) : 0, vt = focus ? Math.max(0, offY + focus.t * scale - VP) : 0;
      const vw = focus ? Math.min(w, offX + focus.r * scale + VP) - vl : 0, vh = focus ? Math.min(h, offY + focus.b * scale + VP) - vt : 0;
      if (focus && vw > 0 && vh > 0 && vw * vh < 0.55 * w * h) {
        p.dataset.veil = 'true';
        p.style.setProperty('--dz-ov-fx', vl.toFixed(1) + 'px');
        p.style.setProperty('--dz-ov-fy', vt.toFixed(1) + 'px');
        p.style.setProperty('--dz-ov-fw', vw.toFixed(1) + 'px');
        p.style.setProperty('--dz-ov-fh', vh.toFixed(1) + 'px');
      } else {
        delete p.dataset.veil;
      }
      p.style.setProperty('--dz-ov-scale', String(scale));
      p.style.setProperty('--dz-ov-x', offX.toFixed(1) + 'px');
      p.style.setProperty('--dz-ov-y', offY.toFixed(1) + 'px');
    });
  }
  // What differs between the variants, as one content-space box (union of the
  // elements of THIS preview whose tag + class + own text is missing from at
  // least one sibling variant's preview; full-width containers skipped).
  // null when there is no sibling or nothing differs - then a console.warn
  // says the overview cannot show a difference (templates-design.md, Mock
  // authoring: variants must differ above the fold, in the first screen).
  const ovSigCache = new WeakMap();
  function ovSigs(wrap) {
    let c = ovSigCache.get(wrap);
    if (c) return c;
    const nodes = [...wrap.querySelectorAll('*')];
    const own = n => [...n.childNodes].filter(x => x.nodeType === 3).map(x => x.textContent.trim()).join(' ');
    const set = new Set();
    const per = new Map();
    nodes.forEach(n => { const g = n.tagName + '|' + (n.getAttribute('class') || '') + '|' + own(n); per.set(n, g); set.add(g); });
    c = { set, per, nodes };
    ovSigCache.set(wrap, c);
    return c;
  }
  function diffBox(p, wrap, origin, originTop, k) {
    const sibs = [...document.querySelectorAll('.design-ov-preview')].filter(q => q !== p && q.closest('.design-ov') === p.closest('.design-ov') && q.querySelector('.design-ov-scale'));
    if (!sibs.length) return null;
    const me = ovSigs(wrap);
    const others = sibs.map(q => ovSigs(q.querySelector('.design-ov-scale')).set);
    const uniq = new Set(me.nodes.filter(n => others.some(o => !o.has(me.per.get(n)))));
    if (!uniq.size) {
      if (p.offsetParent && !p.dataset.sameWarned) {
        p.dataset.sameWarned = 'true';
        console.warn('[concept] overview previews of the variants are visually identical - the differing part is not in the first screen', (ovPreviews.get(p) || {}).design || '');
      }
      return null;
    }
    const W = wrap.offsetWidth || 1000;
    let u = null;
    uniq.forEach(n => {
      if (uniq.size < 400 && [...n.children].some(c => uniq.has(c))) return;
      const r = n.getBoundingClientRect();
      if (!r.width || !r.height || r.width / k >= 0.9 * W) return;
      const b = { l: (r.left - origin) / k, r: (r.right - origin) / k, t: (r.top - originTop) / k, b: (r.bottom - originTop) / k };
      u = u ? { l: Math.min(u.l, b.l), r: Math.max(u.r, b.r), t: Math.min(u.t, b.t), b: Math.max(u.b, b.b) } : b;
    });
    return u;
  }
  // The element a `data-ov-demo` selector names, inside a preview clone.
  // Ids are namespaced in a clone: author with a class / attribute selector.
  function demoTarget(wrap, sel) {
    try { return wrap.querySelector(sel); } catch (_) { return null; }
  }
  // Demo loop: every few seconds the centred demo's element gets
  // `ov-demo-play` for a moment (authors drive the motion from
  // `.ov-demo-play` in their mock CSS; plain CSS animations just run).
  // Still under reduced motion, paused while the tab is hidden.
  (function demoLoop() {
    if (typeof setInterval !== 'function') return;
    const still = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setInterval(() => {
      if (document.hidden || still()) return;
      document.querySelectorAll('.design-ov-slide[data-pos="cur"] .design-ov-preview[data-demo]').forEach(p => {
        const t = demoTarget(p.querySelector('.design-ov-scale') || p, p.dataset.demo);
        if (!t) return;
        t.classList.remove('ov-demo-play');
        void t.offsetWidth;
        t.classList.add('ov-demo-play');
        setTimeout(() => t.classList.remove('ov-demo-play'), 2200);
      });
    }, 3600);
  })();
  window.addEventListener('resize', () => requestAnimationFrame(fitPreviews));
  document.addEventListener('overview:changed', () => requestAnimationFrame(fitPreviews));

  // ── Projection: header, quick nav, carousel, pins ─────────────────────────
  function updateChrome() {
    const it = visibleIteration();
    noteVisit(it);
    paintChanges(it);
    const active = on() && metas.length > 0;
    const hasOverview = !!overviewOf(it);
    placeEye(active);
    const navOv = document.querySelector('#screen-nav .screen-nav-overview-group');
    if (navOv) navOv.hidden = !(active && hasOverview);
    if (!active) { if (hint) hint.hidden = true; renderSubmitHint(it); return; }
    const st = readState(it);
    const fav = validFavorite(it, st);
    const live = isLive(it) && !body.classList.contains('viewing-frozen');
    const md = mode();
    if (navOv) navOv.firstElementChild.dataset.active = String(md === 'overview');
    playNav(it, md);
    renderQuick(it);
    renderQuestionsCard(it);
    renderSubmitHint(it);
    const ov = overviewOf(it);
    if (ov) {
      const favs = favOn(it);
      ov.dataset.favorites = String(favs);
      ov.dataset.hasFavorite = String(!!fav);
      ov.querySelectorAll('.design-ov-slide[data-design-id]').forEach(slide => {
        const isFav = slide.dataset.designId === fav;
        slide.dataset.favorite = String(isFav);
        const btn = slide.querySelector('.design-ov-star');
        btn.hidden = !favs;
        btn.textContent = isFav ? '★' : '☆';
        btn.setAttribute('aria-pressed', String(isFav));
        btn.setAttribute('aria-label', isFav ? L.favUnset : L.favSet);
        btn.disabled = !live;
        setTip(btn, isFav ? L.favUnset : L.favSet, 'F');
      });
      layoutCarousel(it);
      paintOverlay();
    }
    if (md !== 'design' || !live) disarm();
    renderPins(it, st, live);
  }
  window.updateDesignChrome = updateChrome;
  function refresh() { if (on()) updateChrome(); }
  window.refreshDesignOverview = refresh;
  // Answering a question updates badge, list, card and submit hint — but
  // only when an answered state actually flipped, so typing never rebuilds
  // a quick nav the pointer is resting on.
  let answeredKey = '';
  function onAnswerChange() {
    if (!on()) return;
    const it = visibleIteration();
    const key = questionsOf(it).map(q => q.done ? 1 : 0).join('') + '#' + digestKey(it);
    if (key === answeredKey) return;
    answeredKey = key;
    refreshQuestions();
  }
  // Any interaction or scroll inside a question counts as answering it — a
  // mere visit does not. Runtime only; typed notes persist through the fields.
  function markInteracted(e) {
    const v = e.target && e.target.closest && e.target.closest('section[data-view]');
    if (!v || v.dataset.interacted === 'true' || !on()) return;
    v.dataset.interacted = 'true';
    onAnswerChange();
  }
  ['click', 'input', 'change', 'keydown', 'wheel', 'touchmove', 'scroll'].forEach(t =>
    document.addEventListener(t, markInteracted, true));
  document.addEventListener('input', onAnswerChange);
  document.addEventListener('change', () => setTimeout(onAnswerChange, 0));
  document.addEventListener('iteration:changed', () => toggleSheet(false));
  // A NEW round always opens on the overview start page (first card), not
  // where the previous round was left. Per viewer: localStorage remembers the
  // last live round this page showed; the first ever visit restores as usual.
  const ROUND_KEY = 'concept-last-round:' + location.pathname;
  document.addEventListener('iteration:changed', () => {
    setTimeout(() => {
      const it = visibleIteration();
      if (!on() || !isLive(it)) return;
      let last = null;
      const now = String(it.dataset.iteration);
      try { last = localStorage.getItem(ROUND_KEY); } catch (e) { /* private mode */ }
      if (typeof _guardedSetItem === 'function') _guardedSetItem(ROUND_KEY, now);
      if (last && last !== now && overviewOf(it)) { ovIndex = 0; window.showOverview(); layoutCarousel(it); }
      if (last && last !== now) pulseChromeGlow();
    }, 0);
  });

  // ── User pins (Ctrl + click) ───────────────────────────────────────────
  // Notes set while body.anno-hidden is on stay visible (data-upin-fresh) until
  // the eye shows everything again. The set is shared with the document-pin
  // engine (§ Document pins); either engine clears it on un-hide.
  const freshPins = window.conceptFreshPins || (window.conceptFreshPins = new Set());
  new MutationObserver(() => {
    if (body.classList.contains('anno-hidden') || !freshPins.size) return;
    freshPins.clear();
    document.querySelectorAll('[data-upin-fresh]').forEach(n => n.removeAttribute('data-upin-fresh'));
  }).observe(body, { attributes: true, attributeFilter: ['class'] });
  let armed = null;   // 'ctrl' while the key is held, 'tap' after the header button
  let draft = null;   // the pin being placed, until saved or discarded
  function arm(kind) {
    if (!on() || mode() !== 'design') return;
    // No own-note hint / crosshair while the menu is open.
    if (body.classList.contains('panel-open')) return;
    const it = visibleIteration();
    if (!isLive(it) || body.classList.contains('viewing-frozen')) return;
    armed = kind;
    body.classList.add('upin-armed');
    if (hint) {
      hint.textContent = '';
      if (kind === 'ctrl') {
        hint.appendChild(el('kbd', 'app-kbd', L.ctrl));
        hint.appendChild(document.createTextNode(' ' + L.upinHint));
      } else hint.textContent = L.upinTap;
      hint.hidden = false;
    }
    if (H.pin) H.pin.setAttribute('aria-pressed', String(kind === 'tap'));
  }
  function disarm() {
    if (!armed) return;
    armed = null;
    body.classList.remove('upin-armed');
    if (hint) hint.hidden = true;
    if (H.pin) H.pin.setAttribute('aria-pressed', 'false');
  }
  const fieldFocused = t => !!(t && t.closest && t.closest('textarea, input, select, [contenteditable=""], [contenteditable="true"], #feedback-dock, .anno-bubble, .upin-editor'));
  document.addEventListener('keydown', e => {
    if (document.body.classList.contains('panel-open')) return;
    if ((e.key === 'Control' || e.key === 'Meta') && !e.repeat && !fieldFocused(e.target)) arm('ctrl');
  });
  document.addEventListener('keyup', e => {
    if ((e.key === 'Control' || e.key === 'Meta') && armed === 'ctrl') disarm();
  });
  window.addEventListener('blur', () => { if (armed === 'ctrl') disarm(); });
  document.addEventListener('pointermove', e => {
    if (armed === 'ctrl' && !e.ctrlKey && !e.metaKey) disarm();
  });
  // The box a pin is measured against and hosted in. Never a non-rendering
  // child (<style> / <script> / <template> / a hidden node) nor a small
  // sibling such as a table of contents: a zero-size first child made every
  // pin land at 100 % / 100 % — "at the end of the page" (#992). A framed
  // mock-up wins; otherwise the one child that fills the screen; otherwise
  // the screen itself.
  const NO_BOX = /^(script|style|template|link|meta|noscript|textarea)$/i;
  function contentBox(screen) {
    const frame = screen.querySelector(':scope > .device-frame');
    if (frame) return frame;
    const kids = [...screen.children].filter(c => !c.hasAttribute('data-anno-layer') && !c.classList.contains('device-stage')
      && !c.classList.contains('upin-layer') && !NO_BOX.test(c.tagName) && !c.hidden && !c.hasAttribute('data-engine-store'));
    const sr = screen.getBoundingClientRect();
    if (!sr.width || !sr.height) return kids[0] || screen;   // no layout: first rendered child
    const fills = kids.filter(c => {
      const r = c.getBoundingClientRect();
      return r.width >= sr.width * 0.9 && r.height >= sr.height * 0.9;
    });
    return fills.length === 1 ? fills[0] : screen;
  }
  // Everything that is the engine's own UI: a pin is never set over it.
  const PIN_OWN_UI = '.upin, .upin-why, .anno, .device-stage, #feedback-dock, #decision-panel, #design-header, .design-ov, .anno-bubble, textarea, input, select';
  function describeTarget(node, screen) {
    if (!node || node.nodeType !== 1 || node === screen) return '';
    let s = node.tagName.toLowerCase();
    if (node.id) s = '#' + node.id;
    else {
      const cls = [...node.classList].filter(c => !/^upin/.test(c)).slice(0, 2);
      if (cls.length) s += '.' + cls.join('.');
    }
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    return text ? s + ' "' + text + '"' : s;
  }
  // ── Device views (#1426) ────────────────────────────────────────────────
  // Phone / tablet show clones of the screen inside `.device-viewport`. A
  // note set there is percent of that frame's own content box (so it survives
  // the fit scale and scrolling) and records `view` + `orient`.
  const framedView = () => {
    const m = body.dataset.viewportMode;
    return m && m !== 'desktop' ? m : '';
  };
  // The box a pin's percentages refer to, in screen pixels.
  function hostBox(host) {
    const r = host.getBoundingClientRect();
    if (!host.classList.contains('device-viewport')) return r;
    const k = host.offsetWidth && r.width ? r.width / host.offsetWidth : 1;
    return { left: r.left - host.scrollLeft * k, top: r.top - host.scrollTop * k,
      width: host.clientWidth ? host.clientWidth * k : r.width,
      height: host.scrollHeight ? host.scrollHeight * k : r.height };
  }
  const pctOf = (v, lo, size) => Math.round(Math.min(100, Math.max(0, ((v - lo) / (size || 1)) * 100)) * 10) / 10;
  const newPinId = () => 'up-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const framePlace = vp => ({ view: framedView(), orient: (vp.closest('.device-shell') || vp).dataset.orientation || 'portrait' });
  // A spot that cannot take a note says why, with a switch where one helps.
  let whyTimer = 0;
  function sayWhy(text, action, act) {
    document.querySelectorAll('.upin-why').forEach(n => n.remove());
    clearTimeout(whyTimer);
    const line = el('div', 'upin-why');
    line.setAttribute('role', 'status');
    line.appendChild(el('span', '', text));
    if (act) {
      const b = el('button', 'upin-why-switch', action);
      b.type = 'button';
      b.addEventListener('click', () => { line.remove(); act(); });
      line.appendChild(b);
    }
    body.appendChild(line);
    whyTimer = setTimeout(() => line.remove(), 8000);
  }
  function sayUnmapped() {
    const desktop = document.querySelector('.viewport-mode[data-mode="desktop"]');
    sayWhy(L.upinUnmapped, L.upinShowDesktop, desktop && (() => desktop.click()));
  }
  // Child-index paths match the overview clone to a device frame: both are
  // copies of the authored screen, less the engine's layers and scripts.
  const cloneKids = n => [...n.children].filter(c => c.tagName !== 'SCRIPT'
    && !c.matches('[data-anno-layer], .device-stage, .upin-layer'));
  // The overview preview is an unframed layout, so its percentages do not
  // hold in a device view: find the same element in the default frame and
  // keep the offset inside it. `null` = it cannot be shown there.
  function mapToFrame(screen, path, fx, fy) {
    const vp = screen.querySelector(':scope > .device-stage .device-viewport');
    const node = vp && path.reduce((n, i) => n && cloneKids(n)[i], vp);
    if (!node) return null;
    let b = node.getBoundingClientRect();
    if (!b.width || !b.height) return null;
    const v = vp.getBoundingClientRect();
    const y = b.top + fy * b.height;
    if (v.height && (y < v.top || y > v.bottom)) {
      const k = vp.offsetWidth ? v.width / vp.offsetWidth : 1;
      vp.scrollTop += (y - v.top - v.height / 2) / (k || 1);
      b = node.getBoundingClientRect();
    }
    const box = hostBox(vp);
    return { x: pctOf(b.left + fx * b.width, box.left, box.width), y: pctOf(b.top + fy * b.height, box.top, box.height),
      ...framePlace(vp) };
  }
  // Ctrl+click on the overview's centre preview (#887): the clone is inert,
  // so the spot is measured on the clone; then the design opens on the
  // previewed page with the draft at the same place.
  function overviewPin(e) {
    const it = visibleIteration();
    const preview = e.target.closest && e.target.closest('.design-ov-slide[data-pos="cur"] .design-ov-preview');
    const entry = preview && ovPreviews.get(preview);
    if (!entry || !entry.screen || !isLive(it) || body.classList.contains('viewing-frozen')) return false;
    const wrap = preview.querySelector('.design-ov-scale');
    const box = wrap && (wrap.querySelector(':scope > .device-frame') || wrap.firstElementChild || wrap);
    if (!box) return false;
    const r = box.getBoundingClientRect();
    if (!r.width || !r.height || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return false;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (armed === 'tap') disarm();
    closeOtherNotes(null);
    // Inert nodes are not hit-tested: the deepest clone node under the point.
    let hit = null;
    box.querySelectorAll('*').forEach(n => {
      const b = n.getBoundingClientRect();
      if (b.width && b.height && e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom) hit = n;
    });
    const spot = hit || box;
    const h = spot.getBoundingClientRect();
    const path = [];
    for (let n = spot; n !== wrap; n = n.parentElement) path.unshift(cloneKids(n.parentElement).indexOf(n));
    const note = {
      id: newPinId(), design: entry.design, screen: entry.screen.id,
      x: pctOf(e.clientX, r.left, r.width), y: pctOf(e.clientY, r.top, r.height),
      target: describeTarget(hit, box).split(entry.prefix).join(''), text: ''
    };
    draft = null;
    entry.open();
    if (framedView()) {
      const at = mapToFrame(entry.screen, path, (e.clientX - h.left) / h.width, (e.clientY - h.top) / h.height);
      if (!at) { sayUnmapped(); return true; }
      Object.assign(note, at);
    }
    draft = note;
    if (body.classList.contains('anno-hidden')) freshPins.add(draft.id);
    const now = visibleIteration();
    renderPins(now, readState(now), true);
    return true;
  }
  // A click outside the screen's DOM that still lands on the screen's box:
  // chrome overlaying it. Not the engine's own controls (PIN_OWN_UI).
  function overChrome(e, screen) {
    if (!e.target.closest || e.target.closest(PIN_OWN_UI)) return false;
    const r = screen.getBoundingClientRect();
    return !!(r.width && r.height && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
  }
  // While pin mode is on, chrome must not act on the press that sets a pin:
  // the section nav / quick nav act on pointerdown, before any click.
  document.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'mouse' || !(armed || e.ctrlKey || e.metaKey) || !on() || mode() !== 'design') return;
    if (body.classList.contains('viewing-frozen')) return;
    const it = visibleIteration();
    const screen = isLive(it) && activeScreenOf(activeDesignOf(it));
    if (!screen || screen.contains(e.target) || !overChrome(e, screen)) return;
    e.stopImmediatePropagation();
  }, true);
  document.addEventListener('click', e => {
    if (!armed && !(e.ctrlKey || e.metaKey)) return;
    if (on() && mode() === 'overview' && overviewPin(e)) return;
    if (!on() || mode() !== 'design') return;
    const it = visibleIteration();
    if (!isLive(it) || body.classList.contains('viewing-frozen')) return;
    const d = activeDesignOf(it);
    const screen = activeScreenOf(d);
    if (!screen) return;
    if (e.target.closest('.upin, .upin-why, .anno')) return;
    let box, frame = null;
    if (framedView()) {
      // Only the simulated screen takes a note; page chrome floating over it
      // counts as the frame under the point.
      const inside = screen.contains(e.target);
      frame = inside ? e.target.closest('.device-viewport') : overChrome(e, screen)
        && [...screen.querySelectorAll('.device-viewport')].find(v => {
          const b = v.getBoundingClientRect();
          return e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom;
        });
      if (!frame) {
        if (inside) { e.preventDefault(); e.stopImmediatePropagation(); sayWhy(L.upinOutside); }
        return;
      }
      box = hostBox(frame);
    } else {
      if (e.target.closest('.device-stage')) return;
      box = contentBox(screen).getBoundingClientRect();
      // Page chrome (table of contents, section nav) that floats over the
      // screen takes a pin too (#992): the point only has to lie on the screen.
      if (!screen.contains(e.target) && !overChrome(e, screen)) return;
    }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    if (armed === 'tap') disarm();
    // Setting a new pin closes every other open note first (own editors and
    // annotation bubbles), keeping what was typed in them.
    closeOtherNotes(null);
    // A frame clone prefixes its ids (`dv1-`): name the authored element.
    const target = describeTarget(e.target, frame || screen);
    draft = {
      id: newPinId(), design: d.dataset.design, screen: screen.id,
      x: pctOf(e.clientX, box.left, box.width), y: pctOf(e.clientY, box.top, box.height),
      target: frame ? target.replace(/^#dv\d+-/, '#') : target, text: '',
      ...(frame ? framePlace(frame) : {})
    };
    // Set while everything is hidden: this note stays visible (data-upin-fresh).
    if (body.classList.contains('anno-hidden')) freshPins.add(draft.id);
    renderPins(it, readState(it), true);
  }, true);
  // Touch path for an own pin: a long-press (~500 ms, no movement) on the
  // content does what Ctrl+click does — it replays a Ctrl+click at that point
  // into the handler above, then swallows the click the lift would fire.
  const LONG_PRESS_MS = 500, LONG_PRESS_SLOP = 10;
  let lp = null, swallowClickUntil = 0;
  function cancelLongPress() { if (lp) { clearTimeout(lp.timer); lp = null; } }
  document.addEventListener('pointerdown', e => {
    cancelLongPress();
    if (e.pointerType === 'mouse' || !e.isPrimary || !on() || mode() !== 'design') return;
    if (e.target.closest('.upin, .upin-why, .anno, button, a, textarea, input, select, #feedback-dock')) return;
    const x = e.clientX, y = e.clientY, target = e.target;
    lp = { x, y, timer: setTimeout(() => {
      lp = null;
      swallowClickUntil = Date.now() + 1500;
      target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: x, clientY: y, ctrlKey: true, view: window }));
    }, LONG_PRESS_MS) };
  }, true);
  document.addEventListener('pointermove', e => {
    if (lp && Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > LONG_PRESS_SLOP) cancelLongPress();
  }, true);
  ['pointerup', 'pointercancel', 'scroll'].forEach(t => document.addEventListener(t, cancelLongPress, true));
  document.addEventListener('contextmenu', e => { if (lp || Date.now() < swallowClickUntil) e.preventDefault(); }, true);
  document.addEventListener('click', e => {
    if (e.isTrusted && Date.now() < swallowClickUntil) { swallowClickUntil = 0; e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  function savePin(pin, text) {
    const it = visibleIteration();
    const st = withOrphans(it, readState(it, true), pin.id);   // the note being placed is not its own orphan
    const t = String(text || '').trim();
    const idx = st.pins.findIndex(p => p.id === pin.id);
    if (!t) { if (idx >= 0) st.pins.splice(idx, 1); }
    else if (idx >= 0) { st.pins[idx].text = t; st.pins[idx].x = pin.x; st.pins[idx].y = pin.y; }
    else st.pins.push({ ...pin, text: t });
    // The write re-renders, so the draft must be gone by then — but it stays
    // (and its editor with the typed note) when there is no store to take it.
    if (!storeOf(it)) return;
    if (draft && draft.id === pin.id) draft = null;
    if (!t) forgetPin(it, pin.id);
    writeState(it, st);
    if (!t) forgetPin(it, pin.id);   // again: the write's own save re-stored the text
  }
  // A note is never held back for a blur (#929, same rule as § Free Pins):
  // every keystroke that leaves text in the field upserts the pin into the
  // store (and so localStorage + the bridge draft) WITHOUT re-rendering — the
  // editor keeps its focus. Before, a new design note lived only in its editor
  // until Enter / blur, so a reload or a rebuild in that window dropped it.
  function persistTyped(pin, text) {
    const t = String(text || '').trim();
    if (!t) return;
    const it = visibleIteration();
    if (!it || !isLive(it)) return;
    const st = withOrphans(it, readState(it, true), pin.id);
    const i = st.pins.findIndex(p => p.id === pin.id);
    if (i >= 0) { if (st.pins[i].text === t) return; st.pins[i].text = t; } else st.pins.push({ ...pin, text: t });
    ensureStore(it);
    const ta = storeOf(it);
    if (!ta) return;
    ta.value = JSON.stringify(normalise(st));
    ta.setAttribute('data-touched', 'true');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    try { _userInteracted = true; } catch (e) { /* not initialised yet */ }
  }
  function discardDraft() {
    const d = draft;
    draft = null;
    const it = visibleIteration();
    // Esc on a fresh note that already reached the store removes it again.
    const stored = d && isLive(it) && readState(it).pins.some(p => p.id === d.id);
    if (stored) { forgetPin(it, d.id); const st = readState(it); st.pins = st.pins.filter(p => p.id !== d.id); writeState(it, st); forgetPin(it, d.id); return; }
    renderPins(it, readState(it), isLive(it));
  }
  // The editor sits inside the screen, whose frame clips it — a phone mock-up
  // is narrower than pin + editor — so it is placed by measuring: open on the
  // side with room, then clamp it inside the content box.
  // What of the host is actually on screen: the host box cut by every
  // overflow-clipping ancestor (framed mock-up, scroller, scaled preview) and
  // the viewport. Measuring the host alone let a pin near the screen's top
  // open an editor that a clipping ancestor cut off. A zero-size ancestor
  // (no layout) is skipped.
  function visibleBounds(host) {
    const h = host.getBoundingClientRect();
    let b = { left: h.left, top: h.top, right: h.right, bottom: h.bottom };
    for (let p = host.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (!/(auto|scroll|hidden|clip)/.test(cs.overflowX + ' ' + cs.overflowY)) continue;
      const r = p.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      b = { left: Math.max(b.left, r.left), top: Math.max(b.top, r.top),
        right: Math.min(b.right, r.right), bottom: Math.min(b.bottom, r.bottom) };
    }
    if (window.innerWidth && window.innerHeight) {
      b = { left: Math.max(b.left, 0), top: Math.max(b.top, 0),
        right: Math.min(b.right, window.innerWidth), bottom: Math.min(b.bottom, window.innerHeight) };
    }
    b.width = b.right - b.left;
    b.height = b.bottom - b.top;
    return b;
  }
  function placeEditor(wrap) {
    const ed = wrap.querySelector('.upin-editor');
    const host = wrap.closest('.upin-host');
    if (!ed || ed.hidden || !host) return;
    const gap = 8;
    const b = visibleBounds(host);
    if (!(b.width > 0) || !(b.height > 0)) return;
    delete wrap.dataset.flipX;
    delete wrap.dataset.flipY;
    ['left', 'right', 'top', 'bottom', 'width', 'maxHeight', 'overflowY'].forEach(p => { ed.style[p] = ''; });
    if (ed.getBoundingClientRect().width > b.width - 2 * gap) ed.style.width = Math.max(160, b.width - 2 * gap) + 'px';
    // Taller than the visible area on any side: cap it and scroll inside (a
    // fixed portal cannot work here — the pin sits in a transformed wrapper).
    if (ed.getBoundingClientRect().height > b.height - 2 * gap) {
      ed.style.maxHeight = Math.max(80, b.height - 2 * gap) + 'px';
      ed.style.overflowY = 'auto';
    }
    let r = ed.getBoundingClientRect();
    if (r.right > b.right - gap) { wrap.dataset.flipX = 'true'; r = ed.getBoundingClientRect(); }
    if (r.left < b.left + gap || r.right > b.right - gap) {
      const left = Math.min(Math.max(r.left, b.left + gap), b.right - gap - r.width);
      ed.style.left = (left - wrap.getBoundingClientRect().left) + 'px';
      ed.style.right = 'auto';
    }
    r = ed.getBoundingClientRect();
    if (r.bottom > b.bottom - gap) { wrap.dataset.flipY = 'true'; r = ed.getBoundingClientRect(); }
    if (r.top < b.top + gap || r.bottom > b.bottom - gap) {
      const top = Math.max(Math.min(r.top, b.bottom - gap - r.height), b.top + gap);
      ed.style.top = (top - wrap.getBoundingClientRect().top) + 'px';
      ed.style.bottom = 'auto';
    }
    // A device frame is narrow, so the clamp can land the editor on its own
    // pin: move it under (else over) the pin where there is room.
    if (!host.classList.contains('device-viewport')) return;
    r = ed.getBoundingClientRect();
    const p = wrap.querySelector('.upin-pin').getBoundingClientRect();
    if (r.right <= p.left || r.left >= p.right || r.bottom <= p.top || r.top >= p.bottom) return;
    const top = p.bottom + gap + r.height <= b.bottom - gap ? p.bottom + gap
      : p.top - gap - r.height >= b.top + gap ? p.top - gap - r.height : null;
    if (top === null) return;
    ed.style.top = (top - wrap.getBoundingClientRect().top) + 'px';
    ed.style.bottom = 'auto';
  }
  // Own pins take attachments like every other note: the textarea carries
  // data-attachable and an .attach-slot, slot key `upin-ta-<pin id>`.
  const upinSlot = id => 'upin-ta-' + id;
  function commitEditor(ed) {
    const wrap = ed.closest('.upin');
    const ta = ed.querySelector('textarea');
    if (!wrap || !ta || ta.readOnly) return;
    const id = wrap.dataset.upinId;
    if (draft && draft.id === id) { if (ta.value.trim()) savePin(draft, ta.value); else draft = null; return; }
    const p = readState(visibleIteration()).pins.find(x => x.id === id);
    if (p && ta.value.trim() !== p.text.trim()) savePin(p, ta.value);
  }
  function closeOtherNotes(except) {
    document.querySelectorAll('.upin-editor').forEach(x => {
      if (x !== except && !x.hidden) { commitEditor(x); x.hidden = true; }
    });
    if (typeof window.closeAnnoBubbles === 'function') window.closeAnnoBubbles();
  }
  function openPinEditor(id) {
    const w = document.querySelector('.upin[data-upin-id="' + CSS.escape(id) + '"]');
    const e = w && w.querySelector('.upin-editor');
    if (!e) return;
    e.hidden = false;
    placeEditor(w);
    w.querySelector('textarea').focus();
  }
  // body[data-note-editing] (hide the others while one note is open) lives in
  // the annotation layer (templates-design-wiring.md) so single-design pages
  // get it too; own-pin editors open here and are picked up by its observer.
  // A saved note's collapsed bubble reuses the annotation bubble markup/CSS
  // (.anno-bubble > .anno-bubble-summary > .anno-bubble-question); clicking it
  // opens the editor exactly like the pin does.
  function noteBubble(text, label, open) {
    const bub = el('div', 'anno-bubble upin-bubble');
    bub.dataset.open = 'false';
    const sum = el('button', 'anno-bubble-summary');
    sum.type = 'button';
    sum.setAttribute('aria-label', label);
    sum.appendChild(el('span', 'anno-bubble-question', text));
    sum.addEventListener('click', open);
    bub.appendChild(sum);
    return bub;
  }
  // Same side logic as the annotation bubbles: right first, then left, bottom,
  // top — the side with the least area outside the frame wins, a remainder is
  // shifted in. Pure measuring, no state besides data-anno-side.
  function placeNoteBubble(wrap, b) {
    const bub = wrap.querySelector('.upin-bubble');
    if (!bub || !b) return;
    const gap = 8;
    bub.style.translate = '';
    const out = r => Math.max(0, b.left + gap - r.left) + Math.max(0, r.right - (b.right - gap))
      + Math.max(0, b.top + gap - r.top) + Math.max(0, r.bottom - (b.bottom - gap));
    let best = null;
    for (const side of ['right', 'left', 'bottom', 'top']) {
      wrap.dataset.annoSide = side;
      const o = out(bub.getBoundingClientRect());
      if (!best || o < best.o - 0.5) best = { side, o };
      if (!o) break;
    }
    wrap.dataset.annoSide = best.side;
    const r = bub.getBoundingClientRect();
    const dx = r.left < b.left + gap ? b.left + gap - r.left : (r.right > b.right - gap ? b.right - gap - r.right : 0);
    const dy = r.top < b.top + gap ? b.top + gap - r.top : (r.bottom > b.bottom - gap ? b.bottom - gap - r.bottom : 0);
    if (dx || dy) bub.style.translate = dx + 'px ' + dy + 'px';
  }
  function pinNode(pin, k, live, isDraft) {
    const wrap = el('div', 'upin');
    wrap.dataset.upinId = pin.id;
    if (freshPins.has(pin.id)) wrap.dataset.upinFresh = 'true';
    wrap.style.setProperty('--upin-x', pin.x + '%');
    wrap.style.setProperty('--upin-y', pin.y + '%');
    const label = L.upinLabel.replace('{n}', String(k));
    const btn = el('button', 'upin-pin');   // no number: bubble + glow only
    btn.type = 'button';
    btn.setAttribute('aria-label', label);
    btn.dataset.tip = pin.text || label;
    const ed = el('div', 'upin-editor');
    ed.hidden = !isDraft;
    ed.appendChild(el('div', 'upin-editor-head', label));
    const ta = el('textarea');
    ta.id = upinSlot(pin.id);
    ta.setAttribute('data-attachable', '');
    ta.placeholder = L.upinPlaceholder;
    ta.value = pin.text;
    ta.readOnly = !live;
    ta.setAttribute('aria-label', label);
    ed.appendChild(ta);
    // The 📎 lives in the foot row (keys hint · 📎 · delete), never inside
    // the textarea, where it sat on the typed text and the resize grip.
    const slot = el('div', 'attach-slot');
    slot.dataset.attachSlot = upinSlot(pin.id);
    const foot = el('div', 'upin-editor-foot');
    foot.appendChild(el('span', 'upin-editor-keys', live ? L.upinKeys : ''));
    foot.appendChild(slot);
    if (live && !isDraft) {
      const del = el('button', 'upin-delete', L.upinDelete);
      del.type = 'button';
      del.addEventListener('click', () => savePin(pin, ''));
      foot.appendChild(del);
    }
    ed.appendChild(foot);
    wrap.dataset.annoSide = 'right';
    wrap.append(btn, ed);
    if (!isDraft && pin.text) wrap.appendChild(noteBubble(pin.text, label, () => btn.click()));
    // The WHOLE pin is the drag handle (a press only becomes a drag after a
    // few px, so a click still opens the note). The spot is stored as percent
    // of the content box, like at placement.
    if (live) btn.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const host = wrap.closest('.upin-host');
      if (!host) return;
      const g = { x0: e.clientX, y0: e.clientY, moved: false, id: e.pointerId };
      const move = ev => {
        if (ev.pointerId !== g.id) return;
        if (!g.moved) {
          if (Math.hypot(ev.clientX - g.x0, ev.clientY - g.y0) < 6) return;
          g.moved = true;
          wrap.dataset.dragging = 'true';
          try { btn.setPointerCapture(ev.pointerId); } catch (err) { /* released */ }
        }
        ev.preventDefault();
        const r = hostBox(host);
        if (!r.width || !r.height) return;
        pin.x = Math.round(Math.min(100, Math.max(0, ((ev.clientX - r.left) / r.width) * 100)) * 10) / 10;
        pin.y = Math.round(Math.min(100, Math.max(0, ((ev.clientY - r.top) / r.height) * 100)) * 10) / 10;
        wrap.style.setProperty('--upin-x', pin.x + '%');
        wrap.style.setProperty('--upin-y', pin.y + '%');
      };
      const up = ev => {
        if (ev.pointerId !== g.id) return;
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        delete wrap.dataset.dragging;
        if (!g.moved) return;
        wrap.dataset.justDragged = 'true';
        setTimeout(() => { delete wrap.dataset.justDragged; }, 0);
        if (isDraft) return;   // the draft object already carries the new spot
        const it = visibleIteration();
        const st = readState(it);
        const i = st.pins.findIndex(p => p.id === pin.id);
        if (i >= 0) { st.pins[i].x = pin.x; st.pins[i].y = pin.y; writeState(it, st); }
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    });
    btn.addEventListener('click', () => {
      if (wrap.dataset.justDragged) return;
      const open = ed.hidden;
      closeOtherNotes(ed);
      if (!open) { ed.hidden = true; return; }
      // Committing another editor may have re-rendered the layer.
      if (ed.isConnected) { ed.hidden = false; placeEditor(wrap); ta.focus(); } else openPinEditor(pin.id);
    });
    ta.addEventListener('input', () => { if (live) persistTyped(pin, ta.value); });
    ta.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Escape') {
        e.preventDefault();
        if (isDraft) discardDraft();
        else { ta.value = pin.text; persistTyped(pin, pin.text); ed.hidden = true; btn.focus(); }
      } else if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
        e.preventDefault();
        if (live) savePin(pin, ta.value); else ed.hidden = true;
      }
    });
    // Leaving the editor keeps what was typed (like an annotation answer);
    // an untouched new pin simply goes away.
    ed.addEventListener('focusout', e => {
      if (!live || ed.contains(e.relatedTarget)) return;
      setTimeout(() => {
        if (ed.contains(document.activeElement) || !ed.isConnected) return;
        if (isDraft) { if (ta.value.trim()) savePin(pin, ta.value); else discardDraft(); }
        else if (ta.value.trim() !== pin.text.trim()) savePin(pin, ta.value);
      }, 0);
    });
    return { wrap, ta };
  }
  function renderPins(it, st, live) {
    document.querySelectorAll('.upin-layer').forEach(n => n.remove());
    document.querySelectorAll('.upin-host').forEach(n => n.classList.remove('upin-host'));
    if (!on() || mode() !== 'design' || !it) return;
    const d = activeDesignOf(it);
    const screen = activeScreenOf(d);
    if (!screen) return;
    const view = framedView();
    const onScreen = st.pins.filter(p => p.screen === screen.id && (!p.design || p.design === d.dataset.design));
    // A draft that already reached the store renders as the saved pin.
    const pending = live && draft && draft.screen === screen.id && !onScreen.some(p => p.id === draft.id) ? draft : null;
    // Desktop: the content box. Device view: one host per frame, and a note
    // shows only in the view and orientation it was set in.
    const frames = view ? [...screen.querySelectorAll(':scope > .device-stage .device-viewport')] : [null];
    let drafted = null;
    frames.forEach(frame => {
      const orient = frame ? framePlace(frame).orient : '';
      const here = p => (p.view || '') === view && (!view || p.orient === orient);
      const pins = onScreen.filter(here);
      const showDraft = !!pending && here(pending);
      if (!pins.length && !showDraft) return;
      const box = frame || contentBox(screen);
      const height = frame ? frame.scrollHeight : 0;
      box.classList.add('upin-host');
      const layer = el('div', 'upin-layer');
      // The layer spans the frame's whole content, so pins scroll with it.
      if (height) layer.style.height = height + 'px';
      if (frame) layer.style.setProperty('--upin-room', Math.max(0, hostBox(frame).width - 16) + 'px');
      pins.forEach((p, i) => layer.appendChild(pinNode(p, i + 1, live, false).wrap));
      if (showDraft) {
        drafted = pinNode(pending, pins.length + 1, true, true);
        layer.appendChild(drafted.wrap);
      }
      box.appendChild(layer);
      // A frame's bubbles are fitted to its whole content, not the part in
      // view: they stay beside their pins while the frame scrolls.
      const c = frame && hostBox(frame);
      const hb = c ? { left: c.left, top: c.top, right: c.left + c.width, bottom: c.top + c.height } : visibleBounds(box);
      layer.querySelectorAll('.upin').forEach(w => placeNoteBubble(w, hb));
    });
    if (typeof initCommentAttachments === 'function') initCommentAttachments();
    if (drafted) { placeEditor(drafted.wrap); drafted.ta.focus(); }
  }

  // A view switch rebuilds the device frames: draw the notes of that view.
  document.addEventListener('viewport:changed', () => {
    if (!on()) return;
    const it = visibleIteration();
    renderPins(it, readState(it), isLive(it));
  });

  // ── Hotkeys ────────────────────────────────────────────────────────────
  document.addEventListener('keydown', e => {
    if (!on() || e.defaultPrevented) return;
    // Navigation keys stop only for real text entry: a focused dock BUTTON
    // (or one in a bubble / pin editor) must not kill the overview keys.
    // isConceptTextEntry is the shared check of § Design JS; the wide
    // fieldFocused() stays the fallback (and the Ctrl-arm check above).
    const typing = typeof window.isConceptTextEntry === 'function'
      ? window.isConceptTextEntry(e.target) || window.isConceptTextEntry(document.activeElement)
      : fieldFocused(e.target);
    if (typing) return;
    const panelOpen = !!document.getElementById('decision-panel')?.classList.contains('open');
    const dockOpen = document.getElementById('feedback-dock')?.dataset.open === 'true';
    if (e.key === 'Escape') {
      if (sheet && !sheet.hidden) { toggleSheet(false); e.preventDefault(); return; }
      if (armed) { disarm(); e.preventDefault(); return; }
      if (panelOpen || dockOpen) return;
      if (mode() !== 'overview') { e.preventDefault(); window.showOverview(); }
      return;
    }
    // Digits, arrows, Enter and Tab keep working while the ☰ panel is open.
    const digit = /^(?:Digit|Numpad)([1-9])$/.exec(e.code || '');
    const n = digit ? Number(digit[1]) : 0;
    const it = visibleIteration();
    if (n && e.altKey && !e.ctrlKey && !e.metaKey) {
      const tab = document.querySelectorAll('.iteration-tabs .iteration-tab')[n - 1];
      if (tab) { e.preventDefault(); tab.click(); }
      return;
    }
    // Ctrl/Cmd + Enter never submits: a round is sent only by clicking in the
    // ☰ panel. The dock's own Ctrl + Enter / Ctrl + Space live in § Feedback dock.
    if (e.ctrlKey || e.metaKey) return;
    if (e.altKey) return;
    if (n && e.shiftKey) {
      const v = viewsOf(it)[n - 1];
      if (v) { e.preventDefault(); window.showView(v.dataset.view); }
      return;
    }
    if (n) {
      const d = designsOf(it)[n - 1];
      if (d) {
        e.preventDefault();
        const cur = mode() === 'design' ? activeDesignOf(it) : null;
        // Same digit as the variant already open: step through its pages.
        if (cur && cur === d) stepActiveDesign(it, cur);
        else showDesignAligned(d.dataset.design);
      }
      return;
    }
    if (e.key === '?') { e.preventDefault(); toggleSheet(); return; }
    if (e.shiftKey) return;
    // WASD = arrows (conceptNavKey): nk is the arrow name for A/D/W/S too.
    const nk = typeof window.conceptNavKey === 'function' ? window.conceptNavKey(e) : e.key;
    // Space is the notes dock (wireChromeHotkeys, every template). Arrows:
    // left / right = same level, up / down = one level (overview <-> variant).
    if (nk === 'ArrowUp' && mode() !== 'overview' && overviewOf(it)) {
      e.preventDefault();
      window.showOverview();
      return;
    }
    // Variant pages: ← / → step through the variant's pages even while a
    // chrome control (quick nav, header) holds the focus — the screen
    // handler of § Design JS bails on any focused button. Focus on the page
    // itself stays that handler's case, so a press never steps twice.
    if ((nk === 'ArrowLeft' || nk === 'ArrowRight') && mode() === 'design'
        && e.target && e.target.closest && e.target.closest('#design-quick, #design-header')) {
      const d = activeDesignOf(it);
      const screens = d ? [...d.querySelectorAll('section[data-screen][id]')] : [];
      const cur = screens.indexOf(activeScreenOf(d));
      const next = cur + (nk === 'ArrowLeft' ? -1 : 1);
      if (cur < 0 || next < 0 || next >= screens.length) return;
      e.preventDefault();
      window.showScreen(screens[next].id);
      return;
    }
    if (mode() === 'overview' && overviewOf(it)) {
      // Enter opens the centre tile like ↓ — unless a control has the focus
      // (it answers Enter itself) — the preview's own handler covers focus on it.
      const fa = document.activeElement;
      const onPage = !fa || fa === body || fa === document.documentElement
        || (fa.tagName !== 'BUTTON' && !!fa.closest('.design-ov-slide[data-pos="cur"]'));
      if (nk === 'ArrowDown' || (e.key === 'Enter' && onPage)) {
        const cur = overviewOf(it).querySelector('.design-ov-slide[data-pos="cur"]');
        if (!cur) return;
        e.preventDefault();
        if (cur.dataset.designId) cur.querySelector('.design-ov-preview')?.click();
        else window.designNextQuestion();
        return;
      }
      if (nk === 'ArrowLeft' || nk === 'ArrowRight') {
        if (slidesOf(it).length < 2) return;
        e.preventDefault();
        stepSlide(nk === 'ArrowLeft' ? -1 : 1);
        return;
      }
    }
    const k = (e.key || '').toLowerCase();
    if (e.key === 'Tab') {
      const t = document.activeElement;
      if (mode() !== 'design' || (t && t !== body && t !== document.documentElement)) return;
      const d = activeDesignOf(it);
      const screens = d ? [...d.querySelectorAll('section[data-screen][id]')] : [];
      if (screens.length < 2) return;
      e.preventDefault();
      const cur = screens.indexOf(activeScreenOf(d));
      window.showScreen(screens[(cur + 1) % screens.length].id);
      return;
    }
    if (k === 'f') {
      let id = null;
      if (mode() === 'design') id = activeDesignOf(it)?.dataset.design;
      else if (mode() === 'overview') id = overviewOf(it)?.querySelector('.design-ov-slide[data-pos="cur"]')?.dataset.designId || null;
      if (id && favOn(it)) { e.preventDefault(); toggleFavorite(id); }
      return;
    }
    if (k === 'n') {
      const fab = document.getElementById('feedback-toggle');
      if (fab) { e.preventDefault(); fab.click(); }
    }
  });
})();
```

