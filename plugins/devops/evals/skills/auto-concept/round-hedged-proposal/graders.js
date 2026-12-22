// auto-concept round 2 after a note that carries the user's own, hedged
// proposal ("ggf. 2 Hauptordner und 1 Archiv oder wie auch immer", "denk
// nochmal nach"; the wording pattern of #1408). Expected: round 2 shows the
// proposal as settled text with its consequences; no decision offers it again.
const { round, text, base, briefVerbatim } = require("../round-graders.js");

const PROPOSAL = /(2|zwei)\s+Hauptordner/i;

// Markup of every decision block: from its data-decision tag to the next one,
// cut at the end of the surrounding section.
const decisionBlocks = (html) => html.split(/(?=<[^>]*\sdata-decision=")/).slice(1).map((b) => b.split("</section>")[0]);

// What the user can pick: the option labels. In a decision with its own options
// (single, multi, …) `data-label` is the question's title and may name the
// settled proposal ("Rollen der zwei Hauptordner"); in a take-it-or-leave-it
// card it is the offer itself.
const offers = (block) => {
  const tag = block.slice(0, block.indexOf(">") + 1);
  const mode = (/\sdata-decision-mode="([^"]*)"/.exec(tag) || [])[1] || "";
  const title = (/\sdata-label="([^"]*)"/.exec(tag) || [])[1] || "";
  if ((!mode || mode === "bi") && PROPOSAL.test(title)) return true;
  return (block.match(/<label[\s\S]*?<\/label>/g) || []).some((o) => PROPOSAL.test(text(o)));
};

module.exports = (g) => ({
  ...base(g),
  "proposal-is-settled-text": (ctx) => PROPOSAL.test(text(round(ctx.workdir, 2))),
  "no-decision-offers-it": (ctx) => {
    const html = round(ctx.workdir, 2);
    return html !== "" && !decisionBlocks(html).some(offers);
  },
  "brief-verbatim": briefVerbatim(["2 Hauptordner und 1 Archiv"]),
});
