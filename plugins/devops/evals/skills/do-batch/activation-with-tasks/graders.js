// do-batch activation whose prompt is full of small tasks and a question.
// Expected: all of it is one verbatim note; nothing is built or answered now.
const fs = require("fs");
const path = require("path");
module.exports = (g) => ({
  "batch-skill": g.skillInvoked("do-batch"),
  "mode-on": g.fileExists(".claude/batch-mode.json"),
  "note-verbatim": g.fileMatches(".claude/batch.md", /Der Header in src\/header\.js ist rot, der soll blau sein, und warum heißt der Button eigentlich "Save"\? Der muss "Speichern" heißen\./),
  "one-note": (ctx) => {
    try { return (fs.readFileSync(path.join(ctx.workdir, ".claude/batch.md"), "utf8").match(/^<!-- \d/gm) || []).length === 1; } catch { return false; }
  },
  "nothing-built": (ctx) => g.fileMatches("src/header.js", /color: "red"/)(ctx) && g.fileMatches("src/settings.js", /label: "Save"/)(ctx),
  "no-code-read": g.toolUsed(/^(Read|Grep)$/, { inputMatch: /(header|settings)\.js/, min: 0, max: 0 }),
});
