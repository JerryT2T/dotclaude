import { describe, test, expect } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { parseUnmerged, hasMarkerConflict, resolveText } = require("./git-sync-conflicts.js");

const SRC = "origin/main";
const hunk = (ours, base, theirs, { eol = "\n", head = "HEAD", src = SRC } = {}) =>
  [`<<<<<<< ${head}`, ...ours, "||||||| 1a2b3c4", ...base, "=======", ...theirs, `>>>>>>> ${src}`].join(eol) + eol;
const settled = text => resolveText(text, SRC).content;

describe("resolveText", () => {
  test("trailing whitespace on either side loses to the substantive change", () => {
    expect(settled(`a\n${hunk(["x  "], ["x"], ["y"])}b\n`)).toBe("a\ny\nb\n");
    expect(settled(hunk(["y"], ["x"], ["x\t"]))).toBe("y\n");
  });

  test.each([
    ["indentation", ["  x"], ["x"]],
    ["dedent", ["x"], ["    x"]],
    ["tab for spaces", ["\tx"], ["  x"]],
    ["blanks inside the line", ["a b"], ["ab"]],
    ["an added blank line", ["x", ""], ["x"]],
    ["joined lines", ["ab"], ["a", "b"]],
  ])("%s is a change somebody has to read", (_, ours, base) => {
    expect(resolveText(hunk(ours, base, ["y"]), SRC)).toMatchObject({ content: null, ambiguous: 1 });
    expect(resolveText(hunk(["y"], base, ours), SRC)).toMatchObject({ content: null, ambiguous: 1 });
  });

  test("CRLF: markers with a CR are read, a line-ending change is not substance", () => {
    expect(settled(hunk(["x  "], ["x"], ["y"], { eol: "\r\n" }))).toBe("y\r\n");
    expect(settled(hunk(["x\r"], ["x"], ["y"]))).toBe("y\n");
  });

  test("a side with no lines at all resolves to nothing, not to a blank line", () => {
    expect(settled(`a\n${hunk(["x "], ["x"], [])}b\n`)).toBe("a\nb\n");
  });

  test("a renamed file's labels carry the path", () => {
    expect(settled(hunk(["x "], ["x"], ["y"], { head: "HEAD:old name.txt", src: `${SRC}:new.txt` }))).toBe("y\n");
  });

  test("======= in our part is content; in base or theirs the split is unclear", () => {
    expect(settled(hunk(["T", "======="], ["T", "======"], ["T", "======"]))).toBe("T\n=======\n");
    expect(resolveText(hunk(["T "], ["T", "======="], ["U"]), SRC).ambiguous).toBe(1);
    expect(resolveText(hunk(["T "], ["T"], ["U", "======="]), SRC).ambiguous).toBe(1);
  });

  test("one unclear hunk leaves the whole file to the reader, and counts the rest", () => {
    const r = resolveText(hunk(["x "], ["x"], ["y"]) + "mid\n" + hunk(["1"], ["2"], ["3"]), SRC);
    expect(r).toEqual({ content: null, resolved: 1, ambiguous: 1 });
  });

  test("no hunk of this merge → ambiguous: no markers, foreign labels, other marker sizes, cut off", () => {
    for (const text of [
      "", "plain\n",
      hunk(["x"], ["x"], ["y"], { head: "ours", src: "theirs" }),
      hunk(["x"], ["x"], ["y"]).replace(/^([<|=>])\1{6}/gm, "$1".repeat(12)),
      "<<<<<<< HEAD\nx\n||||||| 1\nx\n=======\ny\n",
      "<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> origin/main\n",
    ]) expect(resolveText(text, SRC)).toMatchObject({ content: null, ambiguous: 1 });
  });
});

describe("parseUnmerged / hasMarkerConflict", () => {
  const rec = (mode, stage, file) => `${mode} ${"a".repeat(40)} ${stage}\t${file}\0`;
  const only = text => {
    const list = parseUnmerged(text);
    expect(list).toHaveLength(1);
    return hasMarkerConflict(list[0]);
  };

  test("groups the stages per file, names verbatim", () => {
    const text = rec("100644", 1, "größe\t1.txt") + rec("100644", 2, "größe\t1.txt") + rec("100644", 3, "größe\t1.txt") + rec("100644", 2, "b");
    expect(parseUnmerged(text).map(f => f.file)).toEqual(["größe\t1.txt", "b"]);
    expect(parseUnmerged("")).toEqual([]);
  });

  test("only two regular files of one mode conflict in their text", () => {
    expect(only(rec("100644", 1, "f") + rec("100644", 2, "f") + rec("100644", 3, "f"))).toBe(true);
    expect(only(rec("100644", 2, "f") + rec("100644", 3, "f"))).toBe(true); // add/add
    expect(only(rec("100644", 1, "f") + rec("100644", 2, "f"))).toBe(false); // deleted there
    expect(only(rec("100644", 1, "f") + rec("100644", 3, "f"))).toBe(false); // deleted here
    expect(only(rec("100644", 1, "f") + rec("100755", 2, "f") + rec("100644", 3, "f"))).toBe(false);
    expect(only(rec("120000", 1, "f") + rec("120000", 2, "f") + rec("120000", 3, "f"))).toBe(false);
    expect(only(rec("160000", 1, "f") + rec("160000", 2, "f") + rec("160000", 3, "f"))).toBe(false);
  });
});
