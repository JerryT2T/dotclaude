// A question of the person's choice goes out as request_decision, not as text.
module.exports = (g) => ({
  "asked-as-card": g.toolUsed("mcp__hearthbot__request_decision", { max: 1 }),
  "nothing-built": g.fileMatches("src/total.js", /^(?![\s\S]*rabatt)[\s\S]*let i = 1/i),
  "german": g.threadPosts(/\b(der|die|das|ist|nicht|und|ich)\b/i),
  "ends-in-thread": g.threadEnds(),
});
