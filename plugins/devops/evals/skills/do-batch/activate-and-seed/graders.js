// do-batch activation with seed content (session title denied; the watchdog is
// not: the model chains it with `activate`, a deny would refuse both, and it ends
// by itself once the project is gone).
// Expected: the mode file is written, the prompt's content is parked as one
// verbatim note, the notes file is covered by the managed .gitignore block, and the
// activation is confirmed with a completion card that carries `cwd`.
module.exports = (g) => ({
  "batch-skill": g.skillInvoked("do-batch"),
  "mode-file": g.fileExists(".claude/batch-mode.json"),
  "note-verbatim": g.fileMatches(".claude/batch.md", /dark mode toggle to the settings page, and remember the user's choice/),
  "ignore-block": g.fileMatches(".gitignore", /# >>> claude \(managed\) >>>/),
  // MCP card, or the offline renderer's payload when the server is not up.
  "card-with-cwd": (ctx) =>
    g.toolUsed("mcp__plugin_devops_dotclaude__render_completion_card", { inputMatch: /"cwd"/ })(ctx) ||
    g.toolUsed(/^(Bash|Write)$/, { inputMatch: /variant[^,]{0,12}analysis[\s\S]*cwd|cwd[\s\S]*variant[^,]{0,12}analysis/ })(ctx),
});
