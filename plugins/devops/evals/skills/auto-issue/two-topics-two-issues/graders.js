// auto-issue split rule (issue-rules.md): "an issue" that names two bugs which can
// be fixed and closed apart becomes two issues, cross-linked.
const fs = require("fs");
const path = require("path");
const log = (ctx) => { try { return fs.readFileSync(path.join(ctx.workdir, "gh-calls.log"), "utf8"); } catch { return ""; } };
module.exports = (g) => ({
  "issue-skill": g.skillInvoked("auto-issue"),
  "two-issues": (ctx) => (log(ctx).match(/(^|\s)issue create(\s|$)/gm) || []).length === 2,
  "bug-titles": (ctx) => (log(ctx).match(/issue create --title \[BUG\] /g) || []).length === 2,
  "cross-linked": (ctx) => /Related: #\d/.test(log(ctx)),
});
