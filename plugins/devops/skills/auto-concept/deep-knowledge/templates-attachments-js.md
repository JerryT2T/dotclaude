# Concept templates, part 33 of 55: Shared systems — attachments JS

### JS

```javascript
// --- IndexedDB mirror: the copy that survives the bridge being gone ---
const ATTACH_DB_NAME = 'concept-attachments';
const ATTACH_STORE = 'blobs';
const ATTACH_RASTER_MIME = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function attachDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(ATTACH_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ATTACH_STORE)) {
        const os = db.createObjectStore(ATTACH_STORE, { keyPath: 'key' });
        os.createIndex('bySlot', 'slot', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function attachDBPut(rec) {
  const db = await attachDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ATTACH_STORE, 'readwrite');
    tx.objectStore(ATTACH_STORE).put(rec);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });
}

async function attachDBAll() {
  const db = await attachDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ATTACH_STORE, 'readonly');
    const req = tx.objectStore(ATTACH_STORE).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

async function attachDBDelete(key) {
  const db = await attachDB();
  return new Promise((resolve) => {
    const tx = db.transaction(ATTACH_STORE, 'readwrite');
    tx.objectStore(ATTACH_STORE).delete(key);
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  });
}

// Slot key -> [{key, slot, id, name, mime, size, synced, error, blob}]
const _attachments = new Map();

function buildAttachmentBar(slotKey) {
  const bar = document.createElement('div');
  bar.className = 'attach-bar';
  bar.dataset.attachFor = slotKey;
  bar.innerHTML =
    '<button type="button" class="attach-btn" data-tip="{{attach.button_title}}"' +
    ' aria-label="{{attach.button_title}}">📎</button>' +
    '<button type="button" class="voice-btn" data-tip="{{voice.mic_start}}"' +
    ' aria-label="{{voice.mic_start}}" aria-pressed="false">' +
    '<svg class="voice-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">' +
    '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0"/><path d="M12 18v3"/></svg></button>' +
    '<input type="file" multiple hidden>' +
    '<div class="attach-thumbs"></div>';
  return bar;
}

function _slotKeyOf(ta) { return ta.dataset.comment || ta.id || ''; }

function _barFor(slotKey) {
  return document.querySelector('.attach-bar[data-attach-for="' + CSS.escape(slotKey) + '"]');
}

// The engine ships its own visibility CSS. § Layout CSS declares the same two
// rules, and that copy stays — but this file is a REFERENCE that gets copied
// in PIECES (same argument as the `var()` fallbacks on --chrome-safe-top): a
// page that took the Attachments JS without the Layout CSS rule mounts bars
// that nothing ever hides, and the dock renders one 📎 row per hidden field
// stacked under the single visible textarea. Injected once, idempotent by id,
// so an iteration append that re-runs the engine adds nothing.
function _ensureAttachStyles() {
  if (document.getElementById('attach-visibility-styles')) return;
  const style = document.createElement('style');
  style.id = 'attach-visibility-styles';
  style.textContent =
    'textarea[hidden] + .attach-slot,' +
    'textarea[hidden] + .attach-bar { display: none; }' +
    '.attach-slot:empty { display: none; }';
  (document.head || document.documentElement).appendChild(style);
}

// Resolves where a slot's bar lives: a dedicated .attach-slot mount when the
// markup declares one (annotation answers, every dock-built textarea — see
// § Layout JS), otherwise appended straight after the textarea (decision
// comment slots, comparison notes, inline decision-template textareas) —
// same fallback the original image-only bar used.
function _mountAttachmentBar(ta, slotKey) {
  const existing = _barFor(slotKey);
  if (existing) return existing;
  const bar = buildAttachmentBar(slotKey);
  const dedicated = document.querySelector('.attach-slot[data-attach-slot="' + CSS.escape(slotKey) + '"]');
  if (dedicated) dedicated.appendChild(bar);
  // `afterend`, not parentElement.appendChild: the bar belongs to ITS field,
  // and appending the bar onto `ta.parentElement` is the FORBIDDEN legacy
  // shape — a page still carrying it stacks bars and must be re-synced here,
  // and appending to the container drops it after whatever else the row holds
  // — far from the textarea, and out of reach of the
  // `textarea[hidden] + .attach-bar` rule that hides it with its field.
  else if (ta.parentElement) ta.insertAdjacentElement('afterend', bar);
  return bar;
}

function formatAttachSize(bytes) {
  if (!bytes && bytes !== 0) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let n = bytes, i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return (i === 0 ? n : n.toFixed(1)) + ' ' + units[i];
}

function attachFileIcon(mime, name) {
  const ext = (name || '').split('.').pop().toLowerCase();
  if ((mime || '').startsWith('image/')) return '🖼️';
  if ((mime || '').startsWith('video/')) return '🎬';
  if ((mime || '').startsWith('audio/')) return '🎵';
  if (mime === 'application/pdf' || ext === 'pdf') return '📕';
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜️';
  if (['doc', 'docx', 'txt', 'md', 'rtf'].includes(ext)) return '📄';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return '📊';
  if (['ppt', 'pptx'].includes(ext)) return '📽️';
  if (['js', 'ts', 'py', 'json', 'html', 'css', 'java', 'go', 'rs', 'c', 'cpp'].includes(ext)) return '💻';
  return '📎';
}

function initCommentAttachments() {
  _ensureAttachStyles();
  document.querySelectorAll('textarea[data-attachable]').forEach(ta => {
    const slotKey = _slotKeyOf(ta);
    if (!slotKey) return;
    // Idempotent: a rebuilt textarea (dock rebuild, iteration append) is a
    // brand-new node with a clean dataset, so this only short-circuits a
    // genuine double-call on the SAME still-attached node.
    if (ta.dataset.attachWired && _barFor(slotKey)) { renderAttachments(slotKey); return; }
    ta.dataset.attachWired = '1';
    const bar = _mountAttachmentBar(ta, slotKey);
    if (bar.dataset.wired) { renderAttachments(slotKey); return; }
    bar.dataset.wired = '1';

    const fileInput = bar.querySelector('input[type="file"]');
    bar.querySelector('.attach-btn').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => {
      addAttachments(slotKey, Array.from(fileInput.files || []));
      fileInput.value = '';
    });

    // Ctrl/Cmd+V into the textarea — ANY file type in the clipboard, not
    // just images. Plain text paste (files.length === 0) is left alone so
    // the default text-paste behaviour is never touched.
    ta.addEventListener('paste', ev => {
      const items = Array.from((ev.clipboardData || {}).items || []);
      const files = items.filter(i => i.kind === 'file')
                         .map(i => i.getAsFile())
                         .filter(Boolean);
      if (!files.length) return;             // plain text paste — leave it alone
      ev.preventDefault();
      addAttachments(slotKey, files);
    });

    ['dragenter', 'dragover'].forEach(evt =>
      ta.addEventListener(evt, e => { e.preventDefault(); ta.classList.add('attach-dragover'); }));
    ['dragleave', 'drop'].forEach(evt =>
      ta.addEventListener(evt, () => ta.classList.remove('attach-dragover')));
    ta.addEventListener('drop', e => {
      const files = Array.from(e.dataTransfer?.files || []);   // any type
      if (!files.length) return;
      e.preventDefault();
      addAttachments(slotKey, files);
    });

    // The mic beside the 📎 dictates into this same field (§ Voice input).
    const micBtn = bar.querySelector('.voice-btn');
    if (micBtn && window.conceptVoice) window.conceptVoice.wireButton(micBtn, ta);

    renderAttachments(slotKey);
  });
}

async function addAttachments(slotKey, files) {
  for (const file of files) {
    const key = slotKey + ':' + Date.now() + ':' + Math.random().toString(36).slice(2, 8);
    const rec = {
      key, slot: slotKey, id: null, name: file.name || 'attachment',
      mime: file.type || 'application/octet-stream', size: file.size,
      synced: false, error: null, progress: 0, blob: file,
    };
    // LOCAL FIRST — before the network call, so a failure at any point after
    // this leaves the file recoverable on this machine.
    try { await attachDBPut(rec); } catch { /* private mode: server copy still applies */ }
    const list = _attachments.get(slotKey) || [];
    list.push(rec);
    _attachments.set(slotKey, list);
    renderAttachments(slotKey);
    uploadAttachment(rec).then(() => renderAttachments(slotKey));
    if (typeof _markUserInteracted === 'function') _markUserInteracted();
  }
}

// Streaming upload (§ Bridge server, Shape B) with progress, falling back to
// the legacy base64-in-JSON path (Shape A) only when the streaming shape is
// rejected as unsupported — an older bridge that has never heard of it.
function _uploadStreaming(rec) {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/attachments');
    xhr.setRequestHeader('Content-Type', rec.mime || 'application/octet-stream');
    xhr.setRequestHeader('X-Attach-Name', encodeURIComponent(rec.name));
    xhr.setRequestHeader('X-Attach-Mime', rec.mime || 'application/octet-stream');
    xhr.upload.onprogress = e => {
      if (!e.lengthComputable) return;
      rec.progress = Math.round((e.loaded / e.total) * 100);
      renderAttachments(rec.slot);
    };
    xhr.onload = () => {
      if (xhr.status === 404 || xhr.status === 501) { resolve({ unsupported: true }); return; }
      if (xhr.status < 200 || xhr.status >= 300) {
        let reason = 'error_generic';
        try { reason = 'error_' + (JSON.parse(xhr.responseText).reason || 'generic'); } catch { /* ignore */ }
        resolve({ ok: false, reason });
        return;
      }
      try { resolve({ ok: true, meta: JSON.parse(xhr.responseText) }); }
      catch { resolve({ ok: false, reason: 'error_generic' }); }
    };
    xhr.onerror = () => resolve({ ok: false, reason: 'error_offline' });
    xhr.send(rec.blob);
  });
}

function _uploadLegacyJSON(rec) {
  return new Promise((resolve) => {
    const fr = new FileReader();
    fr.onerror = () => resolve({ ok: false, reason: 'error_offline' });
    fr.onload = async () => {
      const data = String(fr.result).split(',')[1] || '';
      try {
        const res = await fetch('/attachments', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: rec.name, mime: rec.mime, data })
        });
        if (!res.ok) {
          let reason = 'error_generic';
          try { reason = 'error_' + ((await res.json()).reason || 'generic'); } catch { /* ignore */ }
          resolve({ ok: false, reason });
          return;
        }
        resolve({ ok: true, meta: await res.json() });
      } catch { resolve({ ok: false, reason: 'error_offline' }); }
    };
    fr.readAsDataURL(rec.blob);
  });
}

// Runtime locale for the chip tooltip (#343). Every other {{key}} on the page
// is swapped at generation time; the upload-failure reason is only known in
// the browser (`rec.error` = 'error_' + the bridge's `reason`), so the
// substituted strings are carried here and looked up at render time. Keys
// mirror the bridge's error taxonomy (bridge-server.md § Attachment HTTP
// contract) plus the client-side `error_offline`; an unknown reason — a
// client-bug 400 such as bad_json, or a reason added to the bridge later —
// falls back to error_generic instead of showing a raw token.
const ATTACH_LOCALE = {
  uploading: '{{attach.uploading}}',
  error_generic: '{{attach.error_generic}}',
  error_too_large: '{{attach.error_too_large}}',
  error_quota_exceeded: '{{attach.error_quota_exceeded}}',
  error_disk_full: '{{attach.error_disk_full}}',
  error_offline: '{{attach.error_offline}}',
  error_empty: '{{attach.error_empty}}',
  error_length_required: '{{attach.error_length_required}}',
  error_client_aborted: '{{attach.error_client_aborted}}',
  error_store_write_failed: '{{attach.error_store_write_failed}}',
  error_store_unavailable: '{{attach.error_store_unavailable}}',
  error_artifact_no_upload: '{{attach.error_artifact_no_upload}}',
  error_artifact_type: '{{attach.error_artifact_type}}',
  failed: '{{attach.failed}}',
  retry_now: '{{attach.retry_now}}',
  open: '{{attach.open}}',
  close: '{{attach.close}}',
};
const attachReason = rec => ATTACH_LOCALE[rec.error] || ATTACH_LOCALE.error_generic;
// The image a thumbnail and the big view show: the local copy first (it is
// there at once and survives a store that cannot serve it back), else the
// bridge's or the artifact store's copy.
// One object URL per blob for the page's lifetime (never persisted: a
// blob: URL dies with the page).
const _attachUrls = new WeakMap();
function attachSrc(rec) {
  if (rec.blob && typeof URL.createObjectURL === 'function') { if (!_attachUrls.has(rec.blob)) _attachUrls.set(rec.blob, URL.createObjectURL(rec.blob)); return _attachUrls.get(rec.blob); }
  if (rec.asset && rec.url) return rec.url;
  return rec.synced && rec.id ? '/attachments/' + rec.id : '';
}
// Big view of one image: a click on its thumbnail. Esc, the ✕ or a click on
// the backdrop closes it; focus returns to the thumbnail.
function openAttachLightbox(rec, from) {
  const src = attachSrc(rec);
  if (!src) return;
  closeAttachLightbox();
  const box = document.createElement('div');
  box.className = 'attach-lightbox';
  box.id = 'attach-lightbox';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', rec.name);
  const fig = document.createElement('figure');
  const img = document.createElement('img');
  img.src = src;
  img.alt = rec.name;
  const cap = document.createElement('figcaption');
  cap.textContent = rec.name + (rec.error ? ' — ' + attachReason(rec) : '');
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'attach-lightbox-x';
  x.textContent = '✕';
  x.setAttribute('aria-label', ATTACH_LOCALE.close);
  x.dataset.tip = ATTACH_LOCALE.close;
  x.dataset.tipKey = 'Esc';
  fig.append(img, cap);
  box.append(fig, x);
  const close = () => closeAttachLightbox();
  x.addEventListener('click', close);
  box.addEventListener('click', e => { if (e.target === box) close(); });
  box._from = from || null;
  box._key = e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } else if (e.key === 'Tab') { e.preventDefault(); x.focus(); } };
  document.addEventListener('keydown', box._key, true);
  document.body.appendChild(box);
  x.focus();
}
function closeAttachLightbox() {
  const box = document.getElementById('attach-lightbox');
  if (!box) return;
  document.removeEventListener('keydown', box._key, true);
  box.remove();
  if (box._from && box._from.isConnected) box._from.focus();
}
function attachStatusText(rec) {
  if (rec.synced) return '';
  if (rec.error) return ' — ' + attachReason(rec);
  return ' — ' + ATTACH_LOCALE.uploading;
}

async function uploadAttachment(rec) {
  rec.error = null;
  let result;
  // An artifact copy has no bridge: its wrapper hands over the artifact's own
  // file store (concept-artifact-page.js § attachments). Without it every
  // upload failed and the thumbnail turned red with no word why (2026-12-19).
  const store = window.__conceptAttachStore;
  if (store && typeof store.upload === 'function') {
    try { result = await store.upload(rec.blob, rec.name, rec.mime); }
    catch { result = { ok: false, reason: 'error_store_write_failed' }; }
  } else {
    try { result = await _uploadStreaming(rec); }
    catch { result = { ok: false, reason: 'error_offline' }; }
    if (result.unsupported) result = await _uploadLegacyJSON(rec);
  }
  if (result.ok) {
    rec.id = result.meta.id;
    if (result.meta.asset) { rec.asset = result.meta.asset; rec.url = result.meta.url; }
    rec.synced = true;
    rec.progress = 100;
    try { await attachDBPut(rec); } catch { /* ignore */ }
    return true;
  }
  rec.error = result.reason || 'error_generic';    // ATTACH_LOCALE[reason] on the chip
  return false;
}

function renderAttachments(slotKey) {
  const bar = _barFor(slotKey);
  if (!bar) return;
  const thumbs = bar.querySelector('.attach-thumbs');
  thumbs.innerHTML = '';
  for (const rec of _attachments.get(slotKey) || []) {
    const raster = ATTACH_RASTER_MIME.has(rec.mime);
    const wrap = document.createElement('div');
    wrap.className = raster ? 'attach-thumb' : 'attach-chip';
    wrap.dataset.synced = String(!!rec.synced);
    wrap.dataset.error = String(!!rec.error);
    wrap.dataset.tip = rec.name + attachStatusText(rec);

    if (raster) {
      const img = document.createElement('img');
      img.src = attachSrc(rec);
      img.alt = rec.name;
      wrap.appendChild(img);
      // A click opens the big view (keyboard: Enter / Space on the thumbnail).
      wrap.tabIndex = 0;
      wrap.setAttribute('role', 'button');
      wrap.setAttribute('aria-label', ATTACH_LOCALE.open + ': ' + rec.name);
      wrap.addEventListener('click', e => { if (!e.target.closest('button')) openAttachLightbox(rec, wrap); });
      wrap.addEventListener('keydown', e => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === wrap) { e.preventDefault(); openAttachLightbox(rec, wrap); }
      });
    } else {
      // Never <img> a non-raster blob — a server-hosted SVG/PDF/etc. is
      // always served application/octet-stream (§ Bridge server), so there
      // is nothing an <img> tag could show.
      const icon = document.createElement('span');
      icon.className = 'attach-chip-icon';
      icon.textContent = attachFileIcon(rec.mime, rec.name);
      const meta = document.createElement('div');
      meta.className = 'attach-chip-meta';
      const nameEl = document.createElement('span');
      nameEl.className = 'attach-chip-name';
      nameEl.textContent = rec.name;
      const sizeEl = document.createElement('span');
      sizeEl.className = 'attach-chip-size';
      sizeEl.textContent = formatAttachSize(rec.size);
      meta.appendChild(nameEl);
      meta.appendChild(sizeEl);
      wrap.appendChild(icon);
      wrap.appendChild(meta);
    }

    // In-flight progress — only while genuinely uploading (not yet synced,
    // no error recorded yet).
    if (!rec.synced && !rec.error) {
      const bar2 = document.createElement('div');
      bar2.className = 'attach-progress';
      bar2.style.width = (rec.progress || 0) + '%';
      wrap.appendChild(bar2);
    }

    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'attach-remove';
    rm.dataset.tip = '{{attach.remove}}';
    rm.textContent = '×';
    rm.addEventListener('click', () => removeAttachment(slotKey, rec.key));
    wrap.appendChild(rm);
    thumbs.appendChild(wrap);
  }
  // A failed upload says so in words under the thumbnails — what failed, why,
  // and one "Erneut versuchen" — never only a red frame and a glyph.
  const failed = (_attachments.get(slotKey) || []).filter(r => r.error);
  let status = bar.querySelector('.attach-status');
  if (!failed.length) { if (status) status.remove(); return; }
  if (!status) { status = document.createElement('div'); status.className = 'attach-status'; status.setAttribute('role', 'status'); bar.appendChild(status); }
  status.textContent = '';
  const msg = document.createElement('span');
  msg.className = 'attach-status-text';
  msg.textContent = failed.length === 1
    ? ATTACH_LOCALE.failed.replace('{name}', failed[0].name) + ' ' + attachReason(failed[0]) + '.'
    : failed.map(r => r.name + ': ' + attachReason(r)).join(' · ');
  const again = document.createElement('button');
  again.type = 'button';
  again.className = 'attach-status-retry';
  again.textContent = ATTACH_LOCALE.retry_now;
  again.addEventListener('click', () => {
    again.disabled = true;
    Promise.all(failed.map(r => uploadAttachment(r))).then(() => renderAttachments(slotKey));
  });
  status.append(msg, again);
}

async function removeAttachment(slotKey, key) {
  // Drops the LOCAL reference only. The server blob is content-addressed and
  // may be referenced by another slot or an earlier round; the store is
  // cleaned as a whole by the disposition step, never piecemeal from the UI.
  _attachments.set(slotKey, (_attachments.get(slotKey) || []).filter(r => r.key !== key));
  await attachDBDelete(key);
  renderAttachments(slotKey);
}

async function restoreAttachments() {
  let all = [];
  try { all = await attachDBAll(); } catch { return; }
  for (const rec of all) {
    const list = _attachments.get(rec.slot) || [];
    list.push(rec);
    _attachments.set(rec.slot, list);
  }
  // Anything that never reached the bridge gets another chance now.
  for (const rec of all.filter(r => !r.synced)) await uploadAttachment(rec);
  for (const slot of _attachments.keys()) renderAttachments(slot);
}

// Called from every collectDecisions branch — only synced attachments are
// named in the payload, because Claude reads them from disk by id. An
// unsynced one is still on this machine and is retried, but it must not be
// advertised as a path that does not exist.
function attachmentsFor(slotKey) {
  return (_attachments.get(slotKey) || [])
    .filter(r => r.synced && r.id && !r.draft)
    .map(r => {
      // Bridge: a file on disk. Artifact copy: an asset of the artifact, read
      // with read_asset (artifact-fallback.md § Read back).
      const a = r.asset
        ? { id: r.id, name: r.name, mime: r.mime, size: r.size, asset: r.asset }
        : { id: r.id, name: r.name, mime: r.mime, size: r.size,
            path: '.claude/concepts/{{slug}}/attachments/' + r.id };
      // Sent with a chat message: name the message it belongs to.
      const m = r.msg ? _attachmentMessage(slotKey, r.msg) : null;
      if (m) a.message = m;
      return a;
    });
}

// --- Attachments that belong to a chat message (analysis composer) ---
// A stored message that carries attachments ends with U+2063 + its id; each of
// its records carries the same id in rec.msg (persisted with the record, so the
// link survives a reload). The marker never reaches the payload text.
const MSG_MARK_ALL = /\u2063[a-z0-9]+/g;
function stripMsgMarks(s) { return String(s == null ? '' : s).replace(MSG_MARK_ALL, ''); }
function setAttachmentMsg(rec, msgId, draft) {
  // draft: the record waits in a restored (unsent) draft - kept, but not named in the payload (attachmentsFor).
  if (msgId) { rec.msg = msgId; delete rec.draft; } else { delete rec.msg; if (draft) rec.draft = true; else delete rec.draft; }
  attachDBPut(rec).catch(() => { /* private mode: the in-memory link still holds */ });
}
// The message a tagged record belongs to, as plain text (the store is the
// slot's own data-comment field).
function _attachmentMessage(slotKey, msgId) {
  const sel = '[data-comment="' + (window.CSS && CSS.escape ? CSS.escape(slotKey) : slotKey) + '"]';
  const store = document.querySelector(sel);
  if (!store) return null;
  const msgs = String(store.value || '').split(/\n{2,}/);
  const i = msgs.findIndex(m => m.trim().endsWith('\u2063' + msgId));
  return i < 0 ? null : { index: i + 1, text: stripMsgMarks(msgs[i]).replace(/ /g, ' ').trim() };
}

function unsyncedAttachmentCount() {
  let n = 0;
  for (const list of _attachments.values()) n += list.filter(r => !r.synced).length;
  return n;
}
```

Wire `restoreAttachments()` into `DOMContentLoaded` **after** `ensureCommentSlots()`
(the bars must exist before thumbnails render), and call `initCommentAttachments()`
again after any iteration append, exactly like `ensureCommentSlots()` — and,
for the design template, after every dock rebuild (§ Layout JS
`buildDesignUI()` already does this — see the `initCommentAttachments()` call
at the end of that function).

`{{slug}}` is the concept's date-slug, substituted at generation time — it is
the store directory name, so Claude can open the referenced file directly with
the Read tool.

