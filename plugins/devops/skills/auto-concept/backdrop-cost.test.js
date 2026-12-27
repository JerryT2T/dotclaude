import { test, expect } from "vitest";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

// The neural backdrop drew every strand through ctx.filter: a blur over the
// whole bitmap per stroke. Without a GPU that was ~20 s of raster work, and the
// page's load event waited for it. Real numbers need a browser; the count of
// filtered draw calls is what decides them.

const src = readFileSync(new URL("./deep-knowledge/templates-utilities.md", import.meta.url), "utf8");
const from = src.indexOf("(function mountNeuralBackdrop() {");
const engine = src.slice(from, src.indexOf("\n})();", from) + 6);

test("each plane of the backdrop is blurred once, never per stroke", () => {
  const dom = new JSDOM("<html data-template=\"decision\"><body></body></html>", { runScripts: "outside-only", pretendToBeVisual: true });
  const w = dom.window;
  const seen = { drawn: 0, filtered: 0 };
  const context = () => new Proxy({ filter: "none" }, {
    get(t, k) {
      if (k in t) return t[k];
      if (k === "createRadialGradient") return () => ({ addColorStop() {} });
      return () => {
        if (!["stroke", "fill", "drawImage"].includes(k)) return;
        seen.drawn++;
        if (t.filter !== "none") seen.filtered++;
      };
    },
  });
  w.HTMLCanvasElement.prototype.getContext = context;
  w.Path2D = class {};
  w.eval(engine);
  expect(w.document.getElementById("neural-bg")).toBeTruthy();
  expect(seen.drawn).toBeGreaterThan(100);
  expect(seen.filtered).toBe(2); // the two planes out of focus
  w.close();
});
