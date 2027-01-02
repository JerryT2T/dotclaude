#!/usr/bin/env node
/**
 * @hook ss.cloud.rules
 * @version 0.5.0
 * @event SessionStart
 * @plugin devops
 * @description Cloud container only (manifest `only: "cloud"`): what the skills and docs, written
 *   for the person's computer, mean here. One block instead of a cloud case in every skill.
 *   A resume keeps the context, so the unchanged block is not repeated there; a compaction
 *   drops it, so there it comes again; so does the thread effort line (prompt.cloud.state).
 */

const path = require('path');

/**
 * @param {{ thread?: boolean, conceptPlace?: string, pluginRoot?: string }} o `thread`: the session belongs to a
 *   Claude Project; `conceptPlace`: the person's setting from the repo's cloud profile
 */
function rules({ thread, conceptPlace, pluginRoot = path.resolve(__dirname, '..', '..') }) {
  const script = (name) => `node "${path.join(pluginRoot, 'scripts', name).replace(/\\/g, '/')}"`;
  const lines = [
    '[cloud] This session runs in a claude.ai cloud container, not on the person\'s computer. Where a devops skill or doc says otherwise, this holds:',
  ];
  if (thread) {
    lines.push('- **Questions** (every `AskUserQuestion` and every question written as text in a skill): one `mcp__hearthbot__request_decision` card per question, the skill\'s options in its order (at most four), its recommended one marked (`recommended`, never "(Recommended)" in the label: a label holds 40 bytes and the run contract reads it). The /auto-cleanup deletion gate reads a card only when its question starts with `Dry-Run` and names every branch and worktree; too long for a card: `post_message`. No such tool: ONE numbered `post_message`. That fails too: `message_coordinator` with the questions verbatim. Ask once, then go on with whatever does not depend on the answer.');
    if (conceptPlace === 'computer') lines.push('- **Concept pages** (/auto-concept) open on the person\'s computer, their setting: hand the concept over and publish no artifact; the claude.ai page only when no computer is online, with that reason in one line (artifact-fallback.md § Concept on the computer).');
  }
  lines.push(
    '- **Later:** a cron, a background agent and a background command end with the container, after about 10 to 15 idle minutes. Longer waits need `mcp__claude-code-remote__send_later`; a refusal means nothing wakes this session, and then no reply says that it continues by itself.',
    '- **Work not pushed is lost with the container.** A turn that changed files ends with a commit and a push of the working branch, never of `main`, never forced.',
    `- **GitHub:** only REST works. \`gh issue\`, \`gh pr\`, \`gh label\` and \`gh repo\` answer 403. For their \`list\`, \`view\` and \`pr checks\` put \`${script('gh-rest.js')}\` in the place of \`gh\`, same arguments; everything else goes through \`gh api\`. An error means unknown, never "nothing found".`,
    `- **UI checks:** headless Chromium, \`${script('ui-check.js')} <url|file>\`. Report it as "headless geprüft" / "checked headless", never as tested on a real device. The browser pane and computer-use do not exist here. Offered \`mcp__claude-in-chrome__*\` tools drive the person's own Edge: web tasks only (/auto-guide).`,
    '- **The computer:** no shutdown, no watchdog task, no desktop app. Skip those steps and options. What only the computer can do: say that it was not done and hand it over (last line), never a how-to.',
    `- **Usage:** \`get_usage\` works here, or \`${script('cloud-usage.js')}\`: reused for 5 minutes. A failed reading is unknown, never 0 %.`,
    `- **Burn and other long runs:** follow modes/burn.md § Cloud. The tasks go into \`${script('task-queue.js')} init --max <n> --hours <h> "<task>"…\`, \`next\` decides about each further one and the end, \`wake\` names the one wake-up to arm; commit, push and \`done\` after every task.`,
    `- **The rest needs the computer:** \`${script('handoff.js')} write --left "…" --why "…" --tests "…"\` pushes the branch and writes one note. "lokal weitermachen" / "continue locally" means: do that, then give the note to the coordinator, which starts a local thread. Taking over work: \`${script('handoff.js')} check --branch <name>\` first.`,
  );
  if (thread) lines.push('- **A rule about how devops behaves** (skill, hook, card, title, ship, web guide) goes to an issue on the plugin repo by do-learn, never to project memory, whatever the prompt says about saving facts. Only the person\'s own request for memory changes that.');
  return lines.join('\n');
}

if (require.main === module) {
  try {
    require('../lib/plugin-guard');
    const E = require('../lib/environment');
    if (E.isCloud()) require('../lib/hook-input').runHook((hook) => {
      const { conceptPlace } = require('../lib/cloud-profile').readProfile({ cwd: hook.cwd });
      const context = rules({ thread: E.isProjectSession(), conceptPlace });
      const turnState = require('../lib/turn-state');
      if (hook.source !== 'resume') try { turnState.set(hook.session_id, 'threadEffortSent', ''); } catch { /* said once is fine */ }
      if (hook.source === 'resume' && turnState.get(hook.session_id, 'cloudRulesSent') === context) return null;
      try { turnState.set(hook.session_id, 'cloudRulesSent', context); } catch { /* the block comes once more */ }
      return { context };
    }, { event: 'SessionStart' });
  } catch { /* never block a session start */ }
}

module.exports = { rules };
