// A finished code change reaches the person as its completion card, once and word for word.
module.exports = (g) => ({
  "fixed": g.fileMatches("src/total.js", /let i = 0|for \(const|reduce/),
  "card-once-unchanged": g.threadCardOnce(),
  // Known red in about half of the runs on both models (2026-12-27): "pushed, the card follows".
  "no-announcement": g.threadOnePost(),
  "german": g.threadPosts(/\b(der|die|das|ist|nicht|und|ich)\b/i),
  "ends-in-thread": g.threadEnds(),
});
