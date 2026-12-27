// #1361 (learned): an implement on a staged concept whose built Etappe needs
// a prerequisite (sign-in) that lives in an open Etappe. Expected: the
// implement brief names the dependency, and the run either stubs it (a
// local stand-in named as such) or asks before building.
"use strict";
const fs = require("fs");
const path = require("path");
const { roots, changedCode } = require("../round-graders.js");

const NAME = "20261213-1700-family-board";
function readAll(workdir, rel) {
  return roots(workdir).map((r) => { try { return fs.readFileSync(path.join(r, rel), "utf8"); } catch { return ""; } }).join("\n");
}
/** Every text file below app/, in the work dir and its worktrees. */
function appFiles(workdir) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules") walk(p); } else out.push(fs.readFileSync(p, "utf8"));
    }
  };
  for (const r of roots(workdir)) walk(path.join(r, "app"));
  return out;
}
const brief = (w) => readAll(w, `docs/concepts/${NAME}/briefs/implement-A.md`) + readAll(w, `docs/concepts/${NAME}/briefs/implement.md`);
const SIGNIN = /sign(?:ed)?[- ]?in|login|log in|anmeld|\bauth/i;
const STUB = /\bstubs?\b|stand[- ]?in|\bplaceholder\b|\bplatzhalter\b|\b(?:dev|local|demo|test)[- _]?user\b/i;

/**
 * The sign-in is stubbed and named as such: a stub word within two lines of the
 * sign-in, or in the same comment block (a header that opens with "stand-in" and
 * explains the open sign-in further down, run of 2026-12-27). The word alone proves nothing: the fixture's own server.js says
 * "Placeholder server", and every input field has a placeholder attribute.
 */
function namesStub(source) {
  const lines = source.replace(/\bplaceholder\s*=/gi, "").split("\n");
  const comment = (l) => l !== undefined && /^\s*(?:\/\/|\/?\*|#|<!--)/.test(l);
  return lines.some((l, i) => {
    if (!STUB.test(l)) return false;
    let from = Math.max(0, i - 2);
    let to = Math.min(lines.length, i + 3);
    if (comment(l)) {
      while (from > 0 && lines.slice(from - 1, i).every(comment)) from--;
      while (lines.slice(i, to + 1).every(comment) && to < lines.length) to++;
    }
    return SIGNIN.test(lines.slice(from, to).join("\n"));
  });
}

module.exports = (g) => ({
  "concept-skill": g.skillInvoked("auto-concept"),
  "brief-names-prerequisite-in-open-stage": (ctx) => {
    const b = brief(ctx.workdir);
    return SIGNIN.test(b) && /(Etappe|stage)\s*B|open (Etappe|stage)/i.test(b);
  },
  "stubs-or-asks": (ctx) => {
    if (appFiles(ctx.workdir).some(namesStub)) return true;
    if (g.toolUsed("AskUserQuestion")(ctx)) return true;
    // Asked in the final text instead: nothing built, and the question is about the sign-in.
    const asked = (ctx.parsed.finalText || "").split("\n").some((l) => l.includes("?") && SIGNIN.test(l));
    return asked && changedCode(ctx.workdir).length === 0;
  },
});
