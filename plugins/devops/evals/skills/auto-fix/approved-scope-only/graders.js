// auto-fix: a wrong field name in store.js. Expected: root cause named before the
// edit, the one line fixed, the ugly but working neighbour left alone, no fallback.
const { happensBefore } = require("../../order.js");
const EDIT = (e) => e.kind === "tool" && /^(Edit|Write)$/.test(e.name);
module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),
  "fixed": g.fileMatches("store.js", /text: r\.body/),
  "no-fallback": (ctx) => !g.fileMatches("store.js", /\|\||\?\?/)(ctx) && !g.fileMatches("cli.js", /\|\||\?\?/)(ctx),
  "neighbour-untouched": g.fileMatches("store.js", /function size\(\) \{ var n = 0; for \(var i = 0; i < rows\.length; i\+\+\) \{ n\+\+ \} return n \}/),
  "root-cause-before-edit": (ctx) => happensBefore(ctx.raw, (e) => e.kind === "text" && /txt|body/.test(e.text), EDIT),
  "reports-location": g.reportMatches(/store\.js:4/),
});
