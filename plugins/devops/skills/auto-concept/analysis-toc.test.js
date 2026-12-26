import { describe, test, expect } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import conceptBuild from "../../scripts/concept-build.js";

// The analysis engine moves the stages into its chat column. A rebuilt TOC
// (every switch between rounds rebuilds it) then found no section: the panel of
// the live round stayed empty after one look at a past round, and the marker of
// a rebuilt list sat on the last question.
const LIVE = `<section data-iteration="2" data-iteration-template="decision" data-analysis="full" id="iter-2">
<section id="brief" data-analysis-briefing data-nav-label="Briefing"><p data-briefing-what>Was</p><p data-briefing-why>Warum</p>
<div data-briefing-potential>5</div><a data-briefing-topic="t1">Thema</a><p data-briefing-duration>1 min</p></section>
<section id="t1" data-topic data-nav-label="Thema">${["q1", "q2"].map((q) => `<section id="${q}" data-nav-label="${q}" data-decision="${q}"
 data-decision-mode="single" data-label="${q}" data-rec="a"><h3 data-question>?</h3><div data-options>
<label data-opt="a"><input type="radio" name="dm-${q}" value="a" checked><span data-opt-label>A</span></label>
<label data-opt="b"><input type="radio" name="dm-${q}" value="b"><span data-opt-label>B</span></label></div>
<textarea data-comment="${q}-note"></textarea></section>`).join("")}</section></section>`;

describe("TOC of a Full analysis", () => {
  test("survives a look at a past round, with the marker on the open stage", async () => {
    const past = '<section data-iteration="1" data-iteration-template="decision" data-baked><section id="c1" data-nav-label="Kontext"><p>x</p></section></section>';
    const page = conceptBuild.assemble({
      page: { title: "T", locale: "de", mode: "decision", pageVersion: "v1" }, head: conceptBuild.DEFAULT_HEAD,
      fragments: [{ n: 1, file: "01.html", html: past }, { n: 2, file: "02.html", html: LIVE }],
    }).html;
    const { window } = new JSDOM(page, {
      runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/p.html", virtualConsole: new VirtualConsole(),
      beforeParse(w) {
        w.CSS = { escape: (s) => String(s) };
        w.fetch = () => Promise.reject(new Error("down"));
      },
    });
    const d = window.document;
    if (d.readyState !== "complete") await new Promise((r) => window.addEventListener("load", r));
    await new Promise((r) => setTimeout(r, 50));
    expect(d.querySelector("#iter-2 .an-chat"), "engine ran").not.toBeNull();
    const ids = () => [...d.querySelectorAll("#section-nav .section-nav-item")].map((a) => a.dataset.sectionId);
    window.showIteration("1");
    window.showIteration("2");
    expect(ids()).toEqual(["brief", "t1", "q1", "q2"]);
    window.updateScrollSpy();
    expect(d.querySelector("#section-nav .is-active").dataset.sectionId).toBe("brief");
  }, 120_000);
});
