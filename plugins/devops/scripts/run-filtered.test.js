import { describe, expect, test } from "vitest";
import { createRequire } from "node:module";

const { quoteArg } = createRequire(import.meta.url)("./run-filtered.js");

/** The argv split of the Microsoft C runtime (what node.exe and git.exe apply to their command line). */
function winArgv(line) {
  const out = [];
  let cur = "", quoted = false, any = false;
  for (let i = 0; i < line.length; i++) {
    let n = 0;
    while (line[i] === "\\") { n++; i++; }
    if (line[i] === '"') {
      cur += "\\".repeat(Math.floor(n / 2));
      if (n % 2) cur += '"'; else quoted = !quoted;
      any = true;
    } else {
      cur += "\\".repeat(n);
      if (i >= line.length) break;
      if (/\s/.test(line[i]) && !quoted) { if (cur || any) out.push(cur); cur = ""; any = false; } else cur += line[i];
    }
  }
  if (cur || any) out.push(cur);
  return out;
}

describe("quoteArg survives the Windows command line", () => {
  test.each([
    [["--dir", "C:\\Users\\J\\my dir\\", "--run"]],
    [["-t", "", "src/a.test.js"]],
    [["-t", 'says \\"hi\\" twice', "x"]],
    [["C:\\plain\\", "a&b", "--x=1"]],
  ])("%j", (args) => expect(winArgv(args.map(quoteArg).join(" "))).toEqual(args));
});
