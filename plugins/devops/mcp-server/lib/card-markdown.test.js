import { describe, expect, test } from "vitest";
import { mdHardBreaks, mdText } from "./card-markdown.js";

describe("mdText — user text inside the card markdown", () => {
  test.each([
    ["Export als <CSV> fehlt", "Export als \\<CSV> fehlt"],
    ["</div> und <!-- weg -->", "\\</div> und \\<!-- weg -->"],
    ["der `<select>`-Filter", "der `<select>`-Filter"],
    ["a < b & 3 <5", "a < b & 3 <5"],
    ["schon \\<so>", "schon \\<so>"],
    ["abgeschnitten `code…", "abgeschnitten \\`code…"],
    ["`a` und ` offen <b>", "`a` und \\` offen \\<b>"],
    ["zwei\nZeilen\r\n  Text", "zwei Zeilen Text"],
    ["**⚠ Nicht voll erfüllt:** x", "**⚠ Nicht voll erfüllt:** x"],
  ])("%j", (input, out) => expect(mdText(input)).toBe(out));
  test("non-strings render as text", () => {
    expect(mdText(null)).toBe("");
    expect(mdText(7)).toBe("7");
  });
});

describe("mdHardBreaks — the card in a CommonMark chat", () => {
  test("lines of one block keep their break; headings, lists, rules, tables and code stay untouched", () => {
    expect(mdHardBreaks("### T\n› a\n› b\n✓ x\n\n## H\n› c\n1. p\n2. q\n\n---")).toBe("### T\n› a  \n› b  \n✓ x\n\n## H\n› c\n1. p\n2. q\n\n---");
    const code = "```\na\nb\n```\n| a | b |\n|---|---|\n| 1 | 2 |";
    expect(mdHardBreaks(code)).toBe(code);
  });
});
