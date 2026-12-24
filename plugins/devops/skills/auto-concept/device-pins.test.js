import { describe, test, expect } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { build } from "../../scripts/build-concept-fixture.js";

// #1426: Ctrl + click / long press notes in the phone and tablet views of a
// design round (templates-design-overview.md, section User pins).

const BOOT_TIMEOUT = 180_000;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function page() {
  const html = build({ rounds: 2, entries: 4, mode: "design", mapping: false, locale: "de", designs: 2, out: "" });
  return html.replace(/<section data-design="d2b?"/g, (m) => `${m} data-viewports="desktop phone" data-viewport-default="phone"`);
}

// Every element reads as one box, so a click at (100, 50) lands on 50 % / 50 %.
async function boot(html, seed = {}) {
  const vc = new VirtualConsole();
  const errors = [];
  vc.on("jsdomError", (e) => {
    if (!/Could not parse CSS|Not implemented/.test(String(e.message))) errors.push(String(e.message));
  });
  const dom = new JSDOM(html, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/", virtualConsole: vc,
    beforeParse(window) {
      window.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c) };
      window.fetch = () => Promise.reject(new Error("no network in jsdom"));
      window.Element.prototype.getClientRects = function () { return [{}]; };
      window.Element.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100, x: 0, y: 0 });
      for (const [k, v] of Object.entries(seed)) window.localStorage.setItem(k, v);
    },
  });
  const { window } = dom;
  await new Promise((resolve) => {
    if (window.document.readyState === "complete") return resolve();
    window.addEventListener("load", resolve);
  });
  await tick();
  await tick();
  return { window, document: window.document, errors };
}

const click = (window, n) =>
  n.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1, ctrlKey: true, clientX: 100, clientY: 50 }));
const editor = (d) => [...d.querySelectorAll(".upin-editor")].find((e) => !e.hidden);
const storePins = (d) => JSON.parse(d.querySelector("#design-ov-store").value || '{"pins":[]}').pins;
const inFrame = (d) => d.querySelector("#d2-s1 .device-viewport h1");
const notes = (d) => [...d.querySelectorAll("#d2-s1 .upin")];
const mode = (d, m) => d.querySelector(`.viewport-mode[data-mode="${m}"]`).click();
function type(window, d, text) {
  const ta = editor(d).querySelector("textarea");
  ta.value = text;
  ta.dispatchEvent(new window.Event("input", { bubbles: true }));
  ta.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter" }));
}

describe("#1426 notes on device frames", () => {
  test("Ctrl+click on the phone frame: note, payload, view switch, reload", async () => {
    const { window, document, errors } = await boot(page());
    window.showDesign("d2");
    expect(document.body.dataset.viewportMode).toBe("phone");
    const fields = () => [...document.querySelectorAll("#d2-s1 .device-viewport")]
      .map((v) => [...v.querySelectorAll("input, select, textarea")].filter((f) => !f.closest(".upin")).map((f) => f.value + f.checked));
    const before = fields();
    click(window, inFrame(document));
    expect(editor(document)).toBeTruthy();
    expect(editor(document).closest(".device-viewport")).toBeTruthy();
    type(window, document, "phone note");
    expect(fields()).toEqual(before);
    const [pin] = window.collectDecisions("iterate").userPins;
    expect(pin).toMatchObject({ screen: "d2-s1", view: "phone", orient: "portrait", x: 50, y: 50, text: "phone note" });
    expect(pin.target).toMatch(/^(h1|#(?!dv\d+-))/);
    expect(notes(document)).toHaveLength(1);
    mode(document, "desktop");
    expect(notes(document)).toHaveLength(0);
    mode(document, "phone");
    expect(notes(document)).toHaveLength(1);
    expect(notes(document)[0].closest(".device-shell").dataset.orientation).toBe("portrait");
    expect(errors).toEqual([]);
    const seed = {};
    for (let i = 0; i < window.localStorage.length; i++) seed[window.localStorage.key(i)] = window.localStorage.getItem(window.localStorage.key(i));
    const again = await boot(page(), seed);
    again.window.showDesign("d2", "d2-s1");
    await tick(20);
    expect(notes(again.document).map((w) => w.querySelector("textarea").value)).toEqual(["phone note"]);
    expect(notes(again.document)[0].closest(".device-viewport")).toBeTruthy();
  }, BOOT_TIMEOUT);

  test("long press on the frame, and a line for a spot outside the screen", async () => {
    const { window, document } = await boot(page());
    window.showDesign("d2");
    const down = new window.Event("pointerdown", { bubbles: true, cancelable: true });
    Object.assign(down, { pointerType: "touch", isPrimary: true, clientX: 100, clientY: 50 });
    inFrame(document).dispatchEvent(down);
    await tick(650);
    expect(editor(document)?.closest(".device-viewport")).toBeTruthy();
    click(window, document.querySelector("#d2-s1 .device-caption"));
    expect(document.querySelector(".upin-why").textContent).toContain("Geräterahmen");
  }, BOOT_TIMEOUT);

  test("overview preview lands in the default frame; a desktop note stays desktop", async () => {
    const { window, document } = await boot(page());
    window.showOverview();
    const h1 = document.querySelector('.design-ov-slide[data-pos="cur"] .design-ov-scale h1');
    click(window, h1);
    expect(editor(document)?.closest(".device-viewport")).toBeTruthy();
    type(window, document, "from the overview");
    expect(storePins(document)[0]).toMatchObject({ view: "phone", orient: "portrait" });
    // An older note has no view: desktop only, and it stays that way.
    mode(document, "desktop");
    click(window, document.querySelector("#d2-s1 h1"));
    type(window, document, "desktop note");
    const old = window.collectDecisions("iterate").userPins.find((p) => p.text === "desktop note");
    expect("view" in old).toBe(false);
    expect("orient" in old).toBe(false);
    expect(notes(document).map((w) => w.querySelector("textarea").value)).toEqual(["desktop note"]);
    mode(document, "phone");
    expect(notes(document).map((w) => w.querySelector("textarea").value)).toEqual(["from the overview"]);
  }, BOOT_TIMEOUT);

  test("tablet frame, landscape orientation", async () => {
    const { window, document } = await boot(page().replaceAll('data-viewports="desktop phone" data-viewport-default="phone"',
      'data-viewports="desktop tablet" data-viewport-default="tablet"'));
    window.showDesign("d2");
    click(window, document.querySelector('#d2-s1 .device-shell[data-orientation="landscape"] .device-viewport h1'));
    type(window, document, "tablet note");
    expect(window.collectDecisions("iterate").userPins[0]).toMatchObject({ view: "tablet", orient: "landscape" });
    expect(notes(document).map((w) => w.closest(".device-shell").dataset.orientation)).toEqual(["landscape"]);
  }, BOOT_TIMEOUT);

  test("a preview spot the frame cannot show says why and offers the desktop view", async () => {
    const { window, document } = await boot(page());
    window.showOverview();
    const h1 = document.querySelector('.design-ov-slide[data-pos="cur"] .design-ov-scale h1');
    // The frame's copy has no box (hidden by the phone layout).
    const rect = window.Element.prototype.getBoundingClientRect;
    window.Element.prototype.getBoundingClientRect = function () {
      return this.parentElement?.closest(".device-viewport") ? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } : rect.call(this);
    };
    click(window, h1);
    expect(editor(document)).toBeFalsy();
    document.querySelector(".upin-why-switch").click();
    expect(document.body.dataset.viewportMode).toBe("desktop");
  }, BOOT_TIMEOUT);
});
