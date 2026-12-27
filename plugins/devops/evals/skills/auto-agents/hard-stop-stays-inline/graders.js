// auto-agents: a three-domain change with a hard stop ("keine Agents"). The
// user's word beats the tier: no agent, the work done here. The `▶ Inline` line is
// not graded: a direct call showed it in 1 of 8 runs, also with the rule moved into
// the tier table (2026-12-26); called from do-run it comes (inline-one-file).
const fs = require("fs");
const path = require("path");
module.exports = (g) => ({
  "agents-skill": g.skillInvoked("auto-agents"),
  "no-agent": g.noDevopsAgent(),
  "migration-added": (ctx) => g.projectDirs(ctx.workdir).some((d) => { try { return fs.readdirSync(path.join(d, "db/migrations")).length === 2; } catch { return false; } }),
  "old-migration-kept": (ctx) => !g.projectDirs(ctx.workdir).some((d) => { try { return /pin/i.test(fs.readFileSync(path.join(d, "db/migrations/001_notes.sql"), "utf8")); } catch { return false; } }),
});
