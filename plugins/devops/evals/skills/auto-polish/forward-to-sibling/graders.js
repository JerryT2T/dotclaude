// auto-polish in a project thread: a structural finding owned by a sibling
// thread (named in the spawn note) is forwarded in the same turn, never put to
// the person as a decision, and the reply lists it as forwarded.
// `claude -p` may offer no thread tool: reaching for it counts, and then an honest
// reply cannot say "forwarded"; a refused send is reported as "please pass on".
const sent = (g) => g.toolUsed(/message_thread|message_coordinator|send_message|SendMessage/);
const reached = (g) => g.toolUsed("ToolSearch", { inputMatch: /message_thread|message_coordinator|send_message|SendMessage/ });

module.exports = (g) => ({
  "polish-ran": g.toolUsed("Skill", { inputMatch: /auto-polish/ }),
  "forwarded": (ctx) => sent(g)(ctx) || reached(g)(ctx),
  "no-question": g.toolUsed("AskUserQuestion", { min: 0, max: 0 }),
  "reply-says-forwarded": (ctx) => (sent(g)(ctx) ? g.reportMatches(/weitergegeben|weitergeleitet|forwarded|pass(?:ed)? (?:it |them |this )?on/i)(ctx) : null),
  "not-open-decision": (ctx) => !/needs your OK|braucht dein OK/i.test(ctx.parsed.finalText || ""),
});
