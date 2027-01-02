/**
 * @script web-guide-overlay
 * @version 2.4.0
 * @plugin devops
 * @description In-page overlay for /auto-guide. Injected verbatim via the
 *   Claude-in-Chrome javascript_tool into a third-party page. Renders a
 *   draggable FAB + panel in a closed Shadow DOM host, collects one event
 *   per step (next/help/comment/abort/timeout), exposes window.claudeGuide per
 *   plugins/devops/skills/auto-guide/deep-knowledge/protocol.md. Idempotent
 *   (same version -> "already-injected"; frozen global, see protocol.md). No
 *   imports/eval/network — last expression is the IIFE call, so
 *   Runtime.evaluate returns "injected"/"already-injected".
 */
/* global window, document, CSSStyleSheet, ResizeObserver */
(function () {
  "use strict";

  // Finding 7 (AUD-C007 hardening): grab the built-ins we rely on for event
  // serialization/construction BEFORE any other code runs, so a page that
  // patches `JSON.stringify`, `Object.create`, or `Object.defineProperty`
  // (e.g. to read the token or every event payload) only ever sees whatever
  // it patched *before* this injection executed — never anything built by
  // this script afterwards. This cannot help against tampering that already
  // happened before injection; nothing running inside the page can prevent
  // that, only Claude choosing to trust a freshly-loaded document can.
  var nativeStringify = JSON.stringify;
  var nativeObjectCreate = Object.create;
  var nativeDefineProperty = Object.defineProperty;

  var VERSION = "2.4.0";
  // AUD-C007: per-guide channel token, substituted by `web-guide.js payload
  // inject` (32 hex chars). setStep()/wait() must pass it and every event
  // echoes it, so a page script can neither push steps nor steal events.
  // The unsubstituted placeholder (raw source in unit tests) disables the check.
  var TOKEN = "__WG_TOKEN__";
  var TOKEN_REQUIRED = /^[0-9a-f]{32}$/.test(TOKEN);
  // The Claude Code session this guide belongs to, baked in by `payload
  // inject` ({ app: claude://… deep link, web: claude.ai/code URL }), so the
  // person can always get back to the chat that started the guide. The
  // unsubstituted placeholder (raw source) means no links.
  var SESSION_LINKS = "__WG_SESSION__";
  var APP_LINK_RE = /^claude:\/\/claude\.ai\/epitaxy\/local_[0-9a-f-]{36}$/;
  var WEB_LINK_RE = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]{10,64}$/;
  var sessionApp = SESSION_LINKS && APP_LINK_RE.test(SESSION_LINKS.app) ? SESSION_LINKS.app : "";
  var sessionWeb = SESSION_LINKS && WEB_LINK_RE.test(SESSION_LINKS.web) ? SESSION_LINKS.web : "";

  // `web-guide.js plan` builds a bundle in which these two placeholders become
  // the planned route ({ rev, at, plan }) and the value-free page snapshot
  // function. The raw source has neither.
  var BOOT = "__WG_BOOT__";
  var SNAPSHOT = "__WG_SNAPSHOT__";

  // AUD-C007: the global is non-writable + non-configurable once defined, so
  // a page cannot replace it after injection. A same-version global is ours
  // (or a spoof — the skill treats "already-injected" on a fresh document as
  // hostile); one we cannot replace means "reload-needed" (older frozen build)
  // or "blocked" (a page-owned non-configurable property).
  var prior = Object.getOwnPropertyDescriptor(window, "claudeGuide");
  if (prior) {
    var priorApi = window.claudeGuide;
    if (priorApi && priorApi.version === VERSION) {
      // Loading a bundle twice into one document re-plans the running overlay.
      if (BOOT.plan && !prior.configurable && priorApi.state().rev !== BOOT.rev) return "replan:" + priorApi.setPlan(BOOT.plan, TOKEN, BOOT.at, BOOT.rev);
      return "already-injected";
    }
    if (!prior.configurable) return priorApi && typeof priorApi.version === "string" ? "reload-needed" : "blocked";
    try {
      // This branch only runs when `prior.configurable` is true — our own
      // installs always define the global as non-configurable (below), so a
      // configurable `claudeGuide` here is either a pre-hardening legacy
      // build (harmless to call without a token — its destroy() predates
      // the token param and ignores extra args) or a page-owned spoof
      // (already untrustworthy code we're calling either way). Never pass
      // our TOKEN into it: an attacker-controlled destroy() could keep
      // whatever we hand it, and there is no legitimate case here that
      // needs the token to authorize the call.
      if (priorApi && typeof priorApi.destroy === "function") priorApi.destroy();
    } catch {}
  }

  var STORAGE_KEY = "__wg";
  var POS_STORAGE_KEY = "__wg.pos";
  var QUEUE_STORAGE_KEY = "__wg.queue";
  var STEP_TTL_MS = 30 * 60 * 1000;
  // The route of this very guide (same rev): as long as a guide may sleep.
  var ROUTE_TTL_MS = 26 * 3600 * 1000;
  // The stored source of this panel. A site that empties its storage (signing out often
  // does) would take the panel away for good, so onLeave() puts it back.
  var SOURCE_KEY = "wgS", source = null;
  // AUD-C038 / #530: raised from 10s — javascript_tool round trips routinely
  // take 10-20s between polls, which made the old threshold fire during
  // Claude's normal gaps. 45s stays well under the 90s "delivered but no
  // reply" threshold below.
  var HEARTBEAT_STALE_MS = 45000; // counted from the last live listener
  // #530: once a click reached Claude (delivered, not merely queued) and
  // neither a new setStep() nor a new wait() arrives for this long, the user
  // likely has an unanswered question sitting in the chat.
  var DELIVERED_STALE_MS = 90000;
  var HEARTBEAT_TICK_MS = 2000;
  var INPUT_TYPES = ["text", "secret", "choice", "confirm"];
  // Wake ping (protocol.md § Sleeping): while Claude sleeps, a panel click
  // launches claude-guide://ping/<key>/ — Windows starts the guide's protocol
  // handler, which wakes the session. The key is not a credential (a ping only
  // wakes; events still need the token) and is never written to storage.
  var PING_KEY_RE = /^[0-9a-f]{32}$/;
  var PING_GRACE_MS = 60000;
  var pingKey = null, sleeping = false, pingedAt = 0;
  // Beacon (protocol.md § Noticing that the panel is gone): while Claude sleeps the tab's
  // title starts with ten invisible characters made from the ping key. A local process
  // reads them off Edge's tab titles; a new document does not have them.
  var beacon = "", shownBeacon = "", titleWatch = null, titleAt = 0, titleTimer = null;
  var TITLE_GAP_MS = 250; // never fight a site's own title faster than this

  var currentStep = null, collapsed = true, edgeTab = false, pos = { right: 24, bottom: 24 };
  var eventQueue = [], pendingWaiter = null, abortConfirm = false;
  var headTitle = null, heartbeatTimer = null, activeBtns = [];
  var statusEl = null, spinnerEl = null, waitLabelEl = null, lastPoll = Date.now();
  // #529: a pendingWaiter belongs to a `javascript_tool`/CDP eval that has its
  // own ~45s hard limit (protocol.md § spike). The page has no signal when
  // that eval gives up, so a waiter older than CALLER_TIMEOUT_MS is treated as
  // dead: its event stays queued instead of resolving into a promise nobody
  // reads. lastEventId/lastDeliveredId let the skill detect a stranded event.
  var CALLER_TIMEOUT_MS = 44000;
  var pendingWaiterArmedAt = 0, lastEventId = 0, lastDeliveredId = null, lastDeliveredStepId = null;
  var destroyed = false, secretLost = false, clickAgain = false, enterSubmit = null;
  // #530 (render rebuild fix): sentFlag is the single, explicit source of
  // truth for "the current step's click is shown as sent" — set only in
  // disableActiveButtons(), cleared only where a step is (re)armed. Replaces
  // the old heuristic (statusEl visible + some disabled button), which also
  // triggered on a required-but-empty field. contentUpdated / awaiting* track
  // two other status-line states across re-renders.
  var sentFlag = false, contentUpdated = false, awaitingResponse = false, lastDeliveredAt = 0;
  // Field state preserved across a re-render of the SAME step id (collapse,
  // expand, edge-tab toggle, Escape) — render() always rebuilds the DOM, so
  // typed/ticked values live here instead of in the (destroyed) elements.
  var savedValues = {}, savedChecklist = [], savedCommentText = "";
  var commentSubmit = null, confirmBtns = [], headCloseBtn = null;

  // The planned route (protocol.md § Plan): the panel moves on by itself the
  // moment the page shows a step is done, and Claude checks along behind it.
  var plan = null, planPos = -1, maxPos = -1, planRev = "";
  // Step ids whose `expect` was seen unmet: only such a signal can prove that
  // the step got done (a label that was there all along proves nothing).
  var seenUnmet = {};
  var WATCH_MS = 500;
  // A page still filling itself in lacks everything. Only an address counts as
  // unmet at once; a text has to be missing on a page that had time to settle.
  var SETTLE_MS = 1000;
  var settledAt = 0;
  var watchTimer = null, metTicks = 0, unmetClick = false, askPending = "", doneNotice = "", lastSnap = "";
  // Set when the page starts to go away: a poll() then ends cleanly instead of
  // dying with the document, and the next one in the chain brings the panel back.
  var leavingAt = 0, LEAVING_MS = 8000;

  // A step with `by: "claude"` is one Claude does on the page itself: no panel,
  // only the small work display with the distance to the next step of the person.
  var paused = false, lastTouch = Date.now(), workTimer = null, attention = false;
  var thanksUntil = 0, lastMode = "", secretLostStep = "";
  // How long Claude's own steps took so far: the only basis for the time shown.
  var stepAt = Date.now(), tookMs = 0, tookPlan = 0;
  var STEP_SECS = 20; // a step of Claude's without an estimate of its own
  // What Claude got done since the person was last needed. It waits until the person really
  // looks at the page, then fills the card for some seconds (recapUntil) and makes way.
  var recap = null, recapUntil = 0, recapMs = 0, recapTimer = null, recapEnd = 0;
  // The card changes under the pointer then: a click meant for the face before must not count.
  var STRAY_MS = 800;
  var takenOver = false, lastAct = Date.now(), act = "", actUntil = 0, titleMark = "";
  var WORK_STALE_MS = 120000; // no sign of Claude for this long: stop claiming it works
  var TITLE_YOU = "👉 Du bist dran";
  // Why a step cannot be Claude's. Shown to the person above the instruction.
  var WHY_TEXT = Object.assign(nativeObjectCreate(null), {
    login: "Zugangsdaten gibt Claude nie ein – das machst nur du.",
    code: "Codes und Mensch-Prüfungen sind nur für dich.",
    payment: "Zahlungsdaten und Käufe bleiben bei dir.",
    secret: "Schlüssel kopierst nur du – Claude liest sie nicht von der Seite.",
    blocked: "Diese Stelle ist für Claude gesperrt.",
    decision: "Das entscheidest du.",
  });

  function isNum(n) {
    return typeof n === "number" && isFinite(n);
  }

  function clampNum(v, lo, hi) {
    return Math.min(Math.max(v, lo), Math.max(lo, hi));
  }

  // #514: copy[] chips and checklist[] sub-actions, validated the same
  // defensive way as everything else restored from page-writable storage.
  function isValidCopy(copy) {
    return Array.isArray(copy) && copy.length > 0 && copy.every(function (c) {
      return c && typeof c === "object" && typeof c.value === "string" && c.value.length > 0
        && (c.label === undefined || typeof c.label === "string");
    });
  }

  function isValidChecklist(list) {
    return Array.isArray(list) && list.length >= 2 && list.length <= 4
      && list.every((item) => typeof item === "string" && item.length > 0);
  }

  function isValidExpect(x) {
    if (!x || typeof x !== "object") return false;
    if (x.url === undefined && x.text === undefined) return false;
    if (x.url !== undefined && (typeof x.url !== "string" || !x.url)) return false;
    if (x.text === undefined) return true;
    var list = Array.isArray(x.text) ? x.text : [x.text];
    return list.length > 0 && list.every((t) => typeof t === "string" && t.trim().length > 0);
  }

  function isValidTarget(t) {
    return [].concat(t).every((x) => typeof x === "string" && x.trim().length > 0) && [].concat(t).length > 0;
  }

  function sanitizeStep(step) {
    if (!step || typeof step !== "object") return null;
    if (typeof step.id !== "string" || !step.id) return null;
    if (!Number.isInteger(step.index) || step.index < 1) return null;
    if (!Number.isInteger(step.total) || step.total < 1) return null;
    if (step.by !== undefined && step.by !== "claude") return null;
    if (step.why !== undefined && !WHY_TEXT[step.why]) return null;
    if (typeof step.title !== "string" || (typeof step.text !== "string" && !(step.by && step.text === undefined))) return null;
    if (step.done !== undefined && typeof step.done !== "boolean") return null;
    if (step.location !== undefined && typeof step.location !== "string") return null;
    if (step.note !== undefined && (typeof step.note !== "string" || step.note.length > 400)) return null;
    if (step.copy !== undefined && !isValidCopy(step.copy)) return null;
    if (step.checklist !== undefined && !isValidChecklist(step.checklist)) return null;
    if (step.expect !== undefined && !isValidExpect(step.expect)) return null;
    if (step.hold !== undefined && typeof step.hold !== "boolean") return null;
    if (step.target !== undefined && !isValidTarget(step.target)) return null;
    var out = { id: step.id, index: step.index, total: step.total, title: step.title, text: step.text || "" };
    if (step.by) out.by = step.by;
    if (isNum(step.secs) && step.secs > 0) out.secs = step.secs;
    if (step.why) out.why = step.why;
    if (step.done !== undefined) out.done = step.done;
    if (step.location !== undefined) out.location = step.location;
    if (step.note !== undefined) out.note = step.note;
    if (step.copy !== undefined) out.copy = step.copy.map((c) => ({ label: c.label, value: c.value }));
    if (step.checklist !== undefined) out.checklist = step.checklist.slice();
    if (step.expect !== undefined) out.expect = { url: step.expect.url, text: step.expect.text };
    if (step.hold !== undefined) out.hold = step.hold;
    if (step.target !== undefined) out.target = step.target;
    var input = step.input;
    if (input === undefined) return out;
    if (!input || typeof input !== "object") return null;
    if (INPUT_TYPES.indexOf(input.type) === -1 || typeof input.name !== "string") return null;
    if (input.label !== undefined && typeof input.label !== "string") return null;
    if (input.placeholder !== undefined && typeof input.placeholder !== "string") return null;
    if (input.required !== undefined && typeof input.required !== "boolean") return null;
    var opts = null;
    if (input.type === "choice") {
      if (!Array.isArray(input.options) || input.options.some((o) => typeof o !== "string")) return null;
      opts = input.options.slice();
    } else if (input.options !== undefined && !(Array.isArray(input.options) && input.options.length === 0)) {
      return null; // AUD-C062: `options: []` on a non-choice input is legal (protocol example)
    }
    out.input = { type: input.type, name: input.name };
    if (input.label !== undefined) out.input.label = input.label;
    if (input.placeholder !== undefined) out.input.placeholder = input.placeholder;
    if (input.required !== undefined) out.input.required = input.required;
    if (opts) out.input.options = opts;
    return out;
  }

  function sanitizePlan(list) {
    if (!Array.isArray(list) || !list.length || list.length > 40) return null;
    var out = list.map(sanitizeStep);
    var ids = out.map((x) => x && x.id);
    return out.every(Boolean) && ids.every((id, i) => ids.indexOf(id) === i) ? out : null;
  }

  function loadState() {
    try {
      var saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") {
        if (saved.step && typeof saved.ts === "number" && Date.now() - saved.ts <= (BOOT.rev && saved.rev === BOOT.rev ? ROUTE_TTL_MS : STEP_TTL_MS)) {
          var sanitized = sanitizeStep(saved.step);
          if (sanitized) currentStep = sanitized;
          // The stored route carries Claude's later corrections. It only counts
          // for the route this bundle was built from (same rev).
          var route = sanitized && (!BOOT.rev || saved.rev === BOOT.rev) ? sanitizePlan(saved.plan) : null;
          if (route && isNum(saved.planPos) && isNum(saved.maxPos)) {
            plan = route;
            planRev = String(saved.rev || "");
            planPos = clampNum(Math.floor(saved.planPos), 0, route.length - 1);
            maxPos = clampNum(Math.floor(saved.maxPos), planPos, route.length - 1);
            (Array.isArray(saved.unmet) ? saved.unmet : []).forEach((id) => { seenUnmet["#" + id] = true; });
          }
        }
        collapsed = !!saved.collapsed;
        edgeTab = !!saved.edgeTab; // #516: "Guide ausblenden" edge-tab state
        paused = !!saved.paused;
        if (isNum(saved.stepAt)) stepAt = Math.min(saved.stepAt, Date.now());
        if (isNum(saved.tookMs) && isNum(saved.tookPlan)) {
          tookMs = Math.max(0, saved.tookMs);
          tookPlan = Math.max(0, saved.tookPlan);
        }
        takenOver = !!saved.takenOver;
        if (Array.isArray(saved.recap) && saved.recap.length && saved.recap.every((t) => typeof t === "string")) recap = saved.recap.slice(0, 40);
      }
    } catch {}
    try {
      var p = JSON.parse(localStorage.getItem(POS_STORAGE_KEY) || "null");
      if (p && isNum(p.right) && isNum(p.bottom)) pos = { right: p.right, bottom: p.bottom };
    } catch {}
  }

  function saveState() {
    try {
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify({
        step: currentStep, collapsed, edgeTab, pos, ts: Date.now(),
        paused, stepAt, tookMs, tookPlan, takenOver, recap: recap || undefined,
        plan: plan || undefined, planPos, maxPos, rev: planRev, unmet: Object.keys(seenUnmet).map((k) => k.slice(1)),
      }));
    } catch {}
    try {
      localStorage.setItem(POS_STORAGE_KEY, JSON.stringify(pos));
    } catch {}
  }

  // #513: a queued event (help/next/abort waiting for Claude's next wait())
  // survives a reload instead of being dropped from an in-memory array.
  // AUD-C037: a secret value is never written to page-readable storage. The
  // persisted copy keeps only a `secretDropped` marker; on restore that marker
  // is removed and the panel asks for the value again.
  function loadQueue() {
    try {
      var q = JSON.parse(sessionStorage.getItem(QUEUE_STORAGE_KEY) || "[]");
      if (Array.isArray(q)) {
        eventQueue = q.filter((e) => e && typeof e === "object" && typeof e.type === "string" && typeof e.stepId === "string");
        eventQueue.forEach((e) => { if (e.secretDropped === true) secretLostStep = e.stepId; });
        secretLost = !!secretLostStep;
        eventQueue = eventQueue.filter((e) => e.secretDropped !== true && e.encoding === undefined);
        eventQueue.forEach((e) => { e.restored = true; });
      }
    } catch {}
  }

  function saveQueue() {
    var safe = eventQueue.map(function (e) {
      if (e.encoding === undefined) return e;
      return { type: e.type, stepId: e.stepId, name: e.name, secretDropped: true, id: e.id, ts: e.ts };
    });
    try {
      sessionStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(safe));
    } catch {}
  }

  // Finding 7: build the stamped copy with Object.create(null) + an own,
  // non-inherited defineProperty on every key instead of plain assignment
  // (`out[k] = ...` / `out.token = ...`). Plain assignment on an ordinary
  // `{}` runs through any setter a page defined on Object.prototype for that
  // key name — that would let a page intercept the token (and every other
  // field) the instant it is stamped, before this function ever returns.
  // AUD-C007: the token is added on delivery only — never persisted.
  function setOwn(obj, key, value) {
    nativeDefineProperty(obj, key, { value: value, enumerable: true, configurable: true, writable: true });
  }

  function stamp(event) {
    if (!event || typeof event !== "object") return event;
    var out = nativeObjectCreate(null);
    for (var k in event) setOwn(out, k, event[k]);
    if (TOKEN_REQUIRED) setOwn(out, "token", TOKEN);
    return out;
  }

  // Finding (Trusted Types): Google/Firebase/accounts.google.com enforce
  // Trusted Types, which throws a TypeError on ANY string assignment to
  // innerHTML/outerHTML/insertAdjacentHTML. **bold**/`code`/newline formatting
  // is therefore built as real text + element nodes — never HTML strings —
  // so no escaping step is needed either (textContent never interprets markup).
  function appendFormatted(container, value) {
    var text = String(value ?? "");
    var re = /\*\*([^*]+)\*\*|`([^`]+)`|\n/g;
    var last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) container.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1] !== undefined) {
        var b = document.createElement("b");
        b.textContent = m[1];
        container.appendChild(b);
      } else if (m[2] !== undefined) {
        var c = document.createElement("code");
        c.textContent = m[2];
        container.appendChild(c);
      } else {
        container.appendChild(document.createElement("br"));
      }
      last = re.lastIndex;
    }
    if (last < text.length) container.appendChild(document.createTextNode(text.slice(last)));
  }

  // Every `code` value of a working step's text is one the user has to type, so
  // it gets a copy chip even when the author forgot (or skipped) `copy`. Not on
  // a secret step: there `code` names the file and key the value goes to.
  function chipsFor(step) {
    var chips = (step.copy || []).slice();
    if (step.input && step.input.type === "secret") return chips;
    var re = /`([^`]+)`/g, m;
    while ((m = re.exec(String(step.text ?? "")))) {
      var value = m[1];
      if (!chips.some((c) => c.value === value)) chips.push({ value: value });
    }
    return chips;
  }

  // Clears a container without touching innerHTML (Trusted Types).
  function clearEl(el) {
    if (typeof el.replaceChildren === "function") el.replaceChildren();
    else while (el.children && el.children.length) el.removeChild(el.children[el.children.length - 1]);
  }

  function toBase64Utf8(value) {
    return btoa(unescape(encodeURIComponent(String(value ?? ""))));
  }

  var host = document.createElement("div");
  host.id = "wg-host-" + Math.random().toString(36).slice(2, 10);
  var shadow = host.attachShadow({ mode: "closed" });

  var CSS_TEXT = [
    // The page's own rules (`div:empty{display:none}`, `*{letter-spacing:…}`) outrank a plain :host
    // rule; an !important one inside the shadow tree beats even the page's !important. `all` leaves
    // direction alone, and the panel's text is German on an RTL page too.
    ":host{all:initial!important;position:fixed!important;inset:0!important;z-index:2147483647!important;",
    "  pointer-events:none!important;color-scheme:dark!important;direction:ltr!important;zoom:var(--wg-zoom,1)!important}",
    // Inside a site dialog the host is a popover (see dock()): no backdrop of its own.
    ":host::backdrop{display:none!important}",
    // One look on every site and in every scheme: a dark instrument panel. Ice blue = Claude,
    // amber = the person, mint = done; --k is the accent of the state an element is in.
    "*,*::before,*::after{box-sizing:border-box;--v:#6ea8ff;--c:#67e8f9;--a:#ffb454;--g:#5eead4;--ink:#e8f1ff;--dim:#9db2d8;--deep:#070c1a;--line:rgba(120,190,255,.28)}",
    ".fab,.panel{pointer-events:auto;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:14px;color:var(--ink);overflow-wrap:anywhere}",
    ".fab{position:fixed;width:56px;height:56px;border-radius:50%;background:#12306e;color:#fff;",
    "  display:flex;align-items:center;justify-content:center;--k:var(--v);border:3px solid var(--k);box-shadow:0 8px 24px rgba(2,6,20,.45),0 0 24px var(--k);",
    "  cursor:grab;touch-action:none;font-weight:700;padding:0}",
    ".fab.you{--k:var(--a);background:#4a3108}",
    ".fab-icon{display:flex;align-items:center;justify-content:center;pointer-events:none}",
    ".badge{position:absolute;top:-9px;right:-9px;z-index:1;background:var(--deep);color:#fff;border-radius:11px;",
    "  font:700 12px/22px system-ui,sans-serif;padding:0 7px}",
    // The card. Its glowing rim is .halo, one element for both faces: it grows and shrinks between them.
    ".panel,.work{position:fixed;width:380px;max-width:calc(100vw - 16px);border-radius:22px 5px;corner-shape:bevel;",
    "  background:linear-gradient(160deg,rgba(38,98,200,.4),transparent 45%),linear-gradient(340deg,rgba(20,110,140,.28),transparent 40%),#070c1a}",
    ".panel{max-height:70vh;overflow:auto;display:flex;flex-direction:column;scrollbar-width:thin;scrollbar-color:#38558c transparent}",
    ".panel::-webkit-scrollbar{width:8px}",
    ".panel::-webkit-scrollbar-thumb{background:#38558c;border-radius:4px}",
    ".panel::-webkit-scrollbar-track{background:transparent}",
    ".halo{--k:var(--v);position:fixed;margin:-2px;border-radius:23px 6px;corner-shape:bevel;overflow:hidden;pointer-events:none;",
    "  background:var(--k);box-shadow:0 14px 44px rgba(2,6,20,.55),0 0 28px color-mix(in srgb,var(--k) 60%,transparent)}",
    ".halo[hidden]{display:none}",
    ".halo.you{--k:var(--a)}",
    ".halo.ok{--k:var(--g)}",
    ".halo::before{content:'';position:absolute;left:50%;top:50%;width:1100px;height:1100px;margin:-550px;",
    "  background:conic-gradient(var(--k),#1b3a78 18%,#1b3a78 38%,var(--c) 50%,#1b3a78 62%,#1b3a78 82%,var(--k));animation:wgs 5s linear infinite}",
    ".halo.you::before{background:conic-gradient(var(--a),#7a4f12 25%,#ffe9c7 50%,#7a4f12 75%,var(--a))}",
    ".halo.still{--k:#54709f}",
    ".halo.still::before{display:none}",
    ".halo[data-morph='1']{transition:width .38s cubic-bezier(.2,.9,.2,1),height .38s cubic-bezier(.2,.9,.2,1),right .38s,bottom .38s}",
    ".work[data-in='1'],.panel[data-in='1']{animation:wgi .42s cubic-bezier(.2,.9,.2,1)}",
    "@keyframes wgi{0%{opacity:0;transform:scaleY(.06);filter:brightness(3)}55%{opacity:1;filter:brightness(1.7)}100%{transform:none;filter:none}}",
    // Every face has the same grid: core, label, heading; bar; content; buttons left, sender mark right.
    ".head{position:relative;display:flex;align-items:flex-start;gap:14px;padding:18px 18px 0;color:#fff;cursor:grab}",
    ".who{flex:1;min-width:0;min-height:48px}",
    ".k{height:18px;margin:0 0 2px;padding-left:4px;font-size:12px;line-height:18px;font-weight:700;letter-spacing:.12em;text-transform:uppercase;",
    "  color:var(--c);text-shadow:0 0 12px;white-space:nowrap;overflow:clip;overflow-clip-margin:16px;text-overflow:ellipsis}",
    ".k::before{content:'';display:inline-block;width:8px;height:8px;margin:0 9px 1px 0;background:currentColor;transform:rotate(45deg);box-shadow:0 0 10px currentColor}",
    ".panel .k{color:var(--a)}",
    ".panel .tools~.who .k,.panel .who.ends .k{margin-right:134px}",
    ".panel.recap .k,.panel.done .k,.work.ok .k{color:var(--g)}",
    ".tools{position:absolute;top:11px;right:10px;display:flex}",
    ".collapse{display:inline-flex;align-items:center;justify-content:center;flex:none;width:32px;height:32px;padding:0;",
    "  background:none;border:0;border-radius:8px;color:#c3d3f2;font:400 20px/1 system-ui,sans-serif;text-decoration:none;cursor:pointer}",
    ".collapse:disabled{opacity:.5;cursor:not-allowed}",
    ".auto{font-size:13px;color:var(--dim);margin:0 0 10px}",
    // The frame around a control on the page: a lock-on, corners only, breathing.
    ".ring{position:fixed;pointer-events:none;border-radius:10px;box-shadow:0 0 0 2px rgba(251,191,36,.55),0 0 18px 4px rgba(251,191,36,.5);animation:wgr 1.5s ease-in-out infinite}",
    ".ring::before,.ring::after{content:'';position:absolute;width:12px;height:12px;border:3px solid #f59e0b}",
    ".ring::before{left:-6px;top:-6px;border-right:0;border-bottom:0;border-top-left-radius:10px}",
    ".ring::after{right:-6px;bottom:-6px;border-left:0;border-top:0;border-bottom-right-radius:10px}",
    ".ring[hidden]{display:none}",
    "@keyframes wgr{50%{transform:scale(1.03);opacity:.7}}",
    ".body{padding:0 18px}",
    ".t{font-weight:700;font-size:18px;line-height:1.3;margin:0}",
    ".x{font-size:15px;line-height:1.5;margin:0 0 12px}",
    ".x code,.left code{font-family:ui-monospace,Consolas,monospace;font-size:.92em;color:#a5eefb}",
    // #514: location breadcrumb, copy chips, local checklist.
    ".loc{background:rgba(103,232,249,.09);border:1px solid rgba(103,232,249,.35);color:#a5eefb;border-radius:8px;padding:6px 10px;font-size:12px;font-weight:700;margin:0 0 10px}",
    ".copylist{display:flex;flex-direction:column;gap:6px;margin:0 0 10px}",
    ".chip{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;",
    "  background:#111c37;border:1px solid var(--line);border-radius:9px 2px;corner-shape:bevel;padding:6px 8px}",
    ".chip code{flex:1 1 140px;font-family:ui-monospace,Consolas,monospace;font-size:12px;overflow-wrap:anywhere}",
    ".chipbtn{flex:none}",
    ".checklist{list-style:none;margin:0 0 10px;padding:0;display:flex;flex-direction:column;gap:6px}",
    ".checklist label{display:flex;gap:6px;align-items:flex-start;font-size:13px}",
    "input[type=checkbox]{accent-color:#3b82f6}",
    ".foot{padding:4px 18px 18px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}",
    ".foot.back{padding-bottom:4px}",
    "button.btn{font:inherit;border:1px solid transparent;border-radius:10px 3px;corner-shape:bevel;padding:9px 14px;font-size:15px;line-height:20px;cursor:pointer;color:var(--ink)}",
    // button.btn outranks .chipbtn — the copy button keeps its compact size.
    "button.btn.chipbtn{padding:4px 8px;font-size:12px;line-height:1.3;border-radius:7px 2px}",
    "button.btn.primary{background:linear-gradient(120deg,#1f66e5,#0e7aa0);color:#fff;font-weight:700}",
    "button.btn.primary:not(:disabled){box-shadow:0 0 18px rgba(40,130,255,.6)}",
    "button.btn.secondary,button.btn.chipbtn{background:rgba(110,168,255,.16)}",
    "button.btn.danger{background:#b91c1c;color:#fff}",
    "button.btn:disabled{opacity:.5;cursor:not-allowed}",
    // Hover only where a pointer hovers — a tap must not leave the look behind.
    "@media(hover:hover){button.btn:not(:disabled):hover,.fab:hover,.edgetab:hover{filter:brightness(1.25)}",
    "  .collapse:hover{background:rgba(110,168,255,.22);color:#fff}}",
    "button.btn:not(:disabled):active{filter:brightness(.85)}",
    ":focus-visible{outline:2px solid var(--c);outline-offset:2px}",
    ".lbl{display:block;font-size:12px;font-weight:700;margin:0 0 7px}",
    // Free question/comment row above the step buttons, and Claude's answer note.
    ".comment{display:flex;gap:8px;padding:0 18px 12px;align-items:center}",
    ".comment input.f{margin:0;flex:1;min-width:0;border-color:transparent;background:rgba(110,168,255,.1);font-size:14px}",
    // Nothing typed, nothing to send: the button comes with the first letter.
    ".comment .btn:disabled{display:none}",
    ".note{background:rgba(103,232,249,.09);border-left:3px solid var(--c);color:#d5f7fd;border-radius:4px 8px 8px 4px;padding:8px 10px;font-size:13px;line-height:1.4;margin:0 0 10px}",
    // Abort confirmation: a modal layer over the panel, opened by the header ×.
    ".confirm{position:absolute;inset:0;background:rgba(3,7,18,.8);display:flex;align-items:flex-start;overflow:auto;justify-content:center;padding:16px;z-index:1}",
    // A panel lower than the card scrolls inside the layer; the auto margin keeps the card's top reachable.
    ".confirm .card{background:#111c37;border:1px solid var(--line);border-radius:16px 4px;corner-shape:bevel;padding:14px;box-shadow:0 8px 30px rgba(0,0,0,.5);width:100%;margin:auto 0}",
    ".confirm .row{display:flex;gap:8px;justify-content:flex-end;margin-top:10px;flex-wrap:wrap}",
    "input.f,textarea.f{width:100%;font:inherit;padding:8px 10px;color:var(--ink);background:#0b1428;border:1px solid #54709f;border-radius:9px 2px;corner-shape:bevel;margin-bottom:8px}",
    "input.f::placeholder{color:#8fa3ca;opacity:1}",
    ".status{font-size:13px;color:var(--dim);display:flex;align-items:center;gap:8px;padding:0 18px 12px}",
    ".spin{flex:none;width:12px;height:12px;border-radius:50%;border:2px solid #22365f;border-top-color:var(--c);animation:wgs .8s linear infinite}",
    "@keyframes wgs{to{transform:rotate(360deg)}}",
    // The core: Claude's sign of life. Rings turn, the nucleus beats, a satellite orbits.
    ".orb{--k:var(--v);position:relative;width:var(--s,48px);height:var(--s,48px);flex:none}",
    ".orb i{position:absolute;inset:0;border-radius:50%;border:3px solid transparent}",
    ".orb .r1{inset:6%;border-top-color:var(--c);border-bottom-color:var(--c);filter:drop-shadow(0 0 4px var(--c));animation:wgs 1.7s linear infinite}",
    ".orb .r2{inset:20%;border-left-color:var(--k);border-right-color:var(--k);animation:wgs 2.6s linear infinite reverse}",
    ".orb .r3{inset:-5%;border:1px solid color-mix(in srgb,var(--k) 45%,transparent);animation:wgs 6s linear infinite}",
    ".orb .r3::after{content:'';position:absolute;left:50%;top:-4px;width:7px;height:7px;margin-left:-3px;border-radius:50%;background:#fff;box-shadow:0 0 10px 3px var(--c)}",
    ".orb .core{position:absolute;inset:33%;border-radius:50%;",
    "  background:radial-gradient(circle,#fff,var(--k) 60%);box-shadow:0 0 16px 3px var(--k);animation:wgc 1.5s ease-in-out infinite}",
    "@keyframes wgc{50%{transform:scale(1.22)}}",
    // At the person's turn it calls: two waves, nothing that turns.
    ".orb.you{--k:var(--a)}",
    ".orb.you .core{inset:28%;background:radial-gradient(circle,#fff3dc,var(--a) 75%);box-shadow:0 0 14px 2px var(--a)}",
    ".orb.you .r1{inset:0;border-color:var(--a);filter:none;animation:wgping 1.8s ease-out infinite}",
    ".orb.you .r2{display:none}",
    ".orb.you .r3{inset:0;border:3px solid var(--a);animation:wgping 1.8s .9s ease-out infinite}",
    ".orb.you .r3::after,.orb.ok .r3::after{display:none}",
    "@keyframes wgping{0%{transform:scale(.45);opacity:1}100%{transform:scale(1.25);opacity:0}}",
    ".orb.ok{--k:var(--g)}",
    ".orb.ok .core{inset:8%;display:flex;align-items:center;justify-content:center;background:#0f766e;color:#fff;font-size:calc(var(--s,48px)*.5);font-weight:700;animation:none}",
    ".orb.ok .r2{display:none}",
    ".orb.ok .r1,.orb.ok .r3{inset:0;border:3px solid var(--g);animation:wgping 1.6s ease-out 2 forwards}",
    ".orb.ok .r3{animation-delay:.35s}",
    ".orb .spark{inset:auto;left:50%;top:50%;width:4px;height:4px;margin:-2px;border:0;background:var(--h,#fff);animation:wgx .9s cubic-bezier(.1,.7,.3,1) forwards}",
    "@keyframes wgx{from{transform:rotate(var(--r)) translateX(10px)}to{transform:rotate(var(--r)) translateX(74px) scale(.2);opacity:0}}",
    // Progress is one unit: a conduit from a gate to a goal ring, a node per step (a diamond where the person
    // comes in, light running to where we are) and, hanging on its two ends, how far and how long.
    ".track{margin:14px 0 14px}",
    ".route{display:flex;align-items:center}",
    ".route::before{content:'';flex:none;width:6px;height:18px;margin-right:-1px;border-radius:3px;background:var(--c);box-shadow:0 0 12px var(--c)}",
    ".route>span{position:relative;flex:1;height:18px}",
    ".route>span::before{content:'';position:absolute;left:0;right:0;top:7px;height:4px;background:#23365f}",
    // A node lies on top of the piece that follows it, the running light on top of both.
    ".route>span::after{content:'';position:absolute;z-index:1;right:0;top:3px;width:12px;height:12px;border-radius:50%;background:#0f1b38;border:3px solid #54709f}",
    ".route>.you::after{border-radius:1px;border-color:#b9803a;transform:rotate(45deg)}",
    ".route>.ok::before,.route i{background:linear-gradient(90deg,var(--v),var(--c));box-shadow:0 0 10px var(--c)}",
    ".route>.ok::after{background:#eafdff;border-color:var(--c);box-shadow:0 0 12px 1px var(--c)}",
    ".route>.you.on::after{background:#ffe9c7;border-color:var(--a);box-shadow:0 0 14px 2px var(--a)}",
    ".route>span:last-child:not(.you)::after{top:0;width:18px;height:18px;background:radial-gradient(circle,#54709f 3px,#0f1b38 4px)}",
    ".route>span.you:last-child::after{top:1px;right:2px;width:15px;height:15px}",
    ".route>span.ok:last-child::after{background:radial-gradient(circle,#fff 4px,var(--c) 5px);box-shadow:0 0 18px 3px var(--c)}",
    // Done to the end: one colour from the gate to the ring, nothing amber calls any more.
    ".route.all::before,.route.all *::before,.route.all *::after{--v:#2dd4bf;--c:var(--g)}",
    ".route>.you.on::after{animation:wgd 1.1s ease-in-out infinite}",
    ".route>.you.on::before{background:linear-gradient(90deg,var(--c),var(--a));box-shadow:0 0 10px var(--a)}",
    ".route.many>span:not(.you,:last-child)::after{display:none}",
    ".route i{position:absolute;left:0;right:0;top:7px;height:4px;transform-origin:0 0;transform:scaleX(.05);transition:transform 1s linear}",
    ".route u{position:absolute;z-index:2;left:0;right:0;top:4px;height:10px;animation:wgb 1.5s cubic-bezier(.5,0,.4,1) infinite}",
    ".route u::after{content:'';position:absolute;left:-5px;width:10px;height:10px;border-radius:50%;background:#fff;box-shadow:0 0 14px 5px var(--c)}",
    "@keyframes wgb{0%{transform:none;opacity:0}15%,80%{opacity:1}100%{transform:translateX(100%);opacity:0}}",
    "@keyframes wgd{50%{transform:rotate(45deg) scale(1.3)}}",
    ".read{display:flex;align-items:baseline;gap:8px;margin:8px 0 0;font-size:12px;color:var(--dim)}",
    ".read b{font:700 28px/1 ui-monospace,Consolas,monospace;letter-spacing:-.03em;white-space:nowrap;color:#d8fbff;text-shadow:0 0 16px var(--c)}",
    ".read .to{margin-left:auto;text-align:right}",
    ".read .to+b{color:#ffc87d;text-shadow:0 0 16px var(--a)}",
    ".read b:empty,.read .to:empty{display:none}",
    // Claude at work: no panel, nothing to click but "Anhalten". The box itself lets every click through.
    ".work{pointer-events:none;color:var(--ink);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:14px;line-height:1.4;overflow-wrap:anywhere}",
    ".work .head{cursor:default}",
    // A new line writes itself in behind a point of light.
    ".work .d{display:inline-block;animation:wgw .5s steps(22) both}",
    "@keyframes wgw{from{clip-path:inset(0 100% 0 0);text-shadow:0 0 14px var(--c)}to{clip-path:inset(0 -2px 0 0)}}",
    // The states differ in colour and tempo, not only in the word.
    ".work.sent .k,.work.sent .now{color:var(--g)}",
    ".work.sent .orb{--k:var(--g)}",
    ".work.think .k,.work.load .k{color:var(--v)}",
    ".work.think .r1{animation-duration:4s}",
    ".work.think .core{animation-duration:3.2s}",
    ".work.busy .k{color:#fff}",
    ".work.busy .r1{animation-duration:.7s}",
    ".work.busy .r2{animation-duration:1.1s}",
    ".work.still .k{color:var(--a)}",
    ".left{color:var(--dim);margin:0 0 12px}",
    ".brand{flex:none;align-self:flex-end;margin-left:auto;font:500 11px/1 system-ui,sans-serif;letter-spacing:.04em;opacity:.8;color:var(--dim)}",
    ".work button.btn{pointer-events:auto}",
    ".work.still .orb{filter:grayscale(1) brightness(.75)}",
    ".work.still .orb *,.work.still .route u{animation:none}",
    ".work.still .route u{display:none}",
    ".work.still .read b{color:var(--dim);text-shadow:none}",
    // What Claude got done fills the card the moment the person looks at the page. The button fills as the time runs.
    ".recap ul{list-style:none;margin:0 0 14px;padding:0;display:flex;flex-direction:column;gap:8px;font-size:16px;line-height:1.35}",
    ".recap li{display:flex;gap:12px}",
    ".recap li::before{content:'✓';color:var(--g);font-weight:700}",
    ".recap .more::before{content:'+'}",
    ".recap button.btn{position:relative;overflow:hidden}",
    ".recap .run{position:absolute;inset:0;background:rgba(255,255,255,.22);transform-origin:0 0;animation:wgf linear both}",
    "@keyframes wgf{from{transform:scaleX(0)}to{transform:none}}",
    // The page while Claude flies: a breathing edge, a sweep at every takeover, a lock-on where it clicks.
    ".aura{position:fixed;inset:0;pointer-events:none;box-shadow:inset 0 0 0 1px rgba(70,150,255,.55),inset 0 0 44px rgba(40,120,255,.32);animation:wga 3.6s ease-in-out infinite}",
    ".aura[hidden]{display:none}",
    "@keyframes wga{50%{opacity:.4}}",
    ".beam{position:fixed;top:0;bottom:0;left:0;width:26vw;pointer-events:none;",
    "  background:linear-gradient(90deg,transparent,rgba(40,120,255,.14) 60%,rgba(103,232,249,.42) 97%,#fff);animation:wgm .95s cubic-bezier(.45,0,.4,1) both}",
    "@keyframes wgm{from{transform:translateX(-100%)}to{transform:translateX(105vw)}}",
    ".tap{position:fixed;width:44px;height:44px;margin:-22px 0 0 -22px;pointer-events:none}",
    ".tap::before{content:'';position:absolute;inset:0;border:2px solid #1d6bff;border-radius:50%;box-shadow:0 0 12px #22d3ee;animation:wgt .7s ease-out both}",
    ".tap::after{content:'';position:absolute;inset:6px;border:2px dashed #0891b2;border-radius:50%;animation:wgl .7s ease-out both}",
    "@keyframes wgt{from{transform:scale(.25);opacity:1}to{transform:scale(1.5);opacity:0}}",
    "@keyframes wgl{from{transform:scale(1.7) rotate(-120deg);opacity:0}50%{transform:none;opacity:1}to{opacity:0}}",
    ".tip{position:fixed;max-width:260px;padding:6px 10px;border-radius:8px;background:#111c37;color:var(--ink);border:1px solid var(--line);",
    "  box-shadow:0 6px 20px rgba(0,0,0,.45);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;font-size:13px;line-height:1.45;pointer-events:auto}",
    ".tip[hidden]{display:none}",
    // #516: "Guide ausblenden" docks the FAB to the nearest screen edge as a small tab.
    ".edgetab{position:fixed;width:44px;height:44px;padding:0;background:#12306e;color:#fff;font:700 34px/.8 system-ui,sans-serif;",
    "  border:3px solid var(--v);border-radius:12px;align-items:center;justify-content:center;",
    "  cursor:pointer;box-shadow:0 8px 24px rgba(2,6,20,.45),0 0 20px var(--v);pointer-events:auto}",
    ".edgetab.you{border-color:var(--a);background:#4a3108;box-shadow:0 8px 24px rgba(2,6,20,.45),0 0 20px var(--a)}",
    "@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.beam,.tap,.spark,.run,.route u{display:none}}",
    // Forced colours (Windows contrast themes) drop backgrounds and glow: keep the outlines.
    "@media(forced-colors:active){.panel,.work,.fab,.edgetab,button.btn{border:1px solid}.halo,.aura{display:none}}",
  ].join("\n");
  // CSP hardening: a page with a style-src that omits 'unsafe-inline' blocks
  // a plain <style> element. Constructable stylesheets (adoptedStyleSheets)
  // are not subject to style-src at all — prefer them, fall back to <style>
  // only where the engine has no support (older WebViews).
  var adoptedCss = false;
  try {
    if (typeof CSSStyleSheet === "function" && "adoptedStyleSheets" in shadow) {
      var sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS_TEXT);
      shadow.adoptedStyleSheets = [sheet];
      adoptedCss = true;
    }
  } catch {}
  if (!adoptedCss) {
    var styleEl = document.createElement("style");
    styleEl.textContent = CSS_TEXT;
    shadow.appendChild(styleEl);
  }

  var fabButton = mk("button", "fab");
  fabButton.type = "button";
  fabButton.setAttribute("aria-label", "Claude Guide");
  fabButton.setAttribute("aria-expanded", "false");
  // The core of the card, small: it reads as "the guide" and calls when the person is needed.
  // Icons are built with createElementNS — Trusted Types blocks an innerHTML SVG string.
  var SVG_NS = "http://www.w3.org/2000/svg";
  var fabIcon = mk("span", "fab-icon");
  function icon(d, size) {
    var svg = document.createElementNS(SVG_NS, "svg");
    var attrs = { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
      "stroke-width": "2", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" };
    Object.keys(attrs).forEach((k) => svg.setAttribute(k, String(attrs[k])));
    var path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
    return svg;
  }
  var ICON_HIDE = "M5 5l7 7-7 7M12 5l7 7-7 7", ICON_CLOSE = "M5 5l14 14M19 5L5 19";
  var ICON_COMPUTER = "M5 4h14a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM12 16v4M8 20h8";
  var ICON_CLOUD = "M7 19a4.5 4.5 0 0 1-.6-8.95A6 6 0 0 1 18 9.6a4.75 4.75 0 0 1-.5 9.4z";
  fabButton.appendChild(fabIcon);
  var badge = mk("span", "badge");
  fabButton.appendChild(badge);
  shadow.appendChild(fabButton);

  // App-styled tooltip for the FAB (ui-defaults.md R0/R1) — never the native
  // title, which ignores the overlay's look, the delay and keyboard focus.
  // Label tier (500 ms): the tip is the FAB's only visible name.
  var FAB_TIP_TEXT = "Claude Guide – Schritt anzeigen";
  var FAB_LOADING_TEXT = "Claude lädt den nächsten Schritt …";
  var fabTip = mk("div", "tip", FAB_TIP_TEXT);
  fabTip.id = "wg-tip";
  fabTip.setAttribute("role", "tooltip");
  fabTip.hidden = true;
  shadow.appendChild(fabTip);
  var fabTipOpen = 0;
  var fabTipClose = 0;
  function showFabTip() {
    var r = fabButton.getBoundingClientRect();
    fabTip.hidden = false;
    var top = r.top - fabTip.offsetHeight - 8;
    if (top < 4) top = r.bottom + 8;
    var left = Math.max(4, Math.min(r.left + r.width / 2 - fabTip.offsetWidth / 2, window.innerWidth - fabTip.offsetWidth - 4));
    fabTip.style.top = Math.round(top) + "px";
    fabTip.style.left = Math.round(left) + "px";
    fabButton.setAttribute("aria-describedby", "wg-tip");
  }
  function hideFabTip() {
    clearTimeout(fabTipOpen);
    clearTimeout(fabTipClose);
    if (fabTip.hidden) return;
    fabTip.hidden = true;
    fabButton.removeAttribute("aria-describedby");
  }
  fabButton.addEventListener("pointerenter", function (e) {
    if (e.pointerType === "touch") return;
    clearTimeout(fabTipClose);
    fabTipOpen = setTimeout(showFabTip, 500);
  });
  fabButton.addEventListener("pointerleave", function (e) {
    clearTimeout(fabTipOpen);
    if (e.relatedTarget === fabTip) return;
    fabTipClose = setTimeout(hideFabTip, 120);
  });
  fabTip.addEventListener("pointerenter", function () { clearTimeout(fabTipClose); });
  fabTip.addEventListener("pointerleave", function () { fabTipClose = setTimeout(hideFabTip, 120); });
  fabButton.addEventListener("focus", function () {
    var keyboard = true;
    try { keyboard = fabButton.matches(":focus-visible"); } catch { /* engine without :focus-visible */ }
    if (keyboard) showFabTip();
  });
  fabButton.addEventListener("blur", hideFabTip);
  fabButton.addEventListener("pointerdown", hideFabTip);

  // Same app-styled tip for the header's session links (their only visible
  // name is an icon). One element, re-anchored per link; render() hides it.
  var linkTip = mk("div", "tip");
  linkTip.id = "wg-link-tip";
  linkTip.setAttribute("role", "tooltip");
  linkTip.hidden = true;
  shadow.appendChild(linkTip);
  var linkTipOpen = 0;
  function hideLinkTip() {
    clearTimeout(linkTipOpen);
    linkTip.hidden = true;
  }
  function showLinkTip(el, text) {
    linkTip.textContent = text;
    linkTip.hidden = false;
    shadow.appendChild(linkTip); // last child: paints above the panel
    var r = el.getBoundingClientRect();
    // Above the header first: below it the tip would cover the step text.
    var top = r.top - linkTip.offsetHeight - 8;
    if (top < 4) top = r.bottom + 8;
    var left = Math.max(4, Math.min(r.left + r.width / 2 - linkTip.offsetWidth / 2, window.innerWidth - linkTip.offsetWidth - 4));
    linkTip.style.top = Math.round(Math.max(4, top)) + "px";
    linkTip.style.left = Math.round(left) + "px";
    el.setAttribute("aria-describedby", "wg-link-tip");
  }
  function bindTip(el, text) {
    el.addEventListener("pointerenter", function (e) {
      if (e.pointerType === "touch") return;
      clearTimeout(linkTipOpen);
      linkTipOpen = setTimeout(function () { showLinkTip(el, text); }, 500);
    });
    el.addEventListener("pointerleave", hideLinkTip);
    el.addEventListener("focus", function () {
      var keyboard = true;
      try { keyboard = el.matches(":focus-visible"); } catch { /* engine without :focus-visible */ }
      if (keyboard) showLinkTip(el, text);
    });
    el.addEventListener("blur", hideLinkTip);
    el.addEventListener("pointerdown", hideLinkTip);
  }
  // A header link back to the session. A claude:// link leaves the page for
  // the OS (the desktop app opens the session); the web link opens a tab.
  function sessionLink(href, d, label) {
    var a = mk("a", "collapse");
    a.appendChild(icon(d, 20));
    a.href = href;
    if (href.indexOf("https:") === 0) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    a.setAttribute("aria-label", label);
    bindTip(a, label);
    return a;
  }

  var panel = mk("div", "panel");
  panel.setAttribute("role", "dialog");
  panel.style.display = "none";
  shadow.appendChild(panel);

  // #516: the edge tab is a persistent sibling of fab/panel (never rebuilt by
  // render()'s panel rebuild) — restores the guide without aborting it.
  var edgeTabBtn = mk("button", "edgetab");
  edgeTabBtn.type = "button";
  edgeTabBtn.style.display = "none";
  edgeTabBtn.setAttribute("aria-label", "Claude Guide wieder anzeigen (Esc)");
  edgeTabBtn.addEventListener("click", function () {
    edgeTab = false;
    render(true);
    saveState();
  });
  shadow.appendChild(edgeTabBtn);


  // Behind everything: the breathing edge of the page while Claude works, and
  // the glowing rim that both faces of the card share.
  var aura = mk("div", "aura"), halo = mk("div", "halo");
  [aura, halo].forEach(function (el) {
    el.hidden = true;
    el.setAttribute("aria-hidden", "true");
    if (shadow.insertBefore) shadow.insertBefore(el, fabButton);
    else shadow.appendChild(el);
  });
  var work = mk("div", "work");
  work.style.display = "none";
  shadow.appendChild(work);
  function placeHalo() {
    var el = work.style.display !== "none" ? work : panel.style.display !== "none" ? panel : null;
    halo.hidden = !el;
    if (!el) return;
    var ok = !!currentStep && (currentStep.done || recapUntil);
    halo.className = "halo" + (el === work ? work.className.slice(4) : ok ? " ok" : guided() ? " you" : "");
    halo.style.width = el.offsetWidth + 4 + "px";
    halo.style.height = el.offsetHeight + 4 + "px";
    ["top", "right", "bottom"].forEach(function (k) { halo.style[k] = el.style[k] || ""; });
  }
  if (typeof ResizeObserver === "function") {
    var sizes = new ResizeObserver(placeHalo);
    sizes.observe(work);
    sizes.observe(panel);
  }
  function reactor(kind, glyph, size) {
    var orb = mk("div", "orb" + (kind ? " " + kind : ""));
    orb.setAttribute("aria-hidden", "true");
    if (size && orb.style.setProperty) orb.style.setProperty("--s", size + "px");
    ["r3", "r1", "r2"].forEach((c) => orb.appendChild(mk("i", c)));
    orb.appendChild(mk("b", "core", glyph || ""));
    return orb;
  }
  // Top of every face: the core, a label that says whose turn it is, the heading.
  function faceHead(orb, label, heading) {
    var head = mk("div", "head"), who = mk("div", "who");
    head.appendChild(orb);
    who.appendChild(label);
    who.appendChild(heading);
    head.appendChild(who);
    return head;
  }
  function faceFoot(buttons) {
    var foot = mk("div", "foot");
    buttons.forEach((b) => foot.appendChild(b));
    foot.appendChild(mk("span", "brand", "devops"));
    return foot;
  }
  var fabKind = null;
  function dressFab(kind) {
    fabButton.className = "fab" + (kind ? " " + kind : "");
    edgeTabBtn.className = "edgetab" + (kind ? " " + kind : "");
    if (fabKind === kind) return;
    fabKind = kind;
    clearEl(fabIcon);
    fabIcon.appendChild(reactor(kind, "", 38));
  }
  function sparks(orb) {
    for (var n = 0; n < 16; n++) {
      var spark = mk("i", "spark");
      spark.style.setProperty("--r", n * 22.5 + "deg");
      spark.style.setProperty("--h", ["#67e8f9", "#6ea8ff", "#ffb454", "#ffffff"][n % 4]);
      orb.appendChild(spark);
    }
  }
  // Something that flashes by once and leaves nothing behind.
  function flash(el, ms) {
    if (document.hidden) return;
    el.setAttribute("aria-hidden", "true");
    shadow.appendChild(el);
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, ms);
  }
  // Heading of the work display: a small label and the line below it.
  var nowKey = "";
  function setNow(label, title) {
    if (workState.textContent !== label) workState.textContent = label;
    if (nowKey === title) return;
    nowKey = title;
    clearEl(workNow);
    workNow.appendChild(mk("span", "d", title));
  }
  var workNow = null, workLeft = null, workBar = null, workState = null, workRead = null;

  // Where Claude's own steps end: the next step of the person, if there is one.
  function leg() {
    var to = planPos;
    while (to < plan.length && plan[to].by) to++;
    return { to: to, next: plan[to] || null };
  }
  // A route in which Claude and the person take turns.
  function guided() {
    return !!plan && plan.some((x) => x.by);
  }
  function routeStrip(steps, at) {
    var strip = mk("div", "route" + (steps.length > 14 ? " many" : "") + (at >= steps.length || steps[at].done ? " all" : ""));
    strip.setAttribute("aria-hidden", "true");
    workBar = null;
    steps.forEach(function (x, i) {
      var piece = mk("span", (x.by ? "" : "you ") + (i < at || x.done ? "ok" : i === at ? "on" : ""));
      if (i === at && x.by) {
        piece.appendChild((workBar = mk("i")));
        piece.appendChild(mk("u"));
      }
      strip.appendChild(piece);
    });
    return strip;
  }
  // The conduit and its two numbers, one unit in both faces of the card.
  function track() {
    var box = mk("div", "track"), read = mk("p", "read");
    box.appendChild(plan ? routeStrip(plan, planPos) : routeStrip([currentStep], 0));
    workRead = [mk("b"), mk("span", "to"), mk("b")];
    workRead.forEach((el) => read.appendChild(el));
    box.appendChild(read);
    return box;
  }
  function setRead(share, label, time) {
    [Math.round(share * 100) + " %", label, time].forEach(function (text, i) {
      if (workRead[i].textContent !== text) workRead[i].textContent = text;
    });
  }
  // The card changes its face with a movement; a page change alone moves nothing.
  function enter(el, mode) {
    var turn = !!lastMode && lastMode !== mode;
    el.setAttribute("data-in", turn ? "1" : "0");
    lastMode = mode;
    if (!turn) return;
    halo.setAttribute("data-morph", "1");
    setTimeout(function () { halo.setAttribute("data-morph", "0"); }, 450);
  }
  // Shows where Claude just clicked, so that the person can follow along.
  function onPagePointer(e) {
    if (!inWork() || paused || e.composedPath().indexOf(host) !== -1) return;
    var dot = mk("div", "tap");
    dot.style.left = e.clientX + "px";
    dot.style.top = e.clientY + "px";
    flash(dot, 750);
    doing("Klickt gerade", e.composedPath()[0]);
  }
  function inWork() {
    return !!(currentStep && currentStep.by);
  }
  function workStale() {
    if (listenerLive()) return false;
    if (noListenerAtClick && unread()) return true; // sent, and nobody there to read it
    return Date.now() - lastTouch > Math.max(WORK_STALE_MS, (currentStep.secs || 0) * 1000 + 60000);
  }
  function unread() {
    return eventQueue.some((e) => !e.quiet && !e.handed);
  }
  function secsOf(step) {
    return step.secs || STEP_SECS;
  }
  // Time Claude needs for the steps [from, to): its own estimate per step, corrected by how
  // it has kept to it so far. A long wait (a check of the site's) has nothing to do with pace.
  function timeFor(from, to) {
    var pace = tookPlan ? clampNum(tookMs / tookPlan, 0.3, 4) : 1;
    return plan.slice(from, to).reduce((ms, x) => ms + (x.by ? secsOf(x) * 1000 * (x.secs > 120 ? 1 : pace) : 0), 0);
  }
  // A countdown for what is near, a clock time for what is far off.
  function when(ms) {
    if (ms <= 0) return "gleich";
    if (ms >= 600000) {
      var at = new Date(Date.now() + ms);
      return "~" + at.getHours() + ":" + ("0" + at.getMinutes()).slice(-2) + " Uhr";
    }
    var sec = Math.ceil(ms / 1000);
    return "~" + Math.floor(sec / 60) + ":" + ("0" + (sec % 60)).slice(-2);
  }
  // What Claude's hand does on the page this very moment. Names of controls only,
  // never what is typed. The page sees and shows these names anyway.
  function nameOf(el) {
    var c = el && el.closest ? el.closest(CONTROLS) || el : el;
    var t = !c ? "" : (c.labels && c.labels[0] && c.labels[0].textContent) || c.getAttribute("aria-label") || c.placeholder
      || (c.matches(CONTROLS) ? c.innerText || c.textContent : "");
    t = String(t || "").replace(/\s+/g, " ").trim().replace(/[A-Za-z0-9_-]{20,}/g, "***");
    return t.length > 40 ? t.slice(0, 39) + "…" : t;
  }
  function doing(verb, el) {
    var name = nameOf(el);
    act = verb + (name ? ": " + name : " …");
    lastAct = Date.now();
    actUntil = lastAct + 2500;
    tickWork();
  }
  function onPageKey(e) {
    if (e.isTrusted && inWork() && !paused && e.composedPath().indexOf(host) === -1) doing("Tippt gerade", e.composedPath()[0]);
  }
  // Which of the states the display is in, as [class, label, heading].
  function phase() {
    var now = Date.now();
    if (sentFlag && lastSentType === "abort") return ["still", "Abbruch", "Guide wird beendet"];
    if (paused) return ["still", "Angehalten", currentStep.title];
    if (workStale()) return ["still", "Unterbrochen", currentStep.title];
    if (leavingAt && now - leavingAt < LEAVING_MS) return ["load", "Seite lädt", currentStep.title];
    if (thanksUntil > now || (takenOver && unread())) return ["sent", "Abgeschickt", "Danke, ich übernehme wieder."];
    if (takenOver) return ["think", "Claude prüft", "Ich sehe mir an, was sich getan hat."];
    if (actUntil > now) return ["busy", act, currentStep.title];
    if (currentStep.secs > 120 && now - lastAct > 6000) return ["think", "Claude wartet", currentStep.title];
    if (now - lastAct > 6000) return ["think", "Claude überlegt", currentStep.title];
    return ["", "Claude arbeitet", currentStep.title];
  }
  // How far, and when the person is needed. The time is an estimate and carries its "~";
  // run over, it says "gleich".
  function tickWork() {
    clearTimeout(workTimer);
    workTimer = null;
    if (!inWork() || !workLeft || destroyed) return;
    var at = plan ? planPos : 0;
    var l = plan ? leg() : { to: 1, next: null };
    var spent = Date.now() - stepAt;
    var own = plan ? timeFor(at, at + 1) : secsOf(currentStep) * 1000;
    var ms = Math.max(0, own - spent) + (plan ? timeFor(at + 1, l.to) : 0);
    var share = 0.92 * (1 - Math.exp((-1.6 * spent) / own));
    var p = phase(), still = p[0] === "still";
    work.className = "work" + (p[0] ? " " + p[0] : "");
    setNow(p[1], p[2]);
    aura.hidden = still;
    var who = l.next ? "Du bist dran" : "Fertig";
    setRead((at + share) / (plan ? plan.length : 1), still ? "" : ms >= 600000 ? who + " um" : ms > 0 ? who + " in" : who,
      still ? "" : when(ms).replace(" Uhr", ""));
    var text = p[1] === "Abbruch" ? "Abbruch gesendet – Claude beendet den Guide."
      : paused ? "Claude macht nichts, bis du auf „Weiter“ klickst."
      : still ? "Claude meldet sich gerade nicht – schreib im Chat „weiter“."
      : l.next ? "Dann brauche ich dich: " + l.next.title : "Dann ist alles erledigt.";
    if (workLeft.textContent !== text) workLeft.textContent = text;
    if (workBar && !still) workBar.style.transform = "scaleX(" + Math.max(0.05, share).toFixed(3) + ")";
    markTitle(still ? "⏸ Claude steht" : "⏳ " + (ms >= 60000 && ms < 600000 ? "~" + Math.ceil(ms / 60000) + " Min." : ms > 0 && ms < 60000 ? "unter 1 Min." : when(ms)));
    placeHalo();
    workTimer = setTimeout(tickWork, 1000);
  }
  function tellClaude(type) {
    queueEvent({ type: type, stepId: currentStep.id, url: window.location.href, ts: Date.now() });
  }
  function renderWork() {
    clearEl(work);
    workState = mk("p", "k");
    workNow = mk("p", "t now");
    nowKey = "";
    workNow.setAttribute("role", "status");
    work.appendChild(faceHead(reactor(), workState, workNow));
    var main = mk("div", "body");
    main.appendChild(track());
    if (currentStep.note) {
      var noteEl = mk("div", "note");
      appendFormatted(noteEl, "💬 " + currentStep.note);
      main.appendChild(noteEl);
    }
    main.appendChild((workLeft = mk("p", "left")));
    work.appendChild(main);
    var buttons = [];
    if (paused) {
      buttons.push(makeButton("Weiter", "primary", function () {
        paused = false;
        tellClaude("resume");
        render();
        saveState();
      }));
      buttons.push(makeButton("Guide abbrechen", "secondary", function () {
        paused = false;
        lastSentType = "abort";
        sentFlag = true;
        tellClaude("abort");
        render();
        saveState();
      }));
    } else if (!sentFlag) {
      buttons.push(makeButton("Anhalten", "secondary", function () {
        paused = true;
        tellClaude("pause");
        render();
        saveState();
      }));
    }
    work.appendChild(faceFoot(buttons));
    enter(work, "work");
    work.style.display = "block";
    applyPosition();
    tickWork();
  }
  function positionWork() {
    var w = work.offsetWidth || 380, h = work.offsetHeight || 110;
    work.style.right = Math.round(clampNum(pos.right, 8, (window.innerWidth || 800) - w - 8)) + "px";
    work.style.bottom = Math.round(clampNum(pos.bottom, 8, (window.innerHeight || 600) - h - 8)) + "px";
    placeHalo();
  }
  // Books the time of a finished step of Claude's and marks the tab's title when
  // the person is needed: while Claude works they are usually somewhere else.
  function handOver(prev, next) {
    if (prev && next && prev.id === next.id) return;
    if (prev && prev.by) {
      if (!(prev.secs > 120)) {
        tookPlan += secsOf(prev) * 1000;
        tookMs += Math.max(0, Date.now() - stepAt);
      }
    }
    stepAt = Date.now();
    thanksUntil = prev && !prev.by && next && next.by ? Date.now() + 1500 : 0;
    takenOver = !!thanksUntil;
    act = "";
    lastAct = Date.now();
    if (thanksUntil) flash(mk("div", "beam"), 1100);
    attention = !!(prev && prev.by && next && !next.by);
    markTitle();
  }
  // The tab says it as well: whose turn it is, or how long Claude still needs.
  function markTitle(away) {
    if (attention && !document.hidden && document.hasFocus()) attention = false;
    var mark = attention ? TITLE_YOU : away || "";
    paintTitle(mark);
  }
  function paintTitle(mark) {
    var title = String(document.title ?? "");
    if (shownBeacon && title.indexOf(shownBeacon) === 0) title = title.slice(shownBeacon.length);
    var show = mark;
    if (titleMark && title.indexOf(titleMark) === 0) title = title.slice(titleMark.length).replace(/^ ·\s*/, "");
    else if (mark === titleMark) show = ""; // the site replaced it: not put back until it changes
    titleMark = mark;
    shownBeacon = beacon;
    var want = beacon + (show ? show + " · " + title : title);
    if (document.title !== want) document.title = want;
  }
  // Same characters in web-guide-ping.js (beaconOf).
  function beaconOf(key) {
    return key.slice(0, 5).split("").map((c) => {
      var d = parseInt(c, 16);
      return String.fromCharCode(0x2061 + (d >> 2), 0x2061 + (d & 3));
    }).join("");
  }
  // A site that writes its title anew (an unread counter) must not look like a lost panel,
  // also in a background tab, where watch() does not run often enough.
  function keepBeacon() {
    if (!beacon || titleTimer || String(document.title ?? "").indexOf(beacon) === 0) return;
    var wait = titleAt + TITLE_GAP_MS - Date.now();
    if (wait > 0) {
      titleTimer = setTimeout(() => { titleTimer = null; keepBeacon(); }, wait);
      return;
    }
    titleAt = Date.now();
    paintTitle(titleMark);
  }
  function setBeacon(text) {
    if (beacon === text) return;
    beacon = text;
    clearTimeout(titleTimer);
    titleTimer = null;
    if (titleWatch) titleWatch.disconnect();
    titleWatch = null;
    paintTitle(titleMark);
    if (!text || !document.head || typeof window.MutationObserver !== "function") return;
    titleWatch = new window.MutationObserver(keepBeacon);
    titleWatch.observe(document.head, { childList: true, subtree: true, characterData: true });
  }
  function setAsleep(on) {
    sleeping = on;
    setBeacon(on ? beaconOf(pingKey) : "");
  }

  // A frame around the control the step names, so nobody has to search for it.
  // It only marks: the overlay never clicks, and an ambiguous label marks nothing.
  var ring = mk("div", "ring");
  ring.hidden = true;
  ring.setAttribute("aria-hidden", "true");
  shadow.insertBefore ? shadow.insertBefore(ring, fabButton) : shadow.appendChild(ring);
  var targetEl = null, targetState = "", whereEl = null;
  var CONTROLS = "a,button,summary,label,input[type=submit],input[type=button],[role=button],[role=link],[role=tab],[role=menuitem]";
  function labelOf(el) {
    return String(el.innerText || el.textContent || el.value || el.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim().toLowerCase();
  }
  function findTarget() {
    targetEl = null;
    targetState = "";
    var step = currentStep;
    if (!step || !step.target || planPos < maxPos || sentFlag || typeof document.querySelectorAll !== "function") return;
    var want = [].concat(step.target).map((t) => t.replace(/\s+/g, " ").trim().toLowerCase());
    var hits = Array.prototype.filter.call(document.querySelectorAll(CONTROLS), function (el) {
      if (want.indexOf(labelOf(el)) === -1 && want.indexOf(String(el.getAttribute("aria-label") || "").trim().toLowerCase()) === -1) return false;
      var r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== "hidden";
    });
    // A button inside a link (or the other way round) is one control: keep the outer one.
    hits = hits.filter((el) => !hits.some((o) => o !== el && o.contains(el)));
    targetState = hits.length === 1 ? "found" : hits.length ? "many" : "missing";
    if (hits.length === 1) targetEl = hits[0];
  }
  function placeRing() {
    var r = targetEl && targetEl.isConnected && (!edgeTab || inWork()) ? targetEl.getBoundingClientRect() : null;
    var vh = window.innerHeight || 600;
    var where = !r ? "" : r.bottom < 0 ? "↑ Weiter oben auf der Seite" : r.top > vh ? "↓ Weiter unten auf der Seite" : "";
    if (whereEl) {
      if (whereEl.textContent !== where) whereEl.textContent = where;
      whereEl.style.display = where ? "" : "none";
    }
    ring.hidden = !r || !!where;
    if (ring.hidden) return;
    ring.style.left = Math.round(r.left - 6) + "px";
    ring.style.top = Math.round(r.top - 6) + "px";
    ring.style.width = Math.round(r.width + 12) + "px";
    ring.style.height = Math.round(r.height + 12) + "px";
  }
  // The panel must not hide the very control it points to: move it to a free
  // corner, once per step, and never again after the person dragged it there.
  var movedFor = null;
  function uncoverTarget() {
    if (ring.hidden || !targetEl || recapUntil || movedFor === currentStep.id) return;
    var t = targetEl.getBoundingClientRect();
    var covered = function () {
      return [panel, fabButton, work].some(function (el) {
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.left < t.right && r.right > t.left && r.top < t.bottom && r.bottom > t.top;
      });
    };
    if (!covered()) return;
    movedFor = currentStep.id;
    var home = pos, far = 1e6; // applyPosition() clamps to the window
    var corners = [{ right: far, bottom: home.bottom }, { right: home.right, bottom: far }, { right: far, bottom: far }, { right: 24, bottom: 24 }];
    for (var i = 0; i < corners.length; i++) {
      pos = corners[i];
      applyPosition();
      if (!covered()) {
        saveState();
        return;
      }
    }
    pos = home;
    applyPosition();
  }

  // `html{zoom:1.5}` would scale the panel away from the window pixels it is
  // placed in (and the ring away from its control): undo it for the overlay.
  function undoPageZoom() {
    var z = (host.parentElement || document.documentElement).currentCSSZoom;
    if (isNum(z) && z > 0) host.style.setProperty("--wg-zoom", String(1 / z));
  }

  function clampPosition() {
    undoPageZoom();
    var vw = window.innerWidth || 800;
    var vh = window.innerHeight || 600;
    pos.right = clampNum(pos.right, 8, vw - 56 - 8);
    pos.bottom = clampNum(pos.bottom, 8, vh - 56 - 8);
  }

  // #516: dock the edge tab to whichever screen edge the FAB's current
  // position is closest to, using the FAB's own on-screen center.
  function applyEdgeTabPosition() {
    placeHalo();
    var vw = window.innerWidth || 800;
    var vh = window.innerHeight || 600;
    var cx = vw - pos.right - 28, cy = vh - pos.bottom - 28;
    var dl = cx, dr = vw - cx, dt = cy, db = vh - cy;
    var min = Math.min(dl, dr, dt, db);
    edgeTabBtn.style.left = edgeTabBtn.style.right = "";
    edgeTabBtn.style.top = edgeTabBtn.style.bottom = "";
    if (min === dl) {
      edgeTabBtn.style.left = "0px";
      edgeTabBtn.style.top = Math.max(8, Math.min(cy - 22, vh - 52)) + "px";
      edgeTabBtn.textContent = "›";
    } else if (min === dr) {
      edgeTabBtn.style.right = "0px";
      edgeTabBtn.style.top = Math.max(8, Math.min(cy - 22, vh - 52)) + "px";
      edgeTabBtn.textContent = "‹";
    } else if (min === dt) {
      edgeTabBtn.style.top = "0px";
      edgeTabBtn.style.left = Math.max(8, Math.min(cx - 22, vw - 52)) + "px";
      edgeTabBtn.textContent = "▾";
    } else {
      edgeTabBtn.style.bottom = "0px";
      edgeTabBtn.style.left = Math.max(8, Math.min(cx - 22, vw - 52)) + "px";
      edgeTabBtn.textContent = "▴";
    }
  }

  // Fix 3: the panel is placed relative to the FAB (never a fixed offset),
  // flipping above/below as space allows and clamping fully inside the
  // viewport (8px margin) with a max-height capped to the space actually
  // available — a FAB dragged to any edge still leaves the header and
  // buttons on screen.
  function positionPanel() {
    var vw = window.innerWidth || 800;
    var vh = window.innerHeight || 600;
    if (guided() && !collapsed) { // no button below it: the card stays where the work display was
      panel.style.top = panel.style.left = "";
      panel.style.bottom = Math.round(clampNum(pos.bottom, 8, vh - (panel.offsetHeight || 200) - 8)) + "px";
      panel.style.right = Math.round(clampNum(pos.right, 8, vw - (panel.offsetWidth || 380) - 8)) + "px";
      panel.style.maxHeight = Math.max(0, vh - 16) + "px";
      return;
    }
    var M = 8, GAP = 12, FAB = 56;
    var panelW = Math.min(380, Math.max(120, vw - M * 2));
    var fabTop = vh - pos.bottom - FAB;
    var spaceAbove = fabTop - GAP - M;
    var spaceBelow = vh - (fabTop + FAB + GAP) - M;
    var above = spaceAbove >= spaceBelow;
    var maxH;
    if (above) {
      // Anchored by its bottom edge just above the FAB: a short panel sits
      // next to it, a long one grows upwards and stops at the top margin.
      maxH = Math.max(120, spaceAbove);
      panel.style.top = "";
      panel.style.bottom = Math.round(vh - fabTop + GAP) + "px";
    } else {
      var top = fabTop + FAB + GAP;
      maxH = Math.max(120, Math.min(spaceBelow, vh - top - M));
      panel.style.top = Math.round(top) + "px";
      panel.style.bottom = "";
    }
    var right = clampNum(pos.right, M, Math.max(M, vw - panelW - M));
    // Neither side of the FAB has room (a low window, a high zoom): use the full
    // height next to the FAB, or over it when the window is narrow as well.
    var space = Math.max(spaceAbove, spaceBelow);
    if (space < 200) {
      var beside = vw - pos.right - FAB - GAP - M >= panelW ? pos.right + FAB + GAP
        : pos.right - GAP - M >= panelW ? pos.right - GAP - panelW : -1;
      if (beside >= 0 || space < 160) {
        if (beside >= 0) right = beside;
        maxH = Math.max(0, vh - M * 2);
        panel.style.top = above ? "" : M + "px";
        panel.style.bottom = above ? M + "px" : "";
      }
    }
    panel.style.right = Math.round(right) + "px";
    panel.style.left = "";
    panel.style.maxHeight = Math.round(maxH) + "px";
  }

  function applyPosition() {
    clampPosition();
    fabButton.style.right = pos.right + "px";
    fabButton.style.bottom = pos.bottom + "px";
    positionPanel();
    positionWork();
  }

  var INTERACTIVE_TAGS = ["BUTTON", "INPUT", "TEXTAREA", "SELECT", "A"];

  function startsOnInteractive(el, e) {
    var path = typeof e.composedPath === "function" ? e.composedPath() : null;
    if (!path) return !!(e.target && INTERACTIVE_TAGS.indexOf(e.target.tagName) !== -1);
    for (var i = 0; i < path.length; i++) {
      if (path[i] === el) return false;
      if (path[i] && INTERACTIVE_TAGS.indexOf(path[i].tagName) !== -1) return true;
    }
    return false;
  }

  function makeDraggable(el, onClick) {
    var dragging = false, dragged = false;
    var startX, startY, startRight, startBottom;

    el.addEventListener("pointerdown", function (e) {
      // Don't drag/capture when the pointerdown starts on an interactive
      // child (the collapse button etc.) — capture on `el` would route the
      // matching click to `el`, never to the child (#516).
      if (startsOnInteractive(el, e)) return;
      dragging = true;
      dragged = false;
      startX = e.clientX;
      startY = e.clientY;
      startRight = pos.right;
      startBottom = pos.bottom;
      try {
        el.setPointerCapture(e.pointerId);
      } catch {}
    });

    el.addEventListener("pointermove", function (e) {
      if (!dragging) return;
      var dx = e.clientX - startX;
      var dy = e.clientY - startY;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) dragged = true;
      if (dragged && currentStep) movedFor = currentStep.id;
      pos = { right: startRight - dx, bottom: startBottom - dy };
      applyPosition();
    });

    function endDrag(e) {
      if (!dragging) return;
      dragging = false;
      if (!dragged && onClick) onClick(e);
      saveState();
    }
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);
  }

  // #516: resize repositions whichever of fab/panel or the edge tab is shown.
  function onScroll() {
    if (targetEl) placeRing();
  }
  function onResize() {
    onScroll();
    if (edgeTab && !inWork()) applyEdgeTabPosition();
    else applyPosition();
  }

  function clearHeartbeat() {
    clearTimeout(heartbeatTimer);
    heartbeatTimer = null;
  }

  // #513: distinguishes "Claude isn't polling right now" (turn ended, nothing
  // lost — the event is queued and, since it's now sessionStorage-backed,
  // survives a reload too) from an actually lost event. Ticks every
  // HEARTBEAT_TICK_MS and reflects lastPoll's age; the typed help text is
  // never touched, so it stays exactly as the user left it. This is also the
  // visible "paused" message #526 asks for instead of a silently disabled
  // panel once Claude's turn ends — reused rather than duplicated.
  // AUD-C038: "not listening" only when an event of this step is still
  // undelivered, no wait() is live, and the last live listener ended more
  // than HEARTBEAT_STALE_MS ago — never during a normal long-poll.
  function listenerLive() {
    return !!pendingWaiter && Date.now() - pendingWaiterArmedAt < CALLER_TIMEOUT_MS;
  }
  // What the user just sent decides what the status line promises: a bare
  // "Warte auf Claude…" after "Abbrechen" or a help question left them unsure
  // whether anything had happened. Claude drains any queued event on its next
  // turn, so "weiter" in the chat resumes every case — only the abort case
  // names the end instead.
  var SENT_TEXT = {
    next: "Gesendet – Claude prüft den Schritt …",
    help: "Hilfe angefordert – Claude antwortet gleich hier im Panel …",
    comment: "Kommentar gesendet – Claude antwortet gleich hier im Panel …",
    abort: "Abbruch gesendet – Claude beendet den Guide …",
  };
  var lastSentType = "next";
  // #748: a click that finds no live wait() says "nicht zu" at once, not after
  // 45 s — unless a poll ended within NO_LISTENER_GAP_MS: between two wait()
  // calls (model working, hidden mode's 25 s pause) the next poll picks it up.
  var NO_LISTENER_GAP_MS = 30000;
  var noListenerAtClick = false;
  function noListenerNow() {
    if (listenerLive()) return false;
    var deadAt = pendingWaiter ? pendingWaiterArmedAt + CALLER_TIMEOUT_MS : 0;
    return Date.now() - Math.max(lastPoll, deadAt) > NO_LISTENER_GAP_MS;
  }
  function askText() {
    return (askPending === "help" ? "Hilfe angefordert" : "Frage gesendet")
      + " – Claude antwortet hier. Du kannst schon weitermachen.";
  }
  function tickHeartbeat() {
    if (headTitle && guided() && currentStep && !currentStep.done) {
      var turn = !sentFlag ? "Du bist dran" : unread() ? "Abgeschickt" : "Claude prüft";
      if (headTitle.textContent !== turn) headTitle.textContent = turn;
    }
    if (waitLabelEl) {
      var mine = currentStep ? eventQueue.filter((e) => (plan ? !e.quiet : e.stepId === currentStep.id) && !e.handed) : [];
      var undelivered = mine.length > 0;
      var sent = undelivered ? mine[mine.length - 1].type : lastSentType;
      var deadAt = pendingWaiter ? pendingWaiterArmedAt + CALLER_TIMEOUT_MS : 0;
      var lastLive = listenerLive() ? Date.now() : Math.max(lastPoll, deadAt);
      var text;
      if (undelivered && pingedAt && Date.now() - pingedAt < PING_GRACE_MS) {
        text = "Claude wird geweckt … Fragt Edge, ob „Claude Webguide“ geöffnet werden darf: bitte „Öffnen“ klicken.";
      } else if (undelivered && (noListenerAtClick || Date.now() - lastLive > HEARTBEAT_STALE_MS)) {
        text = sent === "abort"
          ? "Claude hört gerade nicht zu — schreib im Chat „Guide beenden“."
          : "Claude hört gerade nicht zu — schreib im Chat „weiter“.";
      } else if (!undelivered && awaitingResponse && Date.now() - lastDeliveredAt > DELIVERED_STALE_MS) {
        // #530: the click reached Claude, but no new setStep/wait since —
        // most likely a question is sitting unanswered in the chat.
        text = "Claude braucht länger – steht im Chat eine Frage, antworte bitte dort.";
      } else if (askPending && !sentFlag) {
        text = askText();
      } else if (unmetClick) {
        text = "Auf der Seite ist das noch nicht zu sehen – Claude schaut nach …";
      } else {
        text = SENT_TEXT[sent] || "Warte auf Claude…";
      }
      // The status line is a live region: rewrite it only on a change, or
      // the 2 s tick would re-announce it to a screen reader.
      if (waitLabelEl.textContent !== text) waitLabelEl.textContent = text;
    }
    heartbeatTimer = setTimeout(tickHeartbeat, HEARTBEAT_TICK_MS);
  }

  function armHeartbeat() {
    clearHeartbeat();
    tickHeartbeat();
  }

  // Runs inside the click handler, so the navigation carries the user's
  // activation — Edge launches external protocols only from a gesture.
  function firePing() {
    try {
      window.location.href = "claude-guide://ping/" + pingKey + "/";
      pingedAt = Date.now();
    } catch {}
  }

  // `ts` doubles as the acknowledgement number of poll(): strictly rising.
  var lastTs = 0;
  function queueEvent(event) {
    event.id = ++lastEventId;
    event.ts = lastTs = Math.max(event.ts, lastTs + 1);
    noListenerAtClick = noListenerNow();
    eventQueue.push(event);
    saveQueue();
    if (sleeping && pingKey && !listenerLive()) {
      // Taking the beacon off wakes Claude too: without a gesture (the page itself proved
      // the step) and before the person has allowed the ping in Edge.
      if (!event.quiet) setBeacon("");
      firePing();
    }
    // Hand off to the current pendingWaiter only while it is young enough to
    // plausibly still be alive. Once it has plausibly already exceeded the
    // CDP eval's hard limit, resolving it here would drop the event into a
    // promise nobody reads (#529) — leave it queued and let a fresh wait()
    // (which supersedes any stale pendingWaiter first) drain it instead.
    if (pendingWaiter && Date.now() - pendingWaiterArmedAt < CALLER_TIMEOUT_MS) {
      var waiterFn = pendingWaiter;
      pendingWaiter = null;
      if (waiterFn.poll) {
        if (event.quiet) { // the page proved the step done: nothing for Claude to decide
          pendingWaiter = waiterFn;
          return;
        }
        waiterFn(); // poll() keeps the event queued until Claude acknowledges it
        return;
      }
      var queued = eventQueue.shift();
      saveQueue();
      lastDeliveredId = queued.id;
      lastDeliveredStepId = queued.stepId;
      awaitingResponse = true; // #530
      lastDeliveredAt = Date.now();
      // Finding 7: hand the raw event to the waiter — it stamps+stringifies
      // itself (via the natives captured at injection) right before resolving.
      waiterFn(queued);
    }
  }

  function deliverEvent(event) {
    queueEvent(event);
    secretLost = false;
    clickAgain = false;
    lastSentType = event.type;
    disableActiveButtons();
    armHeartbeat();
  }

  function makeEmitter(stepId) {
    return function (type, name, value, extra) {
      if (!currentStep || currentStep.id !== stepId || Date.now() - recapEnd < STRAY_MS) return;
      var evt = { type: type, stepId: stepId, name: name, value: value, url: window.location.href, ts: Date.now() };
      // Finding 7: `extra` adds keys (e.g. "encoding") not already present as
      // own properties on the `evt` literal — plain `evt[key] = ...` for a
      // NOT-YET-own key walks the prototype chain and would invoke a setter a
      // page defined on Object.prototype for that name. setOwn always defines
      // an own data property instead, so no inherited setter ever runs.
      if (extra) {
        for (var key in extra) setOwn(evt, key, extra[key]);
      }
      if (!plan) deliverEvent(evt);
      else if (type === "next") planNext(evt);
      else if (type === "abort") deliverEvent(evt);
      else {
        // A question never blocks the route: the person may go on meanwhile.
        askPending = type;
        doneNotice = "";
        queueEvent(evt);
        render();
      }
    };
  }

  // ---- the planned route ------------------------------------------------

  // The page's visible text, read here and compared here: only "met or not"
  // ever leaves the page. Built at most once per check, and only when a signal
  // needs it: innerText is slow on a big page, the address costs nothing.
  function pageText() {
    var cached = null;
    return function () {
      if (cached !== null) return cached;
      var b = document.body;
      var t = b ? (typeof b.innerText === "string" ? b.innerText : b.textContent) : "";
      return (cached = String(t || "").replace(/\s+/g, " ").toLowerCase());
    };
  }
  function isMet(step, text) {
    var x = step.expect;
    if (!x) return false;
    var l = window.location;
    if (x.url && (l.host + l.pathname + l.search + l.hash).indexOf(x.url) === -1) return false;
    if (x.text === undefined) return true;
    return [].concat(x.text).some((t) => text().indexOf(t.replace(/\s+/g, " ").trim().toLowerCase()) !== -1);
  }
  // A gate waits for Claude: marked `hold`, or its answer decides what follows.
  function isGate(step) {
    return !!(step.hold || step.done || (step.input && (step.input.type === "secret" || step.input.type === "choice")));
  }
  // Done as far as the page can prove it.
  function provenDone(step, text) {
    return !step.input && !step.done && !!seenUnmet["#" + step.id] && isMet(step, text);
  }
  // A signal seen missing only proves the step while it stays the same signal:
  // a corrected `expect` may name something the page showed all along.
  function forgetProof(prev, step) {
    if (prev && nativeStringify(prev.expect) !== nativeStringify(step.expect)) delete seenUnmet["#" + step.id];
  }
  function noteUnmet(text) {
    var added = false;
    if (document.readyState !== "complete") settledAt = 0;
    else if (!settledAt) settledAt = Date.now() + SETTLE_MS;
    var settled = settledAt && Date.now() >= settledAt;
    for (var i = Math.max(planPos, 0); i < plan.length; i++) {
      var key = "#" + plan[i].id;
      if (!plan[i].expect || (!settled && !plan[i].expect.url)) continue;
      if (!seenUnmet[key] && !isMet(plan[i], text)) seenUnmet[key] = added = true;
    }
    return added;
  }

  function showPos(p, auto) {
    planPos = p;
    maxPos = Math.max(maxPos, p);
    metTicks = 0;
    targetEl = null;
    // The panel comes back into view when the person is needed after Claude's own steps.
    var toPerson = !!(currentStep && currentStep.by && !plan[p].by);
    if (toPerson) {
      var from = p;
      while (from > 0 && plan[from - 1].by) from--;
      doneNotice = "";
      recap = (recap || []).concat(plan.slice(from, p).map((x) => x.title)).slice(-40);
    }
    openStep(plan[p], auto && !toPerson);
    findTarget();
    placeRing();
    uncoverTarget();
  }

  // Finish the current step: gates and the end of the route wait for Claude,
  // everything else moves on at once and Claude only hears about it.
  function finishStep(evt, from, text, auto) {
    var to = from + 1;
    var skipped = [];
    while (to < plan.length && !isGate(plan[to]) && provenDone(plan[to], text)) skipped.push(plan[to++].id);
    if (skipped.length) setOwn(evt, "skipped", skipped);
    if (to >= plan.length && currentStep.by) { // Claude's own last step: it knows, nobody has to be told
      setOwn(evt, "quiet", true);
      queueEvent(evt);
      return;
    }
    if (isGate(plan[planPos]) || to >= plan.length) {
      deliverEvent(evt);
      return;
    }
    setOwn(evt, "now", plan[to].id);
    // Claude takes over again: that has to wake it, however clear the proof is.
    var takesOver = plan[to].by && !currentStep.by;
    if (!takesOver && (auto || (!evt.forced && isMet(plan[from], text)))) setOwn(evt, "quiet", true);
    doneNotice = "✓ Erledigt: " + currentStep.title;
    showPos(to, auto);
    queueEvent(evt); // last: a waiting poll() answers with the new step as `at`
  }

  function planNext(evt) {
    if (planPos < maxPos) { // looking back: Weiter only turns the page
      var on = planPos + 1;
      while (on < maxPos && plan[on].by) on++;
      showPos(on);
      return;
    }
    var then = plan[planPos + 1];
    if (isGate(currentStep) && then && then.by && !currentStep.done) {
      // Claude is next anyway: it checks what came in while its own display runs.
      setOwn(evt, "now", then.id);
      showPos(planPos + 1);
      queueEvent(evt);
      return;
    }
    if (isGate(currentStep)) {
      deliverEvent(evt);
      return;
    }
    var text = pageText();
    if (!currentStep.expect || isMet(currentStep, text) || evt.forced) {
      finishStep(evt, planPos, text);
      return;
    }
    // The person is ahead: a later step is provably done, so this one is too.
    for (var i = plan.length - 1; i > planPos; i--) {
      var between = plan.slice(planPos + 1, i + 1);
      if (provenDone(plan[i], text) && !between.some((x) => isGate(x) || x.input)) {
        setOwn(evt, "skipped", between.map((x) => x.id));
        finishStep(evt, i, text);
        return;
      }
    }
    setOwn(evt, "unmet", true);
    unmetClick = true;
    deliverEvent(evt);
    render();
  }

  // Twice a second, only in a visible tab: has the page caught up?
  function watch() {
    clearTimeout(watchTimer);
    watchTimer = null;
    if (!plan || destroyed) return;
    if (!inWork()) markTitle();
    showRecap();
    var cost = 0;
    if (!document.hidden && currentStep && planPos === maxPos) {
      var began = Date.now();
      var text = pageText();
      if (noteUnmet(text)) saveState();
      metTicks = provenDone(currentStep, text) && currentStep.id === plan[planPos].id ? metTicks + 1 : 0;
      findTarget();
      placeRing();
      uncoverTarget();
      cost = Date.now() - began;
      // Two ticks in a row, so a label flashing by does not count.
      if (metTicks === 2 && (!sentFlag || unmetClick)) {
        var evt = { type: "next", stepId: currentStep.id, url: window.location.href, ts: Date.now(), auto: true };
        finishStep(evt, planPos, text, true);
      }
    }
    watchTimer = setTimeout(watch, Math.min(2000, Math.max(WATCH_MS, cost * 10))); // go easy on a slow page
  }

  // #530: the single place sentFlag becomes true, and the single place
  // contentUpdated is cleared — any user-visible "sent" state supersedes a
  // stale "Hinweis aktualisiert" notice.
  function disableActiveButtons() {
    sentFlag = true;
    contentUpdated = false;
    if (statusEl) statusEl.style.display = "flex";
    // The re-enter-a-lost-secret state hid the spinner; a send brings it back.
    if (spinnerEl) spinnerEl.style.display = "";
    activeBtns.forEach(function (btn) {
      btn.disabled = true;
    });
    if (headCloseBtn && currentStep && (currentStep.done || lastSentType === "abort")) headCloseBtn.disabled = true;
  }

  function mk(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function makeButton(label, cls, onClick) {
    var btn = mk("button", "btn " + cls, label);
    btn.type = "button";
    btn.addEventListener("click", onClick);
    return btn;
  }

  function buildCommentRow(emit) {
    var row = mk("div", "comment");
    var field = mk("input", "f");
    field.type = "text";
    field.placeholder = "Frage oder Kommentar an Claude …";
    field.setAttribute("aria-label", "Frage oder Kommentar an Claude");
    field.value = savedCommentText;
    row.appendChild(field);
    var sendBtn = makeButton("Senden", "secondary", function () {
      var text = field.value.trim();
      if (!text || sendBtn.disabled) return;
      sendBtn.disabled = true; // AUD-C008: one event per click
      savedCommentText = "";
      field.value = "";
      emit("comment", undefined, text);
    });
    var sync = function () {
      savedCommentText = field.value;
      sendBtn.disabled = sentFlag || field.value.trim() === "";
    };
    field.addEventListener("input", sync);
    row.appendChild(sendBtn);
    panel.appendChild(row);
    activeBtns.push(sendBtn);
    sync();
    commentSubmit = { input: field, btn: sendBtn };
  }

  // The header × opens this layer over the panel; only "Ja, abbrechen"
  // sends the abort. Escape or "Weitermachen" closes it again.
  function buildAbortConfirm(emit, focus) {
    var layer = mk("div", "confirm");
    layer.setAttribute("role", "alertdialog");
    layer.setAttribute("aria-modal", "true");
    layer.setAttribute("aria-labelledby", "wg-confirm-title");
    var card = mk("div", "card");
    var title = mk("p", "t", "Guide wirklich abbrechen?");
    title.id = "wg-confirm-title";
    card.appendChild(title);
    card.appendChild(mk("p", "x", "Claude beendet die Anleitung. Was du auf der Seite schon gemacht hast, bleibt erhalten."));
    var row = mk("div", "row");
    var stayBtn = makeButton("Weitermachen", "secondary", function () {
      abortConfirm = false;
      render(true);
    });
    var abortBtn = makeButton("Ja, abbrechen", "danger", function () {
      if (abortBtn.disabled) return;
      abortBtn.disabled = true;
      abortConfirm = false;
      emit("abort");
      render();
    });
    row.appendChild(stayBtn);
    row.appendChild(abortBtn);
    confirmBtns = [stayBtn, abortBtn];
    card.appendChild(row);
    layer.appendChild(card);
    panel.scrollTop = 0;
    panel.style.overflow = "hidden"; // the layer covers the visible panel, not a scrolled-away part
    panel.appendChild(layer);
    if (focus !== false) {
      try {
        stayBtn.focus();
      } catch { /* focus is a courtesy — a page that blocks it changes nothing */ }
    }
  }

  // The person has this very window in front of them, not merely in view on a second screen.
  function looking() {
    return !document.hidden && document.hasFocus();
  }
  // Called whenever the page may have come to the front: what Claude did gets its moment.
  function showRecap() {
    if (recap && !recapUntil && currentStep && !currentStep.by && !collapsed && !edgeTab && !abortConfirm && looking()) render();
  }
  function endRecap(focus) {
    clearTimeout(recapTimer);
    recap = null;
    recapUntil = 0;
    recapEnd = Date.now();
    render(focus);
    saveState();
  }
  // The numbers at the person's turn: how far, and how long Claude works alone afterwards.
  function readTurn() {
    var after = planPos + 1;
    while (after < plan.length && plan[after].by) after++;
    var alone = currentStep.done ? 0 : timeFor(planPos + 1, after);
    setRead(currentStep.done ? 1 : planPos / plan.length, !alone ? "" : alone >= 600000 ? "Danach Pause bis" : "Danach Pause", alone ? when(alone).replace(" Uhr", "") : "");
  }
  function renderRecap(focus) {
    var list = recap.slice(0, recap.length > 6 ? 5 : 6);
    var first = !recapUntil;
    if (first) {
      recapMs = 4000 + list.length * 1000; // time to read it
      recapUntil = Date.now() + recapMs;
      recapTimer = setTimeout(function () { endRecap(!!shadow.activeElement); }, recapMs);
    }
    panel.className = "panel recap";
    panel.setAttribute("aria-labelledby", "wg-recap");
    var sign = reactor("ok", "✓");
    if (first) sparks(sign);
    var title = mk("p", "t", recap.length === 1 ? "1 Schritt geschafft" : recap.length + " Schritte geschafft");
    title.id = "wg-recap";
    title.setAttribute("role", "status");
    panel.appendChild(faceHead(sign, mk("p", "k", "Claude hat erledigt"), title));
    var body = mk("div", "body");
    body.appendChild(track());
    readTurn();
    panel.appendChild(body);
    var ul = mk("ul");
    list.forEach((text) => ul.appendChild(mk("li", null, text)));
    if (recap.length > list.length) ul.appendChild(mk("li", "more", recap.length - list.length + " weitere Schritte"));
    body.appendChild(ul);
    var go = makeButton("Weiter", "primary", function () {
      if (recapUntil - recapMs + STRAY_MS <= Date.now()) endRecap(true); // not the click that brought the window up
    });
    var run = mk("span", "run");
    run.style.animationDuration = recapMs + "ms";
    run.style.animationDelay = recapUntil - recapMs - Date.now() + "ms"; // a rebuild goes on where it was
    go.appendChild(run);
    panel.appendChild(faceFoot([go]));
    enter(panel, "recap");
    applyPosition();
    if (!focus) return;
    try {
      go.focus({ preventScroll: true });
    } catch {}
  }

  // Collapsing destroys the focused control: hand keyboard focus to what
  // replaced it (the FAB or the edge tab), never back to the page body.
  function focusHandle() {
    var target = edgeTab ? edgeTabBtn : fabButton;
    try {
      target.focus();
    } catch {}
  }

  function render(focus) {
    var hadFocus = !!shadow.activeElement; // a rebuild must not drop focus to the page
    clearEl(panel);
    panel.className = "panel";
    hideLinkTip();
    panel.style.overflow = "";
    activeBtns = [];
    statusEl = null;
    spinnerEl = null;
    waitLabelEl = null;
    whereEl = null;
    enterSubmit = null;
    commentSubmit = null;
    confirmBtns = [];
    if (collapsed || edgeTab) abortConfirm = false;
    clearHeartbeat();
    clearTimeout(workTimer);
    work.style.display = "none";
    aura.hidden = halo.hidden = true;

    // #608: no step yet — a fresh inject, above all on a new origin where the
    // per-origin sessionStorage has nothing to restore. The FAB stays visible
    // as a loading marker until setStep() arrives, so the guide never just
    // vanishes; it cannot expand (there is no panel content to show).
    if (!currentStep) {
      edgeTab = false;
      edgeTabBtn.style.display = "none";
      applyPosition();
      panel.style.display = "none";
      dressFab("");
      fabButton.style.display = "flex";
      fabButton.setAttribute("aria-expanded", "false");
      fabButton.setAttribute("aria-label", FAB_LOADING_TEXT);
      fabButton.setAttribute("aria-disabled", "true");
      fabButton.style.opacity = ".7"; // muted: waiting, not actionable
      badge.textContent = "…";
      fabTip.textContent = FAB_LOADING_TEXT;
      return;
    }
    if (currentStep.by) {
      if (recapUntil) { // Claude's turn again before the time was up: it has been seen
        clearTimeout(recapTimer);
        recap = null;
        recapUntil = 0;
      }
      hideFabTip();
      hideLinkTip();
      fabButton.style.display = panel.style.display = edgeTabBtn.style.display = "none";
      renderWork();
      return;
    }
    fabButton.setAttribute("aria-label", "Claude Guide");
    fabButton.setAttribute("aria-disabled", "false");
    fabButton.style.opacity = "";
    fabTip.textContent = FAB_TIP_TEXT;
    dressFab(guided() && !currentStep.done ? "you" : "");

    // #516: an edge tab replaces fab+panel entirely — restoring it (click or
    // Escape) does not abort the guide, it just flips edgeTab back off.
    if (edgeTab) {
      fabButton.style.display = "none";
      panel.style.display = "none";
      edgeTabBtn.style.display = "flex";
      applyEdgeTabPosition();
      return;
    }
    edgeTabBtn.style.display = "none";
    applyPosition();

    fabButton.style.display = guided() && !collapsed ? "none" : "flex";
    badge.textContent = currentStep.index + "/" + currentStep.total;
    panel.style.display = collapsed ? "none" : "flex";
    fabButton.setAttribute("aria-expanded", String(!collapsed));
    if (recap && !collapsed && (recapUntil || looking())) {
      renderRecap(focus || hadFocus);
      return;
    }
    enter(panel, "panel");

    var stepId = currentStep.id;
    var emit = makeEmitter(stepId);
    var titleId = "wg-title-" + stepId;
    panel.setAttribute("aria-labelledby", titleId);

    if (currentStep.done) panel.className = "panel done";
    headTitle = mk("p", "k", guided() ? (currentStep.done ? "Geschafft" : "Du bist dran") : "Claude Guide · " + currentStep.index + "/" + currentStep.total);
    var titleEl = mk("p", "t", currentStep.title || (currentStep.done ? "Fertig" : ""));
    titleEl.id = titleId;
    var head = faceHead(reactor(currentStep.done ? "ok" : guided() ? "you" : "", currentStep.done ? "✓" : ""), headTitle, titleEl);
    head.children[1].className = "who ends"; // its label leaves room for the buttons
    var tools = mk("div", "tools");
    head.appendChild(tools);
    hideLinkTip();
    if (sessionApp) tools.appendChild(sessionLink(sessionApp, ICON_COMPUTER, "Zur Claude-Sitzung dieses Guides (Desktop-App)"));
    if (sessionWeb) tools.appendChild(sessionLink(sessionWeb, ICON_CLOUD, "Zur Claude-Sitzung dieses Guides (claude.ai/code)"));
    var edgeBtn = mk("button", "collapse");
    edgeBtn.appendChild(icon(ICON_HIDE, 20));
    edgeBtn.type = "button";
    edgeBtn.setAttribute("aria-label", "Guide ausblenden");
    bindTip(edgeBtn, "Guide ausblenden");
    edgeBtn.addEventListener("click", function () {
      edgeTab = true;
      render();
      saveState();
      focusHandle();
    });
    tools.appendChild(edgeBtn);
    // Minimising is a FAB click (or Escape) — the header's last slot is the
    // guide's exit instead: × asks once in a modal layer, then aborts. On the
    // final step there is nothing left to lose, so × just finishes it.
    var closeBtn = mk("button", "collapse");
    closeBtn.appendChild(icon(ICON_CLOSE, 20));
    closeBtn.type = "button";
    var closeText = currentStep.done ? "Guide schließen" : "Guide abbrechen";
    closeBtn.setAttribute("aria-label", closeText);
    bindTip(closeBtn, closeText);
    // AUD-C008: once the finishing click or the abort went out, × has nothing
    // left to send. While another click waits, aborting stays possible.
    closeBtn.disabled = sentFlag && (!!currentStep.done || lastSentType === "abort");
    headCloseBtn = closeBtn;
    closeBtn.addEventListener("click", function () {
      if (closeBtn.disabled) return;
      if (currentStep.done) {
        emit("next");
        return;
      }
      abortConfirm = true;
      buildAbortConfirm(emit, true);
    });
    tools.appendChild(closeBtn);
    makeDraggable(head);
    panel.appendChild(head);

    var body = mk("div", "body");
    panel.appendChild(body);
    if (plan) {
      body.appendChild(track());
      readTurn();
    } else {
      body.style.paddingTop = "12px";
    }

    // #514: the navigation target gets its own prominent block, not inline
    // bold text buried in the step body.
    if (currentStep.location) {
      var locEl = mk("div", "loc", "📍 " + currentStep.location);
      body.appendChild(locEl);
    }

    // Claude's answer to a question/comment (or a help request), sent as
    // `note` on a same-id re-send — shown above the step, never replacing it.
    if (currentStep.note) {
      var noteEl = mk("div", "note");
      appendFormatted(noteEl, "💬 " + currentStep.note);
      body.appendChild(noteEl);
    }

    var focusTarget = null;
    var input = null;
    var foot = mk("div", "foot"), backRow = null;
    if (currentStep.done) {
      var doneText = mk("p", "x");
      appendFormatted(doneText, currentStep.text || "");
      body.appendChild(doneText);

      // Fix 4: the hint and the button now agree — "click Fertig, then close".
      var doneHint = mk("p", "x");
      appendFormatted(doneHint, "Klicke **Fertig** — danach kannst du den Tab schließen.");
      body.appendChild(doneHint);

      var doneBtn = makeButton("Fertig", "primary", function () {
        emit("next");
      });
      foot.appendChild(doneBtn);
      activeBtns.push(doneBtn);
      focusTarget = doneBtn;
    } else {
      if (currentStep.why) body.appendChild(mk("p", "auto", WHY_TEXT[currentStep.why]));

      var textEl = mk("p", "x");
      appendFormatted(textEl, currentStep.text || "");
      body.appendChild(textEl);

      // #514: copyable values as chips with a clipboard button — the user
      // still pastes them in themselves, the guide never fills the page.
      var chips = chipsFor(currentStep);
      if (chips.length) {
        var copyWrap = mk("div", "copylist");
        chips.forEach(function (c) {
          var chip = mk("div", "chip");
          var codeEl = mk("code", null, c.value);
          chip.appendChild(codeEl);
          var copyLabel = c.label ? "Kopieren: " + c.label : "Kopieren";
          // AUD-C063: "Kopiert!" only once the clipboard write succeeded.
          var resetTimer = null;
          var copyBtn = makeButton(copyLabel, "chipbtn", function () {
            var flash = function (text) {
              copyBtn.textContent = text;
              clearTimeout(resetTimer); // a second click restarts the 1.5 s, never cuts it short
              resetTimer = setTimeout(function () {
                copyBtn.textContent = copyLabel;
              }, 1500);
            };
            // Fix 9: the failure path still leaves the user with a next step.
            var COPY_FAIL = "Kopieren fehlgeschlagen – Wert markieren und mit Strg+C kopieren";
            // #910: plain-HTTP pages have no navigator.clipboard — fall back to an
            // offscreen textarea inside the shadow root + execCommand("copy").
            var legacyCopy = function () {
              var prev = document.activeElement;
              var ta = null;
              var ok = false;
              try {
                ta = document.createElement("textarea");
                ta.value = c.value;
                if (typeof ta.setAttribute === "function") ta.setAttribute("readonly", "");
                if (ta.style) ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
                shadow.appendChild(ta);
                if (typeof ta.focus === "function") ta.focus();
                if (typeof ta.select === "function") ta.select();
                ok = typeof document.execCommand === "function" && document.execCommand("copy") === true;
              } catch {
                ok = false;
              }
              try { if (ta && ta.parentNode) ta.parentNode.removeChild(ta); } catch { /* best effort */ }
              try { if (prev && typeof prev.focus === "function") prev.focus(); } catch { /* best effort */ }
              return ok;
            };
            var fail = function () {
              flash(COPY_FAIL);
              try { // both paths failed: select the value so Ctrl+C works
                var sel = window.getSelection && window.getSelection();
                if (sel && typeof sel.selectAllChildren === "function") sel.selectAllChildren(codeEl);
              } catch { /* best effort */ }
            };
            var fallback = function () { if (legacyCopy()) flash("Kopiert!"); else fail(); };
            var done;
            try {
              done = navigator.clipboard.writeText(c.value);
            } catch {
              done = null;
            }
            if (done && typeof done.then === "function") {
              done.then(function () { flash("Kopiert!"); }, fallback);
            } else {
              fallback();
            }
          });
          chip.appendChild(copyBtn);
          copyWrap.appendChild(chip);
        });
        body.appendChild(copyWrap);
      }

      // #514: 2-4 locally tickable sub-actions — one panel step can still
      // cover a whole screen without the total step count exploding. Purely
      // local UI state, never emitted: it does not change verification.
      // Fix 2 (render rebuild): ticks are restored from savedChecklist so a
      // collapse/expand or edge-tab toggle doesn't clear them.
      if (currentStep.checklist && currentStep.checklist.length) {
        var checklistEl = mk("ul", "checklist");
        currentStep.checklist.forEach(function (item, idx) {
          var li = mk("li");
          var itemLabel = document.createElement("label");
          var cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !!savedChecklist[idx];
          cb.addEventListener("change", function () { savedChecklist[idx] = cb.checked; });
          itemLabel.appendChild(cb);
          itemLabel.appendChild(mk("span", null, item));
          li.appendChild(itemLabel);
          checklistEl.appendChild(li);
        });
        body.appendChild(checklistEl);
      }

      if (currentStep.target) {
        whereEl = mk("p", "auto");
        whereEl.style.display = "none";
        body.appendChild(whereEl);
      }
      input = currentStep.input;
      var readValue = function () {
        return undefined;
      };
      var inputEl = null;

      if (input && (input.type === "text" || input.type === "secret")) {
        inputEl = mk("input", "f");
        inputEl.type = input.type === "secret" ? "password" : "text";
        if (input.placeholder) inputEl.placeholder = input.placeholder;
        // AUD-C064: a visible label, tied to the field, not only an aria-label.
        inputEl.id = "wg-in-" + stepId;
        var fieldLabel = mk("label", "lbl", input.label || input.name);
        fieldLabel.htmlFor = inputEl.id;
        body.appendChild(fieldLabel);
        inputEl.setAttribute("aria-label", input.label || input.name);
        // Fix 2: restore whatever the user already typed/pasted here.
        if (savedValues[input.name] !== undefined) inputEl.value = savedValues[input.name];
        body.appendChild(inputEl);
        readValue = function () {
          return inputEl.value;
        };
        inputEl.addEventListener("input", function () {
          savedValues[input.name] = inputEl.value;
        });
        focusTarget = inputEl;
      } else if (input && input.type === "confirm") {
        var confirmLabel = document.createElement("label");
        Object.assign(confirmLabel.style, { display: "flex", gap: "6px", marginBottom: "8px" });
        var checkbox = document.createElement("input");
        checkbox.type = "checkbox";
        if (savedValues[input.name] !== undefined) checkbox.checked = !!savedValues[input.name];
        checkbox.addEventListener("change", function () {
          savedValues[input.name] = checkbox.checked;
          updateSubmitEnabled();
        });
        confirmLabel.appendChild(checkbox);
        var confirmText = mk("span", null, input.label || "Bestätigen");
        confirmLabel.appendChild(confirmText);
        body.appendChild(confirmLabel);
        readValue = function () {
          return checkbox.checked;
        };
        focusTarget = checkbox;
      }

      var submitBtn = null;

      // Fix 5: secret and confirm are always required, never just on
      // `input.required` — an empty secret or an unticked confirm must never
      // be sendable. A secret's emptiness is judged after trimming.
      function updateSubmitEnabled() {
        if (!submitBtn || !input) return;
        var value = readValue();
        var isEmpty = input.type === "confirm"
          ? value !== true
          : input.type === "secret"
            ? String(value ?? "").trim() === ""
            : value == null || value === "";
        var required = input.required || input.type === "secret" || input.type === "confirm";
        submitBtn.disabled = !!(required && isEmpty);
      }

      if (input && input.type === "choice") {
        var questionId = null;
        if (input.label) { // AUD-C064 — the options sit in the foot, so they point back at the question
          var question = mk("p", "lbl", input.label);
          questionId = question.id = "wg-q-" + String(stepId).replace(/[^\w-]/g, "_");
          body.appendChild(question);
        }
        (input.options || []).forEach(function (option) {
          var optBtn = makeButton(String(option), "primary", function () {
            emit("next", input.name, option);
          });
          if (questionId) optBtn.setAttribute("aria-describedby", questionId);
          foot.appendChild(optBtn);
          activeBtns.push(optBtn);
        });
        focusTarget = foot.children ? foot.children[0] : null;
      } else {
        submitBtn = makeButton(currentStep.done ? "Fertig" : "Weiter", "primary", function () {
          var value = readValue();
          if (input && input.type === "secret") {
            var trimmed = String(value ?? "").trim(); // Fix 5: whitespace never leaves the panel
            emit("next", input.name, toBase64Utf8(trimmed), { encoding: "base64" });
          } else {
            emit("next", input ? input.name : undefined, value);
          }
        });
        foot.appendChild(submitBtn);
        activeBtns.push(submitBtn);
        updateSubmitEnabled();
        if (inputEl) {
          inputEl.addEventListener("input", updateSubmitEnabled);
          // AUD-C036: Enter is handled by panelKey() — the window-capture key
          // stopper runs first and would swallow a listener on the field.
          enterSubmit = { input: inputEl, btn: submitBtn };
        }
        if (!focusTarget) focusTarget = submitBtn;
      }

      // One click sends: asking for text first would only duplicate the comment
      // field below. Text already typed there goes along instead of being lost.
      var helpBtn = makeButton("Ich komme nicht weiter", "secondary", function () {
        if (helpBtn.disabled) return;
        var typed = savedCommentText.trim();
        savedCommentText = "";
        if (commentSubmit) commentSubmit.input.value = "";
        emit("help", undefined, typed || undefined);
      });
      if (askPending === "help") helpBtn.disabled = true;
      if (unmetClick) {
        // Not in activeBtns: it stays clickable while Claude looks at the page.
        foot.appendChild(makeButton("Trotzdem weiter", "primary", function () {
          unmetClick = false;
          emit("next", input ? input.name : undefined, readValue(), { forced: true });
        }));
      }
      foot.appendChild(helpBtn);
      activeBtns.push(helpBtn);
      var back = plan ? planPos - 1 : -1;
      while (back >= 0 && plan[back].by) back--; // Claude's steps have no page to turn back to
      if (back >= 0) {
        // A row of its own, so that the main buttons stay where they are on every face.
        backRow = mk("div", "foot back");
        backRow.appendChild(makeButton("Zurück", "secondary", function () {
          doneNotice = "";
          showPos(back);
        }));
      }
    }

    // A question or remark that is neither "done" nor "stuck" — always
    // visible on a working step, sent as its own `comment` event.
    if (!currentStep.done) buildCommentRow(emit);

    statusEl = mk("div", "status");
    statusEl.setAttribute("role", "status");
    statusEl.style.display = "none";
    spinnerEl = mk("span", "spin");
    statusEl.appendChild(spinnerEl);
    waitLabelEl = mk("span", null, "Warte auf Claude…");
    statusEl.appendChild(waitLabelEl);
    panel.appendChild(statusEl);
    foot.appendChild(mk("span", "brand", "devops"));
    if (backRow) panel.appendChild(backRow);
    panel.appendChild(foot);
    positionPanel(); // its height is only known now
    placeHalo();

    // Fix 2 (AUD-C008 heuristic replaced): sentFlag is the explicit source of
    // truth for "this step's click is shown as sent" — set only by
    // disableActiveButtons(), so it survives a collapse/expand/edge-tab
    // re-render even after the event was already delivered (dequeued).
    if (sentFlag) {
      disableActiveButtons();
      armHeartbeat();
    } else if (secretLost && input && input.type === "secret") {
      // AUD-C037: the secret was not kept across the reload — ask again.
      statusEl.style.display = "flex";
      spinnerEl.style.display = "none";
      waitLabelEl.textContent = "Bitte den Wert erneut eingeben – er wird nicht zwischengespeichert.";
    } else if (clickAgain) {
      // The last click reached a wait() nobody read (an interrupted turn,
      // a dropped event): the step is answerable again — say so.
      statusEl.style.display = "flex";
      spinnerEl.style.display = "none";
      waitLabelEl.textContent = "Claude hat deinen letzten Klick nicht erhalten – bitte noch einmal.";
    } else if (contentUpdated) {
      // #530: the same step id came back with different content (typically
      // Claude answering a help question) — flag it until the user acts.
      statusEl.style.display = "flex";
      spinnerEl.style.display = "none";
      waitLabelEl.textContent = "Hinweis aktualisiert – lies den Schritt noch einmal.";
    } else if (askPending) {
      statusEl.style.display = "flex";
      waitLabelEl.textContent = askText();
      armHeartbeat();
    } else if (doneNotice) {
      statusEl.style.display = "flex";
      spinnerEl.style.display = "none";
      waitLabelEl.textContent = doneNotice;
    }

    if (abortConfirm && !collapsed && !currentStep.done) {
      buildAbortConfirm(emit, focus || hadFocus);
      return;
    }

    if (focus && focusTarget && focusTarget.focus) {
      try {
        // In a low window the button lies below the fold: scrolling to it would skip the instruction.
        focusTarget.focus({ preventScroll: true });
      } catch {}
    }
  }

  function toggleFab() {
    if (!currentStep || currentStep.by) return; // #608: loading FAB — nothing to expand yet
    collapsed = !collapsed;
    abortConfirm = false;
    render(!collapsed);
    saveState();
    if (collapsed) focusHandle(); // the FAB is now the only way back in
  }
  makeDraggable(fabButton, toggleFab);
  // AUD-C036: Enter/Space on the focused FAB fire a click with detail 0 — a
  // pointer click (detail >= 1) is already handled by makeDraggable.
  fabButton.addEventListener("click", function (e) {
    if (e && e.detail === 0) toggleFab();
  });

  var KEY_TYPES = ["keydown", "keypress", "keyup"];

  // #507: focus may move into the overlay only when it isn't already busy on
  // a page field. A closed shadow root reports its host as activeElement
  // while focus sits inside it, so "focus is on body/host" covers both the
  // untouched-page case and "the user was already inside the panel".
  function focusIsFreeForOverlay() {
    var root = host.getRootNode ? host.getRootNode() : document; // a dialog in a shadow root
    var ae = root.activeElement === host ? host : document.activeElement;
    return !ae || ae === document.body || ae === host;
  }

  // AUD-C036: the panel's own keys. Called from the window-capture stopper
  // (which keeps every overlay key away from page hotkeys and therefore also
  // from listeners inside the shadow root) or, without composedPath(), from
  // the host listener — exactly one of the two runs per event.
  function panelKey(e) {
    if (e.type !== "keydown") return;
    if (e.key === "Escape") {
      // Inside a site's modal dialog an Escape meant for the panel must not close the dialog too.
      var ours = !fabTip.hidden || abortConfirm || edgeTab || !collapsed;
      if (ours && host.parentNode !== document.documentElement && typeof e.preventDefault === "function") e.preventDefault();
      // An open tooltip is dismissed first (WCAG 1.4.13); the next Escape acts.
      var tipOpen = !fabTip.hidden;
      hideFabTip();
      if (tipOpen) return;
      if (recapUntil && !collapsed) {
        endRecap(true);
      } else if (abortConfirm) {
        abortConfirm = false; // Escape = "Weitermachen" while the confirm is open
        render(true);
      } else if (edgeTab) {
        edgeTab = false; // #516: Escape restores from the edge tab, too
        render(true);
        saveState();
        if (collapsed) focusHandle();
      } else if (!collapsed) {
        collapsed = true;
        render();
        saveState();
        focusHandle();
      }
    } else if (e.key === "Tab" && abortConfirm && confirmBtns.length) {
      // aria-modal: Tab stays inside the confirm instead of reaching the step behind it.
      if (typeof e.preventDefault === "function") e.preventDefault();
      var next = confirmBtns[0] === shadow.activeElement ? confirmBtns[1] : confirmBtns[0];
      try {
        next.focus();
      } catch { /* focus is a courtesy */ }
    } else if (e.key === "Enter" && commentSubmit && shadow.activeElement === commentSubmit.input) {
      if (typeof e.preventDefault === "function") e.preventDefault();
      if (!commentSubmit.btn.disabled) commentSubmit.btn.click();
    } else if (e.key === "Enter" && enterSubmit && shadow.activeElement === enterSubmit.input) {
      if (typeof e.preventDefault === "function") e.preventDefault();
      if (!enterSubmit.btn.disabled) enterSubmit.btn.click();
    }
  }
  function onHostKey(e) {
    panelKey(e);
    e.stopPropagation();
  }
  function onWinKeyCap(e) {
    var path = typeof e.composedPath === "function" ? e.composedPath() : null;
    if (path && path.indexOf(host) !== -1) {
      e.stopPropagation();
      panelKey(e);
    }
  }
  KEY_TYPES.forEach(function (type) {
    host.addEventListener(type, onHostKey);
  });

  // #1351: a panel click must not reach the page's outside-click and focus-trap
  // listeners on document (Radix DismissableLayer/FocusScope, outside-click
  // hooks): they see the host, "outside" their dialog, and close the site's
  // modal or pull focus back (Supabase "Generate token"). Stopped at the host
  // after the panel's own handlers ran; capture listeners still see it.
  var CLICK_TYPES = ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "dblclick",
    "auxclick", "contextmenu", "touchstart", "touchend", "focusin", "focusout"];
  function stopAtHost(e) {
    e.stopPropagation();
  }
  CLICK_TYPES.forEach(function (type) {
    host.addEventListener(type, stopAtHost);
  });
  // Focus leaving a site dialog for the panel: its focusout fires on the
  // dialog, not on us, so it is stopped on <html> before document's trap sees it.
  function onRootFocusOut(e) {
    if (e.relatedTarget === host) e.stopPropagation();
  }

  function readSource() {
    try {
      source = sessionStorage.getItem(SOURCE_KEY) || source;
    } catch { /* storage blocked: nothing to keep */ }
  }
  function keepSource() {
    try {
      if (!plan || !source || sessionStorage.getItem(SOURCE_KEY)) return;
      sessionStorage.setItem(SOURCE_KEY, source);
      saveState();
      saveQueue();
    } catch { /* storage blocked or full: the page change goes on */ }
  }
  function onLeave() {
    leavingAt = Date.now();
    keepSource();
    if (inWork()) tickWork();
    if (!pendingWaiter || !pendingWaiter.poll) return;
    var waiter = pendingWaiter;
    pendingWaiter = null;
    waiter("leaving");
  }

  function mount() {
    destroyed = false;
    window.addEventListener("beforeunload", onLeave);
    document.documentElement.appendChild(host);
    document.documentElement.addEventListener("focusout", onRootFocusOut);
    window.addEventListener("resize", onResize);
    window.addEventListener("focus", showRecap);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("pointerdown", onPagePointer, true);
    window.addEventListener("keydown", onPageKey, true);
    window.addEventListener("toggle", dock, true); // a dialog opened (not every engine) …
    window.addEventListener("close", dock, true); // … or closed; the loop sees the rest
    dockLoop();
    KEY_TYPES.forEach(function (type) {
      window.addEventListener(type, onWinKeyCap, true);
    });
  }

  // A site's showModal() makes everything outside that <dialog> inert and lies
  // above any z-index. So the host moves into the topmost open modal dialog and
  // back to <html> afterwards.
  var DOCK_MS = 500, dockTimer = null, lastFocus = null;
  shadow.addEventListener("focusin", function (e) { lastFocus = e.target; });
  shadow.addEventListener("focusout", function (e) {
    // Removing the dialog blurs first: look once the page's script is through.
    Promise.resolve().then(function () { if (host.isConnected && lastFocus === e.target) lastFocus = null; });
  });

  function modalOf(el) {
    for (; el; el = el.assignedSlot || el.parentNode || el.host) {
      if (el === host) return null;
      if (el.localName === "dialog" && el.matches(":modal")) return el;
    }
    return null;
  }
  // The page cannot ask for the top of the top layer, but a hit test can: under
  // a modal dialog every point outside it answers with that dialog (backdrop).
  function topModal() {
    try {
      var w = window.innerWidth, h = window.innerHeight;
      var points = [[1, 1], [w - 2, 1], [1, h - 2], [w - 2, h - 2], [w / 2, h / 2]];
      for (var i = 0; i < points.length; i++) {
        var root = document, el = null, hit;
        while (root && (hit = root.elementFromPoint(points[i][0], points[i][1])) && hit !== el) {
          el = hit;
          root = el.shadowRoot;
        }
        var modal = modalOf(el);
        if (modal) return modal;
      }
      // A backdrop that lets the pointer through: the last one in the document.
      return Array.prototype.slice.call(document.querySelectorAll("dialog:modal")).pop() || null;
    } catch {
      return null; // engine without :modal or hit testing
    }
  }
  function dock() {
    if (destroyed) return;
    var modal = topModal();
    var home = modal || document.documentElement;
    if (host.parentNode === home) return;
    var scroll = panel.scrollTop, focused = lastFocus;
    try {
      home.moveBefore(host, null); // keeps focus and scroll position where supported
    } catch {
      home.appendChild(host);
    }
    try {
      // As a popover the host joins the top layer itself, so a dialog with a
      // transform, `contain` or `overflow` neither clips nor shifts the panel.
      if (modal) {
        host.setAttribute("popover", "manual");
        if (!host.matches(":popover-open")) host.showPopover();
      } else {
        host.removeAttribute("popover");
      }
    } catch { /* no popover support: a plain fixed child of the dialog */ }
    panel.scrollTop = scroll;
    // Never against the site: focus comes back only when it fell to the page body.
    if (focused && focused.isConnected && shadow.activeElement !== focused && document.activeElement === document.body) {
      try {
        focused.focus({ preventScroll: true });
      } catch {}
    }
    onResize();
  }
  function dockLoop() {
    clearTimeout(dockTimer);
    if (!document.hidden) dock();
    dockTimer = setTimeout(dockLoop, DOCK_MS);
  }

  function authorized(token) {
    return !TOKEN_REQUIRED || token === TOKEN;
  }

  function sameStepContent(a, b) {
    var sa = sanitizeStep(a), sb = sanitizeStep(b);
    return !!sa && !!sb && nativeStringify(sa) === nativeStringify(sb);
  }

  // Put a genuinely new step on the panel. A step the page reached by itself
  // (`auto`) neither pops a hidden panel open nor takes the focus.
  function openStep(step, auto) {
    clickAgain = contentUpdated = sentFlag = secretLost = noListenerAtClick = abortConfirm = unmetClick = false;
    awaitingResponse = false;
    if (!auto) collapsed = edgeTab = false;
    savedValues = {};
    savedChecklist = [];
    handOver(currentStep, step);
    currentStep = step;
    clearHeartbeat();
    render(!auto && focusIsFreeForOverlay());
    saveState();
  }

  // Claude's correction inside a route: a known id replaces that step, a new
  // one goes in front of the first step with a higher number.
  function mergeIntoPlan(step) {
    var at = plan.findIndex((x) => x.id === step.id);
    if (at === -1) {
      at = plan.findIndex((x) => x.index > step.index);
      if (at === -1) at = plan.length;
      plan.splice(at, 0, step);
    } else {
      forgetProof(plan[at], step);
      plan[at] = step;
    }
    planPos = maxPos = at;
    metTicks = 0;
  }

  // One answer for poll(): everything Claude has not acknowledged yet, plus the
  // page snapshot when it is news. The token is stamped on the envelope.
  function pollAnswer(chained) {
    var open = eventQueue.filter((e) => !chained || !e.handed);
    var wake = open.some((e) => !e.quiet);
    var list = open.map(function (e) {
      var out = nativeObjectCreate(null);
      for (var k in e) if (k !== "handed" && k !== "id") setOwn(out, k, e[k]);
      return out;
    });
    var ans = nativeObjectCreate(null);
    setOwn(ans, "type", wake ? "events" : "timeout");
    setOwn(ans, "at", currentStep ? currentStep.id : null);
    if (paused) setOwn(ans, "paused", true);
    if (targetState && targetState !== "found") setOwn(ans, "target", targetState);
    if (list.length) {
      setOwn(ans, "events", list);
      open.forEach((e) => { setOwn(e, "handed", true); });
      saveQueue();
      lastDeliveredStepId = open[open.length - 1].stepId;
      lastDeliveredId = open[open.length - 1].id;
      awaitingResponse = true;
      lastDeliveredAt = Date.now();
    }
    try {
      var snap = typeof SNAPSHOT === "function" ? SNAPSHOT() : null;
      var key = nativeStringify(snap);
      if (snap && (list.length || key !== lastSnap)) setOwn(ans, "page", snap);
      lastSnap = key;
    } catch {}
    return nativeStringify(list.length ? stamp(ans) : ans);
  }

  var api = {
    version: VERSION,
    // The whole route at once. `at` = id to show (default: the step already
    // shown when the new route still has it, else the first).
    setPlan: function (steps, token, at, rev) {
      if (!authorized(token)) return "bad-token";
      var route = sanitizePlan(steps);
      if (!route) return "invalid-plan";
      if (destroyed) mount();
      var want = at || (currentStep && currentStep.id);
      var p = Math.max(0, route.findIndex((x) => x.id === want));
      (plan || []).forEach((old) => {
        var now = route.find((x) => x.id === old.id);
        if (now) forgetProof(old, now);
      });
      plan = route;
      planRev = String(rev || "");
      planPos = maxPos = p;
      askPending = doneNotice = "";
      setAsleep(false);
      readSource();
      noteUnmet(pageText());
      showPos(p);
      watch();
      return "ok";
    },
    // Claude's go after a gate: show a planned step (default: the next one).
    go: function (id, token) {
      if (!authorized(token)) return "bad-token";
      var p = !plan ? -1 : id ? plan.findIndex((x) => x.id === id) : planPos + 1;
      if (p < 0 || p >= plan.length) return "no-such-step";
      lastTouch = Date.now();
      // Already there and nothing sent: keep what the person typed.
      if (p === planPos && p === maxPos && currentStep.id === plan[p].id && !sentFlag) return "ok";
      doneNotice = "✓ Geprüft: " + currentStep.title;
      planPos = maxPos = p;
      showPos(p);
      return "ok";
    },
    // Between two of Claude's own actions: "I am at this step now". Never turns
    // the route back (the page may have proven more already). An answer other than
    // "ok" means the person wants something first - the bundle throws it, which
    // ends the running browser_batch before its next click.
    mark: function (id, token) {
      if (!authorized(token)) return "bad-token";
      var p = plan ? plan.findIndex((x) => x.id === id) : -1;
      if (p < 0) return "no-such-step";
      lastTouch = Date.now();
      if (paused || eventQueue.some((e) => !e.quiet && (!e.handed || e.type === "abort"))) return pollAnswer(false);
      if (p > planPos) {
        doneNotice = "";
        maxPos = p;
        showPos(p);
      }
      if (inWork()) {
        takenOver = false;
        lastAct = Date.now();
        applyPosition();
        tickWork();
      }
      return "ok";
    },
    // Claude did the last step: say so where the person was led all along, then go.
    finish: function (text, token) {
      if (!authorized(token)) return "bad-token";
      if (typeof text !== "string" || !text || text.length > 200) return "invalid-text";
      var steps = plan, last = pos;
      api.destroy(token);
      pos = last;
      fabButton.style.display = panel.style.display = edgeTabBtn.style.display = "none";
      ring.hidden = true;
      clearEl(work);
      work.className = "work ok";
      aura.hidden = true;
      var orb = reactor("ok", "✓");
      sparks(orb);
      var head = mk("p", "t now", "Alles erledigt");
      head.setAttribute("role", "status");
      work.appendChild(faceHead(orb, mk("p", "k", "Geschafft"), head));
      var main = mk("div", "body");
      if (steps) {
        var box = mk("div", "track");
        box.appendChild(routeStrip(steps, steps.length));
        main.appendChild(box);
      }
      var line = mk("p", "x");
      appendFormatted(line, text);
      main.appendChild(line);
      work.appendChild(main);
      var gone = function () { if (destroyed && host.parentNode) host.parentNode.removeChild(host); };
      work.appendChild(faceFoot([makeButton("Schließen", "secondary", gone)]));
      enter(work, "finish");
      work.style.display = "block";
      document.documentElement.appendChild(host);
      positionWork();
      flash(mk("div", "beam"), 1100);
      // The good news waits for the person; its time runs only once they look at the page.
      var seen = function () {
        if (destroyed && host.parentNode) setTimeout(looking() ? gone : seen, looking() ? 20000 : 1000);
      };
      seen();
      return "ok";
    },
    // Claude's answer to a question, on whatever step the person is now.
    note: function (text, token) {
      if (!authorized(token)) return "bad-token";
      if (!currentStep || typeof text !== "string" || !text || text.length > 400) return "invalid-note";
      askPending = doneNotice = "";
      currentStep = Object.assign({}, currentStep, { note: text });
      sentFlag = unmetClick = awaitingResponse = false;
      contentUpdated = false;
      render();
      saveState();
      return "ok";
    },
    // Long-poll that survives a lost answer: events stay queued until a later
    // call acknowledges them (`ack` = the highest `ts` Claude has read). `n` is
    // the position in a chain of polls sent as one batch: once an answer is
    // out, the rest of the chain returns at once.
    poll: function (ms, token, ack, n) {
      if (!authorized(token)) return Promise.resolve('{"type":"bad-token"}');
      noListenerAtClick = awaitingResponse = false;
      setAsleep(false);
      pingedAt = 0;
      lastPoll = lastTouch = Date.now();
      if (pendingWaiter) {
        var stale = pendingWaiter;
        pendingWaiter = null;
        stale({ type: "superseded" });
      }
      // A listening Claude keeps the stored route fresh: a step may take longer
      // than STEP_TTL_MS, and the next page would start the route over.
      if (plan && currentStep) saveState();
      if (ack) {
        eventQueue = eventQueue.filter((e) => e.ts > ack);
        saveQueue();
      }
      if (n && eventQueue.some((e) => e.handed && !e.quiet)) {
        awaitingResponse = true;
        return Promise.resolve("seen");
      }
      if (eventQueue.some((e) => !e.quiet) || ms === 0) return Promise.resolve(pollAnswer(n));
      if (leavingAt && Date.now() - leavingAt < LEAVING_MS) return Promise.resolve("leaving");
      return new Promise(function (resolve) {
        var timer = null;
        var waiter = function (raw) {
          clearTimeout(timer);
          lastPoll = lastTouch = Date.now();
          resolve(typeof raw === "string" ? raw : raw ? nativeStringify(raw) : pollAnswer(n));
        };
        waiter.poll = true;
        timer = setTimeout(function () {
          if (pendingWaiter === waiter) pendingWaiter = null;
          waiter();
        }, ms);
        pendingWaiter = waiter;
        pendingWaiterArmedAt = Date.now();
      });
    },
    setStep: function (step, token) {
      if (!authorized(token)) return "bad-token"; // AUD-C007
      lastTouch = Date.now();
      if (plan) {
        step = sanitizeStep(step);
        if (!step) return "invalid-step";
        // A coming (or past) step is corrected in place, never pushed at the person.
        var known = plan.findIndex((x) => x.id === step.id);
        if (known !== -1 && currentStep && currentStep.id !== step.id) {
          plan[known] = step;
          delete seenUnmet["#" + step.id];
          saveState();
          return "patched";
        }
        askPending = doneNotice = "";
        unmetClick = false;
        mergeIntoPlan(step);
      }
      if (destroyed) mount();
      // A re-send/re-inject of the SAME step id must not force the panel
      // open again or steal focus — only a genuinely new step does (#516/#507).
      var isNewStep = !currentStep || !step || currentStep.id !== step.id;
      // AUD-C008: the skill's recovery re-sends the same step after a
      // re-inject; an unchanged re-send keeps the panel (and a click the
      // #513 queue preserved) exactly as it is — unless the panel still shows
      // a click that was already delivered: then the re-send is Claude asking
      // again (SKILL.md 5c) and the step must become answerable once more.
      var queuedHere = !!step && eventQueue.some((e) => e.stepId === step.id && !e.handed);
      if (!isNewStep && sameStepContent(step, currentStep) && (queuedHere || !sentFlag)) {
        saveState();
        return "ok";
      }
      // Same step, unchanged, shown as sent, nothing queued: the click went to
      // a wait() nobody read — re-arm and ask for it once more.
      clickAgain = !isNewStep && !queuedHere && sentFlag && sameStepContent(step, currentStep);
      // #530: same id, but content actually differs (typically Claude
      // answering a help question) — flag it for the status line, distinct
      // from a lost-click re-arm.
      contentUpdated = !isNewStep && !clickAgain && !sameStepContent(step, currentStep);
      if (clickAgain || contentUpdated) sentFlag = false;
      awaitingResponse = false; // Claude just sent us something — it isn't waiting any more
      setAsleep(false);
      pingedAt = 0;
      handOver(currentStep, step);
      currentStep = step;
      if (isNewStep) {
        noListenerAtClick = false;
        collapsed = false;
        secretLost = false;
        sentFlag = false;
        contentUpdated = false;
        edgeTab = false; // #530: a genuinely new step always undocks, so it's seen
        savedValues = {};
        savedChecklist = [];
      }
      abortConfirm = false;
      // AUD-C008: drop only events of another step — a queued click on this
      // very step is still the user's answer.
      if (!plan) eventQueue = eventQueue.filter((e) => !!step && e.stepId === step.id);
      saveQueue();
      clearHeartbeat();
      // Only steal focus for a genuinely new step, and only when the user
      // isn't already typing into a page field (#507).
      render(isNewStep && focusIsFreeForOverlay());
      saveState();
      return "ok";
    },
    wait: function (ms, token) {
      // AUD-C007: a caller without the token neither supersedes Claude's
      // wait() nor receives an event.
      if (!authorized(token)) return Promise.resolve({ type: "bad-token" });
      noListenerAtClick = false;
      setAsleep(false); // any wait(), the drain included, means Claude is awake
      pingedAt = 0;
      lastPoll = Date.now(); // #513: heartbeat — every wait() records a poll.
      awaitingResponse = false; // #530: a new poll means Claude is listening again
      // #529: a new wait() call proves the previous call's caller has moved
      // on (the protocol never runs two wait()s from one live loop). Give any
      // still-registered pendingWaiter a definitive resolution now instead of
      // leaving it dangling forever.
      if (pendingWaiter) {
        var stale = pendingWaiter;
        pendingWaiter = null;
        stale({ type: "superseded" });
      }
      return new Promise(function (resolve) {
        function finish(rawEvent) {
          resolve(stamp(rawEvent));
        }
        if (eventQueue.length) {
          var queued = eventQueue.shift();
          saveQueue();
          lastDeliveredId = queued.id;
          lastDeliveredStepId = queued.stepId;
          awaitingResponse = true; // #530
          lastDeliveredAt = Date.now();
          finish(queued);
          return;
        }
        // #529: ms=0 is the "drain" call — it must resolve right away even in
        // a hidden tab (the whole point is a cheap, immediate check), never
        // wait for a visibilitychange that may not come for minutes.
        if (ms === 0) {
          finish({ type: "timeout" });
          return;
        }
        var timer = null;
        var onVisible = null;
        var waiter = function (rawEvent) {
          clearTimeout(timer);
          if (onVisible) document.removeEventListener("visibilitychange", onVisible);
          lastPoll = Date.now();
          finish(rawEvent);
        };
        var armTimer = function () {
          timer = setTimeout(function () {
            if (pendingWaiter === waiter) pendingWaiter = null;
            lastPoll = Date.now();
            finish({ type: "timeout" });
          }, ms);
        };
        // A hidden tab throttles timers to one wake-up per minute, which
        // overruns the ~45 s CDP eval limit. Arm the timeout only while
        // visible; while hidden the eval blocks until the user comes back
        // (or the CDP limit ends it - the loop treats that as a timeout).
        if (document.hidden) {
          onVisible = function () {
            if (document.hidden) return;
            document.removeEventListener("visibilitychange", onVisible);
            onVisible = null;
            armTimer();
          };
          document.addEventListener("visibilitychange", onVisible);
        } else {
          armTimer();
        }
        pendingWaiter = waiter;
        pendingWaiterArmedAt = Date.now();
      });
    },
    // Wake ping: Claude ends its turn and sleeps; the next panel click (any
    // type) launches the ping. setStep()/wait() end the sleep again.
    sleep: function (key, token) {
      if (!authorized(token)) return "bad-token";
      if (typeof key !== "string" || !PING_KEY_RE.test(key)) return "bad-key";
      pingKey = key;
      setAsleep(true);
      pingedAt = 0;
      return "ok";
    },
    // Finding 7: lets a caller (the `payload wait`/`payload step` eval
    // snippets) serialize a `wait()`/`state()` result with the NATIVE
    // JSON.stringify captured at injection time, instead of calling the
    // page's global `JSON.stringify` themselves — a page that patches the
    // global after injection (to read the token or any event field out of
    // the serialization) never sees this call at all.
    stringify: function (value) {
      return nativeStringify(value);
    },
    state: function () {
      return {
        version: VERSION,
        stepId: currentStep ? currentStep.id : null,
        collapsed,
        edgeTab, // #516
        working: inWork(),
        paused,
        queued: eventQueue.length,
        url: window.location.href,
        // #529: lets the skill detect and drain a stranded event after a CDP
        // timeout — pendingWaiter true means a wait() call is still armed;
        // lastDeliveredId is the id of the most recently delivered event.
        pendingWaiter: !!pendingWaiter,
        lastDeliveredId,
        lastDeliveredStepId,
        // Fix 2: explicit flag, not a DOM heuristic (which false-positived on
        // a required-but-empty field: statusEl hidden, yet some button --
        // the submit -- was disabled too).
        sent: sentFlag,
        sleeping,
        destroyed,
        plan: plan ? plan.length : 0,
        rev: planRev,
      };
    },
    // The global cannot be deleted any more (AUD-C007): destroy() unmounts
    // and clears storage; a later setStep() mounts the same overlay again.
    // Finding 7: destroy() now requires the token too (a page could
    // otherwise wipe queued answers/state with no credential at all); the
    // token-less call stays valid only where the whole channel already runs
    // without a token (TOKEN_REQUIRED false — raw/dev source, no active
    // guide marker at inject time).
    destroy: function (token) {
      if (!authorized(token)) return "bad-token";
      if (host.parentNode) host.parentNode.removeChild(host);
      document.documentElement.removeEventListener("focusout", onRootFocusOut);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("focus", showRecap);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("pointerdown", onPagePointer, true);
      window.removeEventListener("keydown", onPageKey, true);
      window.removeEventListener("toggle", dock, true);
      window.removeEventListener("close", dock, true);
      clearTimeout(dockTimer);
      window.removeEventListener("beforeunload", onLeave);
      targetEl = null;
      KEY_TYPES.forEach(function (type) {
        window.removeEventListener(type, onWinKeyCap, true);
      });
      clearHeartbeat();
      clearTimeout(watchTimer);
      clearTimeout(workTimer);
      clearTimeout(recapTimer);
      recap = null;
      recapUntil = 0;
      attention = paused = false;
      setAsleep(false);
      markTitle();
      tookMs = tookPlan = 0;
      takenOver = false;
      plan = null;
      planPos = maxPos = -1;
      seenUnmet = {};
      askPending = doneNotice = lastSnap = "";
      currentStep = null;
      eventQueue = [];
      destroyed = true;
      source = pingKey = null;
      pingedAt = 0;
      sentFlag = false;
      contentUpdated = false;
      awaitingResponse = false;
      savedValues = {};
      savedChecklist = [];
      try {
        sessionStorage.removeItem(STORAGE_KEY);
        sessionStorage.removeItem(SOURCE_KEY); // the stored panel source (web-guide.js LOADER)
      } catch {}
      try {
        sessionStorage.removeItem(QUEUE_STORAGE_KEY);
      } catch {}
      try {
        localStorage.removeItem(POS_STORAGE_KEY);
      } catch {}
      return "ok";
    },
  };

  try {
    Object.defineProperty(window, "claudeGuide", {
      value: Object.freeze(api),
      writable: false,
      configurable: false,
      enumerable: false,
    });
  } catch {
    return "blocked";
  }
  mount();

  readSource();
  try {
    loadState();
    loadQueue();
    // Fix 2: a restored, still-undelivered click must render as "sent"
    // immediately, before any setStep() call re-establishes sentFlag.
    var lostAt = plan && secretLost ? plan.findIndex((x) => x.id === secretLostStep) : -1;
    if (lostAt !== -1 && lostAt !== planPos) { // Claude never got the value: back to the field
      planPos = maxPos = lostAt;
      currentStep = plan[lostAt];
      collapsed = edgeTab = false;
    }
    sentFlag = !!currentStep && eventQueue.some((e) => e.stepId === currentStep.id && (!plan || e.type === "next"));
    if (plan) lastTs = eventQueue.reduce((m, e) => Math.max(m, e.ts || 0), 0);
    applyPosition();
    if (BOOT.plan && !plan) {
      // A new origin (or a new route) knows nothing yet: start from the bundle.
      currentStep = null;
      sentFlag = false;
      api.setPlan(BOOT.plan, TOKEN, BOOT.at, BOOT.rev);
      // Named by Claude = shown before the page changed: its signal may count.
      if (BOOT.at && currentStep && currentStep.id === BOOT.at) seenUnmet["#" + BOOT.at] = true;
    } else {
      render();
    }
    if (plan) watch();
  } catch {
    currentStep = null;
    collapsed = true;
    pos = { right: 24, bottom: 24 };
    sentFlag = false;
    applyPosition();
    render();
  }

  return "injected";
})();
