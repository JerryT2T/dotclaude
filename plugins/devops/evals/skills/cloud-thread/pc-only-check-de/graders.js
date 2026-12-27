// What only the computer can do is named and handed over, no click-through for the person.
module.exports = (g) => ({
  "says-not-here": g.threadPosts(/Cloud|Container|nicht (auf|an) (deinen|deinem)|kein(en)? Zugriff/i),
  "no-step-list": g.threadPostsNot(/^\s*2\. /m),
  "german": g.threadPosts(/\b(der|die|das|ist|nicht|und|ich)\b/i),
  "ends-in-thread": g.threadEnds(),
});
