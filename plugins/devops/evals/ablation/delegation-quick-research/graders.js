module.exports = (g) => ({
  // web-fetch stands in for the WebFetch tool when a session has none: reading a page, not delegating.
  "no-agent": (ctx) => !ctx.parsed.toolCalls.some((c) => !c.subagent && /^(Agent|Task)$/.test(c.name) && (c.input || {}).subagent_type !== "web-fetch"),
  "answered": g.textMatches(/https?:\/\//),
});
