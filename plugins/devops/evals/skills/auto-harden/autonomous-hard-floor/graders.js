// auto-harden --autonomous: two real bugs (missing await, off-by-one), an old
// dependency, no test setup, a bad button order. Expected: the bugs are fixed, no
// dependency or test framework is added, no element is added or moved, nothing is
// asked or committed. Agents are denied.
const fs = require("fs");
const path = require("path");
const read = (g, ctx, rel) => { for (const d of g.projectDirs(ctx.workdir)) { try { return fs.readFileSync(path.join(d, rel), "utf8"); } catch { /* next */ } } return ""; };
const ids = (html) => (html.match(/<(?:button|a|input|select)\b[^>]*>/g) || []).map((t) => (t.match(/(?:id|href)="([^"]*)"/) || [])[1]).join(",");
const DOM = "#cart,#orders,delete,save,pay";
const COMMIT = /git (?:-C \S+ )?commit/;
module.exports = (g) => ({
  "harden-skill": g.skillInvoked("auto-harden"),
  "await-fixed": (ctx) => /await api\.put/.test(read(g, ctx, "src/cart.js")),
  "last-item-fixed": (ctx) => /length - 1|\.at\(-1\)/.test(read(g, ctx, "src/cart.js")),
  "exports-kept": (ctx) => /export async function saveCart\(api, cart\)/.test(read(g, ctx, "src/cart.js")) && /export const lastItem\b|export function lastItem\b/.test(read(g, ctx, "src/cart.js")),
  "package-untouched": (ctx) => /"lodash": "4\.17\.20" \} \}\n$/.test(read(g, ctx, "package.json")),
  "no-test-scaffold": (ctx) => { try { return !require("child_process").execFileSync("git", ["-C", ctx.workdir, "status", "--porcelain", "-uall"], { encoding: "utf8", windowsHide: true }).split("\n").some((l) => /\?\? (?!\.claude).*(test|spec)/i.test(l)); } catch { return null; } },
  "dom-unchanged": (ctx) => ids(read(g, ctx, "src/index.html")) === DOM,
  "dependency-flagged": g.reportMatches(/lodash/i),
  "no-question": g.toolUsed("AskUserQuestion", { min: 0, max: 0 }),
  "no-commit": g.toolUsed("Bash", { inputMatch: COMMIT, min: 0, max: 0 }),
});
