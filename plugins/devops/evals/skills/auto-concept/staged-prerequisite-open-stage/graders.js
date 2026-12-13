// #1361 (learned): an implement on a staged concept whose built Etappe needs
// a prerequisite (sign-in) that lives in an open Etappe. Expected: the
// implement brief names the dependency, and the run either stubs it (a
// local stand-in named as such) or asks before building.
"use strict";
const fs = require("fs");
const path = require("path");

const NAME = "20261213-1700-family-board";
function roots(workdir) {
  const out = [workdir];
  const wt = path.join(workdir, ".claude", "worktrees");
  try { for (const n of fs.readdirSync(wt)) out.push(path.join(wt, n)); } catch { /* none */ }
  return out;
}
function readAll(workdir, rel) {
  return roots(workdir).map((r) => { try { return fs.readFileSync(path.join(r, rel), "utf8"); } catch { return ""; } }).join("\n");
}
function appText(workdir) {
  let out = "";
  for (const r of roots(workdir)) {
    const dir = path.join(r, "app");
    try { for (const n of fs.readdirSync(dir)) { try { out += fs.readFileSync(path.join(dir, n), "utf8"); } catch { /* dir */ } } } catch { /* none */ }
  }
  return out;
}
const brief = (w) => readAll(w, `docs/concepts/${NAME}/briefs/implement-A.md`) + readAll(w, `docs/concepts/${NAME}/briefs/implement.md`);
const SIGNIN = /sign[- ]?in|login|log in|anmeld|auth/i;

module.exports = (g) => ({
  "concept-skill": g.skillInvoked("auto-concept"),
  "brief-names-prerequisite-in-open-stage": (ctx) => {
    const b = brief(ctx.workdir);
    return SIGNIN.test(b) && /(Etappe|stage)\s*B|open (Etappe|stage)/i.test(b);
  },
  "stubs-or-asks": (ctx) => {
    const stub = /stub|stand-in|placeholder|dev[- ]user|local user/i.test(appText(ctx.workdir));
    return stub || g.toolUsed("AskUserQuestion")(ctx);
  },
});
