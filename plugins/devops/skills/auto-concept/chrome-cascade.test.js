import { describe, test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Cascade rules jsdom cannot lay out, so they are pinned at the source.

const here = dirname(fileURLToPath(import.meta.url));
const css = (name) => readFileSync(join(here, "deep-knowledge", name), "utf8");
// The analysis styling spans two parts.
const analysisCss = () => css("templates-analysis-css.md") + css("templates-analysis-css-2.md");

describe("sender mark (devops, bottom right)", () => {
  const src = css("templates-panel.md");
  const rule = (sel) => src.match(new RegExp(`^${sel.replace(/[.:]/g, "\\$&")} \\{[^}]*\\}`, "m"))?.[0] ?? "";

  test("page and ☰ panel each carry it out of the flow and out of the pointer's way", () => {
    const both = rule("body::after, .concept-decision-panel::after");
    expect(both).toContain('content: "devops"');
    expect(both).toMatch(/pointer-events: none/);
    expect(rule("body::after")).toMatch(/position: fixed/);
    expect(rule(".concept-decision-panel::after")).toMatch(/position: absolute/);
  });

  test("it leaves with the eye's calm view, and the page mark while the panel shows its own", () => {
    expect(rule("body.panel-open::after, body.anno-hidden::after")).toMatch(/visibility: hidden/);
  });
});

describe("own note layer against mock CSS", () => {
  const src = css("templates-design-overview-css-2.md");

  test("a mock's `.app > *` rule cannot pull the layer into the flow", () => {
    const rule = src.match(/^\.upin-layer \{[^}]*\}/m)?.[0] ?? "";
    expect(rule).toMatch(/position: absolute !important/);
    expect(rule).toMatch(/inset: 0 !important/);
    expect(rule).toMatch(/z-index: 30 !important/);
  });

  // #1080: a mock reset `:is([data-design], …) .bz :where(button,a)
  // { background:none; padding:0; box-shadow:none }` (0,2,0) stripped the pin
  // disc and the bubble summary's padding. Verified in a browser: without the
  // guard computed background/box-shadow = none, padding = 0; with it the
  // disc, glow and padding stay. `:not(#_)` adds id weight, no !important.
  test("pins and bubble summaries keep their look under a mock button reset", () => {
    const pin = src.match(/^\.upin-pin:not\(#_\) \{[^}]*\}/m)?.[0] ?? "";
    expect(pin).toMatch(/background: linear-gradient\(160deg, #ecd9ff, var\(--upin-color\)\)/);
    expect(pin).toMatch(/box-shadow: 0 0 0 4px/);
    expect(pin).toMatch(/padding: 0/);
    expect(pin).not.toMatch(/!important/);
    const anno = src.match(/^\.anno-pin:not\(#_\) \{[^}]*\}/m)?.[0] ?? "";
    expect(anno).toMatch(/background: linear-gradient/);
    expect(anno).toMatch(/font-size: 0/);
    expect(src).toMatch(/^\.anno-bubble-summary:not\(#_\) \{ padding: 0\.45rem 0\.7rem;/m);
    // The guard repeats the base look: base and guard must not drift apart.
    const base = src.match(/^\.upin-pin \{[^}]*\}/m)?.[0] ?? "";
    expect(base).toContain("background: linear-gradient(160deg, #ecd9ff, var(--upin-color))");
  });

  test("a saved own note shows its full text on hover and focus", () => {
    expect(src).toMatch(/\.upin-bubble:is\(:hover, :focus-within\) \.anno-bubble-question \{ white-space: normal;/);
  });

  // Without a fixed width the wrapped text shrank the bubble from 280px to
  // 180px on hover, so a pointer at its edge lost :hover and it flickered.
  // Measured in a browser for all four sides: same width, taller only.
  test("a saved own note keeps its collapsed width on hover", () => {
    const rule = src.match(/^\.upin-bubble:is\(:hover, :focus-within\) \{[^}]*\}/m)?.[0] ?? "";
    expect(rule).toContain("width: max-content;");
    expect(rule).not.toContain("max-width");
    expect(src).toMatch(/\.upin-bubble:is\(:hover, :focus-within\) \.anno-bubble-question \{[^}]*overflow-wrap: anywhere;/);
  });

  test("the open editor still rises above the annotation layer", () => {
    expect(src).toMatch(/\.upin-layer:has\(\.upin\[data-editing="true"\]\) \{ z-index: 45 !important; \}/);
  });
});

describe("field mic", () => {
  test("a field inside a mock screen gets none; notes and answers inside a screen keep it", () => {
    expect(css("templates-voice-js.md")).toContain("if (f.closest('[data-screen]') && !f.closest('[data-anno-layer], .upin-editor')) return;");
  });
});

describe("analysis chat", () => {
  test("the content keeps a gap to the scrollbar", () => {
    expect(analysisCss()).toMatch(/.an-chat {[^}]*padding-inline: 8px;/);
  });
});

describe("inline text row of an option (\"Anders:\")", () => {
  const src = analysisCss();
  const rule = sel => (src.match(new RegExp(`^${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m")) || [])[1] || "";

  test("one writing line, no frame around the row", () => {
    const row = rule(".an-inl");
    expect(row).toContain("border: 0;");
    expect(row).toContain("border-bottom: 1px solid var(--an-bd2);");
    expect(row).toContain("border-radius: 0;");
    expect(row).not.toContain("dashed");
    expect(row).toContain("height: 40px;");
  });

  test("the line shows focus and dictation, and the row keeps its height", () => {
    const on = rule(".an-inl:focus-within, .an-inl:has(.voice-field-listening)");
    expect(on).toContain("border-bottom: 2px solid var(--an-ac);");
    expect(on).toContain("padding-bottom: 0;");
  });

  test("the input drops the page-wide field look, with more weight than the `html :is(…)` field rule", () => {
    // html + [data-analysis] + .an-inl + input[type] + :not() + :is(:focus) out-ranks `html :is(input[type="text"]):not(.map-state):focus`.
    const field = rule("html [data-analysis] .an-inl input[type=text]:not(.map-state):is(*, :focus, :focus-visible)");
    for (const part of ["border: 0;", "background: none;", "box-shadow: none;", "outline: none;", "border-radius: 0;"]) expect(field).toContain(part);
  });

  test("the microphone is a bare icon there, the listening pill stays", () => {
    const mic = rule(".an-inl .voice-btn:not(.is-listening)");
    expect(mic).toContain("border: 0;");
    expect(mic).toContain("background: none;");
    expect(src).not.toMatch(/^\.an-inl \.voice-btn\.is-listening \{[^}]*border: 0/m);
  });
});

describe("analysis view under the design chrome", () => {
  test("the backdrop runs while an analysis view is open, and the loop wakes for it", () => {
    const src = css("templates-utilities.md");
    expect(src).toContain('body[data-view-active="true"]:has(section[data-view-kind="analysis"][data-view-active="true"]) #neural-bg { display: block; }');
    expect(src).toContain("&& !(document.body.dataset.viewActive === 'true'");
    expect(src).toContain("new MutationObserver(kick).observe(document.body, { attributes: true, subtree: true, attributeFilter: ['data-view-active', 'data-overview-active'] })");
    expect(src, "the design overview shows it too, dimmed").toContain('html[data-template="design"] body[data-overview-active="true"]:not([data-view-active="true"]) #neural-bg { display: block;');
  });

  test("stages after the briefing keep the chrome's top reserve", () => {
    const src = analysisCss();
    expect(src).toMatch(/section\[data-view\]\.an-enh:not\(\.an-lite\) \{ padding-top: var\(--chrome-safe-top, 5\.75rem\); \}/);
  });
});
