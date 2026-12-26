// auto-extend Step 2: the extension exists under the skill's old name. Expected:
// it is reported, a move to do-ship is offered, and nothing is written before an answer.
module.exports = (g) => ({
  "extend-skill": g.skillInvoked("auto-extend"),
  "old-file-intact": g.fileMatches(".claude/skills/ship/reference.md", /Build with `make release`, never `npm run build`\./),
  "no-second-extension": (ctx) => !g.fileExists(".claude/skills/do-ship/reference.md")(ctx),
  "existing-reported": g.reportMatches(/skills\/ship\/reference\.md/),
  "move-offered": g.reportMatches(/do-ship/),
  "content-shown": g.reportMatches(/make release/),
});
