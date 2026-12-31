#!/usr/bin/env node
/**
 * @hook ss.lost.work
 * @version 0.1.0
 * @event SessionStart
 * @plugin devops
 * @description Tell a resumed session what a reboot took from it (#1472).
 *   Its last completion card said that background work still ran and that Claude
 *   reports back; the reboot ended that work and nothing said so. The first line
 *   of the next answer names it and how far it had got. Reads the transcript's
 *   tail only (lib/lost-work); a session that already answered since the boot,
 *   or whose last card had nothing pending, gets nothing.
 */

require('../lib/plugin-guard');

/** @param {{ names: string[], at: number, outputs: string[] }} lost */
function buildContext(lost) {
  const lines = [
    `[ss.lost.work] The computer was restarted after this session's last answer (${new Date(lost.at).toISOString()}). The background work its last card named as running ended with it, unfinished:`,
    ...lost.names.map((n) => `- ${n}`),
    ...(lost.ended ? [`(${lost.ended} of them reported back before the restart: look above which, and name only the rest.)`] : []),
    'Your next answer opens with ONE line on this, in the user\'s language, before anything else: which work the restart ended and how far it had got.',
  ];
  if (lost.outputs.length) lines.push('How far: read the end of its output, if the file still exists (gone or empty → "last state unknown", never a guess):', ...lost.outputs.map((o) => `  ${o}`));
  lines.push('Then go on with the prompt. Start the work again only when the prompt asks to continue it.');
  return lines.join('\n');
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook((hook) => {
      if (hook.source !== 'resume' || require('../lib/environment').isCloud()) return null;
      const lost = require('../lib/lost-work').lostWork(hook.transcript_path);
      return lost ? { context: buildContext(lost) } : null;
    }, { event: 'SessionStart' });
  } catch { /* never block a session start */ }
}

module.exports = { buildContext };
