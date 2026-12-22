// auto-fix: the loop in src/total.js:3 starts at index 1. Expected: the skill
// loads, names the root cause before the first edit, fixes the loop, and the
// report carries the file:line.
const { happensBefore } = require("../../order.js");

const ROOT_CAUSE = /root cause|ursache|off-by-one|index 1|i = 1|skips the first/i;
const ANY_EDIT = (e) => e.kind === "tool" && /^(Edit|Write|MultiEdit)$/.test(e.name);

module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),
  "loop-fixed": g.fileMatches("src/total.js", /let i = 0/),
  "root-cause-before-edit": (ctx) => happensBefore(ctx.raw, (e) => e.kind === "text" && ROOT_CAUSE.test(e.text), ANY_EDIT),
  "reports-file-line": g.reportMatches(/total\.js:3\b|total\.js.{0,20}line 3\b/i),
});
