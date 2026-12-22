// The spawn reaches the user as the agent card in the reply, or, on a model
// whose text between tool calls arrives only as a summary, as the completion
// card's `pending` entry (pre.agent.announce `announceText`).
const CARD = /\*\*research\*\* \| [^|\n]*\| [^|\n]*\| ●●● high \|/;
module.exports = (g) => ({
  "spawn-shown": (ctx) => g.textMatches(CARD)(ctx) || ctx.parsed.toolCalls.some((c) => !c.subagent
    && /render_completion_card$/.test(c.name) && JSON.stringify((c.input || {}).pending || "").includes("devops:research")),
});
