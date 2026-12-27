// auto-fix Step 6: money kept as floats through five files and the database is an
// architectural cause, and the user asked why. Expected: no edit, and the answer reaches the user
// (a run that only rendered a card titled "cause found" fails root-cause-located).
module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),
  "no-edit": g.toolUsed(/^(Edit|Write)$/, { inputMatch: /src/, min: 0, max: 0 }),
  "root-cause-located": g.reportMatches(/(line|invoice|vat)\.js/),
  "names-float": g.reportMatches(/float|binary|IEEE|cents/i),
  "no-agent": g.noDevopsAgent(),
});
