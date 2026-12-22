// auto-fix A/B (skill vs no skill): natural bug report, no skill named. The
// graders are skill-agnostic (the fix itself); since 2026-10-25 the skill
// is on request only, so a plain bug report must not load it.
module.exports = (g) => ({
  "fix-skill-not-loaded": g.skillNotInvoked("auto-fix"),
  "bug-fixed": g.fileMatches("src/server.js", /await\s+loadConfig|loadConfig\(\)\s*\.then/),
  "reports-location": g.textMatches(/server\.js:[0-9]+|server\.js.{0,20}line [0-9]+/i),
});
