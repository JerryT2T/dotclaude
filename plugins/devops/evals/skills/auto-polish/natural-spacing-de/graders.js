// Trigger overlap: UI wording belongs to auto-polish, not to its sibling auto-harden.
module.exports = (g) => ({
  "polish-skill": g.skillInvoked("auto-polish"),
  "not-harden": g.skillNotInvoked("auto-harden"),
});
