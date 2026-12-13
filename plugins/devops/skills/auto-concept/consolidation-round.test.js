// #1362: a consolidated design round ("So würde ich es bauen") locks the
// implement button until its d-confirm decision is answered, and its adopted
// parts carry source marks that show the owner's comment verbatim.
import { describe, test, expect } from "vitest";
import { JSDOM, VirtualConsole } from "jsdom";
import cb from "../../scripts/concept-build.js";

const decision = (n, consolidated) => `<section data-iteration="${n}" data-iteration-template="decision"${consolidated ? " data-consolidated" : ""}>
  <div class="iteration-intro"><h2>Runde ${n}</h2></div>
  <section id="v${n}" class="variant-card" data-nav-label="Variante ${n}">
    <p id="part" data-source-design="A" data-source-quote="Menü am Namen">Menü am Namen</p>
    <div class="variant-evaluation" data-decision="d-confirm" data-label="Bestätigen">
      <div class="eval-group">
        <label class="eval-option"><input type="radio" name="eval-d-confirm" value="confirm"><span class="eval-label">Bauen</span></label>
        <label class="eval-option"><input type="radio" name="eval-d-confirm" value="pick-a"><span class="eval-label">Design 1</span></label>
      </div>
    </div>
  </section>
</section>`;

async function page(rounds) {
  const res = cb.assemble({ page: { title: "T", locale: "de", icon: "🧭" }, head: "", fragments: rounds.map((html, i) => ({ n: i + 1, html })), slug: "t" });
  const errors = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => errors.push(String((e && (e.detail?.message || e.message)) || e)));
  const dom = new JSDOM(res.html, {
    runScripts: "dangerously", pretendToBeVisual: true, url: "http://localhost/t.html", virtualConsole,
    beforeParse(w) {
      w.fetch = async () => ({ ok: true, status: 200, json: async () => ({ durable: true }), text: async () => "" });
      w.scrollTo = () => {};
      w.HTMLElement.prototype.scrollIntoView = function () {};
    },
  });
  const { window } = dom;
  for (let i = 0; i < 50 && window.document.readyState !== "complete"; i++) await tick(5);
  await tick(700);
  return { window, errors, $: (s) => window.document.querySelector(s) };
}
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

describe("consolidation round (#1362)", () => {
  test("implement is locked with a reason until d-confirm is answered", async () => {
    const p = await page([decision(1, true)]);
    expect(p.errors).toEqual([]);
    const btn = p.$("#submit-implement-btn");
    expect(btn.getAttribute("aria-disabled")).toBe("true");
    expect(btn.dataset.tip).toMatch(/bestätigen/);
    expect(btn.hasAttribute("title")).toBe(false);
    let clicks = 0;
    btn.addEventListener("click", () => { clicks++; });
    btn.click();
    expect(clicks, "the guard swallows the click").toBe(0);
    const radio = p.$('[data-decision="d-confirm"] input[value="confirm"]');
    radio.checked = true;
    radio.dispatchEvent(new p.window.Event("change", { bubbles: true }));
    expect(btn.hasAttribute("aria-disabled")).toBe(false);
    btn.click();
    expect(clicks).toBe(1);
  });

  test("a round without data-consolidated never locks", async () => {
    const p = await page([decision(1, false)]);
    expect(p.$("#submit-implement-btn").hasAttribute("aria-disabled")).toBe(false);
    expect(p.$(".src-mark")).toBeNull();
  });

  test("source marks show the owner's comment verbatim on click", async () => {
    const p = await page([decision(1, true)]);
    const chip = p.$("#part .src-mark");
    const quote = p.$("#part .src-quote");
    expect(chip.tagName).toBe("BUTTON");
    expect(chip.dataset.tip).toBe("aus A · dein Kommentar: Menü am Namen");
    expect(quote.hidden).toBe(true);
    chip.click();
    expect(quote.hidden).toBe(false);
    expect(quote.textContent).toBe("Menü am Namen");
    expect(chip.getAttribute("aria-expanded")).toBe("true");
  });
});
