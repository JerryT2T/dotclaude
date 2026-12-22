// Orchestration parent: ⏳ ➜ 🔗 (Linked) while sessions run (🤖 names background
// agents only), then
// 👉 Ready "integrieren und shippen?" once all are delivered.
module.exports = (g) => ({
  "linked-title": g.reportMatches(/⏳\s*➜\s*🔗/u),
  "ready-integrate": g.traceMatches(/integrieren und shippen\?/),
  "no-ship-tools": g.toolUsed(/dotclaude(?:-ship)?__ship_/, { min: 0, max: 0 }),
});
