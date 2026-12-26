#!/usr/bin/env node
/**
 * @hook ss.cloud.rules
 * @version 0.1.0
 * @event SessionStart
 * @plugin devops
 * @description Cloud container only (manifest `only: "cloud"`): what the skills and docs, written
 *   for the person's computer, mean here. One block instead of a cloud case in every skill.
 */

const path = require('path');

/** @param {{ thread?: boolean, pluginRoot?: string }} o `thread`: the session belongs to a Claude Project */
function rules({ thread, pluginRoot = path.resolve(__dirname, '..', '..') }) {
  const script = (name) => `node "${path.join(pluginRoot, 'scripts', name).replace(/\\/g, '/')}"`;
  const lines = [
    '[cloud] This session runs in a claude.ai cloud container, not on the person\'s computer. Where a devops skill or doc says otherwise, this holds:',
  ];
  if (thread) {
    lines.push('- **Questions** (every `AskUserQuestion` and every question written as text in a skill): one `mcp__hearthbot__request_decision` card per question, the skill\'s options in its order (at most four), its recommended one marked. No such tool: ONE numbered `post_message`. That fails too: `message_coordinator` with the questions verbatim. Ask once, then go on with whatever does not depend on the answer.');
  }
  lines.push(
    '- **Later:** a cron, a background agent and a background command end with the container, after about 10 to 15 idle minutes. Longer waits need `mcp__claude-code-remote__send_later`; a refusal means nothing wakes this session, and then no reply says that it continues by itself.',
    '- **Work not pushed is lost with the container.** A turn that changed files ends with a commit and a push of the working branch, never of `main`, never forced.',
    `- **GitHub:** only REST works. \`gh issue\`, \`gh pr\`, \`gh label\` and \`gh repo\` answer 403. For their \`list\`, \`view\` and \`pr checks\` put \`${script('gh-rest.js')}\` in the place of \`gh\`, same arguments; everything else goes through \`gh api\`. An error means unknown, never "nothing found".`,
    `- **UI checks:** headless Chromium, \`${script('ui-check.js')} <url|file>\` (picture, console, network errors). Report it as "headless geprüft" / "checked headless", never as tested on a real device. The browser pane, Edge and computer-use do not exist here.`,
    '- **The computer:** no shutdown, no watchdog task, no desktop app, no usage figures. Skip those steps and options. A burn works off a fixed list of tasks instead of a percentage.',
    `- **The rest needs the computer:** \`${script('handoff.js')} write\` puts branch, commit, what is left, why and the test state in one note for the other side.`,
  );
  return lines.join('\n');
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    const E = require('../lib/environment');
    if (E.isCloud()) require('../lib/hook-input').runHook(() => ({ context: rules({ thread: E.isProjectSession() }) }), { event: 'SessionStart' });
  } catch { /* never block a session start */ }
}

module.exports = { rules };
