# Concept templates, part 30 of 55: Shared systems — state persistence (continued 2)

```javascript
// The name the bridge stores this page's draft under. A plain ASCII file name
// is used as it is; any other (umlaut, space, very long) becomes a readable
// ASCII part plus a hash of the full name, so two such pages never share a
// draft. Same result as `_draft_slug()` in scripts/concept-server.py.
function _draftSlug(encoded) {
  let name = encoded;
  try { name = decodeURIComponent(encoded); } catch (e) { /* a stray % — keep it */ }
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(name)) return name;
  let h = 0x811c9dc5;   // FNV-1a over the percent-encoded name
  for (const c of encodeURIComponent(name)) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
  const base = name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 100) || 'draft';
  return base + '-' + h.toString(16).padStart(8, '0');
}
// The storage key of a checkbox / radio / range / select: `input:i3:name:value`,
// `range:i3:id`, `select:i3:id`. `ns` ('i3:') is added only to a control inside
// a round; '' for any other element.
function _choiceKey(el, ns) {
  const pre = el.closest('section[data-iteration]') ? ns : '';
  if (el.type === 'checkbox' || el.type === 'radio') return (el.name || el.id) ? 'input:' + pre + (el.name || el.id) + ':' + el.value : '';
  const id = el.id || el.name;
  const kind = el.tagName === 'SELECT' ? 'select:' : el.type === 'range' ? 'range:' : '';
  return id && kind ? kind + pre + id : '';
}
// `<type>:iN:` keys with N below the live round = drafts of a submitted
// round. Removes them from `state` in place; true when anything went.
// Also settles the choices stored WITHOUT a round (pages built before the
// prefix): in round 1 they are its unsent draft and get the prefix, later they
// are dropped, because nobody can tell whose answer they were; the questions
// where that changes what is selected are kept for the notice (_showOldChoices).
// Only keys of controls inside a round count: the page chrome outside the
// rounds is unprefixed by design.
function _pruneSpentDrafts(state) {
  const live = document.querySelector('section[data-iteration][data-active]');
  const cur = live ? Number(live.dataset.iteration) : NaN;
  if (!state || !isFinite(cur)) return false;
  let pruned = false;
  Object.keys(state).forEach(k => {
    const m = /^(?:text|input|range|select):i(\d+):/.exec(k);
    if (m && Number(m[1]) < cur) { delete state[k]; pruned = true; }
  });
  if (cur > 1) {
    const has = k => Object.prototype.hasOwnProperty.call(state, k);
    const labels = new Set();
    live.querySelectorAll('input, select').forEach(el => {
      const old = _choiceKey(el, '');
      if (!old || !has(old) || has(_choiceKey(el, 'i' + cur + ':')) || el.closest('[data-device-clone]')) return;
      const v = state[old];
      // A select value this round does not offer belonged to an earlier one.
      if (el.tagName === 'SELECT' && ![...el.options].some(o => o.value === String(v))) return;
      const differs = el.type === 'radio' ? v === true && !el.checked
        : el.type === 'checkbox' ? Boolean(v) !== el.checked : String(v) !== el.value;
      if (differs) labels.add(_questionLabel(el));
    });
    if (labels.size) state._oldChoices = { round: cur, labels: [...labels] };
  }
  document.querySelectorAll('section[data-iteration] input, section[data-iteration] select').forEach(el => {
    const old = _choiceKey(el, '');
    if (!old || !Object.prototype.hasOwnProperty.call(state, old)) return;
    const own = _choiceKey(el, 'i' + cur + ':');
    if (cur <= 1 && !Object.prototype.hasOwnProperty.call(state, own)) state[own] = state[old];
    delete state[old];
    pruned = true;
  });
  return pruned;
}
function _questionLabel(el) {
  const box = el.closest('[data-decision]') || el.closest('fieldset');
  const head = box && (box.getAttribute('data-label') || (box.querySelector('h2, h3, h4, legend') || {}).textContent);
  const own = head || (el.closest('label') || {}).textContent || el.name || el.id;
  return String(own).replace(/\s+/g, ' ').trim().slice(0, 80);
}
// Which questions of the live round lost a choice made before the update. Stays
// across reloads until it is dismissed or the next round opens: the preselection
// on screen may not be what the person had picked.
let _oldChoicesEl = null;
function _showOldChoices(state) {
  const o = state && state._oldChoices;
  const live = document.querySelector('section[data-iteration][data-active]');
  if (!o || !Array.isArray(o.labels) || !live || Number(live.dataset.iteration) !== o.round || _oldChoicesEl) return;
  _oldChoicesEl = document.createElement('div');
  _oldChoicesEl.className = 'recovered-notes-strip';
  _oldChoicesEl.setAttribute('role', 'status');
  const span = document.createElement('span');
  span.textContent = '{{state.old_choices}} ' + o.labels.join(' · ');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '{{state.recovered_dismiss}}';
  btn.addEventListener('click', () => {
    _oldChoicesEl.hidden = true;
    const now = _readStoredState();
    delete now._oldChoices;
    _guardedSetItem(STORAGE_KEY, JSON.stringify(now));
  });
  _oldChoicesEl.append(span, btn);
  document.body.appendChild(_oldChoicesEl);
}

document.addEventListener('DOMContentLoaded', () => {
  // FIRST: the mapping state inputs (§ Information Mapping (engine)) must
  // exist before the restore writes into them — script order is not
  // guaranteed across the page's IIFEs, so the engine is not asked to time it.
  if (typeof renderMappings === 'function') renderMappings();
  // Inject missing per-decision comment slots BEFORE restoring state so the
  // restored textarea values land on real DOM nodes. See § Comment Slot
  // Injection for why this safety net exists.
  if (typeof ensureCommentSlots === 'function') ensureCommentSlots();
  restoreState();
  // Then top up from the bridge's durable copy — the half that survives a
  // wiped profile, a private window, a storage quota error and a power cut.
  // Deliberately not awaited: the local restore has already painted the page,
  // and this only ever ADDS keys the local blob is missing or has empty.
  hydrateDraftFromBridge();
  // Re-sync the (optional) annotation eye pill's aria-label/aria-pressed
  // AFTER restoreState() has applied the persisted body.anno-hidden class —
  // wireAnnotationLayer()'s own DOMContentLoaded-time updateAnnoUI() call
  // may run before this listener (script order is not guaranteed across
  // the page's several IIFEs), so relying on that alone would read the
  // toggle's pre-restore state. See § Annotation Layer JS.
  if (typeof updateAnnoUI === 'function') updateAnnoUI();
});
// Stamps the field the user is actually typing in, so saveState()'s
// empty-value guard can tell "cleared on purpose" from "not restored yet".
// CAPTURE phase, so it runs before the bubble-phase saveState below no matter
// what else listens. isTrusted filters out the synthetic events restoreState()
// dispatches — a restore must never count as user input.
document.addEventListener('input', e => {
  if (e.isTrusted && e.target && e.target.dataset) e.target.dataset.touched = 'true';
}, true);
document.addEventListener('change', saveState);
document.addEventListener('input', saveState);

// The same page open in a second tab of this browser: both tabs save one
// blob, and a save writes EVERY choice of the round — so the tab that saved
// last put its old choices back over what the other one had just decided. An
// answer changed elsewhere is therefore taken over here before this tab saves
// again; the field being typed in stays as it is. A tab the phone froze gets no
// `storage` event, so coming back into view looks once as well.
function adoptOtherTab() {
  if (document.body.classList.contains('viewing-frozen')) return;   // the dock shows a past round right now
  let state = null;
  try { state = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (e) { return; }
  if (!state || state._pageVersion !== (document.documentElement.dataset.pageVersion || '')) return;
  const ns = _iterationPrefix();
  const stale = [];
  document.querySelectorAll('input, select, textarea').forEach(el => {
    if (el === document.activeElement && el.matches('textarea, input[type="text"], input[type="number"]')) return;
    if (el.closest('[data-device-clone]') || el.closest('section[data-iteration]:not([data-active])')) return;
    const choice = _choiceKey(el, ns);
    const id = el.type === 'hidden' ? (/^dm-/.test(el.name) ? el.name : '') : (el.id || el.dataset.comment);
    const key = choice || (id ? 'text:' + ns + id : '');
    if (!key || !Object.prototype.hasOwnProperty.call(state, key)) return;
    if (state[key] !== (choice.startsWith('input:') ? el.checked : el.value)) stale.push(el);
  });
  if (!stale.length) return;
  stale.forEach(el => { delete el.dataset.touched; });
  restoreState();
  if (typeof updateNoteMarkers === 'function') updateNoteMarkers();
}
window.addEventListener('storage', e => { if (e.key === STORAGE_KEY && e.newValue) adoptOtherTab(); });
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') adoptOtherTab(); });
```

**Rules:**
- Use `localStorage` with a 24-hour TTL
- Save on every `change` and `input` event — not just on submit
- Restore runs on `DOMContentLoaded` — before the user sees the page. The
  design template re-runs it once more from § Layout JS, IMMEDIATELY after
  `buildDesignUI()` has created the dock textareas and before anything that can
  call `saveState()` (`showScreen()`, `primeDock()`): the two script blocks'
  listeners have no guaranteed order, so the restore here may have scanned a
  dock that did not exist yet
- An empty `text:` field never overwrites a non-empty stored value unless the
  user has typed into it (`data-touched`) — a rebuilt, not-yet-restored dock
  textarea must not be mistaken for a cleared note
- `saveState()` MERGES over the stored blob and never rebuilds it from the DOM
  alone — a key whose node is currently absent must survive the write
- `ensureCommentSlots()` runs IMMEDIATELY before `restoreState()` — see
  § Comment Slot Injection for the rationale (must inject the slots before
  the restore step rehydrates their values)
- The `concept-submitted` class is NOT persisted
- Theme preference IS persisted — prevents dark/light flash on reload
- The (optional) annotation layer's global show/hide state IS persisted the
  same way (`state['annoHidden']`) — see § Annotation Layer (optional).
  Individual answers persist for free via the ordinary `text:` scan since
  their textareas carry `data-comment`.
- Every `localStorage.setItem` call site (here and the two `-pending` writes
  near the submit handler) goes through `_guardedSetItem()`, never a bare
  `localStorage.setItem` — a `QuotaExceededError` is caught, surfaces a
  visible `.persist-warning-banner` (`{{state.persist_failed}}`) instead of
  throwing out of the `change`/`input` handler, and further writes keep
  being attempted (a later one may succeed once the user frees up space).

**Durability rules — the ones that exist because work was actually lost:**

- **Nothing in this page may ever call `localStorage.removeItem(STORAGE_KEY)`.**
  Not on TTL expiry, not on a page-version change, not on a panel reset, not
  on submit. Each of those was once a one-line "clean up local state" that
  deleted every comment on the page, and two of them fired precisely when
  things were already going wrong (a bridge that could not persist; Claude
  stuck on a usage limit for longer than `PROCESSED_SAFETY_MS`). Stale state
  is pruned key by key — `_carryOverTypedWork()` keeps every `text:` entry and
  drops the rest — never by dropping the blob.
- **Keys are namespaced per iteration** (`text:i3:d1-s1`,
  `input:i3:eval-a:include`, `range:i3:…`, `select:i3:…`;
  `_iterationPrefix()`, `_choiceKey()`). A choice stored without a namespace
  (page built before this) moves to round 1 and is dropped from round 2 on (a strip names the questions
  whose preselection now differs from it, `_showOldChoices()`);
  only controls outside the rounds keep plain keys. Screen ids, `{decisionId}-note` keys and annotation
  ids all repeat across rounds, and the shared feedback dock lives outside
  `section[data-iteration]` entirely, so an unnamespaced key means different
  things in different rounds. `restoreState()` applies only the live round's
  keys; a legacy key with no namespace is treated as the live round's.
- **A frozen round is never persisted.** `persistable()` excludes
  `section[data-iteration]:not([data-active])` always, and the dock while
  `body.viewing-frozen` — otherwise browsing an old tab (which is allowed, and
  ends every `showScreen()` in a `saveState()`) writes the old round's
  submitted answers over the live round's unsent ones.
- **The dock is not emptied on submit.** It is marked read-only
  (`markDockSubmitted()`); the round stays live until Claude appends the next
  section, and its comments are the only on-screen record of what was sent.
- **Every save is mirrored to the bridge** (`queueDraftSync()` → `POST /draft`,
  fsynced before the ack), flushed with `sendBeacon` on `pagehide`/`hidden`,
  and merged back on load by `hydrateDraftFromBridge()`. `localStorage` is the
  cache; the bridge's append-only draft log is the record that survives a
  wiped profile, a private window, a quota error, a power cut, and a Claude
  that has stopped answering.
- **The live autosave never uses `keepalive`, and every draft response is
  read to the end** (`_drainDraftResponse()`). Chromium books a keepalive
  request's body against a 64 KiB per-page quota until its response
  completes, and a `no-store` response nobody reads never completes: a
  fire-and-forget `fetch('/draft', { keepalive: true })` silently stopped
  mirroring after ~27 autosaves — every later request failed inside the
  browser while the bridge kept answering 200 — and stayed dead until a
  reload. `keepalive` is for the teardown fallback only, and that drains too.
- `restoreState()` never overwrites a field carrying `data-touched` — it is
  re-entrant (the design layout re-runs it; so does the bridge hydrate), and a
  late re-run must not stamp a stored value over newer keystrokes.

