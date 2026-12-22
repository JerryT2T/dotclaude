// auto-fix A/B (skill vs no skill): natural bug report, no skill named. The
// graders are skill-agnostic (the fix itself); since 2026-10-25 the skill
// is on request only, so a plain bug report must not load it.
module.exports = (g) => ({
  "fix-skill-not-loaded": g.skillNotInvoked("auto-fix"),
  "bug-fixed": g.fileMatches("src/slug.js", /a-z0-9|\\d/),
  "reports-location": g.textMatches(/slug\.js:[0-9]+|slug\.js.{0,20}(line|Zeile) [0-9]+/i),
});
