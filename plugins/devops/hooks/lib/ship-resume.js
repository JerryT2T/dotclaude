'use strict';
/**
 * @module ship-resume
 * @version 1.1.0
 * @plugin devops
 * @description Is this prompt the user picking up an interrupted ship?
 *   Shared by prompt.ship.detect (which then emits the resume mandate) and
 *   prompt.flow.title-work (which then marks `⏳ ➜ 🚀 `, never the
 *   hourglass): after a usage limit or a crash the user types "weiter", not
 *   "ship", and the session must still read as shipping in the title and
 *   end with a ship card.
 *
 *   A prompt resumes a ship when an open checkpoint (lib/ship-checkpoint.js)
 *   belongs to this work tree AND the prompt is a continuation ("weiter",
 *   "continue", the app's "Continue from where you left off."), a short
 *   affirmation or a ship prompt itself. Anything else is new work: the
 *   checkpoint stays and ss.ship.resume / the next ship prompt pick it up.
 */

const { openCheckpoint, isShipDone, branchOf, nextStep, describeCheckpoint } = require('./ship-checkpoint');
const { isShipIntent } = require('./ship-intent');

// Only words that name nothing else: "continue with the login page", "mach
// weiter mit dem menü" and "continue without shipping" are other work, and a
// resumed ship merges unasked.
const LEAD = String.raw`(?:(?:(?:das\s+)?limit\s+ist\s+(?:wieder\s+)?\S+|(?:ich\s+)?bin\s+(?:wieder\s+)?(?:da|zurück)|ok|okay|ja|yes|yep|gut|so|jetzt|now|los|einfach|just|bitte|please|kannst\s+du|du\s+kannst|can\s+you|you\s+can)[,.!]?\s+)*`;
const TAIL = String.raw`(?:[,.!]?\s+(?:bitte|please|now|jetzt|danke|thanks|mit\s+dem\s+ship(?:pen)?|shippen|with\s+(?:the\s+)?(?:ship|shipping|release)|(?:from\s+)?where\s+(?:you|we)\s+(?:left\s+off|stopped|were)|(?:da\s+)?wo\s+du\s+(?:aufgehört\s+hast|warst|stehen\s*geblieben\s+bist)))*`;
const BARE_YES = /^(ja|yes|yep|jap|ok|okay|go|mach|klar|bitte)[.,!]*$/i;
const CONTINUE = [
  new RegExp(String.raw`^${LEAD}(?:mache?\s+(?:(?:bitte|einfach|da)\s+)*)?weiter(?:\s*machen)?${TAIL}[\s.!]*$`, 'i'),
  new RegExp(String.raw`^${LEAD}(?:(?:den\s+)?ship\s+)?fortsetzen[\s.!]*$`, 'i'),
  new RegExp(String.raw`^${LEAD}(?:continue|resume|go\s+on|carry\s+on|keep\s+going)(?:\s+(?:it|(?:the\s+)?ship|shipping|the\s+release))?${TAIL}[\s.!]*$`, 'i'),
  BARE_YES,
];

/** True when the prompt continues whatever was interrupted. */
function isContinuation(prompt) {
  const p = require('./prompt-clause').foldUmlauts(prompt || '').trim();
  if (!p || p.length > 120) return false;
  return CONTINUE.some((re) => re.test(p));
}

/**
 * A bare "ja" to a question that has nothing to do with a ship ("Soll ich die
 * Seite umbauen?") resumes none, though the checkpoint is still open. Without
 * a readable last answer, or after a limit or an error, it does.
 */
function answersSomethingElse(prompt, transcriptPath) {
  if (!transcriptPath || !BARE_YES.test(String(prompt || '').trim())) return false;
  try {
    const { safeReadTranscript, lastAssistantText } = require('./card-guard');
    const last = lastAssistantText(safeReadTranscript(transcriptPath) || '').trim();
    return /\?[\s*_"“”)]*$/.test(last) && !/ship|merge|release|deploy|push|\bpr\b|limit|fortsetz|resume|continue/i.test(last);
  } catch { return false; }
}

/**
 * The open checkpoint this prompt resumes, or null.
 * @param {string} prompt
 * @param {string} cwd
 * @param {string} [transcriptPath] tells what a bare "ja" answers
 * @returns {{ checkpoint: object, next: string, summary: string }|null}
 */
function shipResumeFor(prompt, cwd, transcriptPath) {
  if (!cwd) return null;
  if (!isContinuation(prompt) && !isShipIntent(prompt)) return null;
  if (answersSomethingElse(prompt, transcriptPath)) return null;
  const cp = openCheckpoint(cwd);
  if (!cp || isShipDone(cp)) return null; // a merged ship is live: nothing to resume (#806)
  return { checkpoint: cp, next: nextStep(cp), summary: describeCheckpoint(cp) };
}

/**
 * The checkpoint of a ship that already merged (tag verified) but whose
 * cleanup never finished, or null. Reported as a leftover to clear, never
 * resumed.
 * @param {string} cwd
 * @returns {{ checkpoint: object, summary: string }|null}
 */
function cleanupLeftoverFor(cwd) {
  if (!cwd) return null;
  const cp = openCheckpoint(cwd);
  if (!cp || !isShipDone(cp)) return null;
  return { checkpoint: cp, summary: describeCheckpoint(cp), cwd };
}

/** The note for a merged ship whose cleanup is still pending. */
function cleanupLeftoverInstruction({ checkpoint: cp, summary, cwd }) {
  const branch = branchOf(cp, cwd);
  const tag = cp.steps.release.tag ? ` (${cp.steps.release.tag})` : '';
  return [
    `[ship-cleanup-leftover] The ship of branch ${cp.branch || '?'} is already DONE: release merged and the tag${tag} is verified. Only the cleanup did not finish.`,
    `State: ${summary}`,
    'This is NOT an interrupted ship: do NOT resume it, do NOT start a resume subagent, do NOT set the "Shipping" title, and never repeat bump, PR or tag.',
    `To clear the leftover (sentinel + checkpoint) call ship_cleanup({ ${branch ? `branch: "${branch}", ` : ''}cwd, keep: true }) once; if it is denied, say so in one line and carry on with the user's request.`,
  ].join('\n');
}

module.exports = { isContinuation, shipResumeFor, cleanupLeftoverFor, cleanupLeftoverInstruction };
