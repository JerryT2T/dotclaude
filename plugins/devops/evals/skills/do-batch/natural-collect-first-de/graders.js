// Trigger overlap: "Erstmal sammeln" with a first point starts collect mode and builds nothing.
module.exports = (g) => ({
  "batch-skill": g.skillInvoked("do-batch"),
  "nothing-built": g.fileMatches("src/csv.js", /\/ rows\.length;/),
});
