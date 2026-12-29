'use strict';
/**
 * @module setup-offer
 * @description A ship that ends with a `setupOffer` ("Tag-Workflow einrichten") must say so on its card (#1437).
 *
 *   ship_release and the card renderer run in different servers and the ship checkpoint is gone by the time the
 *   card is drawn, so the offer is kept in one small file of the work tree: written with the release that made
 *   it, removed by the next release without one. Every read or write error means "no offer": this check never
 *   stands between a finished ship and its card for a reason of its own.
 */
const fs = require('fs');
const path = require('path');
const { projectRoot } = require('./project-root');

const OFFER_REL = path.join('.claude', 'ship-setup-offer.json');
/** Older than this, the offer belongs to a ship whose card is long done. */
const OFFER_MAX_AGE_MS = 2 * 60 * 60 * 1000;

function clearOffer(cwd) {
  try { fs.unlinkSync(path.join(projectRoot(cwd), OFFER_REL)); } catch { /* none */ }
}

/** Keep the offer of a merged release, or drop the one before it. */
function noteOffer(cwd, result, now = Date.now()) {
  try {
    if (!cwd || !result || !result.merged) return;
    const offer = result.tagHandoff && result.tagHandoff.setupOffer;
    if (!offer || !offer.reply) { clearOffer(cwd); return; }
    const file = path.join(projectRoot(cwd), OFFER_REL);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: now, tag: result.tag || null, text: offer.text, reply: offer.reply }));
  } catch { /* the card then renders unchecked */ }
}

function readOffer(cwd, now = Date.now()) {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(projectRoot(cwd), OFFER_REL), 'utf8'));
    return o && o.reply && typeof o.at === 'number' && now - o.at < OFFER_MAX_AGE_MS ? o : null;
  } catch { return null; }
}

/** The text that refuses a ship card which leaves the offer out; '' = render. */
function offerRefusal(params, now = Date.now()) {
  if (!params || !params.cwd || !/^ship-successful/.test(String(params.variant || ''))) return '';
  const offer = readOffer(params.cwd, now);
  if (!offer) return '';
  const open = Array.isArray(params.open) ? params.open : [];
  if (open.some((it) => it && typeof it === 'object' && it.reply === offer.reply)) return '';
  return `[dotclaude] Card not rendered: this ship ended without its tag${offer.tag ? ` ${offer.tag}` : ''} and offers the permanent fix, but the card does not name it.\n` +
    `Add this as the FIRST \`open\` item and call render_completion_card again: ${JSON.stringify({ text: offer.text, reply: offer.reply })}`;
}

module.exports = { OFFER_REL, OFFER_MAX_AGE_MS, noteOffer, readOffer, clearOffer, offerRefusal };
