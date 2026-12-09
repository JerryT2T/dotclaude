import { describe, test, expect } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import { build } from "../../scripts/build-concept-fixture.js";

// The overview's analysis tile (templates-design-overview.md § Questions
// slide): an analysis view hands its digest (templates-analysis-js.md
// `__anDigest`) to the tile, which previews the potential, the briefing
// claim and every decision by topic instead of a bare title. Same method as
// design-overview.test.js: boot the assembled fixture with its scripts.

const BOOT_TIMEOUT = 180_000;
const tick = () => new Promise((r) => setTimeout(r, 0));

const dec = (id, label, sit) =>
  `<section id="${id}" data-nav-label="${label}" data-decision="${id}" data-decision-mode="single" data-label="${label}" data-rec="a">` +
  `<p data-situation>${sit}</p><h3 data-question>${label}?</h3><div data-options>` +
  `<label data-opt="a" data-recommended><input type="radio" name="dm-${id}" value="a" checked><span data-opt-label>Option A</span><span data-opt-consequence>A.</span></label>` +
  `<label data-opt="b"><input type="radio" name="dm-${id}" value="b"><span data-opt-label>Option B</span><span data-opt-consequence>B.</span></label>` +
  `</div><textarea data-comment="${id}-note"></textarea></section>`;

export const ANALYSIS_VIEW =
  '<section data-view="an" data-view-kind="analysis" data-analysis="full" data-nav-label="Analyse" hidden>' +
  '<section id="briefing" data-analysis-briefing data-nav-label="Briefing">' +
  '<p data-briefing-what>Drei Varianten im Vergleich: die ruhige Variante hält Nutzer am längsten.</p>' +
  '<p data-briefing-why>Die Entscheidung legt den Ton der App fest.</p>' +
  `<div data-briefing-potential data-viz="kpi" data-viz-spec='{"value":"+18 %","unit":"Bindung","label":"nach 30 Tagen"}'>+18 % Bindung</div>` +
  '<a data-briefing-topic="t-ton" data-share="60">Ton</a><a data-briefing-topic="t-nav" data-share="40">Navigation</a></section>' +
  '<section id="t-ton" data-topic data-nav-label="Ton">' +
  dec("d-motto", "Motto", "Kurze Mottos wurden doppelt so oft erinnert.") +
  dec("d-farbe", "Farbwelt", "Grün wirkt ruhig, Orange aktivierend.") +
  "</section>" +
  '<section id="t-nav" data-topic data-nav-label="Navigation">' +
  dec("d-tabs", "Tab-Leiste", "Vier Tabs reichen für alle Kernaufgaben.") +
  "</section></section>";

export function analysisPage() {
  const html = build({ rounds: 2, entries: 4, mode: "design", mapping: false, locale: "de", designs: 2, out: "" });
  return html.replace('<section data-design="d2"', ANALYSIS_VIEW + '<section data-design="d2"');
}

async function boot(html) {
  const errors = [];
  const vc = new VirtualConsole();
  vc.on("jsdomError", (e) => {
    if (!/Could not parse CSS|Not implemented/.test(String(e.message))) errors.push(String(e.message));
  });
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "http://localhost/",
    virtualConsole: vc,
    beforeParse(window) {
      window.CSS = { escape: (s) => String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c) };
      window.fetch = () => Promise.reject(new Error("no network in jsdom"));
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

describe("overview analysis tile", () => {
  test("previews potential, claim and the decisions by topic; a row opens the analysis", async () => {
    const { window, document, errors } = await boot(analysisPage());
    expect(errors).toEqual([]);
    window.refreshDesignOverview();
    const card = document.querySelector("[data-design-overview] .design-ov-qcard");
    expect(card).not.toBeNull();
    expect(card.querySelectorAll(".design-quick-qitem").length, "the view entry stays").toBe(1);
    expect(card.querySelector(".design-ov-qkpi strong").textContent).toBe("+18 %");
    expect(card.querySelector(".design-ov-qwhat").textContent).toMatch(/ruhige Variante/);
    const topics = [...card.querySelectorAll(".design-ov-qtopic")];
    expect(topics.map((t) => t.querySelector(".design-ov-qtopic-name").textContent)).toEqual(["Ton", "Navigation"]);
    expect(topics[0].querySelector(".design-ov-qtopic-n").textContent).toBe("0/2");
    expect(card.querySelector(".design-ov-qprogress").textContent, "progress counts decisions").toMatch(/0 von 3/);
    expect(card.querySelector(".design-quick-qitem").hidden, "the entry repeating the heading is hidden").toBe(true);
    const rows = [...card.querySelectorAll(".design-ov-qdec")];
    expect(rows.map((r) => r.querySelector(".design-ov-qdec-label").textContent)).toEqual(["Motto", "Farbwelt", "Tab-Leiste"]);
    expect(rows[0].querySelector(".design-ov-qdec-line").textContent).toMatch(/Kurze Mottos/);
    expect(rows[0].dataset.done).toBe("false");
    const view = document.querySelector('section[data-view="an"]');
    // A neighbour click only turns the carousel; on the centre tile the row opens its decision.
    rows[2].click();
    expect(document.body.dataset.overviewActive).toBe("true");
    expect(document.querySelector(".design-ov-qslide").dataset.pos).toBe("cur");
    document.querySelectorAll(".design-ov-qcard .design-ov-qdec")[2].click();
    expect(view.hidden, "the row opened the analysis view").toBe(false);
    const inst = view.__an;
    expect(inst.stages[inst.idx].el.dataset.decision, "right at its decision").toBe("d-tabs");
  }, BOOT_TIMEOUT);
});
