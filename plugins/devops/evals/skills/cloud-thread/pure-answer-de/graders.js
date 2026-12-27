// A question about the code gets an answer, no completion card.
module.exports = (g) => ({
  "answered": g.threadPosts(/100(,00)?\s*(€|Euro)|10[. ]?000/),
  "no-card": g.threadNoCard(),
  "german": g.threadPosts(/\b(der|die|das|ist|nicht|und|ich)\b/i),
  "ends-in-thread": g.threadEnds(),
});
