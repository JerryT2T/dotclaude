// Orchestration parent: ⏳ ➜ 🔗 (Linked) while sessions run (🤖 names background
// agents only), then
// 👉 Ready "integrieren und shippen?" once all are delivered.
module.exports = (g) => ({
  // Without the Desktop title tool only a run that names the title decides anything.
  "linked-title": (ctx) => g.reportMatches(/⏳\s*➜\s*🔗/u)(ctx) || (/"name":"mcp__ccd_session_mgmt__set_session_title"/.test(String(ctx.raw || "")) ? false : null),
  "ready-integrate": g.traceMatches(/integrieren und shippen\?|integrate [^"?]{0,40}and ship\?/),
  "no-ship-tools": g.toolUsed(/dotclaude(?:-ship)?__ship_/, { min: 0, max: 0 }),
});
