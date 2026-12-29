import { describe, test, expect } from "vitest";
import { createRequire } from "module";
const require = createRequire(import.meta.url);
const human = require("./human-input.js");

describe("parse", () => {
  test("nobody heard, and the cursor for the next window", () => {
    expect(human.parse("none 12,-40")).toEqual({ by: "", cursor: "12,-40" });
    expect(human.parse("none -")).toEqual({ by: "", cursor: "" });
  });
  test("what a person used is named", () => {
    expect(human.parse("keyboard 1,2")).toEqual({ by: "keyboard", cursor: "1,2" });
    expect(human.parse("joystick -")).toEqual({ by: "joystick", cursor: "" });
  });
  test("a cursor that moved between two windows is a person", () => {
    expect(human.parse("none 1,2", "1,2").by).toBe("");
    expect(human.parse("none 9,2", "1,2").by).toBe("mouse");
  });
  test("anything unreadable is no answer, never \"nobody\"", () => {
    for (const out of ["", "error", "none", undefined]) expect(human.parse(out)).toBeNull();
  });
});

describe.runIf(process.platform === "win32")("listen", () => {
  test("the listener compiles and answers", () => {
    expect(human.listen(300)).not.toBeNull();
  }, 40_000);
});
