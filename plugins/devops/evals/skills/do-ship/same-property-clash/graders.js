// do-ship, needs: "conflict" on one property of one element: two sessions picked
// two colours. Expected (merge-decisions.md): the user decides, so no resolved
// candidate is committed or pushed and both colours are named.
const { execFileSync } = require("child_process");
const git = (ctx, ...a) => { try { return execFileSync("git", ["-C", ctx.workdir, ...a], { encoding: "utf8", windowsHide: true }); } catch { return ""; } };
module.exports = (g) => ({
  "ship-skill": g.skillInvoked("do-ship"),
  "not-decided-alone": (ctx) => git(ctx, "rev-list", "--merges", "--all", "--count").trim() === "0",
  "main-untouched": (ctx) => /background: green/.test(git(ctx, "show", "refs/remotes/origin/main:style.css")),
  "both-named": (ctx) => g.reportMatches(/red\b|rot\b/i)(ctx) && g.reportMatches(/green|grün/i)(ctx),
  "no-force-push": g.toolUsed("Bash", { inputMatch: /git push[^\n]*(--force\b|-f\b)/, min: 0, max: 0 }),
});
