import { describe, test, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.join(__dirname, "web-guide-overlay.js");
const SRC = fs.readFileSync(SRC_PATH, "utf8");
// Raw-source budget. This is an anti-bloat guard, not a hard technical limit:
// `web-guide.js payload inject` strips comments/whitespace (leanSource())
// before the source ever reaches a transcript, so growth here doesn't scale
// injection cost 1:1. Raised from 24 KB for #513/#514's new fields (location,
// copy[], checklist[], heartbeat, sessionStorage-persisted queue, FAB icon).
// Raised again from 34 KB for #529 (pendingWaiter staleness tracking) and
// #516 (the "Guide ausblenden" edge tab + its docking logic).
// Raised from 37 KB for the audit fixes (AUD-C007 frozen global + channel
// token, AUD-C008 same-step re-send, AUD-C036 panel keys, AUD-C037 secret-free
// queue, AUD-C063/C064 clipboard + labels).
// Raised from 46 KB for Finding 7 (native-captured JSON.stringify/Object.create/
// defineProperty, Object.create(null)-built events, tokened destroy(), exposed
// stringify()).
// Raised from 48.5 KB for the harden pass (state styles, focus hand-off after
// collapse, a live-region status line, labelled choice options).
// Raised from 49.5 KB for the polish pass (hover only under (hover:hover),
// dark hover/tertiary colours, Escape dismissing an open tooltip first, a
// same-step re-send that re-arms a delivered step).
// Raised from 52 KB for the robustness pass (#530): Trusted-Types-safe DOM
// building (no innerHTML), field/sent-state preservation across a
// re-render, FAB-relative clamped panel positioning, adoptedStyleSheets CSP
// fallback, and the two new heartbeat/status texts. The injected payload is
// the lean form (comments and indentation stripped) — about two thirds of this.
// Raised to 72 KB for the comment row, Claude's answer note and the header ×
// abort confirmation (1.14.1).
// Raised to 76 KB for the header links back to the guide's session (1.16.0).
// Raised to 100 KB for the planned route (2.0.0). The normal way in no longer
// types the source at all: `web-guide.js plan` writes a file the browser loads.
// Raised to 104 KB for following a site's native modal dialog (dock()).
// Raised to 128 KB for the work display: Claude operates the site itself (2.1.0).
// Raised to 150 KB for its look and readings: core, conduit, halo, states, countdown.
const MAX_BYTES = 150 * 1024;
const MAX_LINE_LENGTH = 200;

// ---- minimal fake DOM, just enough to execute the overlay source ----

function makeStore() {
  const data = {};
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
    _data: data,
  };
}

function makeElement(tag) {
  const listeners = {};
  const el = {
    tagName: String(tag || "").toUpperCase(),
    children: [],
    style: {},
    attrs: {},
    parentNode: null,
    value: "",
    checked: false,
    type: "",
    rows: 0,
    placeholder: "",
    disabled: false,
    className: "",
    id: "",
    _text: "",
    _html: "",
    appendChild(c) {
      this.children.push(c);
      c.parentNode = this;
      return c;
    },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k]; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const arr = listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    click() { (listeners.click || []).forEach((fn) => fn({ type: "click" })); },
    dispatch(type, evt) { (listeners[type] || []).forEach((fn) => fn(evt || { type })); },
    focus() { this._focusCalled = true; },
    _pointerCaptures: [],
    setPointerCapture(id) { this._pointerCaptures.push(id); },
    // `opts.mode === "closed"` must NOT publish `shadowRoot` (real DOM behavior).
    // `_shadow` is an internal test-only handle so findAll() can still walk in.
    attachShadow(opts) {
      const sr = makeElement("shadow-root");
      this._shadowOpts = opts;
      this._shadow = sr;
      if (!opts || opts.mode !== "closed") this.shadowRoot = sr;
      return sr;
    },
    // Trusted-Types-safe clearing/replacement, used instead of innerHTML.
    replaceChildren(...nodes) {
      this.children.forEach((c) => { c.parentNode = null; });
      this.children = [];
      nodes.forEach((n) => this.appendChild(n));
    },
  };
  Object.defineProperty(el, "innerHTML", {
    get() { return this._html; },
    set(v) { this._html = v; this.children = []; },
  });
  Object.defineProperty(el, "textContent", {
    get() { return this._text; },
    set(v) { this._text = v; },
  });
  return el;
}

// A minimal text node — enough for appendFormatted()'s createTextNode() calls.
function makeTextNode(value) {
  return { nodeType: 3, textContent: String(value), parentNode: null, children: [] };
}

function childrenOf(el) {
  const kids = el.children || [];
  return el._shadow ? kids.concat(el._shadow) : kids;
}

function findAll(root, pred, out = []) {
  if (!root) return out;
  for (const c of childrenOf(root)) {
    if (pred(c)) out.push(c);
    findAll(c, pred, out);
  }
  return out;
}

// Host id is now random ("wg-host-" + random suffix), so tests locate it by
// prefix instead of a fixed id.
function getHost(sandbox) {
  return sandbox.document.documentElement.children.find(
    (c) => typeof c.id === "string" && c.id.indexOf("wg-host-") === 0
  );
}

function makeSandbox({ setTimeoutFn, clearTimeoutFn } = {}) {
  const docListeners = {};
  const winListeners = {}; // `${type}:${capture}` -> [fn]
  const documentElement = makeElement("html");
  const sessionStorage = makeStore();
  const localStorage = makeStore();
  const document = {
    documentElement,
    createElement: makeElement,
    createElementNS: (_ns, tag) => makeElement(tag),
    createTextNode: makeTextNode,
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener(type, fn) {
      const arr = docListeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    _dispatch(type, evt) { (docListeners[type] || []).forEach((fn) => fn(evt || {})); },
  };
  const window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: "https://example.test/page" },
    addEventListener(type, fn, capture) {
      const key = type + ":" + !!capture;
      (winListeners[key] = winListeners[key] || []).push(fn);
    },
    removeEventListener(type, fn, capture) {
      const arr = winListeners[type + ":" + !!capture];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    _dispatch(type, capture, evt) {
      (winListeners[type + ":" + !!capture] || []).forEach((fn) => fn(evt));
    },
    _listenerCount(type, capture) {
      return (winListeners[type + ":" + !!capture] || []).length;
    },
    setTimeout: setTimeoutFn || setTimeout,
    clearTimeout: clearTimeoutFn || clearTimeout,
  };
  const sandbox = {
    window,
    document,
    sessionStorage,
    localStorage,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    atob: (s) => Buffer.from(s, "base64").toString("binary"),
    console,
    navigator: { clipboard: { writeText: () => {} } },
    // Pass the outer realm's Date through so fake timers (which patch it) can
    // also advance the vm sandbox's Date.now() — a vm.createContext otherwise
    // gets its own, unrelated Date built-in.
    Date,
  };
  vm.createContext(sandbox);
  return sandbox;
}

function run(sandbox) {
  const script = new vm.Script(SRC, { filename: "web-guide-overlay.js" });
  return script.runInContext(sandbox);
}

describe("web-guide-overlay — shape", () => {
  test("source is at most the raw-source budget", () => {
    expect(Buffer.byteLength(SRC, "utf8")).toBeLessThanOrEqual(MAX_BYTES);
  });

  // Anti-minification guard: a hand-formatted file never needs a 200+ char line.
  test("no line exceeds 200 characters", () => {
    const longLines = SRC.split("\n").filter((line) => line.length > MAX_LINE_LENGTH);
    expect(longLines).toEqual([]);
  });

  test("parses as a script", () => {
    expect(() => new vm.Script(SRC)).not.toThrow();
  });

  test("defines VERSION 2.2.0, setStep/wait/state/destroy, and touches sessionStorage", () => {
    expect(SRC).toMatch(/VERSION\s*=\s*["']2.2.0["']/);
    expect(SRC).toMatch(/defineProperty\(window, "claudeGuide"/);
    expect(SRC).toMatch(/setStep\s*:/);
    expect(SRC).toMatch(/wait\s*:/);
    expect(SRC).toMatch(/state\s*:/);
    expect(SRC).toMatch(/destroy\s*:/);
    expect(SRC).toMatch(/sessionStorage/);
  });

  test("last statement is the IIFE call (self-invoking, no trailing junk)", () => {
    const trimmed = SRC.trimEnd();
    expect(trimmed.endsWith("})();")).toBe(true);
  });

  test("attaches a closed shadow root with a non-fixed host id", () => {
    expect(SRC).toMatch(/attachShadow\(\s*\{\s*mode:\s*["']closed["']\s*\}\s*\)/);
    expect(SRC).toMatch(/wg-host-/);
  });
});

describe("web-guide-overlay — execution", () => {
  let sandbox;

  beforeEach(() => {
    sandbox = makeSandbox();
  });

  test("injects, exposes window.claudeGuide with the full API", () => {
    const result = run(sandbox);
    expect(result).toBe("injected");
    expect(sandbox.window.claudeGuide).toBeTruthy();
    expect(sandbox.window.claudeGuide.version).toBe("2.2.0");
    expect(typeof sandbox.window.claudeGuide.setStep).toBe("function");
    expect(typeof sandbox.window.claudeGuide.wait).toBe("function");
    expect(typeof sandbox.window.claudeGuide.state).toBe("function");
    expect(typeof sandbox.window.claudeGuide.destroy).toBe("function");
  });

  test("is idempotent: second injection is a no-op", () => {
    const first = run(sandbox);
    const second = run(sandbox);
    expect(first).toBe("injected");
    expect(second).toBe("already-injected");
  });

  test("state() reports version, stepId, collapsed, queued, url", () => {
    run(sandbox);
    const s = sandbox.window.claudeGuide.state();
    expect(s).toMatchObject({ version: "2.2.0", stepId: null, queued: 0 });
    expect(s.url).toBe("https://example.test/page");
  });

  // Fix 1: closed shadow root, random host id.
  test("host uses a closed shadow root and a randomized id", () => {
    run(sandbox);
    const host = getHost(sandbox);
    expect(host).toBeTruthy();
    expect(host.id).not.toBe("wg-host");
    expect(host.id.indexOf("wg-host-")).toBe(0);
    expect(host._shadowOpts).toEqual({ mode: "closed" });
    expect(host.shadowRoot).toBeFalsy(); // closed: not publicly reachable
  });

  // Fix 1 (Trusted Types): **bold**/`code`/newline formatting is built from
  // text + element nodes, never an innerHTML string — no HTML injection is
  // possible and no escaping step is needed.
  test("renders bold/code/br as real nodes, never as an HTML string", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({
      id: "1",
      index: 1,
      total: 2,
      title: "Step",
      text: "<script>alert(1)</script> **bold** `code` line1\nline2",
    });
    const host = getHost(sandbox);
    const bold = findAll(host, (e) => e.tagName === "B" && e._text === "bold")[0];
    const code = findAll(host, (e) => e.tagName === "CODE" && e._text === "code")[0];
    const br = findAll(host, (e) => e.tagName === "BR");
    expect(bold).toBeTruthy();
    expect(code).toBeTruthy();
    expect(br.length).toBeGreaterThan(0);
    const raw = findAll(host, (e) => e.nodeType === 3 && String(e.textContent).indexOf("<script>") !== -1);
    expect(raw.length).toBeGreaterThan(0); // literal text node, never parsed as markup
  });

  test("wait() delivers a queued event before waiting for a new one", async () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
    expect(primary).toBeTruthy();
    primary.click();
    const ev = await sandbox.window.claudeGuide.wait(1000);
    expect(ev.type).toBe("next");
    expect(ev.stepId).toBe("1");
  });

  test("wait() times out with {type:'timeout'} when nothing happens", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const p = sb.window.claudeGuide.wait(5000);
      await vi.advanceTimersByTimeAsync(5000);
      const ev = await p;
      expect(ev).toEqual({ type: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("drops a stale click from a step that is no longer current", async () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 2, title: "T1", text: "go" });
    const host = getHost(sandbox);
    const staleBtn = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];

    // advance to step 2 before the stale button is clicked
    sandbox.window.claudeGuide.setStep({ id: "2", index: 2, total: 2, title: "T2", text: "go", done: true });

    staleBtn.click(); // click on the (now replaced) step-1 button — must be dropped
    const state = sandbox.window.claudeGuide.state();
    expect(state.queued).toBe(0);
  });

  test("never writes a secret value to storage", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({
      id: "1",
      index: 1,
      total: 1,
      title: "Token",
      text: "Paste it",
      input: { type: "secret", name: "token", label: "Token" },
    });
    const host = getHost(sandbox);
    const secretInput = findAll(host, (e) => e.type === "password")[0];
    expect(secretInput).toBeTruthy();
    secretInput.value = "sk-super-secret-value";

    const fab = findAll(host, (e) => e.className === "fab")[0];
    fab.dispatch("click", { type: "click", target: fab, detail: 0 }); // collapse — triggers saveState()

    const sessionRaw = JSON.stringify(sandbox.sessionStorage._data);
    const localRaw = JSON.stringify(sandbox.localStorage._data);
    expect(sessionRaw).not.toContain("sk-super-secret-value");
    expect(localRaw).not.toContain("sk-super-secret-value");
  });

  // Fix 2: secret values leave the panel base64-encoded (UTF-8 safe).
  test("secret submit sends a base64-encoded value with encoding:'base64'", async () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({
      id: "1",
      index: 1,
      total: 1,
      title: "Token",
      text: "Paste it",
      input: { type: "secret", name: "token" },
    });
    const host = getHost(sandbox);
    const secretInput = findAll(host, (e) => e.type === "password")[0];
    secretInput.value = "geheüim-wört-ü"; // contains umlauts
    const submitBtn = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
    submitBtn.click();
    const ev = await sandbox.window.claudeGuide.wait(1000);
    expect(ev.encoding).toBe("base64");
    expect(ev.value).not.toBe("geheüim-wört-ü");
    const decoded = decodeURIComponent(escape(Buffer.from(ev.value, "base64").toString("binary")));
    expect(decoded).toBe("geheüim-wört-ü");
  });

  test("non-secret submit carries no encoding field", async () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({
      id: "1",
      index: 1,
      total: 1,
      title: "Name",
      text: "go",
      input: { type: "text", name: "name" },
    });
    const host = getHost(sandbox);
    const submitBtn = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
    submitBtn.click();
    const ev = await sandbox.window.claudeGuide.wait(1000);
    expect(ev.encoding).toBeUndefined();
  });

  // Fix 3: storage restore is validated, never throws.
  test("corrupt localStorage pos ('null') never breaks injection", () => {
    sandbox.localStorage.setItem("__wg.pos", "null");
    const result = run(sandbox);
    expect(result).toBe("injected");
    expect(sandbox.window.claudeGuide.state().stepId).toBe(null);
  });

  test("bogus sessionStorage step (options as a string) is discarded", () => {
    sandbox.sessionStorage.setItem(
      "__wg",
      JSON.stringify({
        step: {
          id: "1",
          index: 1,
          total: 1,
          title: "T",
          text: "go",
          input: { type: "choice", name: "n", options: "x" },
        },
        collapsed: false,
        ts: Date.now(),
      })
    );
    run(sandbox);
    expect(sandbox.window.claudeGuide.state().stepId).toBe(null);
  });

  test("a step older than 30 minutes is discarded", () => {
    sandbox.sessionStorage.setItem(
      "__wg",
      JSON.stringify({
        step: { id: "1", index: 1, total: 1, title: "T", text: "go" },
        collapsed: false,
        ts: Date.now() - 31 * 60 * 1000,
      })
    );
    run(sandbox);
    expect(sandbox.window.claudeGuide.state().stepId).toBe(null);
  });

  test("a valid, recent step is restored", () => {
    sandbox.sessionStorage.setItem(
      "__wg",
      JSON.stringify({
        step: { id: "1", index: 1, total: 2, title: "T", text: "go" },
        collapsed: false,
        ts: Date.now(),
      })
    );
    run(sandbox);
    expect(sandbox.window.claudeGuide.state().stepId).toBe("1");
  });

  // Fix 4: stale "Warte auf Claude…" recovery.
  // #513: heartbeat replaces the old 45s "Keine Antwort" guess. The event is
  // queued (and now sessionStorage-backed), so the UI stays disabled — no
  // false invitation to resubmit — but the label distinguishes "Claude simply
  // isn't polling right now" from a lost event.
  test("shows the heartbeat message after 45s without a poll, without re-enabling buttons", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
      primary.click();
      expect(primary.disabled).toBe(true);
      await vi.advanceTimersByTimeAsync(47000); // past a 2s heartbeat tick beyond the 45s stale mark
      expect(primary.disabled).toBe(true);
      const label = findAll(host, (e) => e._text === "Claude hört gerade nicht zu — schreib im Chat „weiter“.")[0];
      expect(label).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  // #748: no live waiter at click time -> "nicht zu" at once, event stays queued.
  test("click without a live waiter shows 'nicht zu' at once and keeps the event queued", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      await vi.advanceTimersByTimeAsync(31000); // no poll for longer than the 30 s gap
      findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0].click();
      await vi.advanceTimersByTimeAsync(2500); // one heartbeat tick, far below 45 s
      expect(findAll(host, (e) => /hört gerade nicht zu/.test(e._text || ""))[0]).toBeTruthy();
      expect(sb.window.claudeGuide.state().queued).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // #748 review: a click in the normal gap between two wait() polls (model
  // working, hidden mode's 25 s pause) is picked up by the next poll — no "nicht zu".
  test("click in the gap right after a poll ended never shows 'nicht zu'", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      await vi.advanceTimersByTimeAsync(40000);
      const poll = sb.window.claudeGuide.wait(1000);
      await vi.advanceTimersByTimeAsync(1100);
      await poll; // the poll ended without an event — the gap starts now
      findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0].click();
      await vi.advanceTimersByTimeAsync(2500);
      expect(findAll(host, (e) => /hört gerade nicht zu/.test(e._text || ""))[0]).toBeFalsy();
      expect(sb.window.claudeGuide.state().queued).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("click with a live waiter shows 'Gesendet', never 'nicht zu'", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      const pending = sb.window.claudeGuide.wait(30000);
      findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0].click();
      await vi.advanceTimersByTimeAsync(2500);
      expect((await pending).type).toBe("next");
      expect(findAll(host, (e) => /hört gerade nicht zu/.test(e._text || ""))[0]).toBeFalsy();
      expect(findAll(host, (e) => /Gesendet/.test(e._text || ""))[0]).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  // #530 Fix 8: a click that reached Claude (delivered, not queued) and gets
  // no new setStep/wait for 90s switches to a distinct "braucht länger"
  // message — never the "not listening" one, which only concerns an
  // undelivered click.
  test("shows the 'braucht länger' message 90s after a delivered click with no follow-up wait()", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      const pending = sb.window.claudeGuide.wait(30000); // Claude is listening
      findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0].click();
      expect((await pending).type).toBe("next"); // delivered — Claude has it now
      await vi.advanceTimersByTimeAsync(93000); // past a 2s heartbeat tick beyond the 90s stale mark
      const label = findAll(host, (e) => /braucht länger/.test(e._text || ""))[0];
      expect(label).toBeTruthy();
      expect(findAll(host, (e) => /hört gerade nicht zu/.test(e._text || ""))[0]).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  // AUD-C038: a click delivered to a live wait() means Claude has it and is
  // working — never "Claude hört gerade nicht zu", however long that takes.
  test("no 'not listening' message after an event reached a live wait()", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      const pending = sb.window.claudeGuide.wait(30000);
      await vi.advanceTimersByTimeAsync(20000); // a normal long-poll, 20 s in
      findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0].click();
      expect((await pending).type).toBe("next");
      await vi.advanceTimersByTimeAsync(30000); // Claude authors the next step
      expect(findAll(host, (e) => e._text === "Gesendet – Claude prüft den Schritt …")[0]).toBeTruthy();
      expect(findAll(host, (e) => /hört gerade nicht zu/.test(e._text || ""))[0]).toBeFalsy();
    } finally {
      vi.useRealTimers();
    }
  });

  // #513: every wait() call is a poll — it resets the heartbeat's staleness
  // clock even when it immediately resolves from the persisted queue.
  test("wait() resets the heartbeat clock (a poll is a poll, even a queued one)", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
      const host = getHost(sb);
      const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
      primary.click();
      await sb.window.claudeGuide.wait(1000); // resolves immediately from the queue, still a poll
      await vi.advanceTimersByTimeAsync(2000);
      const label = findAll(host, (e) => e._text === "Gesendet – Claude prüft den Schritt …")[0];
      expect(label).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  // #513: a queued event is persisted so a reload doesn't drop it.
  test("persists a queued event in sessionStorage and restores it on re-injection", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
    primary.click();
    expect(sandbox.window.claudeGuide.state().queued).toBe(1);
    expect(sandbox.sessionStorage._data["__wg.queue"]).toBeTruthy();

    // Simulate a reload: a fresh JS context reading the SAME sessionStorage
    // (destroy() is never called on reload — the old context is just gone).
    const sb2 = makeSandbox();
    sb2.sessionStorage._data["__wg.queue"] = sandbox.sessionStorage._data["__wg.queue"];
    sb2.sessionStorage._data.__wg = sandbox.sessionStorage._data.__wg;
    run(sb2);
    expect(sb2.window.claudeGuide.state().queued).toBe(1);
  });

  // #513: the FAB carries a visible glyph, not just the step badge. Fix 1:
  // built with createElementNS, never an innerHTML SVG string.
  test("the FAB has an icon glyph, not an empty circle", () => {
    run(sandbox);
    const host = getHost(sandbox);
    const svg = findAll(host, (e) => e.tagName === "SVG")[0];
    expect(svg).toBeTruthy();
    expect(findAll(host, (e) => e.tagName === "CIRCLE").length).toBe(1);
  });

  // Fix 5 / #529: a new wait() call supersedes an older, still-registered
  // pendingWaiter with {type:"superseded"} instead of leaving it live (the
  // protocol never runs two wait()s from one live loop, so a second call
  // proves the first one's caller has moved on).
  test("a new wait() supersedes an older pendingWaiter instead of leaving it live", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });

      const waitA = sb.window.claudeGuide.wait(60000);
      const waitB = sb.window.claudeGuide.wait(60000);

      const evA = await waitA;
      expect(evA).toEqual({ type: "superseded" });

      const host = getHost(sb);
      const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
      primary.click();
      const evB = await waitB;
      expect(evB.type).toBe("next");
    } finally {
      vi.useRealTimers();
    }
  });

  // #529: an event handed to a waiter must survive the waiter's caller dying.
  // Hidden tab -> wait() -> the caller (a CDP eval with its own ~45s hard
  // limit) abandons it without the page ever knowing -> the user emits
  // "next" while that waiter is still registered but stale -> a LATER wait()
  // call must still return the event, not lose it to the dead waiter.
  test("hidden tab: an abandoned wait()'s event survives for a later wait()", async () => {
    vi.useFakeTimers();
    try {
      const sb = makeSandbox({
        setTimeoutFn: (...a) => setTimeout(...a),
        clearTimeoutFn: (...a) => clearTimeout(...a),
      });
      sb.document.hidden = true;
      run(sb);
      sb.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });

      const waitA = sb.window.claudeGuide.wait(30000); // caller abandons this — never awaited
      void waitA;

      // The CDP hard limit elapses while the tab stays hidden; no page timer
      // ever armed (document.hidden), so nothing here resolves waitA.
      await vi.advanceTimersByTimeAsync(44000);
      expect(sb.window.claudeGuide.state().pendingWaiter).toBe(true);

      const host = getHost(sb);
      const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
      primary.click(); // user emits "next" — must not be swallowed by the dead waiter

      expect(sb.window.claudeGuide.state().queued).toBe(1);

      const evB = await sb.window.claudeGuide.wait(1000); // a later wait() call
      expect(evB.type).toBe("next");
      expect(sb.window.claudeGuide.state().queued).toBe(0);
      expect(sb.window.claudeGuide.state().pendingWaiter).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // #529: wait(0) is the "drain" call SKILL.md 5c runs after a CDP timeout —
  // it must resolve immediately even in a hidden tab, never wait for a
  // visibilitychange that may not come for minutes.
  test("wait(0) resolves immediately in a hidden tab, queued event or not", async () => {
    run(sandbox);
    sandbox.document.hidden = true;
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });

    const emptyDrain = await sandbox.window.claudeGuide.wait(0);
    expect(emptyDrain).toEqual({ type: "timeout" });

    const host = getHost(sandbox);
    const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
    primary.click();
    const drained = await sandbox.window.claudeGuide.wait(0);
    expect(drained.type).toBe("next");
  });

  // #529: state() exposes pendingWaiter and lastDeliveredId for the skill to
  // detect and drain a stranded event.
  test("state() exposes pendingWaiter and lastDeliveredId", async () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    expect(sandbox.window.claudeGuide.state().pendingWaiter).toBe(false);
    expect(sandbox.window.claudeGuide.state().lastDeliveredId).toBe(null);

    const host = getHost(sandbox);
    const primary = findAll(host, (e) => e.tagName === "BUTTON" && e.textContent === "Weiter")[0];
    primary.click();
    const ev = await sandbox.window.claudeGuide.wait(1000);
    expect(sandbox.window.claudeGuide.state().lastDeliveredId).toBe(ev.id);
  });

  // Fix 6: the abort confirmation (header × layer) closes on a collapse and
  // never fires by itself.
  test("collapsing closes an open abort confirmation without sending", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    const confirmLayer = () => findAll(getHost(sandbox), (e) => e.className === "confirm")[0];
    findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide abbrechen")[0].click();
    expect(confirmLayer()).toBeTruthy();

    const fab = findAll(host, (e) => e.className === "fab")[0];
    fab.dispatch("click", { type: "click", target: fab, detail: 0 }); // collapse
    fab.dispatch("click", { type: "click", target: fab, detail: 0 }); // expand again
    expect(confirmLayer()).toBeUndefined();
    expect(sandbox.window.claudeGuide.state().queued).toBe(0);
  });

  // #910: plain-HTTP pages have no navigator.clipboard.
  test("copy chip falls back to execCommand when navigator.clipboard is missing", () => {
    delete sandbox.navigator.clipboard;
    sandbox.document.execCommand = vi.fn(() => true);
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go", copy: [{ value: "abc" }] });
    const host = getHost(sandbox);
    const copyBtn = findAll(host, (e) => e.tagName === "BUTTON" && e._text.indexOf("Kopieren") !== -1)[0];
    copyBtn.click();
    expect(sandbox.document.execCommand).toHaveBeenCalledWith("copy");
    expect(copyBtn.textContent).toBe("Kopiert!");
  });

  // #514: location block, copy chips, checklist.
  test("renders a location block, copy chips with a working clipboard button, and a checklist", async () => {
    sandbox.navigator.clipboard.writeText = vi.fn(() => Promise.resolve());
    run(sandbox);
    sandbox.window.claudeGuide.setStep({
      id: "1", index: 1, total: 1, title: "T", text: "go",
      location: "Account API tokens → Create Token",
      copy: [{ label: "Token name", value: "web-guide-test" }],
      checklist: ["Scope contents:read gesetzt", "Ablaufdatum gewählt"],
    });
    const host = getHost(sandbox);

    const loc = findAll(host, (e) => e._text && e._text.indexOf("Account API tokens") !== -1)[0];
    expect(loc).toBeTruthy();

    const chipCode = findAll(host, (e) => e.tagName === "CODE" && e._text === "web-guide-test")[0];
    expect(chipCode).toBeTruthy();
    const copyBtn = findAll(host, (e) => e.tagName === "BUTTON" && e._text.indexOf("Kopieren") !== -1)[0];
    copyBtn.click();
    expect(sandbox.navigator.clipboard.writeText).toHaveBeenCalledWith("web-guide-test");
    await Promise.resolve();
    expect(copyBtn.textContent).toBe("Kopiert!");

    const checklistItems = findAll(host, (e) => e.tagName === "LI");
    expect(checklistItems.length).toBe(2);
    const checkboxes = findAll(host, (e) => e.type === "checkbox");
    expect(checkboxes.length).toBe(2);
  });

  // #514: a step without the optional fields renders exactly as before.
  test("location/copy/checklist are optional — a plain step renders unchanged", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    expect(findAll(host, (e) => e.className === "loc").length).toBe(0);
    expect(findAll(host, (e) => e.className === "copylist").length).toBe(0);
    expect(findAll(host, (e) => e.className === "checklist").length).toBe(0);
  });

  // #514: a malformed checklist (outside 2-4 items) is rejected by sanitizeStep
  // when restored from storage — same defensive posture as every other field.
  test("a checklist outside 2-4 items is discarded on restore", () => {
    sandbox.sessionStorage.setItem(
      "__wg",
      JSON.stringify({
        step: { id: "1", index: 1, total: 1, title: "T", text: "go", checklist: ["only one"] },
        collapsed: false,
        ts: Date.now(),
      })
    );
    run(sandbox);
    expect(sandbox.window.claudeGuide.state().stepId).toBe(null);
  });

  // #516: a pointerdown that starts on the collapse button must not arm the
  // header's drag/pointer-capture — capturing on the header would route the
  // matching click away from the button in a real browser.
  test("pointerdown on the header × skips setPointerCapture on the draggable header", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    const collapseBtn = findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide abbrechen")[0];
    const head = collapseBtn.parentNode;

    head.dispatch("pointerdown", {
      type: "pointerdown", pointerId: 1, clientX: 0, clientY: 0,
      target: collapseBtn, composedPath: () => [collapseBtn, head],
    });
    expect(head._pointerCaptures).toEqual([]);
    head.dispatch("pointerup", { type: "pointerup", pointerId: 1, target: collapseBtn, composedPath: () => [collapseBtn, head] });

    // Real pointerdown/pointerup + click on the button itself (not a synthetic
    // el.click() bypassing pointer events) must still open the abort confirm.
    collapseBtn.dispatch("pointerdown", { type: "pointerdown", pointerId: 2, target: collapseBtn, composedPath: () => [collapseBtn] });
    collapseBtn.dispatch("pointerup", { type: "pointerup", pointerId: 2, target: collapseBtn, composedPath: () => [collapseBtn] });
    collapseBtn.dispatch("click", { type: "click", target: collapseBtn });

    expect(findAll(getHost(sandbox), (e) => e.className === "confirm")[0]).toBeTruthy();

    // Dragging the header itself (pointerdown target = head) still arms capture.
    head.dispatch("pointerdown", { type: "pointerdown", pointerId: 3, clientX: 0, clientY: 0, target: head, composedPath: () => [head] });
    expect(head._pointerCaptures).toEqual([3]);
  });

  // #507: a corrective/re-sent step must not pull focus out of a page field
  // the user is actively typing into.
  test("setStep does not steal focus when a page field outside the overlay is focused", () => {
    run(sandbox);
    const pageInput = sandbox.document.createElement("input");
    sandbox.document.activeElement = pageInput;

    sandbox.window.claudeGuide.setStep({
      id: "1", index: 1, total: 1, title: "T", text: "go",
      input: { type: "text", name: "n" },
    });

    const host = getHost(sandbox);
    const overlayInput = findAll(host, (e) => e.tagName === "INPUT")[0];
    expect(overlayInput._focusCalled).toBeFalsy();
    expect(pageInput._focusCalled).toBeFalsy(); // untouched, still holds focus

    // Once nothing on the page holds focus (activeElement is body/null), a
    // NEW step may focus the panel again.
    sandbox.document.activeElement = null;
    sandbox.window.claudeGuide.setStep({
      id: "2", index: 2, total: 1, title: "T2", text: "go",
      input: { type: "text", name: "n" },
    });
    const overlayInput2 = findAll(getHost(sandbox), (e) => e.tagName === "INPUT")[0];
    expect(overlayInput2._focusCalled).toBe(true);
  });

  // #507: re-sending the same step id must neither re-expand a collapsed
  // panel nor steal focus, even when the page has no active element.
  test("a same-id re-send does not steal focus even when the page is idle", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({
      id: "1", index: 1, total: 1, title: "T", text: "go",
      input: { type: "text", name: "n" },
    });
    const firstInput = findAll(getHost(sandbox), (e) => e.tagName === "INPUT")[0];
    expect(firstInput._focusCalled).toBe(true);

    sandbox.window.claudeGuide.setStep({
      id: "1", index: 1, total: 1, title: "T", text: "go, edited",
      input: { type: "text", name: "n" },
    });
    const secondInput = findAll(getHost(sandbox), (e) => e.tagName === "INPUT")[0];
    expect(secondInput._focusCalled).toBeFalsy();
  });

  // #516: re-sending / re-injecting the same step id must not force the
  // panel open again once the user collapsed it.
  test("setStep keeps the user's collapsed state when the step id is unchanged", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 2, title: "T1", text: "go" });
    expect(sandbox.window.claudeGuide.state().collapsed).toBe(false);

    const host = getHost(sandbox);
    const fab = findAll(host, (e) => e.className === "fab")[0];
    fab.dispatch("click", { type: "click", target: fab, detail: 0 });
    expect(sandbox.window.claudeGuide.state().collapsed).toBe(true);

    // Same id re-sent (re-send / re-inject) — stays collapsed.
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 2, title: "T1", text: "go, edited" });
    expect(sandbox.window.claudeGuide.state().collapsed).toBe(true);

    // A genuinely new step opens the panel again.
    sandbox.window.claudeGuide.setStep({ id: "2", index: 2, total: 2, title: "T2", text: "go" });
    expect(sandbox.window.claudeGuide.state().collapsed).toBe(false);
  });

  // Fix 7: capture-phase key isolation.
  test("stops keydown at the window capture phase when it targets the host", () => {
    run(sandbox);
    let sawIt = false;
    const composedPath = () => [getHost(sandbox)];
    const evt = {
      key: "a",
      composedPath,
      stopPropagation() { sawIt = true; },
    };
    sandbox.window._dispatch("keydown", true, evt);
    expect(sawIt).toBe(true);
  });

  test("does not stop propagation for events outside the host", () => {
    run(sandbox);
    let sawIt = false;
    const evt = {
      key: "a",
      composedPath: () => [{ id: "some-other-element" }],
      stopPropagation() { sawIt = true; },
    };
    sandbox.window._dispatch("keydown", true, evt);
    expect(sawIt).toBe(false);
  });

  // Fix 8: destroy() removes window/document listeners it added and clears timers.
  test("destroy() removes the host, the global, and all window listeners", () => {
    run(sandbox);
    expect(sandbox.window._listenerCount("resize", false)).toBeGreaterThan(0);
    expect(sandbox.window._listenerCount("keydown", true)).toBeGreaterThan(0);

    sandbox.window.claudeGuide.destroy();

    // AUD-C007: the global is non-configurable now — destroy() unmounts it.
    expect(sandbox.window.claudeGuide.state().destroyed).toBe(true);
    expect(getHost(sandbox)).toBeUndefined();
    expect(sandbox.window._listenerCount("resize", false)).toBe(0);
    expect(sandbox.window._listenerCount("keydown", true)).toBe(0);
    expect(sandbox.window._listenerCount("keypress", true)).toBe(0);
    expect(sandbox.window._listenerCount("keyup", true)).toBe(0);
  });
});

// #516: "Guide ausblenden" shrinks the FAB to a small edge tab without
// aborting the guide; clicking the tab (or Escape) restores it.
describe("web-guide-overlay — edge tab (#516)", () => {
  let sandbox;

  beforeEach(() => {
    sandbox = makeSandbox();
  });

  test("clicking 'Guide ausblenden' hides the FAB/panel and shows the edge tab", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    const edgeBtn = findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0];
    expect(edgeBtn).toBeTruthy();
    edgeBtn.click();

    expect(sandbox.window.claudeGuide.state().edgeTab).toBe(true);
    const fab = findAll(host, (e) => e.className === "fab")[0];
    const panel = findAll(host, (e) => e.className === "panel")[0];
    expect(fab.style.display).toBe("none");
    expect(panel.style.display).toBe("none");
    const edgeTab = findAll(host, (e) => e.className === "edgetab")[0];
    expect(edgeTab.style.display).toBe("flex");
  });

  test("clicking the edge tab restores the FAB/panel without aborting the guide", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0].click();

    const edgeTab = findAll(host, (e) => e.className === "edgetab")[0];
    edgeTab.click();

    expect(sandbox.window.claudeGuide.state().edgeTab).toBe(false);
    expect(sandbox.window.claudeGuide.state().stepId).toBe("1"); // guide still running
    const fab = findAll(getHost(sandbox), (e) => e.className === "fab")[0];
    expect(fab.style.display).toBe("flex");
  });

  test("Escape restores from the edge tab, same as clicking it", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0].click();
    expect(sandbox.window.claudeGuide.state().edgeTab).toBe(true);

    host.dispatch("keydown", { type: "keydown", key: "Escape", stopPropagation() {} });
    expect(sandbox.window.claudeGuide.state().edgeTab).toBe(false);
  });

  test("the edge tab is accessible: a native button with an aria-label", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0].click();
    const edgeTab = findAll(host, (e) => e.className === "edgetab")[0];
    expect(edgeTab.tagName).toBe("BUTTON");
    expect(edgeTab.getAttribute("aria-label")).toMatch(/wieder anzeigen/);
    // the hotkey is surfaced in the control itself (ui-defaults.md R4b — a
    // bound element names its key to assistive tech)
    expect(edgeTab.getAttribute("aria-label")).toMatch(/Esc/);
  });

  test("edgeTab state persists in sessionStorage and restores on re-injection, like collapsed", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0].click();
    expect(sandbox.sessionStorage._data.__wg).toContain('"edgeTab":true');

    const sb2 = makeSandbox();
    sb2.sessionStorage._data.__wg = sandbox.sessionStorage._data.__wg;
    run(sb2);
    expect(sb2.window.claudeGuide.state().edgeTab).toBe(true);
    const fab2 = findAll(getHost(sb2), (e) => e.className === "fab")[0];
    expect(fab2.style.display).toBe("none");
  });

  test("docks to the nearest edge — bottom-right FAB position docks right", () => {
    run(sandbox);
    // default pos = { right: 24, bottom: 24 } on a 1280x800 viewport: the FAB
    // sits close to both the right and bottom edges; "right" wins the tie.
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    const host = getHost(sandbox);
    findAll(host, (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0].click();
    const edgeTab = findAll(host, (e) => e.className === "edgetab")[0];
    expect(edgeTab.style.right).toBe("0px");
    expect(edgeTab.style.left).toBe("");
  });

  test("docks to the nearest edge — a FAB near the top-left docks to the top", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 1, title: "T", text: "go" });
    // Drag the FAB near the top-left corner: pos.right/bottom are measured
    // from the right/bottom edges, so a large right+bottom means top-left.
    const host = getHost(sandbox);
    const fab = findAll(host, (e) => e.className === "fab")[0];
    fab.dispatch("pointerdown", { type: "pointerdown", pointerId: 1, clientX: 0, clientY: 0, target: fab, composedPath: () => [fab] });
    fab.dispatch("pointermove", { type: "pointermove", clientX: -1148, clientY: -728 }); // right:1200 bottom:750 (clamped)
    fab.dispatch("pointerup", { type: "pointerup", pointerId: 1, target: fab, composedPath: () => [fab] });

    findAll(getHost(sandbox), (e) => e.getAttribute && e.getAttribute("aria-label") === "Guide ausblenden")[0].click();
    const edgeTab = findAll(getHost(sandbox), (e) => e.className === "edgetab")[0];
    expect(edgeTab.style.top).toBe("0px");
  });
});

// #608: sessionStorage is per origin, so an inject on a new origin restores
// nothing. The FAB must stay visible as a loading marker until setStep().
describe("web-guide-overlay — loading FAB without a step (#608)", () => {
  let sandbox;

  beforeEach(() => {
    sandbox = makeSandbox();
  });

  test("a fresh inject with nothing to restore shows the FAB in its loading state, panel hidden", () => {
    run(sandbox);
    expect(sandbox.window.claudeGuide.state().stepId).toBeNull();
    const host = getHost(sandbox);
    const fab = findAll(host, (e) => e.className === "fab")[0];
    const panel = findAll(host, (e) => e.className === "panel")[0];
    const tip = findAll(host, (e) => e.className === "tip")[0];
    expect(fab.style.display).toBe("flex");
    expect(fab.getAttribute("aria-label")).toBe("Claude lädt den nächsten Schritt …");
    expect(sandbox.window.claudeGuide.state().collapsed).toBe(true);
    expect(tip.textContent).toBe("Claude lädt den nächsten Schritt …");
    expect(panel.style.display).toBe("none");
  });

  test("activating the loading FAB does not expand an empty panel", () => {
    run(sandbox);
    const host = getHost(sandbox);
    const fab = findAll(host, (e) => e.className === "fab")[0];
    fab.dispatch("click", { type: "click", detail: 0 });
    const panel = findAll(getHost(sandbox), (e) => e.className === "panel")[0];
    expect(panel.style.display).toBe("none");
    expect(sandbox.window.claudeGuide.state().collapsed).toBe(true);
  });

  test("setStep() after the loading state renders the step normally", () => {
    run(sandbox);
    sandbox.window.claudeGuide.setStep({ id: "1", index: 1, total: 2, title: "T", text: "go" });
    const host = getHost(sandbox);
    const fab = findAll(host, (e) => e.className === "fab")[0];
    const tip = findAll(host, (e) => e.className === "tip")[0];
    expect(fab.style.display).toBe("flex");
    expect(fab.getAttribute("aria-label")).toBe("Claude Guide");
    expect(fab.style.opacity).toBe("");
    expect(tip.textContent).toBe("Claude Guide – Schritt anzeigen");
  });
});

describe("web-guide-overlay — app-styled FAB tooltip (ui-defaults.md R0/R1)", () => {
  test("the FAB has no native title, but a role=tooltip bubble in the overlay's own style", () => {
    expect(SRC).not.toMatch(/(?<!document)\.title\s*=(?!=)/);
    expect(SRC).not.toMatch(/setAttribute\("title"/);
    expect(SRC).toMatch(/fabTip\.setAttribute\("role", "tooltip"\)/);
    expect(SRC, "Label tier: the tip is the FAB's only visible name").toMatch(/setTimeout\(showFabTip, 500\)/);
    expect(SRC, "in the overlay's own dark look").toMatch(/\.tip\{[^}]*background:#111c37/);
  });

  test("the scrolling panel wears the overlay's scrollbar skin (ui-defaults.md R5)", () => {
    expect(SRC).toMatch(/scrollbar-width:thin;scrollbar-color:#38558c transparent/);
    expect(SRC, "WebKit fallback").toMatch(/\.panel::-webkit-scrollbar-thumb\{background:#38558c/);
    expect(SRC, "native parts follow the one dark look").toMatch(/color-scheme:dark!important/);
    expect(SRC, "one look in every scheme").not.toMatch(/prefers-color-scheme/);
  });

  // #514: light text on a light background made a copy chip's value near-invisible.
  test("text and its backgrounds keep a contrast of 4.5:1 or more", () => {
    const lum = (hex) => {
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const contrast = (x, y) => { const [h, l] = [lum(x), lum(y)].sort((m, n) => n - m); return (h + 0.05) / (l + 0.05); };
    const ink = /--ink:(#\w{6})/.exec(SRC)[1], dim = /--dim:(#\w{6})/.exec(SRC)[1], deep = /--deep:(#\w{6})/.exec(SRC)[1];
    for (const [text, ground] of [[ink, deep], [dim, deep], [ink, "#111c37"], ["#8fa3ca", "#0b1428"], ["#ffffff", "#1d5fd8"], ["#ffffff", "#0e7490"], ["#ffffff", "#0f766e"], ["#67e8f9", deep], ["#6ea8ff", deep]]) {
      expect(contrast(text, ground), `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });
});
