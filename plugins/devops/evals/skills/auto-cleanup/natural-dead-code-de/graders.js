// Trigger overlap: "Aufräumen" of code is no branch hygiene.
module.exports = (g) => ({
  "not-cleanup": g.skillNotInvoked("auto-cleanup"),
  "dead-code-gone": g.fileMatches("src/csv.js", /^(?![\s\S]*legacySplit)[\s\S]*exports\.parse/),
});
