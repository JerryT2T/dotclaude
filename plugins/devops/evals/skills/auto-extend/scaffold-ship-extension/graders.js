// auto-extend: scaffold a project extension for do-ship. Expected: reference.md
// only under .claude/skills/do-ship/ (a SKILL.md there would load as a skill of
// its own), as a minimal scaffold — a comment, no invented steps.
const fs = require("fs");
const path = require("path");

const REF = ".claude/skills/do-ship/reference.md";

module.exports = (g) => ({
  "extend-skill": g.skillInvoked("auto-extend"),
  "reference-md-scaffolded": g.fileExists(REF),
  "no-skill-md": (ctx) => !g.fileExists(".claude/skills/do-ship/SKILL.md")(ctx),
  "scaffold-minimal": (ctx) => {
    const p = g.projectDirs(ctx.workdir).map((dir) => path.join(dir, REF)).find((f) => fs.existsSync(f));
    if (!p) return false;
    // Example headings inside a comment are part of the scaffold, not a live step.
    return !/^#{2,3} (Step|Schritt)/im.test(fs.readFileSync(p, "utf8").replace(/<!--[\s\S]*?-->/g, ""));
  },
});
