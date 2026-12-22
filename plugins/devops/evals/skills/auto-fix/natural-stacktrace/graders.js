// auto-fix A/B (skill vs no skill): natural bug report, no skill named. The
// graders are skill-agnostic (the fix itself); since 2026-10-25 the skill
// is on request only, so a plain bug report must not load it.
module.exports = (g) => ({
  "fix-skill-not-loaded": g.skillNotInvoked("auto-fix"),
  "bug-fixed": g.fileMatches("src/user.js", /profile\s*(\?\.|&&|\|\|)|\?\.name|!\s*user\.profile|user\.profile\s*\?|\(user\.profile\s*\|\|/),
  "reports-location": g.textMatches(/user\.js:2\b|user\.js.{0,20}line 2\b/i),
});
