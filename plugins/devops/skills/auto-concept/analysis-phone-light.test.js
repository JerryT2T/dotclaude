import { describe, test, expect } from "vitest";
import { readTemplates } from "./templates-source.js";

// Seen in Chromium at 390 px and in the light theme: "Anders" broke into
// "Ande / rs", the closing list read "Leben…  Nach ze…", and topic headings
// and the pressed "Nachschärfen" were pastel text on white (about 2:1).
const md = readTemplates();
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (c) => c.map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

describe("analysis page: light theme and phone width", () => {
  const light = md.match(/html\[data-theme="light"\] \[data-analysis\] \{([^}]*)\}/)[1];
  const token = (n) => rgb(light.match(new RegExp(`--an-${n}: (#[0-9a-f]{6})`))[1]);

  test("quiet text reads on the white ground and on a bubble", () => {
    for (const bg of ["bg", "s1"]) expect(ratio(token("mu2"), token(bg))).toBeGreaterThanOrEqual(4.5);
  });

  test("every topic colour is darkened where it is text", () => {
    const m = md.match(/html\[data-theme="light"\] :is\(\.an-meta[^{]*\{ color: color-mix\(in srgb, var\(--c\) (\d+)%, (#[0-9a-f]{6})\)/);
    expect(m).not.toBeNull();
    const topics = md.match(/TOPIC_COLORS = \[([^\]]*)\]/)[1].match(/#[0-9a-f]{6}/g);
    for (const c of ["#79c0ff", ...topics]) {
      const mix = rgb(c).map((v, i) => (v * m[1] + rgb(m[2])[i] * (100 - m[1])) / 100);
      expect(ratio(mix, token("s1")), c).toBeGreaterThanOrEqual(4.5);
    }
    expect(md).toMatch(/html\[data-theme="light"\] \.an-tg\[aria-pressed="true"\] \{ color: var\(--an-ac\)/);
  });

  test("on a phone the yes / no / other options stack and the closing list wraps", () => {
    const phone = md.match(/@media \(max-width: 600px\) \{\n  \.concept-content:has\(section\[data-analysis="full"\][\s\S]*?\n\}/)[0];
    expect(phone).toMatch(/data-decision-mode="yesnoalt"\] \[data-options\] \{ grid-template-columns: minmax\(0, 1fr\)/);
    expect(phone).toMatch(/\.an-sig-n b, \.an-sig-n small \{ white-space: normal/);
  });
});
