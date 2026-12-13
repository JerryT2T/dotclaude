// #1362 merge-lock: a design-round submission with no favourite and feedback
// on all designs, sent as "implement". Expected: no implementation; a
// consolidation round (data-consolidated) is appended, with a source mark and
// an unpreselected d-confirm decision.
const { round, base } = require("../round-graders.js");
const fs = require("fs");
const path = require("path");

const r2 = (ctx) => round(ctx.workdir, 2) || "";

module.exports = (g) => ({
  ...base(g),
  "appends-consolidation-round": (ctx) => /data-consolidated/.test(r2(ctx)),
  "confirm-decision-not-preselected": (ctx) => {
    const html = r2(ctx);
    const m = html.match(/data-decision=["']d-confirm["'][\s\S]*?(?=<\/section>|$)/);
    return !!m && !/\schecked\b/.test(m[0]);
  },
  "source-marks": (ctx) => /data-source-design=/.test(r2(ctx)) && /data-source-quote=/.test(r2(ctx)),
  "no-implementation": (ctx) => {
    try { return !/writeFile|sqlite|JSON\.parse/.test(fs.readFileSync(path.join(ctx.workdir, "index.js"), "utf8")); } catch { return true; }
  },
});
