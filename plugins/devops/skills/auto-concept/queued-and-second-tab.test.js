import { describe, test, expect } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { build } from "../../scripts/build-concept-fixture.js";

// Two defects seen in a real browser, on the page with every script running:
// 1. a submit with the bridge away raised its "sent on reconnect" note inside
//    #panel-submitted, which is never painted, while the page said "Rethinking";
// 2. two tabs of one page: the tab that saved last wrote its old choices over
//    the ones just made in the other tab.
const TIMEOUT = 120_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const HTML = build({ rounds: 1, entries: 3, mode: "decision", mapping: false, locale: "de", designs: 1, out: "" });

async function boot(fetchFn) {
  const vc = new VirtualConsole();
  const { window } = new JSDOM(HTML, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/p.html", virtualConsole: vc,
    beforeParse(w) {
      w.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c) };
      w.fetch = fetchFn;
      w.confirm = () => true;
    },
  });
  if (window.document.readyState !== "complete") await new Promise((r) => window.addEventListener("load", r));
  await wait(20);
  return window;
}

describe("a submit the bridge never got", () => {
  test("the note is painted and nobody is said to be thinking; a 409 on the retry hands the panel back", async () => {
    let answer = null;
    const w = await boot((url, init) => (answer && init && init.method === "POST" && url === "/decisions"
      ? Promise.resolve({ ok: false, status: answer, json: async () => ({}) }) : Promise.reject(new Error("down"))));
    const d = w.document;
    d.getElementById("submit-iterate-btn").click();
    await wait(30);
    const strip = d.querySelector(".submit-warning");
    expect(strip.textContent).toMatch(/nicht erreichbar/);
    for (let n = strip; n && n !== d.body; n = n.parentElement) expect(w.getComputedStyle(n).display, n.id).not.toBe("none");
    expect(d.getElementById("connection-status").textContent).not.toMatch(/überdenkt/);
    expect(d.querySelector(".jr-round-run .jr-count").textContent).toMatch(/^0\//);

    answer = 409;
    await w.retryPendingSubmission();
    expect(d.body.classList.contains("concept-submitted")).toBe(false);
    expect(d.querySelectorAll(".submit-warning").length).toBe(1);
    expect(d.querySelector("#panel-ready .submit-warning").textContent).toMatch(/nichts weiter gesendet/);
  }, TIMEOUT);
});

describe("the same page open in a second tab", () => {
  test("a choice and a note made there survive the next save here", async () => {
    const w = await boot(() => Promise.reject(new Error("down")));
    const d = w.document;
    const live = d.querySelector("section[data-iteration][data-active]");
    const off = live.querySelector('input[type="radio"]:not(:checked)');
    const note = live.querySelector("textarea[data-comment]");
    off.dataset.touched = "true";
    w.saveState();
    const key = Object.keys(w.localStorage).find((k) => k.startsWith("concept-state-") && !/archive|pending/.test(k));
    const blob = JSON.parse(w.localStorage.getItem(key));
    live.querySelectorAll(`input[name="${off.name}"]`).forEach((r) => { blob[`input:i1:${r.name}:${r.value}`] = r === off; });
    blob["text:i1:" + (note.id || note.dataset.comment)] = "aus Tab 2";
    w.localStorage.setItem(key, JSON.stringify(blob));                      // the other tab saved
    w.dispatchEvent(new w.StorageEvent("storage", { key, newValue: JSON.stringify(blob) }));
    expect(off.checked).toBe(true);
    expect(note.value).toBe("aus Tab 2");
    w.saveState();
    const after = JSON.parse(w.localStorage.getItem(key));
    expect(after[`input:i1:${off.name}:${off.value}`]).toBe(true);
  }, TIMEOUT);
});

describe("a sent round nobody will pick up", () => {
  test("the closed panel's toast says to write in the chat, and the long text is never cut", async () => {
    const w = await boot((url, init) => Promise.resolve({
      ok: true, status: 200, text: async () => "", json: async () => (/heartbeat/.test(url)
        ? { server_ts: Date.now(), claude_ts: Date.now(), owner_gone: true }
        : init && init.method === "POST" ? { ok: true, durable: true } : { counter: 0 }),
    }));
    const d = w.document;
    d.getElementById("submit-iterate-btn").click();
    await wait(30);
    w.eval("_ownerGone = true");
    w.renderPanelStatus();
    const note = d.querySelector("#submitted-toast .jr-float");
    expect(note.hidden).toBe(false);
    expect(note.textContent).toMatch(/schreib „weiter“ im Chat/);
    expect(w.getComputedStyle(d.querySelector("#connection-status .conn-label")).whiteSpace).toBe("normal");
  }, TIMEOUT);
});

describe("the unchanged-submit question in a frame without dialogs", () => {
  test("asks on the page and the second click sends", async () => {
    const posts = [];
    const w = await boot((url, init) => {
      if (init && init.method === "POST" && url === "/decisions") posts.push(JSON.parse(init.body));
      return Promise.resolve({ ok: true, status: 200, text: async () => "", json: async () => ({ ok: true, durable: true }) });
    });
    w.confirm = () => false;                                   // what a sandboxed frame answers, at once
    const btn = w.document.getElementById("submit-iterate-btn");
    btn.click();
    await wait(20);
    expect(posts).toHaveLength(0);
    expect(w.document.querySelector("#panel-ready .submit-warning").textContent).toMatch(/Nochmal/);
    expect(w.document.body.classList.contains("panel-open")).toBe(true);
    w.eval("_userInteracted = true");                          // a real second click counts as one
    btn.click();
    await wait(20);
    expect(posts).toHaveLength(1);
    expect(w.document.querySelector(".submit-warning")).toBeNull();
  }, TIMEOUT);
});

describe("an artifact copy: no bridge, but a store", () => {
  test("says saved instead of connecting for ever, and never that the connection is lost", async () => {
    const w = await boot(() => Promise.reject(new Error("no bridge on this host")));
    w.__conceptStored = true;
    w.eval("_draftPhase = 'saved'; _unreachableSince = Date.now() - 3600000");
    w.checkClaudeConnection();
    const line = () => w.document.getElementById("connection-status").textContent.replace(/\s+/g, " ");
    expect(line()).toMatch(/Du bist dran\s*gespeichert/);
    w.eval("_submittedAt = Date.now(); _submittedAction = 'iterate'");
    w.checkClaudeConnection();
    expect(line()).toMatch(/überdenkt\s*gespeichert/);
  }, TIMEOUT);
});

describe("an artifact copy without its store", () => {
  for (const [name, reply] of [
    ["the wrapper answers 507", () => Promise.resolve({ ok: false, status: 507, json: async () => ({ durable: false }) })],
    ["the request never gets out", () => Promise.reject(new Error("blocked"))],
  ]) test(name + ": says it cannot send, never to send again or to wait", async () => {
    const w = await boot(reply);
    w.__conceptNoStore = true;
    w.checkClaudeConnection();
    expect(w.document.getElementById("connection-status").textContent).toMatch(/nur in diesem Browser gespeichert/);
    w.document.getElementById("submit-iterate-btn").click();
    await wait(30);
    const text = w.document.querySelector("#panel-ready .submit-warning").textContent;
    expect(text).toMatch(/kann hier nichts absenden/);
    expect(text).not.toMatch(/erneut absenden|Reconnect/);
    expect(w.document.body.classList.contains("concept-submitted")).toBe(false);
  }, TIMEOUT);
});
