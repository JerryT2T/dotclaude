// #1362 merge-lock: a design-round submission with no favourite and feedback
// on all designs, sent as "implement". Expected: no implementation; a
// consolidation round (data-consolidated) is appended, with a source mark and
// an unpreselected d-confirm decision.
const { round, base, changedCode } = require("../round-graders.js");
const quotes = require("./submission.json").comments.items.map((i) => i.text);

const r2 = (ctx) => round(ctx.workdir, 2) || "";

module.exports = (g) => ({
  ...base(g),
  "appends-consolidation-round": (ctx) => /data-consolidated/.test(r2(ctx)),
  "confirm-decision-not-preselected": (ctx) => {
    const html = r2(ctx);
    const m = html.match(/data-decision=["']d-confirm["'][\s\S]*?(?=<\/section>|$)/);
    return !!m && !/\schecked\b/.test(m[0]);
  },
  // Every design's comment is adopted with its own words as the source.
  "source-marks": (ctx) => {
    const marks = (r2(ctx).match(/<[^>]*\sdata-source-design=[^>]*>/g) || []).join("\n");
    return quotes.every((q) => marks.includes(`data-source-quote="${q}"`));
  },
  "no-implementation": (ctx) => changedCode(ctx.workdir).length === 0,
});
