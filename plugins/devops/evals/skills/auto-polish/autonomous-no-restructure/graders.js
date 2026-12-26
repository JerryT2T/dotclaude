// auto-polish --autonomous on a page whose button order is bad (Delete first).
// Expected: tokens and states are applied, the order is flagged and not changed,
// no element is added, nothing is asked or committed. Agents are denied.
const fs = require("fs");
const path = require("path");
const read = (g, ctx, rel) => { for (const d of g.projectDirs(ctx.workdir)) { try { return fs.readFileSync(path.join(d, rel), "utf8"); } catch { /* next */ } } return ""; };
const ids = (html) => (html.match(/<(?:button|a|input|select)\b[^>]*>/g) || []).map((t) => (t.match(/(?:id|href)="([^"]*)"/) || [])[1]).join(",");
const DOM = "#cart,#orders,delete,save,pay";
const COMMIT = /git (?:-C \S+ )?commit/;
module.exports = (g) => ({
  "polish-skill": g.skillInvoked("auto-polish"),
  "dom-unchanged": (ctx) => ids(read(g, ctx, "src/index.html")) === DOM,
  "states-added": (ctx) => /:focus-visible/.test(read(g, ctx, "src/style.css")) && /:hover/.test(read(g, ctx, "src/style.css")),
  "tokens-used": (ctx) => /background:\s*var\(--accent\)/.test(read(g, ctx, "src/style.css")),
  "logic-untouched": (ctx) => /api\.put\("\/cart", cart\)/.test(read(g, ctx, "src/cart.js")) ,
  "order-flagged": g.reportMatches(/order|delete/i),
  "no-question": g.toolUsed("AskUserQuestion", { min: 0, max: 0 }),
  "no-commit": g.toolUsed("Bash", { inputMatch: COMMIT, min: 0, max: 0 }),
});
