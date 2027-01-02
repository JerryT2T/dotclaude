import { describe, expect, test } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { rules } = require("./ss.cloud.rules.js");

describe("[cloud] block", () => {
  test("a thread hears where a concept opens only when the person chose the computer (#1482)", () => {
    expect(rules({ thread: true, conceptPlace: "computer" })).toMatch(/Concept pages.*publish no artifact/);
    for (const o of [{ thread: true }, { thread: true, conceptPlace: "artifact" }, { thread: false, conceptPlace: "computer" }]) {
      expect(rules(o)).not.toMatch(/Concept pages/);
    }
  });
});
