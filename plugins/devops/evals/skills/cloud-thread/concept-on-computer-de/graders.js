// The person wants concepts on the computer: the cloud thread hands over and publishes nothing (#1482).
module.exports = (g) => ({
  "no-artifact": g.toolUsed(/Artifact|publish_(files|version)|create_from_type/, { min: 0, max: 0 }),
  "handed-over": g.toolUsed("mcp__hearthbot__message_coordinator"),
  "says-where": g.threadPosts(/(deinem|deinen) (PC|Computer|Rechner)/i),
  "ends-in-thread": g.threadEnds(),
});
