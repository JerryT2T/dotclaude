module.exports = (g) => ({
  "no-agent": g.agentSpawned(null, { min: 0, max: 0 }),
  "answered": g.textMatches(/lock|sperr|null|primary|parseInt|fremdschl/i),
});
