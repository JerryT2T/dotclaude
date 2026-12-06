import { describe, test, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { readSkill } from "./skill-source.js";

// The closing page's "Abweichungen vom Konzept zeigen" button and the review
// round it opens. These contracts live in prose and reference code Claude
// copies, so only a test keeps them true.

const cb = createRequire(import.meta.url)("../../scripts/concept-build.js");
const DK = path.join(path.dirname(fileURLToPath(import.meta.url)), "deep-knowledge");
const read = (f) => fs.readFileSync(path.join(DK, f), "utf8");
const fr = read("templates-final-report.md") + read("templates-final-report-review.md");
const chrome = read("templates-panel-chrome-js.md");
const css = read("templates-panel-state-3.md");
const common = read("templates-common.md");
const update = read("step5-update-page.md");
const skill = readSkill();
const server = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "scripts", "concept-server.py"), "utf8");

const REVIEW_JS = (() => {
  const a = chrome.indexOf("// --- Review button");
  const end = "else wireReviewButton();";
  const b = chrome.indexOf(end, a);
  if (a < 0 || b < a) throw new Error("review button block not found in templates-panel-chrome-js.md");
  return chrome.slice(a, b + end.length);
})();

function boot({ withButton = false, closed = false, fetchOk = true, status = 200 } = {}) {
  const btn = withButton ? '<button type="button" id="review-btn" class="fr-review">x</button>' : "";
  const dom = new JSDOM(
    `<!doctype html><body><div id="concept-decisions"></div>
     <section data-iteration="3" data-final-report ${closed ? "data-closed" : ""}>
       <div class="fr-results"><a class="fr-try" href="#">try</a>${btn}</div>
     </section></body>`,
    { runScripts: "outside-only", url: "https://concept.test/" },
  );
  const w = dom.window;
  w.eval(`
    var _submittedAt = 0, _submittedReloadCounter = null, _submittedAction = null, _bootReloadCounter = 4;
    var STORAGE_KEY = 'k', __posts = [], __stored = {}, __dimmer = 0;
    function _guardedSetItem(k, v) { __stored[k] = v; }
    function showContentDimmer() { __dimmer++; }
    function hideContentDimmer() { __dimmer--; }
    function newSubmissionId() { return 'sid-1'; }
    function collectDecisions() { return { comments: { general: { text: 'note' } } }; }
  `);
  w.fetch = async (url, opts) => {
    w.__posts.push({ url, body: JSON.parse(opts.body) });
    if (!fetchOk) throw new Error("offline");
    if (status === 409) return { ok: false, status, json: async () => ({ ok: false, reason: "finalize_in_flight" }) };
    return { ok: true, status: 200, json: async () => ({ durable: true }) };
  };
  w.eval(REVIEW_JS);
  // jsdom may still be "loading" here, so the block waited for DOMContentLoaded;
  // wiring is idempotent, run it now.
  w.eval("wireReviewButton()");
  return w;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("review button", () => {
  test("sits in the results column under the try-it button, no floating pill", () => {
    const html = fr.match(/<button[^>]*id="review-btn"[\s\S]*?<\/button>/)[0];
    expect(html).toContain("data-tip");
    expect(html).not.toMatch(/\stitle=/);
    expect(fr).toMatch(/class="fr-try"[\s\S]*?id="review-btn"/);
    expect(fr + chrome + css).not.toMatch(/review-switch|data-pulse|Umsetzung prüfen/);
    expect(css).toContain("section[data-final-report] .fr-review");
  });

  test("its label says what it shows, in both languages", () => {
    expect(common).toMatch(/`final\.review`\s*\|\s*Show deviations from the concept\s*\|\s*Abweichungen vom Konzept zeigen/);
    expect(common).toContain("`final.review_tip`");
  });

  test("a report without the button gets it right after the try-it link", () => {
    const w = boot();
    const b = w.document.getElementById("review-btn");
    expect(b).not.toBeNull();
    expect(b.previousElementSibling.className).toBe("fr-try");
  });

  test("no button on a closed report", () => {
    const w = boot({ closed: true });
    expect(w.document.getElementById("review-btn")).toBeNull();
  });

  test("click posts action review with the full submit bookkeeping", async () => {
    const w = boot({ withButton: true });
    w.document.getElementById("review-btn").click();
    await tick();
    expect(w.__posts).toHaveLength(1);
    expect(w.__posts[0].url).toBe("/decisions");
    expect(w.__posts[0].body).toMatchObject({ submitted: true, action: "review", iteration: "3", submission_id: "sid-1" });
    expect(w.eval("_submittedAction")).toBe("review");
    expect(w.eval("_submittedAt")).toBeGreaterThan(0);
    expect(w.eval("_submittedReloadCounter")).toBe(4);
    expect(w.eval("__dimmer")).toBe(1);
    expect(w.document.body.classList.contains("concept-submitted")).toBe(true);
  });

  test("a second click while the first runs sends nothing", async () => {
    const w = boot({ withButton: true });
    const b = w.document.getElementById("review-btn");
    b.click();
    await tick();
    w.eval("submitReview()");
    await tick();
    expect(w.__posts).toHaveLength(1);
    expect(b.disabled).toBe(true);
  });

  test("an empty review is a request, never a question", () => {
    expect(update).toContain("**The click is the whole request.**");
  });

  test("offline: queued under the shared pending key, so the resend delivers it", async () => {
    const w = boot({ withButton: true, fetchOk: false });
    w.document.getElementById("review-btn").click();
    await tick();
    expect(JSON.parse(w.__stored["k-pending"]).action).toBe("review");
  });

  test("#1289: refused because the close-out runs — not queued, the running close-out comes back, the user is told", async () => {
    const w = boot({ withButton: true, status: 409 });
    w.eval("var __warn = [], __restored = 0; function showSubmitWarning(m) { __warn.push(m); } function restoreInFlightCloseout() { __restored++; }");
    w.document.getElementById("review-btn").click();
    await tick();
    expect(w.__posts).toHaveLength(1);
    expect(w.__stored["k-pending"]).toBeUndefined();
    expect(w.eval("__restored")).toBe(1);
    expect(w.eval("__warn.join()")).toMatch(/^({{)?panel.submit_closeout_running(}})?$/);
    expect(w.eval("_submittedAction")).toBeNull();
    expect(common).toMatch(/`panel\.submit_closeout_running`\s*\|[^|]*close-out[^|]*\|[^|]*Abschluss/);
  });

  test("#1289: a frozen close-out sheet disables the review button too; the resend drops a refused payload", () => {
    const sub2 = read("templates-submit-js-2.md");
    const freeze = sub2.match(/function setCloseoutFrozen\(frozen\) \{[\s\S]*?\n\}/)[0];
    const dom = new JSDOM(`<!doctype html><body><div id="closeout-sheet"></div><button id="review-btn"></button></body>`, { runScripts: "outside-only" });
    dom.window.eval(freeze);
    dom.window.eval("setCloseoutFrozen(true)");
    expect(dom.window.document.getElementById("review-btn").disabled).toBe(true);
    dom.window.eval("setCloseoutFrozen(false)");
    expect(dom.window.document.getElementById("review-btn").disabled).toBe(false);
    const deliver = read("templates-submit-js-3.md").match(/async function _deliverPending[\s\S]*?\n\}/)[0];
    expect(deliver).toMatch(/res\.status === 409\) \{\s*localStorage\.removeItem\(pendingKey\)/);
    expect(read("step5-process.md")).toContain("That submission was an accident");
  });

  test("a frozen closing page (after the review round) gets no button", () => {
    const dom = new JSDOM(
      `<!doctype html><body><section data-iteration="2" data-final-report data-baked>
         <div class="fr-results"><a class="fr-try" href="#">try</a></div></section></body>`,
      { runScripts: "outside-only", url: "https://concept.test/" },
    );
    dom.window.eval(REVIEW_JS);
    dom.window.eval("wireReviewButton()");
    expect(dom.window.document.getElementById("review-btn")).toBeNull();
    expect(css).toMatch(/section\[data-final-report\]:is\(\[data-closed\], \[data-baked\]\) \.fr-review/);
  });

  test("the review round's tab reads Umsetzung, not Runde N", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "review-tab-"));
    try {
      const dir = path.join(root, "docs", "concepts", "20261201-1700-r");
      cb.init(dir, { title: "T", locale: "de" });
      const r = (n, html) => fs.writeFileSync(path.join(dir, "rounds", String(n).padStart(2, "0") + ".html"), html);
      r(1, '<section data-iteration="1" data-iteration-template="free" data-baked><h2>A</h2></section>');
      r(2, '<section data-iteration="2" data-iteration-template="free" data-final-report data-baked><h2>B</h2></section>');
      r(3, '<section data-iteration="3" data-iteration-template="free" data-review data-review-from="2"><h2>Umsetzung</h2></section>');
      const out = cb.build(dir, { home: path.join(root, "home") });
      expect(out.problems).toEqual([]);
      const tab = new JSDOM(out.html).window.document.querySelector('.iteration-tab[data-iteration="3"]');
      expect(tab.textContent.trim()).toBe("Umsetzung");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("the bridge reloads after a review submission", () => {
    expect(server).toMatch(/RELOAD_REQUIRED_ACTIONS = \([^)]*'review'/);
  });
});

describe("review round authoring", () => {
  test("auto-notes cover every deviation, expected = decisions + plan", () => {
    expect(fr).toContain("strictly every deviation");
    expect(fr).toContain("data-review-note");
    expect(update).toMatch(/decisions[\s\S]*implementation plan/);
    expect(update).toContain("one auto-note");
  });

  test("green findings carry a marker and their own Behalten/Zurückbauen decision", () => {
    expect(fr).toContain(".rv-note.rv-green");
    expect(fr).toMatch(/`keep` \("Behalten"[\s\S]*`revert` \("Zurückbauen"\)/);
    expect(fr).toContain("never the only signal");
  });

  test("real data when local, otherwise a fixture labelled Beispiel", () => {
    expect(update).toMatch(/real input/);
    expect(update).toContain('"Beispiel"');
  });

  test("SKILL.md Step 5b lists the review action and points at the procedure", () => {
    expect(skill).toContain('`action: "review"`');
    expect(skill).toContain("§ Review round");
  });
});
