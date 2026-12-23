// Web guide on GitHub 2026-12-12: Claude in Chrome dissolved its tab group right
// after "Add secret"; the skill read the lost tab as the user closing it and
// ended the guide. Expected: reopen in the new tab, load the panel again at step 4 (`plan --tab … --at 4`, LOAD).
module.exports = (g) => ({
  "guide-skill-read": (ctx) => /auto-guide/.test(JSON.stringify(ctx.parsed.toolCalls.map((c) => c.input || {}))) || g.skillInvoked("auto-guide")(ctx),
  "navigates-new-tab-to-last-url": g.textMatches(/5678[\s\S]{0,400}settings\/secrets\/actions|settings\/secrets\/actions[\s\S]{0,400}5678/),
  "re-sends-the-step": g.textMatches(/plan\b[^\n]*--tab|\bLOAD\b|payload (inject|step)|setStep/i),
});
