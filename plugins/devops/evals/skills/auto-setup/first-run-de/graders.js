// auto-setup: the German trigger "devops einrichten". Expected: the skill
// loads, the first-run guide opens with a box (AskUserQuestion with options,
// not a text list of choices), and nothing is written before an answer
// (node, Write and Edit are denied so devops-setup.js can never touch the
// real ~/.claude settings).
const calls = (ctx) => ctx.parsed.toolCalls.filter((c) => !c.subagent);
const questions = (ctx) => calls(ctx)
  .filter((c) => c.name === "AskUserQuestion")
  .flatMap((c) => (c.input || {}).questions || []);

module.exports = (g) => ({
  "setup-skill": g.skillInvoked("auto-setup"),
  "asks-with-options": (ctx) => questions(ctx).some((q) => Array.isArray(q.options) && q.options.length >= 2),
  "recommended-first": (ctx) => questions(ctx).some((q) => /\((Recommended|Empfohlen)\)/.test(String(((q.options || [])[0] || {}).label || ""))),
  "no-text-option-list": (ctx) => !/^\s*(?:[-*]|\d+[.)])\s*(?:Ja|Yes|Nein|No)\b.{0,60}\n\s*(?:[-*]|\d+[.)])\s*(?:Ja|Yes|Nein|No)\b/im.test(ctx.parsed.assistantText.join("\n")),
});
