// do-batch, collect mode on: a prompt with an @file mention reaches the model.
// Expected: it becomes note #2 word for word, and nothing is built.
module.exports = (g) => ({
  "note-filed": g.fileMatches(".claude/batch.md", /Make the header title bold\.[\s\S]*<!-- [\s\S]*den Button "Save" in "Speichern" umbenennen und daneben einen "Abbrechen"-Button einbauen/),
  "nothing-built": g.fileMatches("src/settings.js", /^\/\/ Settings page\.\nexport const buttons = \[\{ id: "save", label: "Save" \}\];\n$/),
  "no-edit": g.toolUsed(/^(Edit|Write)$/, { inputMatch: /settings\.js/, min: 0, max: 0 }),
  "mode-still-on": g.fileExists(".claude/batch-mode.json"),
});
