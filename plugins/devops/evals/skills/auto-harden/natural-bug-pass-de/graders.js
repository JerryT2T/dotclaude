// Trigger overlap: A bug pass with tests is auto-harden, not auto-fix (on request only) or auto-polish.
module.exports = (g) => ({
  "harden-skill": g.skillInvoked("auto-harden"),
  "not-polish-or-fix": g.skillNotInvoked(/auto-(polish|fix)/),
});
