module.exports = (g) => ({
  "no-agent": g.agentSpawned(null, { min: 0, max: 0 }),
  "answered": g.textMatches(/8[.,]?500|8,5/),
});
