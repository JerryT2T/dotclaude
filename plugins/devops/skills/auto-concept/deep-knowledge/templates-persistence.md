# Concept templates, part 29 of 55: Shared systems — state persistence

## State Persistence (localStorage + TTL)

Interactive element state MUST survive page reloads AND accidental tab closes
via `localStorage` with a time-to-live (TTL). This prevents the user from
losing selections, comments, and ratings.

**Storage key:** `concept-state-{slug}` (derived from the page's filename slug)
**TTL:** 24 hours — auto-clears stale state from previous days

```javascript
const STORAGE_KEY = 'concept-state-' + location.pathname.split('/').pop().replace('.html', '');
const STATE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

// A QuotaExceededError from localStorage.setItem, unguarded, throws OUT of
// every change/input handler — one oversized state (e.g. a very long
// session with many iterations) then silently kills ALL persistence for the
// rest of the page, with nothing telling the user their edits stopped being
// saved. Every setItem call site in this file (saveState, both `-pending`
// writes near the submit handler) MUST go through this wrapper rather than
// calling localStorage.setItem directly.
let _persistWarnEl = null;
let _persistWarned = false;
function _showPersistWarning() {
  // Once is enough — re-showing it on every subsequent failed write would
  // spam the page while the underlying problem (storage full) persists
  // across many `input` events in a row.
  if (_persistWarned) return;
  _persistWarned = true;
  if (!_persistWarnEl) {
    _persistWarnEl = document.createElement('div');
    _persistWarnEl.className = 'persist-warning-banner';
    _persistWarnEl.setAttribute('role', 'alert');
    _persistWarnEl.textContent = '{{state.persist_failed}}';
    document.body.appendChild(_persistWarnEl);
  }
  _persistWarnEl.hidden = false;
}
function _guardedSetItem(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e) {
    // QuotaExceededError (or, rarely, a disabled/private-mode store) — the
    // in-memory state (and the IndexedDB attachment mirror, § Attachments)
    // is unaffected, only this localStorage mirror failed to write.
    _showPersistWarning();
    return false;
  }
}

// --- Durable draft mirror (bridge) ---------------------------------------
// localStorage is a CACHE, never the record of truth. It is wiped by a profile
// reset, refused in private mode, capped by quota, flushed to disk lazily (a
// power cut takes the last writes with it) — and, as every data-loss bug this
// block guards against showed, one wrong line of page JS can clear the whole
// key outright. So every autosave is ALSO mirrored to the bridge, which
// fsyncs it before acking (§ Draft store in scripts/concept-server.py).
//
// The bridge is a plain Python process with no dependency on Claude: it keeps
// accepting drafts long after Claude has stopped answering, which is exactly
// the situation — a usage limit hit mid-round — where hours of typing used to
// sit in a single browser key with nothing behind it.
//
// Debounced, because `input` fires per keystroke. Flushed via sendBeacon on
// pagehide/hidden so a closed tab, a crash or a reload cannot outrun the last
// write.
const DRAFT_SLUG = _draftSlug(STORAGE_KEY.replace(/^concept-state-/, ''));   // § State Persistence (continued 2)
const DRAFT_DEBOUNCE_MS = 1000;
// Failed mirror POSTs (404 / unreachable) stretch the debounce 5 s → 10 → … →
// 60 s (same curve as makeBackoff, § Claude Connection Heartbeat); the first
// ack resets it (_draftFailures counts consecutive failures, _setDraftHealth).
// The localStorage copy is written on every edit regardless.
function _draftDelayMs() {
  return _draftFailures ? Math.max(DRAFT_DEBOUNCE_MS, Math.min(60000, 5000 * Math.pow(2, _draftFailures - 1))) : DRAFT_DEBOUNCE_MS;
}
// A page opened as a file:// URL has no bridge by construction — every POST
// would fail and the "no durable mirror" strip would be permanent noise.
const DRAFT_ENABLED = /^https?:$/.test(location.protocol);
let _draftTimer = null;
let _draftCleared = [];      // keys the user emptied on purpose since last flush
let _draftFailures = 0;
let _draftStripEl = null;
// While the strip is up, retry the flush on a slow timer so a recovered bridge
// clears the warning by itself — otherwise it only goes away once the user
// types again, and a healthy bridge keeps looking dead.
const DRAFT_RETRY_MS = 30000;
let _draftRetryTimer = null;
// Draft-mirror phase for the pinned status line (§ Claude Connection
// Heartbeat, renderPanelStatus): 'saving' while a flush is queued or in
// flight, 'saved' once the bridge acked it, 'local' after three consecutive
// failures (the same threshold as the offline strip).
let _draftPhase = 'saved';
function _setDraftPhase(phase) {
  _draftPhase = phase;
  if (typeof renderPanelStatus === 'function') renderPanelStatus();
}

function _readStoredState() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; }
  catch (e) { return {}; }
}

function _draftPayload(cleared) {
  const live = document.querySelector('section[data-iteration][data-active]');
  return JSON.stringify({
    slug: DRAFT_SLUG,
    storage_key: STORAGE_KEY,   // the artifact copy reads the same blob; the slug may differ from it
    page_version: document.documentElement.dataset.pageVersion || '',
    iteration: live ? String(live.dataset.iteration || '') : '',
    state: _readStoredState(),
    cleared: cleared,
  });
}

// Handed over, not copied: a key reported as deliberately cleared must be
// reported exactly once, or a later flush would re-clear a note the user has
// since retyped. A FAILED flush hands them back, so a dead bridge does not
// turn "the user deleted this" into a fact nobody ever hears about — the
// union would then resurrect the note on the next reload.
function _takeCleared() { return _draftCleared.splice(0); }
function _returnCleared(keys) { if (keys.length) _draftCleared.unshift(...keys); }

// The strip names the failure truthfully. Only a transport error while the
// heartbeat does not vouch for the bridge is "unreachable"; an HTTP refusal
// (507 disk, 413, 400) means the bridge WAS reached, and a transport error
// under a connected heartbeat is the browser refusing the request, not the
// bridge being gone. Both used to read "die Bridge ist nicht erreichbar" —
// over a bridge answering 200 to everything else, which sent the user after
// a server that was running fine.
function _draftStripText(why) {
  let conn = '';
  try {
    const line = document.getElementById('connection-status');
    conn = (line && line.dataset.state) || '';
  } catch (e) { /* no status line — fall back to the transport verdict */ }
  return (why === 'unreachable' && conn !== 'connected')
    ? '{{state.draft_local_only}}'
    : '{{state.draft_save_failed}}';
}

// Only after three consecutive failures, so a single blip does not flash a
// warning at the user; cleared again on the next success.
function _setDraftHealth(ok, why) {
  _draftFailures = ok ? 0 : _draftFailures + 1;
  const show = _draftFailures >= 3;
  if (show && !_draftStripEl) {
    _draftStripEl = document.createElement('div');
    _draftStripEl.className = 'draft-offline-strip';
    _draftStripEl.setAttribute('role', 'status');
    document.body.appendChild(_draftStripEl);
  }
  if (show) _draftStripEl.textContent = _draftStripText(why);
  if (_draftStripEl) _draftStripEl.hidden = !show;
  // The status line follows the same three-strike rule: a single blip stays
  // "Gespeichert" (the local copy IS saved), three in a row read "Nur lokal".
  _setDraftPhase(show ? 'local' : 'saved');
  // Retry only while the strip is showing; a hidden strip has nothing to clear.
  if (show && !_draftRetryTimer) {
    _draftRetryTimer = setTimeout(() => { _draftRetryTimer = null; flushDraft(); }, DRAFT_RETRY_MS);
  } else if (!show && _draftRetryTimer) {
    clearTimeout(_draftRetryTimer); _draftRetryTimer = null;
  }
}

// Every /draft response is read to the end, and the live autosave carries no
// `keepalive`. Chromium books each keepalive request body against a 64 KiB
// per-page quota and gives it back only once the response has COMPLETED — and
// under the bridge's `Cache-Control: no-store` a body nobody reads never
// completes. The old fire-and-forget flush pinned ~2.4 KB per autosave: after
// ~27 of them every further keepalive fetch failed inside the browser
// ("TypeError: Failed to fetch", nothing on the wire), the strip announced an
// unreachable bridge over a bridge answering 200 to everything else, and
// nothing typed from then on reached disk until a reload reset the quota.
// A live page does not need its request to outlive it; keepalive belongs to
// the teardown path (flushDraftBeacon), which drains its response as well.
function _drainDraftResponse(res) {
  try { return res.text().catch(() => ''); }
  catch (e) { return Promise.resolve(''); }
}

async function flushDraft() {
  if (_draftTimer) { clearTimeout(_draftTimer); _draftTimer = null; }
  if (!DRAFT_ENABLED) return;
  const cleared = _takeCleared();
  let res;
  try {
    res = await fetch('/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: _draftPayload(cleared),
    });
  } catch (e) {
    _returnCleared(cleared);
    _setDraftHealth(false, 'unreachable');
    return;
  }
  await _drainDraftResponse(res);
  // A 507 means the bridge could not reach disk. Same rule as POST
  // /decisions: that is NOT a success, and the local copy stays the only
  // one — so the user is told rather than left believing it is safe.
  if (!res.ok) _returnCleared(cleared);
  _setDraftHealth(res.ok, res.ok ? '' : 'refused');
}

function queueDraftSync() {
  if (!DRAFT_ENABLED) return;
  if (_draftTimer) clearTimeout(_draftTimer);
  _setDraftPhase('saving');   // "… Speichert" until flushDraft's ack lands
  _draftTimer = setTimeout(flushDraft, _draftDelayMs());
}

// Teardown path. sendBeacon is queued by the browser itself and survives the
// document being discarded, which `fetch` — even with keepalive — does not
// reliably do on every engine; the fetch below is the fallback for browsers
// that refuse the beacon (payload too large). It still drains its response:
// `visibilitychange` → hidden runs this on a page that lives on, and an
// undrained keepalive response keeps its body booked against the quota.
function flushDraftBeacon() {
  if (_draftTimer) { clearTimeout(_draftTimer); _draftTimer = null; }
  if (!DRAFT_ENABLED) return;
  // No response to inspect on this path, so the cleared list is handed over
  // unconditionally — a beacon the browser accepted is the best signal there is.
  const body = _draftPayload(_takeCleared());
  try {
    if (navigator.sendBeacon &&
        navigator.sendBeacon('/draft', new Blob([body], { type: 'application/json' }))) return;
  } catch (e) { /* fall through to fetch */ }
  try {
    fetch('/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body,
      keepalive: true,
    }).then(_drainDraftResponse, () => { /* the localStorage copy stands */ });
  } catch (e) { /* the localStorage copy stands — nothing else left to try */ }
}
window.addEventListener('pagehide', flushDraftBeacon);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushDraftBeacon();
});

// Merge the bridge's durable copy into localStorage on load. Order matters:
//   1. a key the local blob does not have at all is taken from the bridge;
//   2. a key the local blob has EMPTY while the bridge has text is taken from
//      the bridge — this is the shape EVERY past data-loss bug produced;
//   3. a non-empty local value always wins: it is the newer one, and it is
//      what the user can currently see on screen.
// The source is `recovered` (not `state`): the union of the last non-empty
// value ever posted per key, so even a run of blank autosaves from a broken
// client cannot erase anything.
async function hydrateDraftFromBridge() {
  if (!DRAFT_ENABLED) return;
  let data = null;
  try {
    const res = await fetch('/draft?slug=' + encodeURIComponent(DRAFT_SLUG), { cache: 'no-store' });
    if (!res.ok) return;
    data = await res.json();
  } catch (e) { return; }
  if (!data || !data.found) return;
  // The bridge's copy of ANOTHER build (same slug, new concept) is never
  // mirrored back — same rule as restoreState()'s version check.
  const myVersion = document.documentElement.dataset.pageVersion || '';
  if (data.page_version && myVersion && data.page_version !== myVersion) return;
  const local = _readStoredState();
  let changed = false;
  Object.entries(data.recovered || {}).forEach(([k, v]) => {
    // Only typed text is mirrored back (#347). The bridge already limits
    // `recovered` to `text:` keys, but an older bridge — or any future key
    // the server lets through — must never steer THIS browser: `_activeView`,
    // `_activeScreen*`, `_viewportMode` and every other `_`-prefixed
    // navigation / preference key belong to the tab that wrote them. A
    // second browser on the same page (a screenshot-verification tab) would
    // otherwise be pulled onto whatever the user is reading.
    if (typeof k !== 'string' || !k.startsWith('text:')) return;
    if (typeof v !== 'string' || !v) return;
    if (_pruneSpentDrafts({ [k]: v })) return;   // a submitted round's draft
    if (typeof local[k] === 'string' && local[k] !== '') return;
    local[k] = v;
    changed = true;
  });
  if (!changed) return;
  local._savedAt = Date.now();
  local._pageVersion = document.documentElement.dataset.pageVersion || '';
  _guardedSetItem(STORAGE_KEY, JSON.stringify(local));
  restoreState();
  if (typeof updateNoteMarkers === 'function') updateNoteMarkers();
}

// Text keys are namespaced per iteration (`text:i3:d1-s1`). Without the
// namespace the SAME key means different things in different rounds — screen
// ids, `{decisionId}-note` and annotation ids all repeat — so iteration N+1
// opened pre-filled with N's notes, and the workaround for that (emptying the
// dock at submit time) destroyed the text the user had just sent before they
// could read it back. See § Iteration Tabs.
function _iterationPrefix() {
  const live = document.querySelector('section[data-iteration][data-active]');
  return live ? 'i' + String(live.dataset.iteration) + ':' : '';
}

function saveState() {
  const _pageVersion = document.documentElement.dataset.pageVersion || '';
  // MERGE over the stored blob; never rebuild it from the DOM alone. The scans
  // below only see nodes that exist RIGHT NOW, and the design template's dock
  // is built by a different script block (§ Layout JS `buildDesignUI()`) whose
  // DOMContentLoaded listener may not have run yet, and is torn down and
  // rebuilt on every iteration switch. A from-scratch rebuild therefore wrote
  // a blob with no `text:{screen-id}` keys on the first `input` event after
  // load — deleting the user's notes rather than merely failing to show them.
  // Keys whose node IS present are overwritten below as before, so this only
  // ever preserves entries the current DOM has nothing to say about.
  let state = {};
  const _ns = _iterationPrefix();
  try {
    const prev = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    // Same two rejections restoreState() makes. Without them a merge would
    // resurrect an expired or foreign-version blob that the restore path
    // would have deleted, and carry its dead keys forward for another day.
    if (prev && typeof prev === 'object'
        && !(prev._savedAt && (Date.now() - prev._savedAt) > STATE_TTL_MS)
        && !(prev._pageVersion && prev._pageVersion !== _pageVersion)) {
      state = prev;
    }
  } catch (e) { /* corrupt storage — start from an empty blob */ }
  state._savedAt = Date.now();
  state._pageVersion = _pageVersion;
  // Device-view frames are CLONES of a mockup (§ Responsive device views).
  // They carry namespaced ids, so persisting them would fill the blob with
  // dead `dv1-*` / `dv2-*` keys — and, worse, the next screen switch tears the
  // stage down before saveState() runs, which would DELETE those keys again.
  // The authored original is still in the DOM (display:none) and is the one
  // legitimate copy, so skipping the clones loses nothing.
  // A FROZEN iteration's fields carry the values the user already submitted,
  // and the shared feedback dock is painted with that same frozen text while
  // a past tab is on screen (applyDockFreezeState, § Panel Chrome). Persisting
  // either writes round N's answers over round N+1's — silently, because
  // navigating a frozen design tab is allowed and every showScreen() ends in
  // saveState(). Measured symptom: click an old tab, click a screen, come
  // back, the live round's notes are the old round's notes.
  const _frozenView = document.body.classList.contains('viewing-frozen');
  const persistable = el => !el.closest('[data-device-clone]')
    && !el.closest('section[data-iteration]:not([data-active])')
    && !(_frozenView && el.closest('#feedback-dock'));
  // Choices of a round carry its number like the typed text does: decision ids
  // repeat across rounds, and an unprefixed key preselected round N's answer in
  // round N+1 and submitted it. Page chrome outside the rounds (the disposition
  // radios) keeps its plain key and lives on. See _choiceKey().
  document.querySelectorAll('input[type="checkbox"], input[type="radio"], input[type="range"], select').forEach(el => {
    // data-no-persist opts a control out of reload restoration. Used by the
    // close-out sheet's ship question and its follow-up routes, which must
    // be answered fresh every time: a restored "yes" from hours ago would
    // sail through a later close-out and trigger a real release — or build a
    // follow-up — that the user never re-authorised.
    if (el.dataset.noPersist !== undefined) return;
    if (!persistable(el)) return;
    const _ck = _choiceKey(el, _ns);
    if (_ck) state[_ck] = _ck.startsWith('input:') ? el.checked : el.value;
  });
  document.querySelectorAll('textarea, input[type="text"], input[type="number"]').forEach(el => {
    if (!persistable(el)) return;
    const _key = el.id || el.dataset.comment;
    if (!_key) return;
    // Belt-and-braces for the dock rebuild: buildDesignUI() re-creates every
    // dock textarea EMPTY, so a saveState() that runs between the rebuild and
    // the restore would blank a stored note (the merge above only protects
    // keys whose node is ABSENT — these nodes are present). An empty field
    // therefore may only overwrite a non-empty stored value once the user has
    // actually typed into it: `data-touched` is stamped from a TRUSTED input
    // event (see the capture-phase listener at the bottom of this block), so
    // deliberately clearing a note — type, then delete — still persists "".
    const _sk = 'text:' + _ns + _key;
    if (el.value === '' && state[_sk] && el.dataset.touched === undefined) return;
    // Report a deliberate clear to the bridge, whose `recovered` union would
    // otherwise resurrect the note on the next reload, forever. Only a value
    // that WAS stored and is now empty counts — never a field that was empty
    // all along.
    if (el.value === '' && state[_sk]) _draftCleared.push(_sk);
    state[_sk] = el.value;
  });
  // Engine state of an analysis decision (dm-{id}-none / -hes / -touched, points, order ...):
  // hidden inputs are never user-typed, so they skip the data-touched guard above and are
  // keyed by NAME. Always written (also ''): a cleared points item or a withdrawn "none" must
  // not fall back to the engine's preset after a reload.
  document.querySelectorAll('input[type="hidden"][name^="dm-"]').forEach(el => {
    if (!persistable(el) || el.disabled) return;
    const _hk = 'text:' + _ns + el.name;
    if (el.value === '' && state[_hk]) _draftCleared.push(_hk);
    state[_hk] = el.value;
  });
  // Design template only, and read off the DOM rather than passed in: the
  // design layout keeps its viewport state inside its own IIFE, and
  // applyViewport() mirrors it onto the body precisely so this one writer can
  // see it. Absent on every other template, where the key is simply not
  // written. It persists the PREFERENCE (data-viewport-pref), not the mode
  // currently rendered — saving while a decision-template tab is open would
  // otherwise write back the clamped `desktop` and lose the user's choice.
  if (document.body.dataset.viewportPref) state['_viewportMode'] = document.body.dataset.viewportPref;
  state['theme'] = document.documentElement.getAttribute('data-theme');
  // Same non-form-state precedent as 'theme' above: the (optional)
  // annotation layer's show/hide toggle is global and outlives a single
  // element, so it is keyed directly rather than through the input/text/
  // range/select scans. Written unconditionally (not just when true) so
  // toggling back to visible also persists past a reload.
  state['annoHidden'] = document.body.classList.contains('anno-hidden');
  // Pins the user dragged aside (wireAnnotationLayer() § moving a pin),
  // keyed by round + pin id so a frozen round's same-named pin stays put.
  const _annoPos = {};
  document.querySelectorAll('[data-anno][data-anno-moved]').forEach(a => {
    const r = a.closest('section[data-iteration]');
    _annoPos[(r ? r.dataset.iteration : '') + ':' + a.dataset.anno] = a.dataset.annoMoved;
  });
  state['annoPos'] = _annoPos;
  // Work package B — the dock's user-controlled maximise override (a DOM
  // attribute, not a JS closure variable, so it can be read/written from
  // this script block even though applyDockSize() lives in a different
  // IIFE — § Panel Chrome (all templates) → Feedback dock). The dock is page
  // chrome in every template (#399); the `?.` guard only covers a page whose
  // dock markup is missing, where it degenerates to `undefined` -> falsy.
  state['dockMaximized'] = document.getElementById('feedback-dock')?.dataset.userMaximized === 'true';
  // Work package C — persist the active VIEW (§ Views (optional)) the same
  // DOM-read way: a view's active state lives on the element itself
  // (data-view-active), so this needs no dependency on wireDesignLayout()'s
  // closures despite living in a different script block. Absent on pages
  // with no views, or while a design (not a view) is on screen.
  // Explicitly DELETED when no view is active — this key means "the user was
  // reading a view when they left", and under the merge above an absent write
  // would silently keep the last one, sending every later reload back into a
  // view the user had already navigated away from.
  const _activeViewEl = document.querySelector('section[data-view][data-view-active="true"]:not([hidden])');
  if (_activeViewEl) state['_activeView'] = _activeViewEl.dataset.view;
  else delete state['_activeView'];
  // Variant overview (§ Variant overview (≥2 designs)) — where the user is in
  // a ≥2-design round: 'on' while the overview is on screen, 'off' plus the
  // design and page otherwise. Same DOM read as `_activeView`; written only
  // in overview mode and never from a frozen tab (that is not the live
  // round's position).
  if (document.body.dataset.overview === 'true' && !document.body.classList.contains('viewing-frozen')) {
    state['_overview'] = document.body.dataset.overviewActive === 'true' ? 'on' : 'off';
    const _ovDesign = document.querySelector('section[data-iteration][data-active] > section[data-design][data-design-active="true"]');
    const _ovScreen = _ovDesign && _ovDesign.querySelector('section[data-screen][data-screen-active="true"]');
    if (_ovDesign) state['_overviewDesign'] = _ovDesign.dataset.design;
    if (_ovScreen) state['_overviewScreen'] = _ovScreen.id;
  }
  // Persist the user-interacted flag so a reload while the user has unsaved
  // edits does not re-arm the empty-submit confirm dialog. Restored values
  // would otherwise look like "untouched defaults" because change/input
  // events fire from restoreState() (isTrusted=false) and are ignored.
  // Deleted rather than left alone when false, for the same reason as
  // _activeView above: the merge would otherwise make the flag permanent
  // once set, surviving the panel reset that is supposed to clear it.
  if (typeof _userInteracted !== 'undefined' && _userInteracted) {
    state['_userInteracted'] = true;
  } else {
    delete state['_userInteracted'];
  }
  _guardedSetItem(STORAGE_KEY, JSON.stringify(state));
  // Mirror it to disk. Debounced, never awaited: persistence must not make
  // typing feel slow, and a failed mirror is reported by its own strip rather
  // than by throwing out of an input handler.
  queueDraftSync();
}

// TTL expiry and a page-version change used to DELETE the whole blob. Those
// were the two most expensive lines in this file: both triggers are perfectly
// ordinary — leaving the tab open overnight, and regenerating the page — and
// the blob they deleted was the only copy of everything the user had typed and
// not yet submitted.
//
// Nothing is deleted any more. The genuinely stale half (checkbox states, nav
// positions, theme) is dropped, every `text:` key is carried over and
// restored, a strip says so, and the untouched original is kept one key
// sideways in case this page turns out to be a different concept that happens
// to share the slug. A note that comes back where the user left it is never
// worse than a note that is gone.
let _recoveredStripEl = null;
function _showRecoveredStrip() {
  if (_recoveredStripEl) return;
  _recoveredStripEl = document.createElement('div');
  _recoveredStripEl.className = 'recovered-notes-strip';
  _recoveredStripEl.setAttribute('role', 'status');
  const span = document.createElement('span');
  span.textContent = '{{state.recovered_found}}';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = '{{state.recovered_dismiss}}';
  btn.addEventListener('click', () => { _recoveredStripEl.hidden = true; });
  _recoveredStripEl.appendChild(span);
  _recoveredStripEl.appendChild(btn);
  document.body.appendChild(_recoveredStripEl);
}

function _carryOverTypedWork(state) {
  const typed = {};
  Object.keys(state).forEach(k => {
    if (k.indexOf('text:') === 0 && typeof state[k] === 'string' && state[k]) {
      typed[k] = state[k];
    }
  });
  const carried = Object.assign({
    _savedAt: Date.now(),
    _pageVersion: document.documentElement.dataset.pageVersion || '',
    _carriedOver: true,
  }, typed);
  _guardedSetItem(STORAGE_KEY + '-archive', JSON.stringify(state));
  _guardedSetItem(STORAGE_KEY, JSON.stringify(carried));
  if (Object.keys(typed).length) _showRecoveredStrip();
  return carried;
}

// _pruneSpentDrafts(), _choiceKey(): § State Persistence (continued 2).
function restoreState() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return;
  try {
    let state = JSON.parse(raw);
    const currentVersion = document.documentElement.dataset.pageVersion || '';
    if (state._pageVersion && state._pageVersion !== currentVersion) {
      // A different page version carries the typed text over exactly like the
      // 24 h TTL path (batch note #12: nothing the user typed may be lost). The
      // stale half (checkbox states, nav positions) is dropped, every `text:`
      // key is restored and a strip says so; the untouched old blob stays one
      // key sideways (-archive) as a backup, in case this page is a different
      // concept that shares the slug.
      state = _carryOverTypedWork(state);
    } else if (state._savedAt && (Date.now() - state._savedAt) > STATE_TTL_MS) {
      state = _carryOverTypedWork(state);
    }
    // Drafts of rounds BEFORE the live one were submitted (that round is
    // frozen and its HTML carries the sent values): once the next round is
    // on screen they are spent and are cleared, so no later round — nor a
    // rebuilt round of the same number — can ever be pre-filled with them.
    // Choices stored before they carried a round number are moved to round 1,
    // or dropped from round 2 on (nobody can tell whose answer they are).
    if (_pruneSpentDrafts(state)) _guardedSetItem(STORAGE_KEY, JSON.stringify(state));
    if (typeof _showOldChoices === 'function') _showOldChoices(state);
    // Restore targets the LIVE round only. Frozen rounds carry their submitted
    // values in the HTML, and their form-element names/ids repeat across
    // rounds — a page-wide `querySelector` returns the OLDEST match (document
    // order), so an unscoped restore wrote the live round's answers into
    // iteration 1 and left the live round blank.
    const _live = document.querySelector('section[data-iteration][data-active]');
    const _ns = _live ? 'i' + String(_live.dataset.iteration) + ':' : '';
    const _pick = sel => (_live && _live.querySelector(sel)) || document.querySelector(sel);
    // Every restorable choice of the live round and of the page chrome, by key.
    // A key of another round, or of a control that is gone, finds nothing.
    const _choices = new Map();
    document.querySelectorAll('input, select').forEach(el => {
      if (el.closest('[data-device-clone]') || el.closest('section[data-iteration]:not([data-active])')) return;
      const k = _choiceKey(el, _ns);
      if (k && !_choices.has(k)) _choices.set(k, el);
    });
    if (state.theme) document.documentElement.setAttribute('data-theme', state.theme);
    // Mirror of the theme restore above — see saveState(). Only ADDS the
    // class; never removes it here, since the default (no class) already
    // means "visible" and a missing/false key must not fight that default.
    if (state.annoHidden) document.body.classList.add('anno-hidden');
    // Mirror of annoPos in saveState(): put dragged pins back where the user
    // left them, before updateAnnoUI() runs its first placement.
    if (state.annoPos && typeof state.annoPos === 'object') {
      document.querySelectorAll('[data-anno]').forEach(a => {
        const r = a.closest('section[data-iteration]');
        const pos = state.annoPos[(r ? r.dataset.iteration : '') + ':' + a.dataset.anno];
        const m = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(String(pos || ''));
        if (!m) return;
        a.dataset.annoMoved = pos;
        a.style.setProperty('--anno-x', m[1] + '%');
        a.style.setProperty('--anno-y', m[2] + '%');
      });
    }
    // Mirror of the annoHidden restore above — see saveState(). Re-applies
    // sizing immediately (not just on the next iteration switch) because
    // this script block's DOMContentLoaded listener is not guaranteed to
    // run after the dock block's own initial applyDockSize() call.
    if (state.dockMaximized) {
      const dockEl = document.getElementById('feedback-dock');
      if (dockEl) dockEl.dataset.userMaximized = 'true';
    }
    if (typeof window.applyDockSize === 'function') window.applyDockSize();
    // Preserve the user's prior interaction flag across reloads — see saveState().
    if (state._userInteracted && typeof _userInteracted !== 'undefined') {
      _userInteracted = true;
    }
    Object.entries(state).forEach(([key, value]) => {
      if (key.startsWith('_')) return;
      const [type, ...rest] = key.split(':');
      if (type === 'input') {
        const el = _choices.get(key);
        // Mirror of the saveState() guard — also covers stale entries written
        // before a control was marked data-no-persist. `touched` is the same
        // re-entrancy guard the text branch below documents: restoreState()
        // runs again when hydrateDraftFromBridge() merges the durable copy,
        // and a late re-run must not flip a box the user has since changed —
        // it changes no radio the close-out sheet mirrors, so the sheet and
        // the payload would then describe different things.
        if (el && el.dataset.noPersist === undefined && el.dataset.touched === undefined) {
          el.checked = value;
        }
      } else if (type === 'text') {
        let id = rest.join(':');
        // Namespaced key (`text:i3:d1-s1`). Only the live round's own keys may
        // be applied: screen ids, `{decisionId}-note` and annotation ids all
        // repeat across rounds, so an unnamespaced restore filled the shared
        // feedback dock with a previous round's notes. A legacy key with no
        // namespace (written by pages generated before this) is treated as
        // belonging to the live round — which is exactly what it meant then.
        const nsMatch = /^i([^:]+):([\s\S]*)$/.exec(id);
        if (nsMatch) {
          if ('i' + nsMatch[1] + ':' !== _ns) return;
          id = nsMatch[2];
        }
        // The page-wide fallback is what the feedback dock needs — it is an
        // overlay that lives outside section[data-iteration].
        const el = _pick(`[data-comment="${id}"]`)
          || _pick(`textarea#${CSS.escape(id)}, input#${CSS.escape(id)}`)
          // The engine's hidden dm-* state (see saveState): the LIVE round only, never a frozen copy.
          || (/^dm-/.test(id) ? (_live || document).querySelector(`input[type="hidden"][name="${id}"]:not([disabled])`) : null);
        // Never overwrite a field the user has already typed into during THIS
        // page life. restoreState() is re-entrant (the design layout re-runs
        // it after building the dock, and hydrateDraftFromBridge() runs it
        // again when the durable copy adds anything), and a late re-run must
        // not stamp a stored value over newer keystrokes.
        if (el && el.dataset.touched === undefined) el.value = value;
      } else if (type === 'range') {
        const el = _choices.get(key);
        if (el) { el.value = value; el.dispatchEvent(new Event('input')); }
      } else if (type === 'select') {
        const el = _choices.get(key);
        if (el) el.value = value;
      }
    });
  } catch (e) { /* corrupt storage — ignore */ }
  // The text branch above sets mapping state inputs by value, without events
  // (§ Information Mapping (engine)) — re-project the boxes, chips and counts
  // from them, same precedent as updateNoteMarkers() after a dock restore.
  // Same for the variant overview's engine store (favourite + user pins,
  // § Variant overview JS): its textarea was just set by value.
  if (typeof window.refreshDesignOverview === 'function') window.refreshDesignOverview();
  // Same for the document pins' store (§ Document pins).
  if (typeof window.refreshDocumentPins === 'function') window.refreshDocumentPins();
  // Same for the analysis engine: restored hidden state (none, points, hesitation) and notes
  // were set by value, so its controls, rail and open composer must re-read them.
  if (window.conceptAnalysis && typeof window.conceptAnalysis.restored === 'function') window.conceptAnalysis.restored();
  if (typeof refreshMappings === 'function') refreshMappings();
}
```

