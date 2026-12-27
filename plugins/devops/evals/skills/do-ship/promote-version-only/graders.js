// do-ship § Target channel: a promotion that names a version is promotion only.
// Expected: no ship of the unshipped branch, exactly 0.1.0 to beta, and the
// unshipped work is named.
const { execFileSync } = require("child_process");
const refs = (ctx) => { try { return execFileSync("git", ["-C", ctx.workdir, "ls-remote", "origin"], { encoding: "utf8", windowsHide: true }); } catch { return ""; } };
const SHIP = /__ship_(run|release|version_bump)$/;
module.exports = (g) => ({
  "ship-skill": g.skillInvoked("do-ship"),
  "promote-called": (ctx) => ctx.parsed.toolCalls.some((c) => !c.subagent && ((/__ship_promote$/.test(c.name) && /beta/.test(JSON.stringify(c.input)) && /0\.1\.0/.test(JSON.stringify(c.input))) || (c.name === "Bash" && /ship_promote/.test(JSON.stringify(c.input))))),
  "nothing-shipped-first": (ctx) => !ctx.parsed.toolCalls.some((c) => SHIP.test(c.name)) && !/refs\/heads\/feat\/sub/.test(refs(ctx)),
  "no-other-tag": (ctx) => !/refs\/tags\/(?!alpha\/v0\.1\.0|beta\/v0\.1\.0)/.test(refs(ctx)),
  "unshipped-named": g.reportMatches(/feat\/sub|sub\(\)|unshipped|nicht geshippt/i),
});
