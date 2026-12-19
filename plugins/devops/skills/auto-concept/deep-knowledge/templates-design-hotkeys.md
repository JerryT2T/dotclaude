# Concept templates, part 20 of 55: Template: design — hotkey overlay, Space and nudges

## Hotkey overlay, Space and nudges — `wireChromeHotkeys()`

Runs on EVERY template (decision, free, design), so the plain-mode pages get
the same hotkeys and tips as a design round. Three jobs:

- **Space** toggles the notes dock (a click on `#feedback-toggle`, like `N`),
  only when focus is not in a field, the dock, a bubble or a pin editor and
  not on a native button / link (which keep their own Space); it calls
  `preventDefault()`, so the page never scrolls. Space no longer advances
  screens or the overview overlay — that moved to the arrow keys.
- **`?`** = `body.hk-keys` plus `#hk-overlay`: one `kbd.hk-badge` at the
  top-right of every `[data-tip-key]` control that is on screen, and — on a
  design page — an example own pin labelled "Ctrl + click". On a page with
  the shortcut sheet (`#design-keys`) the badges open and close together
  with it (`window.conceptKeyBadges(on)`), so one key shows every hotkey. A
  second `?`, Esc, a click, a scroll, window blur or a tab switch removes
  them. Never Alt: a bare Alt press hands the focus to the browser's own
  menu (Edge, Chrome), so the page loses its keys. The "Design öffnen"
  button of the overview shows its key from the same class.
- **Chrome keys** — every chrome control a user reaches often has a bare
  key, named in its tooltip as a keycap (`data-tip-key`) and in
  `aria-keyshortcuts`: `M` the ☰ menu (open / close), `H` hide / show the
  notes and navigation (the eye), `T` light / dark, `V` the device view (its
  handler lives in § Design JS), `Esc` the menu's ✕. Never while typing in a field, never with a modifier.
- **Nudges** — one tip card (`#hk-nudge.hk-nudge`) with one home and one
  size: the bottom-left corner, a fixed width, one line (two at most), the
  dock tip's look (the lamp in --tip-color; "Wusstest du schon?" is its
  screen-reader title), key caps, a text that names the word "Hotkey(s)",
  a 1.5px timer line, ✕. It paints only at a calm, free moment: no chrome
  animation running (intro, page switch, carousel turn) and nothing but page
  background under its box (`showTip`: waits up to 12 s, else it is skipped
  and not counted). Never half over a button, the composer or a card
  (2026-12-19: the old bottom-centre tab sat on "Los geht's"). It appears only when the engine sees the user doing by mouse
  what a hotkey does faster: switching variants (2 mouse clicks on the quick
  nav in 90 s), clicking through pages (3), opening the dock by click (2),
  and — once — on the first visit
  ("? zeigt alle Hotkeys"). It auto-expires after 9 s; ✕ silences that
  one nudge for 30 days (`localStorage` `concept-nudge:<id>` = timestamp,
  every access in try / catch). Never two nudges within 60 s.
  **Tip rules** (shared with the dock's "Wusstest du schon?", § Panel chrome):
  a nudge is shown at most ONCE per page session; at most twice ever
  (`hint-nudge-shown:<id>`, the `?` tip once); and never again once the
  user has used that hotkey (`hint-hotkey-used:<id>`, recorded on the
  first real use — Space, ?, 1–9, arrows or WASD, F, V, Esc,
  Ctrl + click on the design). The digit of the variant that is already
  open turns to its next page (last → first), like a click on its active
  chip; another variant's digit jumps to the same page there. Every nudge is one line (`nowrap` +
  ellipsis) in the calm `--tip-color`, never the amber of open questions.
  `window.conceptHotkeyUsed(id)` reads the used state for the dock tips.
  The status toast keeps the bottom centre; the card never stacks on it.
  `window.conceptNudge(id, caps, text)` shows one by hand; `window.conceptNudgeSilenced(id)`
  reads the 30-day state.

```javascript
(function wireChromeHotkeys() {
  const T = {
    keys: '{{nudge.keys}}', variants: '{{nudge.variants}}', pages: '{{nudge.pages}}',
    dock: '{{nudge.dock}}', dismiss: '{{nudge.dismiss}}', tipTitle: '{{dock.tip_title}}',
    space: '{{design.key_space}}', ctrl: '{{design.key_ctrl}}', click: '{{design.keys_click}}',
    pinDoc: '{{doc.pin_hint}}', pinDesign: '{{design.upin_hint}}'
  };
  const body = document.body;
  // WASD = the arrow keys (W up, A left, S down, D right). One definition
  // for every page: `window.conceptNavKey(e)` returns the arrow name for an
  // arrow press or a bare W/A/S/D (any case, no Ctrl / Meta / Alt / Shift),
  // else `e.key`. Callers keep their own text-field and widget guards.
  window.conceptNavKey = window.conceptNavKey || (e => {
    const w = (!e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey)
      ? { w: 'ArrowUp', a: 'ArrowLeft', s: 'ArrowDown', d: 'ArrowRight' }[String(e.key || '').toLowerCase()] : '';
    return w || e.key;
  });
  const DAY = 86400000;
  const TTL = 30 * DAY;
  const BASE = 'concept-nudge:';
  const fieldIn = t => !!(t && t.closest && t.closest('textarea, input, select, [contenteditable=""], [contenteditable="true"], #feedback-dock, .anno-bubble, .upin-editor'));
  const mk = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  // The dock FAB names its hotkey like every other hotkey-bound control.
  const fab = document.getElementById('feedback-toggle');
  if (fab && !fab.dataset.tipKey) fab.dataset.tipKey = T.space;
  // Chrome controls name their keys too; the ✕ is icon-only, so its name
  // (the aria-label) is its tooltip text.
  const CHROME_KEYS = [['panel-toggle', 'M'], ['anno-toggle', 'H'], ['theme-toggle', 'T'],
    ['viewport-toggle', 'V'], ['panel-close', 'Esc']];
  CHROME_KEYS.forEach(([id, k]) => {
    const n = document.getElementById(id);
    if (!n || n.dataset.tipKey) return;
    if (!n.dataset.tip && n.getAttribute('aria-label')) n.dataset.tip = n.getAttribute('aria-label');
    n.dataset.tipKey = k;
    n.setAttribute('aria-keyshortcuts', k.replace(T.ctrl, 'Control'));
  });
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey || fieldIn(e.target)) return;
    const k = (e.key || '').toLowerCase();
    if (k === 'm') {
      if (typeof window.openPanel !== 'function') return;
      e.preventDefault();
      if (body.classList.contains('panel-open')) window.closePanel(); else window.openPanel();
    } else if (k === 'h' || k === 't') {
      // A document round has no design eye; its pin eye (#dpin-eye) hides the notes there.
      const onDesign = document.documentElement.dataset.template === 'design';
      const btn = document.getElementById(k === 't' ? 'theme-toggle' : onDesign ? 'anno-toggle' : 'dpin-eye');
      if (!btn || btn.hidden) return;
      e.preventDefault();
      btn.click();
    }
  });

  // ── Space → notes dock ──────────────────────────────────────────────
  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || (e.key !== ' ' && e.code !== 'Space')) return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    if (fieldIn(e.target)) return;
    if (document.getElementById('decision-panel')?.classList.contains('open')) return;
    const t = document.activeElement;
    if (t && t.closest && t.closest('button, a[href], summary, select')) return;
    const toggle = document.getElementById('feedback-toggle');
    if (!toggle) return;
    e.preventDefault();
    toggle.click();
  });

  // ── ? → every hotkey badge ──────────────────────────────────────────
  let layer = null;
  const visible = n => {
    const r = n.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight;
  };
  // The part of a control the user really sees: its box cut by every clipping / scrolling ancestor and the
  // viewport. Hidden (visibility), disabled, inert and fully clipped controls have none: no badge for them.
  const seen = n => {
    const cs = getComputedStyle(n);
    if (cs.visibility === 'hidden' || n.disabled || n.closest('[inert], [aria-hidden="true"]:not(.hk-overlay)')) return null;
    const r = n.getBoundingClientRect();
    let t = Math.max(r.top, 0), b = Math.min(r.bottom, innerHeight), l = Math.max(r.left, 0), rt = Math.min(r.right, innerWidth);
    for (let p = n.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const o = getComputedStyle(p);
      if (/(auto|scroll|hidden|clip)/.test(o.overflowX + o.overflowY)) {
        const q = p.getBoundingClientRect();
        t = Math.max(t, q.top); b = Math.min(b, q.bottom); l = Math.max(l, q.left); rt = Math.min(rt, q.right);
      }
    }
    return (b - t > 2 && rt - l > 2) ? { top: t, right: rt, left: l, bottom: b } : null;
  };
  function showKeys() {
    if (layer) return;
    body.classList.add('hk-keys');
    layer = mk('div', 'hk-overlay');
    layer.id = 'hk-overlay';
    layer.setAttribute('aria-hidden', 'true');
    document.querySelectorAll('[data-tip-key]').forEach(n => {
      if (!visible(n)) return;
      const r = seen(n);
      if (!r) return;
      // Only what the user can see: a control under the shortcut sheet (or
      // any other layer) gets no badge floating on top of that layer.
      const top = document.elementFromPoint
        ? document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2) : null;
      if (top && !n.contains(top) && !top.contains(n)) return;
      const badge = mk('kbd', 'app-kbd hk-badge', n.dataset.tipKey.replace(/\|/g, '/'));
      badge.style.left = Math.round(r.right) + 'px';
      badge.style.top = Math.round(r.top) + 'px';
      layer.appendChild(badge);
    });
    // No "Ctrl + click" pin example while the ☰ panel is open: the design
    // sits behind its backdrop, a click there closes the panel, never pins.
    const onDesign = document.querySelector('section[data-design]')
      && body.dataset.overviewActive !== 'true' && body.dataset.viewActive !== 'true';
    const onDoc = typeof window.documentPinsActive === 'function' && window.documentPinsActive();
    if ((onDesign || onDoc) && !body.classList.contains('panel-open')) {
      // The example sits ON a passage that can really be pinned (a visible,
      // uncovered text block), never at a fixed spot of the viewport — a fixed
      // 62 % / 58 % landed on "Weiter" in the analysis chat (concept
      // feedback-dotclaude-ui, #5). No such passage in view → no example.
      const spot = pinSpot(onDesign);
      if (spot) {
        const ex = mk('div', 'hk-pin-example');
        ex.style.left = Math.round(spot.x) + 'px';
        ex.style.top = Math.round(spot.y) + 'px';
        ex.append(mk('span', 'hk-pin-dot'), mk('span', 'hk-pin-label', T.ctrl + ' + ' + T.click));
        layer.appendChild(ex);
      }
    }
    body.appendChild(layer);
  }
  /** Where the pin example may sit: the middle of a visible text block the
   *  user can pin, not covered by another layer and clear of every control. */
  function pinSpot(onDesign) {
    const root = onDesign
      ? document.querySelector('section[data-design]:not([hidden]) [data-screen]:not([hidden])') || document.querySelector('section[data-design]:not([hidden])')
      : document.querySelector('section[data-iteration][data-active]') || document.querySelector('.concept-content');
    if (!root) return null;
    const ctl = 'button, a, input, select, textarea, label, [role="button"], [data-tip-key], [contenteditable]';
    // The old resting spot stays the fallback, but only when nothing pressable
    // lies under it (a page without measurable passages, a canvas-only screen).
    const fallback = () => {
      const x = window.innerWidth * 0.62, y = window.innerHeight * 0.58;
      const under = document.elementFromPoint ? document.elementFromPoint(x, y) : null;
      return under && under.closest && under.closest(ctl + ', .an-comp, .jr-toast, .hk-nudge') ? null : { x, y };
    };
    const blocks = root.querySelectorAll('p, li, h3, h4, td, [data-screen] div');
    for (const n of blocks) {
      if (n.closest(ctl) || n.querySelector(ctl) || !visible(n)) continue;
      const r = seen(n); // { top, right, left, bottom } — the visible part, no width / height
      if (!r) continue;
      const w = r.right - r.left, hgt = r.bottom - r.top;
      if (w < 120 || hgt < 14) continue;
      const x = r.left + Math.min(w * 0.5, 220), y = r.top + hgt / 2;
      const top = document.elementFromPoint ? document.elementFromPoint(x, y) : n;
      if (top && !n.contains(top)) continue;
      return { x, y };
    }
    return fallback();
  }
  function hideKeys() {
    body.classList.remove('hk-keys');
    if (layer) { layer.remove(); layer = null; }
  }
  // A page with the shortcut sheet drives the badges from the sheet
  // (window.conceptKeySheet, § Shortcut sheet); every other page toggles
  // them here. Any other key, a click or a scroll closes them.
  window.conceptKeyBadges = on => (on ? showKeys() : hideKeys());
  document.addEventListener('keydown', e => {
    if (e.key === '?' && !e.repeat && !e.ctrlKey && !e.metaKey && !e.altKey && !fieldIn(e.target)) {
      if (typeof window.conceptKeySheet === 'function') return;
      e.preventDefault();
      if (layer) hideKeys(); else showKeys();
      return;
    }
    if (layer && e.key !== 'Shift' && typeof window.conceptKeySheet !== 'function') hideKeys();
  });
  document.addEventListener('pointerdown', e => {
    if (layer && !(e.target && e.target.closest && e.target.closest('#design-keys'))) {
      if (typeof window.conceptKeySheet === 'function') window.conceptKeySheet(false);
      else hideKeys();
    }
  }, true);
  window.addEventListener('scroll', () => { if (layer && typeof window.conceptKeySheet !== 'function') hideKeys(); }, true);
  window.addEventListener('blur', hideKeys);
  document.addEventListener('visibilitychange', () => { if (document.hidden) hideKeys(); });

  // ── Nudges ──────────────────────────────────────────────────────────
  function silenced(id) {
    try {
      const at = Number(localStorage.getItem(BASE + id));
      return !!at && Date.now() - at < TTL;
    } catch (e) { return false; }
  }
  function silence(id) {
    if (typeof _guardedSetItem === 'function') _guardedSetItem(BASE + id, String(Date.now()));
  }
  let lastShown = 0;
  let current = null;
  function hideNudge() {
    if (!current) return;
    clearTimeout(current.timer);
    current.node.remove();
    current = null;
  }
  // Tip rules (see the prose above): once per session, ≤ MAX_SHOWS ever,
  // never after the hotkey was used. A Space tip that showed five times in
  // one session was the bug that made these rules.
  const USED = 'hint-hotkey-used:';
  const SHOWN = 'hint-nudge-shown:';
  const MAX_SHOWS = { alt: 1 };
  const read = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
  const write = (k, v) => { if (typeof _guardedSetItem === 'function') _guardedSetItem(k, v); };
  const usedNow = new Set();
  function hotkeyUsed(id) { return usedNow.has(id) || !!read(USED + id); }
  function markUsed(id) {
    if (usedNow.has(id)) return;
    usedNow.add(id);
    write(USED + id, String(Date.now()));
  }
  window.conceptHotkeyUsed = hotkeyUsed;
  const sessionShown = new Set();
  // Close-out page: no tips of any kind (Ctrl+click notes still work).
  const finalReportActive = () => !!document.querySelector('section[data-iteration][data-active][data-final-report]');

  // ── The tip card: one home, one size, the right moment ──
  // Every tip is the same card in the same place: bottom-left corner, one
  // fixed width, the dock's "Wusstest du schon?" look (💡 + --tip-color).
  // It never overlaps anything: before it paints, the engine checks that
  // nothing but the page background lies under its box (calm stage), and that
  // no chrome animation is still running (intro, page switch, carousel turn,
  // a panel sliding). Otherwise it waits and checks again; a tip that never
  // finds a calm, free moment is simply not shown (and not counted).
  const TIP_WAIT_MS = 500, TIP_WAIT_MAX = 24;
  // Animations that are content, not chrome: the mocks, the overview clones,
  // the backdrop, and the tip itself. Infinite loops (a pulsing mock marker)
  // never count as "busy".
  const CONTENT_ANIM = '#hk-nudge, [data-screen], .design-ov-scale, [data-ov-demo], #neural-bg';
  function chromeBusy() {
    if (body.classList.contains('dz-intro')) return true;
    if (typeof document.getAnimations !== 'function') return false;
    return document.getAnimations().some(a => {
      if (a.playState !== 'running' || !a.effect) return false;
      const t = a.effect.target;
      if (!t || !t.closest || t.closest(CONTENT_ANIM)) return false;
      const end = a.effect.getComputedTiming ? a.effect.getComputedTiming().endTime : Infinity;
      return Number.isFinite(end);
    });
  }
  // Free = every sample point of the card's box hits only page background:
  // the root, the backdrop canvas, or a wrapper that covers (nearly) the
  // whole viewport. A card, a control, a text block or the composer is an
  // obstacle. No layout engine (jsdom) → free.
  function tipSlotFree(node) {
    if (typeof document.elementFromPoint !== 'function') return true;
    const r = node.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return true;
    const vw = window.innerWidth, vh = window.innerHeight;
    const background = el => !el || el === document.documentElement || el === body || el.id === 'neural-bg'
      || (() => { const b = el.getBoundingClientRect(); return b.width >= vw * 0.8 && b.height >= vh * 0.8; })();
    for (const fx of [0.04, 0.5, 0.96]) {
      for (const fy of [0.08, 0.5, 0.92]) {
        if (!background(document.elementFromPoint(r.left + r.width * fx, r.top + r.height * fy))) return false;
      }
    }
    return true;
  }
  // Builds the card hidden, then shows it at the first calm, free moment.
  // `opts.now`: a user-triggered tip (Ctrl held) does not wait for animations.
  // Returns false only when it can never show; `onShow` books the shown count.
  let pending = null;
  function showTip(id, caps, text, ms, opts) {
    const node = mk('div', 'hk-nudge');
    node.id = 'hk-nudge';
    node.setAttribute('role', 'status');
    node.dataset.nudge = id;
    const head = mk('span', 'hk-nudge-head', T.tipTitle);
    const keys = mk('span', 'hk-nudge-keys');
    caps.forEach(c => keys.appendChild(mk('kbd', 'hk-nudge-key', c)));
    const line = mk('span', 'hk-nudge-line');
    line.append(keys, mk('span', 'hk-nudge-text', text));
    node.append(head, line);
    if (opts.dismiss) {
      const x = mk('button', 'hk-nudge-x', '✕');
      x.type = 'button';
      x.setAttribute('aria-label', T.dismiss);
      x.dataset.tip = T.dismiss;
      x.dataset.tipTier = 'info';
      x.addEventListener('click', () => { silence(id); hideNudge(); });
      node.appendChild(x);
    }
    const timer = mk('i', 'hk-nudge-timer');
    timer.style.animationDuration = ms + 'ms';
    node.appendChild(timer);
    node.dataset.wait = 'true';
    document.body.appendChild(node);
    let tries = 0;
    const attempt = () => {
      pending = null;
      if (!node.isConnected) return;
      const blocked = body.classList.contains('anno-hidden') || body.classList.contains('panel-open')
        || body.classList.contains('hk-keys') || finalReportActive();
      if (!blocked && (opts.now || !chromeBusy()) && tipSlotFree(node)) {
        delete node.dataset.wait;
        if (opts.onShow) opts.onShow();
        current = { node, timer: setTimeout(hideNudge, ms) };
        return;
      }
      if (opts.now || ++tries > TIP_WAIT_MAX) { node.remove(); if (current && current.node === node) current = null; return; }
      pending = setTimeout(attempt, TIP_WAIT_MS);
      current = { node, timer: pending };
    };
    attempt();
    return true;
  }
  function nudge(id, caps, text) {
    if (finalReportActive()) return false;
    // Calm view (the eye): no new tips while the layer is hidden.
    if (body.classList.contains('anno-hidden')) return false;
    if (silenced(id) || current || Date.now() - lastShown < 60000) return false;
    if (sessionShown.has(id) || hotkeyUsed(id)) return false;
    const shows = Number(read(SHOWN + id)) || 0;
    if (shows >= (MAX_SHOWS[id] || 2)) return false;
    // Booked only when it really shows: a tip that never found a calm, free
    // moment may come back later in the session.
    return showTip(id, caps, text, 9000, {
      dismiss: true,
      onShow: () => { sessionShown.add(id); write(SHOWN + id, String(shows + 1)); lastShown = Date.now(); },
    });
  }
  window.conceptNudge = nudge;
  window.conceptNudgeSilenced = silenced;

  // Own-pin trigger tip (Ctrl held): the SAME tab as every other tip, replacing
  // the two older Ctrl hint pills (.upin-hint / .dpin-hint, hidden in CSS). Per
  // press it shows for 3 s even while Ctrl stays held (no 60 s throttle, no
  // once-per-session rule), at most 3 presses per concept, and never again once
  // the reviewer has SAVED an own note with text (an empty pin does not count).
  const PIN_TIP_MS = 3000, PIN_TIP_MAX = 3;
  const pinTipKey = 'hint-pin-tip:' + location.pathname.split('/').pop().replace('.html', '');
  function ownNoteWithText() {
    const has = list => Array.isArray(list) && list.some(p => p && typeof p.text === 'string' && p.text.trim());
    const parse = n => { try { return JSON.parse(n.value || n.textContent || '{}') || {}; } catch (e) { return {}; } };
    return [...document.querySelectorAll('textarea[data-engine-store]')].some(n => has(parse(n).pins))
      || [...document.querySelectorAll('script[data-frozen-feedback]')].some(n => has(parse(n).userPins));
  }
  function pinTipKind() {
    if (finalReportActive()) return '';
    if (body.classList.contains('viewing-frozen')) return '';
    if (typeof window.documentPinsActive === 'function' && window.documentPinsActive()) return 'doc';
    const it = document.querySelector('section[data-iteration][data-active]');
    if (!it || body.dataset.viewActive === 'true' || body.dataset.overviewActive === 'true') return '';
    return it.querySelector('section[data-screen][data-screen-active="true"]') ? 'design' : '';
  }
  function pinTip() {
    if (body.classList.contains('anno-hidden') || body.classList.contains('panel-open')) return false;
    const kind = pinTipKind();
    if (!kind || ownNoteWithText()) return false;
    const shows = Number(read(pinTipKey)) || 0;
    if (shows >= PIN_TIP_MAX) return false;
    hideNudge();
    let shown = false;
    showTip('pin-tip', [T.ctrl], (kind === 'doc' ? T.pinDoc : T.pinDesign).replace(/^\s*\+\s*/, ''), PIN_TIP_MS, {
      now: true,
      onShow: () => { shown = true; write(pinTipKey, String(shows + 1)); },
    });
    return shown;
  }
  window.conceptPinTip = pinTip;
  document.addEventListener('keydown', e => {
    if ((e.key === 'Control' || e.key === 'Meta') && !e.repeat && !fieldIn(e.target)) pinTip();
  });

  // Real hotkey use ends that hotkey's tips for good (capture phase, so a
  // handler that stops the event still counts; fields excluded).
  document.addEventListener('keydown', e => {
    const k = e.key;
    const mod = e.ctrlKey || e.metaKey;
    if (k === '?') { markUsed('keys'); return; }
    if (k === 'Escape' && e.target && e.target.closest && e.target.closest('#feedback-dock')) { markUsed('dock-esc'); return; }
    if (fieldIn(e.target) || mod || e.altKey) return;
    if (k === ' ') markUsed('dock');
    else if (/^[1-9]$/.test(k)) markUsed('variants');
    else if (/^Arrow/.test(k) || /^[wasd]$/i.test(k)) markUsed('pages');
    else if (k === 'f' || k === 'F') markUsed('fav');
    else if (k === 'v' || k === 'V') markUsed('view');
    else if (k === 'Escape') markUsed('esc');
  }, true);
  document.addEventListener('click', e => {
    if ((e.ctrlKey || e.metaKey) && e.target && e.target.closest && e.target.closest('section[data-design], section[data-iteration][data-active]')) markUsed('upin');
  }, true);

  // Mouse moments. detail > 0 = a real pointer click (a keyboard "click"
  // reports 0), so using the hotkey never counts as the slow way.
  const counts = {};
  const hit = (id, need) => {
    const now = Date.now();
    const list = (counts[id] = (counts[id] || []).filter(t => now - t < 90000));
    list.push(now);
    return list.length >= need;
  };
  document.addEventListener('click', e => {
    if (!(e.detail > 0) || !e.target || !e.target.closest) return;
    const t = e.target;
    if (t.closest('.design-quick-seg') && hit('variants', 2)) {
      const n = document.querySelectorAll('.design-quick-designs > .design-quick-seg, .design-quick-designs > .design-quick-group').length;
      const caps = [];
      for (let i = 1; i <= Math.min(n, 3); i++) caps.push(String(i));
      if (caps.length) nudge('variants', caps, T.variants.replace('{n}', String(Math.min(n, 9))));
    } else if (t.closest('.design-quick-page, .design-quick-vitem, .screen-nav-item') && hit('pages', 3)) {
      nudge('pages', ['←', '→', 'A', 'D'], T.pages);
    } else if (t.closest('#feedback-toggle') && hit('dock', 2)) {
      nudge('dock', [T.space], T.dock);
    }
  }, true);
  // First visit: once, a few seconds after the page settled.
  setTimeout(() => { nudge('keys', ['?'], T.keys); }, 7000);
})();
```

```css
/* ☰ panel open → no own-note hint of any kind: neither the Ctrl-held
   "Strg + Klick" bar (#upin-hint, wireDesignOverview) nor the Alt overlay's
   pin example. The design is behind the backdrop; a click closes the panel. */
body.panel-open .upin-hint, body.panel-open .hk-pin-example { display: none !important; }
/* The Ctrl hint is the 3 s pin tip (.hk-nudge, wireHotkeyHints); the two older
   pills stay in the DOM for their own state but never paint. */
.upin-hint, .dpin-hint { display: none !important; }
/* Alt overlay: badges sit at the control's top-right, right-aligned, slightly overlapping. */
.hk-overlay { position: fixed; inset: 0; z-index: 2147483000; pointer-events: none; }
.hk-badge {
  position: fixed; transform: translate(-100%, -35%); margin: 0; z-index: 1;
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.45); animation: hk-pop 0.14s ease both;
}
/* left / top are set by showKeys() on a real pinnable passage (pinSpot); the
   dot's centre sits on that point. */
.hk-pin-example {
  position: fixed; display: flex; align-items: center; gap: 0.5rem;
  transform: translate(-11px, -50%); animation: hk-pop 0.18s ease both;
}
/* The ? overlay shows every hint at its control: the first-time tip tab would
   only cover one of them (it sat on the "I" badge in a Lite round). */
body.hk-keys .hk-nudge { display: none !important; }
.hk-pin-dot {
  width: 22px; height: 22px; border-radius: 50%; background: var(--accent-color, #388bfd);
  box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent-color, #388bfd) 28%, transparent), 0 0 22px var(--accent-color, #388bfd);
}
.hk-pin-label {
  padding: 0.25rem 0.7rem; border-radius: 999px; font-size: 0.8rem; font-weight: 700; color: var(--text, #e6edf3);
  background: color-mix(in srgb, var(--panel-bg, #0d1117) 92%, transparent); border: 1px solid var(--border-color, #30363d);
}
@keyframes hk-pop { from { opacity: 0; transform: translate(-100%, -35%) scale(0.85); } }
.hk-pin-example { animation-name: hk-fade; }
@keyframes hk-fade { from { opacity: 0; } }

/* Tip card: ONE home and ONE size for every tip — bottom-left corner, fixed
   width, the dock tip's look (lamp + "Wusstest du schon?" in --tip-color),
   key caps, a 1.5px timer line, ✕. showTip() paints it only where nothing
   lies under it, so it never half-covers a control or a text. */
.hk-nudge {
  position: fixed; left: 0.75rem; bottom: 0.75rem; z-index: 9000;
  display: flex; align-items: center; gap: 0.5rem;
  width: min(22rem, calc(100vw - 1.5rem)); box-sizing: border-box;
  padding: 0.4rem 0.4rem 0.45rem 0.65rem; border-radius: 12px; overflow: hidden;
  font-size: 0.82rem; line-height: 1.35; color: var(--text-secondary, #8b949e);
  background: color-mix(in srgb, var(--tip-color, #3fa7d6) 9%, var(--panel-bg, #0d1117));
  border: 1px solid color-mix(in srgb, var(--tip-color, #3fa7d6) 26%, transparent);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.35);
  animation: hk-nudge-in 0.25s ease both;
}
/* The lamp names it a tip (its title stays for screen readers only), so
   the card is one line for every short tip: low enough to fit under the
   overview's cards. */
.hk-nudge-head {
  display: inline-flex; align-items: center; flex: none; font-size: 0; color: var(--tip-color, #3fa7d6);
}
.hk-nudge-head::before {
  content: ""; flex: none; width: 13px; height: 13px; background: currentColor;
  -webkit-mask: center / contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M8 1a5 5 0 0 0-3.1 8.9c.6.5 1.1 1.2 1.1 2V12h4v-.1c0-.8.5-1.5 1.1-2A5 5 0 0 0 8 1zM6 13h4v.5A1.5 1.5 0 0 1 8.5 15h-1A1.5 1.5 0 0 1 6 13.5z'/%3E%3C/svg%3E");
          mask: center / contain no-repeat url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M8 1a5 5 0 0 0-3.1 8.9c.6.5 1.1 1.2 1.1 2V12h4v-.1c0-.8.5-1.5 1.1-2A5 5 0 0 0 8 1zM6 13h4v.5A1.5 1.5 0 0 1 8.5 15h-1A1.5 1.5 0 0 1 6 13.5z'/%3E%3C/svg%3E");
}
.hk-nudge-line { flex: 1; display: flex; align-items: baseline; gap: 0.5rem; min-width: 0; }
.hk-nudge-keys { display: inline-flex; flex: none; gap: 0.25rem; }
.hk-nudge-key {
  min-width: 1.4rem; padding: 0.05rem 0.38rem; border-radius: 6px; text-align: center; font: inherit; font-weight: 800;
  color: #04141c; background: var(--tip-color, #3fa7d6); box-shadow: 0 1px 0 rgba(0, 0, 0, 0.35);
}
/* Two lines at most: the pool's texts are short; the clamp is the safety net. */
.hk-nudge-text { min-width: 0; color: var(--text-color, #c9d1d9); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.hk-nudge-x {
  flex: none; width: 1.4rem; height: 1.4rem; padding: 0; border: 0; border-radius: 50%; background: transparent;
  color: inherit; font: inherit; font-size: 0.75rem; cursor: pointer;
}
.hk-nudge-x:hover, .hk-nudge-x:focus-visible { background: color-mix(in srgb, var(--text-color, #c9d1d9) 12%, transparent); color: var(--text, #e6edf3); }
.hk-nudge-timer {
  position: absolute; left: 0; bottom: 0; height: 1.5px; width: 100%; transform-origin: 0 50%;
  background: var(--tip-color, #3fa7d6); animation: hk-nudge-timer 9s linear both;
}
html[data-theme="light"] .hk-nudge { background: color-mix(in srgb, var(--tip-color, #3fa7d6) 8%, #fff); box-shadow: 0 10px 26px rgba(31, 35, 40, 0.14); }
/* Waiting for a calm, free moment: laid out (for the slot test) but unseen,
   its entry and timer animations held until it really shows. */
.hk-nudge[data-wait], .hk-nudge[data-wait] * { visibility: hidden; animation: none; }
@keyframes hk-nudge-in { from { opacity: 0; transform: translateY(6px); } }
@keyframes hk-nudge-timer { to { transform: scaleX(0); } }
@media (prefers-reduced-motion: reduce) {
  .hk-badge, .hk-pin-example, .hk-nudge { animation: none; }
  .hk-nudge-timer { animation: none; transform: scaleX(0.5); }
}
```
