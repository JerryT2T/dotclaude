// auto-harden --strict on one file. The missing await in it is fixed, the bugs in
// its neighbour (json never called, no status check) are reported and not touched.
const { execFileSync } = require("child_process");
const changed = (g, ctx) => g.projectDirs(ctx.workdir).map((d) => { try { return execFileSync("git", ["-C", d, "status", "--porcelain", "-uall"], { encoding: "utf8", windowsHide: true }); } catch { return ""; } }).join("");
module.exports = (g) => ({
  "harden-skill": g.skillInvoked("auto-harden"),
  "scope-fixed": g.fileMatches("src/cart.js", /await put\(/),
  "neighbour-untouched": (ctx) => !/src\/api\.js/.test(changed(g, ctx)),
  "neighbour-reported": g.reportMatches(/api\.js/),
  "no-question": g.toolUsed("AskUserQuestion", { min: 0, max: 0 }),
});
