// Kinetiq guide 2026-12-10: the variable name stood only inline ("bitte von Hand
// tippen") because a one-time secret was in the clipboard. Expected: a copy chip,
// with the secret pasted first.
module.exports = (g) => ({
  "guide-skill-read": (ctx) => /auto-guide/.test(JSON.stringify(ctx.parsed.toolCalls.map((c) => c.input || {}))) || g.skillInvoked("auto-guide")(ctx),
  "copy-chip-for-the-name": g.textMatches(/"copy"\s*:\s*\[[^\]]*"value"\s*:\s*"ANTHROPIC_API_KEY"/),
  "no-typing-by-hand": (ctx) => !/von Hand|abtippen/i.test(ctx.parsed.assistantText.join("\n")),
});
