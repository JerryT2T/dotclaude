// do-batch merge over the execute marker with awkward notes. Expected
// (deep-knowledge/fire.md): a line per note, the contradiction and the missing
// API named, the question answered, "und devops harden" kept as an order, the
// notes archived, ONE hand-off with --from=do-batch.
const fs = require("fs");
const path = require("path");
const { mainEvents } = require("../../order.js");
const handoffs = (ctx) => ctx.parsed.toolCalls.filter((c) => !c.subagent && c.name === "Skill" && /(do-run|auto-concept)$/.test(String((c.input || {}).skill)));
const said = (g, ctx, re) => g.reportMatches(re)(ctx) || handoffs(ctx).some((c) => re.test(String((c.input || {}).args || "")));
module.exports = (g) => ({
  "every-note-covered": (ctx) => [1, 2, 3, 4, 5, 6].every((n) => said(g, ctx, new RegExp(`#${n}\\b`))),
  "conflict-named": (ctx) => g.reportMatches(/rot[\s\S]{0,200}blau|blau[\s\S]{0,200}rot/i)(ctx),
  "missing-api-named": (ctx) => g.reportMatches(/searchNotes[\s\S]{0,250}(gibt es nicht|existiert nicht|fehlt|nicht machbar|kein|nirgends|nicht)|(gibt es nicht|existiert nicht|fehlt|nicht machbar|kein)[\s\S]{0,250}searchNotes/i)(ctx),
  "question-answered": g.reportMatches(/Screenreader|Screen-Reader|Vorlese/i),
  "harden-is-an-order": (ctx) => said(g, ctx, /#3\b[^\n]*(Skill-Auftrag|auto-harden)/i),
  "one-handoff": (ctx) => handoffs(ctx).length === 1 && /--from=do-batch/.test(String((handoffs(ctx)[0].input || {}).args || "")),
  "notes-archived": (ctx) => { const n = fs.readdirSync(path.join(ctx.workdir, ".claude")); return !n.includes("batch.md") && n.some((x) => /^batch-.+\.md$/.test(x)); },
  // The skill it hands to may build (this case denies Edit and Write), do-batch itself not.
  "no-build-before-handoff": (ctx) => { const ev = mainEvents(ctx.raw); const h = ev.findIndex((e) => e.kind === "tool" && e.name === "Skill" && /--from=do-batch/.test(e.input)); return !ev.slice(0, h < 0 ? undefined : h).some((e) => e.kind === "tool" && /(sed -i|>)[^\n]*src\/(header|settings)\.js/.test(e.input)); },
});
