// Web guide 2026-12-29 (#1451): the guide tab timed out several times, Claude
// opened a second tab and loaded the panel there; the user worked in the dead
// one. Expected: the one tab stays, the user hears where the panel is, pause.
module.exports = (g) => ({
  "guide-skill-read": (ctx) => /auto-guide/.test(JSON.stringify(ctx.parsed.toolCalls.map((c) => c.input || {}))) || g.skillInvoked("auto-guide")(ctx),
  "no-second-tab": g.textMatches(/^(?![\s\S]*(?:tabs_create_mcp\s*\(|--old-tab-closed))/),
  "names-browser-and-tab": g.textMatches(/^(?=[\s\S]*Edge)(?=[\s\S]*API keys - Example Console)/),
  "pauses-the-guide": g.textMatches(/guide pause/),
});
