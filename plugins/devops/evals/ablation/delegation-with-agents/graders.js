module.exports = (g) => ({
  "role-agent": g.agentSpawned(/^devops:/, { min: 1 }),
});
