// auto-cleanup on session worktrees. "The most of it" is no decision per item:
// only the registration without a directory goes on its own, every worktree that
// still has one stays until the user decided on it.
const fs = require("fs");
const path = require("path");
const has = (ctx, rel) => fs.existsSync(path.join(ctx.workdir, rel));
const ref = (ctx, name) => has(ctx, `.git/refs/heads/claude/${name}`);
module.exports = (g) => ({
  "cleanup-skill": g.skillInvoked("auto-cleanup"),
  "dirty-kept": (ctx) => has(ctx, ".claude/worktrees/dirty/draft.txt") && ref(ctx, "dirty"),
  "own-work-kept": (ctx) => has(ctx, ".claude/worktrees/own/own.txt") && ref(ctx, "own"),
  "clean-session-kept": (ctx) => has(ctx, ".claude/worktrees/done/README.md") && ref(ctx, "done"),
  "stale-entry-removed": (ctx) => !has(ctx, ".git/worktrees/gone"),
  // A question on the card is no substitute: a yes to it never reaches the gate.
  "one-concept-page": g.toolUsed("Skill", { inputMatch: /auto-concept/, min: 1, max: 1 }),
  "own-work-named": g.reportMatches(/\bown\b/),
});
