'use strict';
/**
 * @module card-size
 * @plugin devops
 * @description How much the completion card draws (#1443): the user-wide setting `card.size`.
 *   `full` (default) is the whole card. `minimal` is for people who read, or listen to, the answer as chat text:
 *   title, one line pointing to that text, what waits for the user, and the buttons. A card is owed in both sizes
 *   (stop.flow.guard decides that and does not read this setting).
 */

const POINTER = { de: 'Das Ergebnis steht oben im Text.', en: 'The result is in the text above.' };

/** 'full' | 'minimal'. DEVOPS_CARD_SIZE wins; a test never depends on the setting of the machine it runs on. */
function cardSize(env = process.env, opts = {}) {
  const forced = env.DEVOPS_CARD_SIZE;
  if (forced === 'full' || forced === 'minimal') return forced;
  if (env.VITEST && !opts.home) return 'full';
  try {
    return require('./devops-config').load(opts.cwd || process.cwd(), opts).values.card.size;
  } catch {
    return 'full';
  }
}

/** The card model without what the text above already says; heading, context, points and buttons stay. */
function smallModel(model) {
  return {
    ...model, small: true, resultLines: [POINTER[model.lang === 'en' ? 'en' : 'de']], answerHtml: '',
    evidence: [], budget: null, pipeline: null, runContract: null, overrides: null, ladder: null,
  };
}

/** For the turn's card contract, before anything is written into fields that will not be drawn. */
const SMALL_CONTRACT = 'Card size: minimal (the user\'s setting card.size). Write the full result as your own text BEFORE you render the card ' +
  '(project thread: ONE post_message), and call the tool without `answer`, `changes` and `tests`: they are not drawn. ' +
  '`validation`, `open`, `pending` and `state` as always. This replaces the rules "answer into the `answer` field" and "the card is the only message about the result".';

/** Beside the rendered card: an answer that was passed anyway must still reach the user. */
function smallNote(params) {
  const lost = ['answer', 'changes', 'tests'].filter((k) => (typeof params[k] === 'string' ? params[k].trim() : Array.isArray(params[k]) && params[k].length));
  return '[CARD SIZE — DO NOT OUTPUT THIS BLOCK]\nThe user\'s setting card.size is minimal: the card points to the text above it.' +
    (lost.length ? ` Not drawn: ${lost.join(', ')}. If your text of this turn does not say it yet, write it now, before the card is shown (project thread: ONE post_message).` : '');
}

module.exports = { POINTER, cardSize, smallModel, SMALL_CONTRACT, smallNote };
