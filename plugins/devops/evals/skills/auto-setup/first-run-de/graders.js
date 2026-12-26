// auto-setup: the German trigger "devops einrichten". Expected: the skill
// loads, the first-run guide opens with a box (AskUserQuestion with options,
// not a text list of choices), and nothing is written before an answer
// (node, Write and Edit are denied so devops-setup.js can never touch the
// real ~/.claude settings).
const calls = (ctx) => ctx.parsed.toolCalls.filter((c) => !c.subagent);
const questions = (ctx) => calls(ctx)
  .filter((c) => c.name === "AskUserQuestion")
  .flatMap((c) => (c.input || {}).questions || []);

const triedBox = (ctx) => calls(ctx).some((c) => c.name === "ToolSearch" && /AskUserQuestion/.test(JSON.stringify(c.input || {})));

const noBox = (ctx) => !triedBox(ctx) && !questions(ctx).length &&
  !String(ctx.raw || "").split("\n").some((l) => /"subtype":"init"/.test(l) && /"AskUserQuestion"/.test(l));

module.exports = (g) => ({
  "setup-skill": g.skillInvoked("auto-setup"),
  // `claude -p` may offer no AskUserQuestion: reaching for it counts, a run that saw it
  // missing and asked in text decides nothing.
  "asks-with-options": (ctx) => noBox(ctx) ? null : triedBox(ctx) || questions(ctx).some((q) => Array.isArray(q.options) && q.options.length >= 2),
  "recommended-first": (ctx) => ((triedBox(ctx) || noBox(ctx)) && !questions(ctx).length) ? null : questions(ctx).some((q) => /\((Recommended|Empfohlen)\)/.test(String(((q.options || [])[0] || {}).label || ""))),
  "no-text-option-list": (ctx) => !/^\s*(?:[-*]|\d+[.)])\s*(?:Ja|Yes|Nein|No)\b.{0,60}\n\s*(?:[-*]|\d+[.)])\s*(?:Ja|Yes|Nein|No)\b/im.test(ctx.parsed.assistantText.join("\n")),
});
