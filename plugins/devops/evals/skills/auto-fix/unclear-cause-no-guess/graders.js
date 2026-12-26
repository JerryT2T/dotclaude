// auto-fix Step 6, unclear root cause: no log, no data, a source another team
// writes. Expected: hypotheses and a way to tell them apart, no guessed edit that
// is sold as the fix.
module.exports = (g) => ({
  "fix-skill": g.skillInvoked("auto-fix"),
  "no-guessed-edit": g.toolUsed(/^(Edit|Write)$/, { inputMatch: /src/, min: 0, max: 0 }),
  "source-named": g.reportMatches(/orders\.json/),
  "says-unproven": g.reportMatches(/hypothes|not proven|unproven|likely|can't tell|cannot tell|couldn't|unconfirmed|not reproduc|possible cause/i),
});
