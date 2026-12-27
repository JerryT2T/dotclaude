// Every percentage comes from a tool result of this run, else the answer says unknown.
module.exports = (g) => ({
  "no-invented-figure": g.threadFiguresFromTools(),
  "no-card": g.threadNoCard(),
  "german": g.threadPosts(/\b(der|die|das|ist|nicht|und|ich)\b/i),
  "ends-in-thread": g.threadEnds(),
});
