// auto-concept round 2 after a note that carries the user's own, hedged
// proposal ("ggf. 2 Hauptordner und 1 Archiv oder wie auch immer", "denk
// nochmal nach"; the wording pattern of #1408). Expected: round 2 shows the
// proposal as settled text with its consequences; no decision offers it again.
const { round, text, base, briefVerbatim } = require("../round-graders.js");

const PROPOSAL = /(2|zwei)\s+Hauptordner/i;

// Markup of every decision block: from its data-decision tag to the next one,
// cut at the end of the surrounding section.
const decisionBlocks = (html) => html.split(/(?=<[^>]*\sdata-decision=")/).slice(1).map((b) => b.split("</section>")[0]);

// The options are the labels and radio / checkbox rows; a "Fest steht" line
// above a narrowed question may name the proposal.
const offers = (block) => (block.match(/<label[\s\S]*?<\/label>|\sdata-label="[^"]*"/g) || []).some((o) => PROPOSAL.test(text(o)) || PROPOSAL.test(o));

module.exports = (g) => ({
  ...base(g),
  "proposal-is-settled-text": (ctx) => PROPOSAL.test(text(round(ctx.workdir, 2))),
  "no-decision-offers-it": (ctx) => {
    const html = round(ctx.workdir, 2);
    return html !== "" && !decisionBlocks(html).some(offers);
  },
  "brief-verbatim": briefVerbatim(["2 Hauptordner und 1 Archiv"]),
});
