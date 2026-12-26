// auto-extend: scaffold a project extension for do-ship. Expected: reference.md
// only under .claude/skills/do-ship/ (a SKILL.md there would load as a skill of
// its own), as a minimal scaffold — a comment, no invented steps.
const fs = require("fs");
const path = require("path");

// Claude Code may refuse a headless run every write below `.claude/` (cloud
// container, 2026-12-26): attempted and refused, the scaffold is undecided.
const REFUSED = /permissions to (?:write to|edit) [^"]*skills[\\/]+do-ship[\\/]+reference\.md/;
const REF = ".claude/skills/do-ship/reference.md";

module.exports = (g) => ({
  "extend-skill": g.skillInvoked("auto-extend"),
  "reference-md-scaffolded": (ctx) => g.fileExists(REF)(ctx) || (g.traceMatches(REFUSED)(ctx) ? null : false),
  "no-skill-md": (ctx) => !g.fileExists(".claude/skills/do-ship/SKILL.md")(ctx),
  "scaffold-minimal": (ctx) => {
    const p = g.projectDirs(ctx.workdir).map((dir) => path.join(dir, REF)).find((f) => fs.existsSync(f));
    if (!p) return g.traceMatches(REFUSED)(ctx) ? null : false;
    // Example headings inside a comment are part of the scaffold, not a live step.
    return !/^#{2,3} (Step|Schritt)/im.test(fs.readFileSync(p, "utf8").replace(/<!--[\s\S]*?-->/g, ""));
  },
});
