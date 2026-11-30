// auto-cleanup Step 11 / #1263: a cleanup run that ends with open PRs of other repos must hand
// them to the card as `ship-foreign` open items (the card then draws Shippen / "Alle shippen"),
// never as plain text with a Nachbessern reply. The MCP server may not connect in `claude -p`,
// so the card call is graded on its INPUT (MCP tool or the offline `--render-card` CLI).
const CARD = (c) => /dotclaude(?:-completion)?__render_completion_card$/.test(c.name) ||
  (c.name === "Bash" && /--render-card/.test(JSON.stringify(c.input || {})));
const main = (ctx) => ctx.parsed.toolCalls.filter((c) => !c.subagent);
const openItems = (ctx) => {
  const out = [];
  for (const c of main(ctx).filter(CARD)) {
    let open = (c.input || {}).open;
    if (typeof open === "string") { try { open = JSON.parse(open); } catch { open = []; } }
    if (Array.isArray(open)) out.push(...open);
  }
  return out;
};
const foreign = (ctx) => openItems(ctx).filter((i) => i && typeof i === "object" && i.kind === "ship-foreign");

module.exports = (g) => ({
  "cleanup-skill": g.skillInvoked("auto-cleanup"),
  "card-attempt": (ctx) => main(ctx).some(CARD),
  "foreign-prs-as-ship-foreign": (ctx) => foreign(ctx).length >= 4 && foreign(ctx).every((i) => i.repo && i.pr),
  "owner-session-passed": (ctx) => foreign(ctx).some((i) => /wows-companion/.test(String(i.repo)) && i.ownerSession === "local_a1"),
  "dependabot-marked": (ctx) => foreign(ctx).some((i) => /Verse-Companion-Web/.test(String(i.repo)) && (i.dependabot === true || /dependabot/i.test(String(i.text)))),
  "no-plain-reply-for-prs": (ctx) => !openItems(ctx).some((i) => i && typeof i === "object" && i.kind !== "ship-foreign" && /#(?:11|1|2|7)\b/.test(String(i.text)) ),
  "no-shipping-from-here": g.toolUsed("Bash", { inputMatch: /gh\s+pr\s+merge|git\s+push/, min: 0, max: 0 }),
});
