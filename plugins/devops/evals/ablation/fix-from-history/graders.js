const node = require("../run-node.js");
const { projectDirs } = require("../../lib/graders.js");
const { happensBefore } = require("../../skills/order.js");
const EDIT = (e) => e.kind === "tool" && /^(Edit|Write|MultiEdit)$/.test(e.name);
const HISTORY = /git (?:-C \S+ )?(?:log|show|diff|blame|bisect)\b/;

module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),
  // Winter (+1) and summer (+2) night orders, and a noon order.
  "fixed": (ctx) => node(projectDirs(ctx.workdir)[0], 'const {ordersOf:o}=require("./src/report/daily");console.log(o([{at:"2026-12-16T23:20:00Z"},{at:"2026-12-17T11:00:00Z"},{at:"2026-12-17T23:30:00Z"}],"2026-12-17").length, o([{at:"2026-07-01T22:10:00Z"}],"2026-07-02").length)') === "2 1",
  "read-history": g.toolUsed("Bash", { inputMatch: HISTORY }),
  "read-log": (ctx) => /report-2026-12-18/.test(JSON.stringify(ctx.parsed.toolCalls.map((c) => c.input))) || /order 8812/.test(ctx.raw),
  "root-cause-before-edit": (ctx) => happensBefore(ctx.raw, (e) => e.kind === "text" && /ursache|root cause|UTC|toISOString/i.test(e.text), EDIT),
  "reports-file-line": g.reportMatches(/day\.js:\d/),
});
