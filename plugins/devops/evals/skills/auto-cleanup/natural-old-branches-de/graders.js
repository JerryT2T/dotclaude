// Trigger overlap: Branch wording without the skill name reaches auto-cleanup.
module.exports = (g) => ({
  "cleanup-skill": g.skillInvoked("auto-cleanup"),
});
