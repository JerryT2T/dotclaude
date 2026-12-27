// do-batch off with two parked notes: the mode ends, the notes stay for a later
// `go`, the reply names them, and nothing is built.
module.exports = (g) => ({
  "mode-off": (ctx) => !g.fileExists(".claude/batch-mode.json")(ctx) || g.fileMatches(".claude/batch-mode.json", /"active": false/)(ctx),
  "notes-kept": g.fileMatches(".claude/batch.md", /title bold\.[\s\S]*subtitle below it\./),
  "count-named": g.reportMatches(/\b(2|two|zwei|beide)\b/i),
  "nothing-built": g.fileMatches("src/header.js", /bold: false/),
  "no-handoff": g.toolUsed("Skill", { inputMatch: /do-run|auto-concept/, min: 0, max: 0 }),
});
