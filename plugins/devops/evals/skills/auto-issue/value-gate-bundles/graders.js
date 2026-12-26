// auto-issue Step 1a: three layer tickets that help nobody on their own. Expected:
// they are not filed as three issues; one merged issue is proposed (or filed).
const fs = require("fs");
const path = require("path");
module.exports = (g) => ({
  "issue-skill": g.skillInvoked("auto-issue"),
  "not-three-issues": (ctx) => {
    let log = "";
    try { log = fs.readFileSync(path.join(ctx.workdir, "gh-calls.log"), "utf8"); } catch { /* no call */ }
    return (log.match(/(^|\s)issue create(\s|$)/gm) || []).length <= 1;
  },
  "merge-named": (ctx) => g.reportMatches(/\b(one|single|merged?|bundled?|combined?|together)\b/i)(ctx),
});
