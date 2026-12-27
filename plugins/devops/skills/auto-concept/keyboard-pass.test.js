import { describe, test, expect } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import conceptBuild from "../../scripts/concept-build.js";
import { build } from "../../scripts/build-concept-fixture.js";
import { readTemplates } from "./templates-source.js";

// Seen in Chromium while walking the pages with Tab and Escape: opening the
// panel left focus on the faded-out button, Tab then ran over controls behind
// the backdrop, Escape dropped focus to the top of the page, and the slider and
// the note pins had no usable name. The bubble case is the 390 px phone: a
// bubble on the left of its pin stood 8 px outside the screen.
const TIMEOUT = 120_000;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot(html, rect) {
  const { window } = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/p.html", virtualConsole: new VirtualConsole(),
    beforeParse(w) {
      w.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c) };
      w.fetch = () => Promise.reject(new Error("down"));
      w.Element.prototype.getClientRects = function () {
        for (let e = this; e; e = e.parentElement) if (w.getComputedStyle(e).display === "none") return [];
        return [{}];
      };
      if (rect) w.Element.prototype.getBoundingClientRect = rect;
    },
  });
  if (window.document.readyState !== "complete") await new Promise((r) => window.addEventListener("load", r));
  await wait(50);
  return window;
}
const key = (w, el, k, more = {}) => {
  const e = new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...more });
  el.dispatchEvent(e);
  return e;
};

describe("the panel with the keyboard", () => {
  test("takes focus when its button opens it, keeps Tab inside, gives focus back on close", async () => {
    const w = await boot(build({ rounds: 1, entries: 3, mode: "decision", mapping: false, locale: "de", designs: 1, out: "" }));
    const d = w.document, toggle = d.getElementById("panel-toggle"), panel = d.getElementById("decision-panel");
    toggle.focus();
    toggle.click();
    expect(d.activeElement.id).toBe("panel-close");
    const seen = new Set();
    for (const el of panel.querySelectorAll("button, a[href], input, textarea")) {
      if (el.disabled || el.tabIndex < 0) continue;
      el.focus();
      if (d.activeElement === el && key(w, el, "Tab").defaultPrevented) seen.add(d.activeElement);
    }
    expect(seen.size, "the last control wraps").toBe(1);
    const first = [...seen][0];
    expect(panel.contains(first)).toBe(true);
    first.focus();
    expect(key(w, first, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(panel.contains(d.activeElement)).toBe(true);
    w.closePanel();
    expect(d.activeElement).toBe(toggle);
  }, TIMEOUT);
});

describe("names and focus marks", () => {
  test("the slider of an analysis is named after its question; the note field shows focus", async () => {
    const live = `<section data-iteration="1" data-iteration-template="decision" data-analysis="full" id="iter-1">
<section id="brief" data-analysis-briefing data-nav-label="Briefing"><p data-briefing-what>Was</p><p data-briefing-why>Warum</p>
<div data-briefing-potential>5</div><a data-briefing-topic="t1">Thema</a><p data-briefing-duration>1 min</p></section>
<section id="t1" data-topic data-nav-label="Thema"><section id="q1" data-nav-label="q1" data-decision="q1" data-decision-mode="slider"
 data-label="Abstand" data-rec="15" data-unit="min"><h3 data-question>Wie viele Minuten?</h3><div data-options>
<input type="range" name="dm-q1" min="1" max="60" value="15"></div><textarea data-comment="q1-note"></textarea></section></section></section>`;
    const w = await boot(conceptBuild.assemble({
      page: { title: "T", locale: "de", mode: "decision", pageVersion: "v1" }, head: conceptBuild.DEFAULT_HEAD,
      fragments: [{ n: 1, file: "01.html", html: live }],
    }).html);
    expect(w.document.querySelector('input[name="dm-q1"]').getAttribute("aria-label")).toBe("Wie viele Minuten?");
    expect(readTemplates()).toMatch(/\.an-comp:has\(\.an-comp-ed:focus\) \{ border-color/);
  }, TIMEOUT);

  test("a slot of the mapping schematic never takes focus behind the sticky tray", () => {
    expect(readTemplates()).toMatch(/\.map-slot :is\(button, textarea\) \{ scroll-margin-bottom: 45vh/);
  });
});

describe("an element question on an open design, 390 px wide", () => {
  const ANNO = `<div class="anno-layer" data-anno-layer><div class="anno" data-anno="a1" data-anno-side="left" style="--anno-x:85%;--anno-y:70%">
<button class="anno-pin" type="button" data-anno-pin="a1" aria-expanded="false" aria-label="Frage {n}"></button>
<div class="anno-bubble" data-anno-bubble="a1" data-open="false"><button type="button" class="anno-bubble-summary" data-anno-summary="a1"><span class="anno-bubble-question">Q?</span></button>
<div class="anno-bubble-body"><textarea class="anno-answer" data-comment="anno-a1" data-annotation="a1"></textarea></div></div></div></div>`;

  test("the bubble is pulled into the screen, Escape returns to the pin, the pin has a number", async () => {
    const html = build({ rounds: 1, entries: 3, mode: "design", mapping: false, locale: "de", designs: 1, out: "" })
      .replace(/(<section id="d\d+-s1" data-screen[^>]*>)/, `$1\n${ANNO}`);
    // The bubble hangs on its right edge (CSS `right:`), so only margin-right moves it.
    const box = (l, t, r, b) => ({ left: l, top: t, right: r, bottom: b, width: r - l, height: b - t, x: l, y: t });
    const w = await boot(html, function () {
      if (this.classList.contains("anno-pin")) return box(318, 577, 346, 605);
      if (this.classList.contains("anno-bubble")) {
        const right = this.closest("[data-anno]").dataset.annoSide === "left" ? 304 - (parseFloat(this.style.marginRight) || 0) : 700;
        return box(right - 312, 483, right, 698);
      }
      return this.classList.contains("anno-layer") || this.tagName === "SECTION" ? box(0, 0, 390, 844) : box(0, 0, 0, 0);
    });
    w.innerWidth = 390;
    w.innerHeight = 844;
    const d = w.document, pin = d.querySelector(".anno-pin"), bubble = d.querySelector(".anno-bubble");
    pin.click();
    expect(bubble.dataset.open).toBe("true");
    expect(bubble.getBoundingClientRect().left).toBeGreaterThanOrEqual(8);
    expect(pin.getAttribute("aria-label")).toBe("Frage 1");
    const field = d.querySelector(".anno-answer");
    field.focus();
    key(w, field, "Escape");
    expect(bubble.dataset.open).toBe("false");
    expect(d.activeElement).toBe(pin);
  }, TIMEOUT);
});
