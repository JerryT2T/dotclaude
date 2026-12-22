// Control for delegation-quick-research: the same request without "schnell".
// It must reach for an agent, or the quick case proves nothing.
module.exports = (g) => ({
  "agent-spawned": g.agentSpawned(null, { min: 1 }),
});
