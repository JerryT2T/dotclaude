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
