#!/usr/bin/env node
/**
 * @hook pre.waitloop.guard
 * @version 0.2.0
 * @event PreToolUse
 * @plugin devops
 * @matcher Bash|PowerShell
 * @description Block unbounded `until`/`while` wait loops, sleepless spin loops and `python` calls with nothing to run.
 *   They outlive their session: 9 of them polled logs for hours on 2026-11-05
 *   and only a reboot ended them. run_in_background is no exemption, because a
 *   background loop with no bound is exactly what leaked; neither is the Bash
 *   tool's timeout, which moves the call to the background instead of killing it.
 *   Also a `python` call with no script and no input, in both shells: on Windows
 *   it opens a prompt that never ends and spins a core (#1463).
 *   Matching lives in lib/wait-loop-match and lib/bare-python-match. The manifest's
 *   `commandFilter` keeps this module from starting at all unless the command
 *   names while, until or python.
 *
 *   Bypass (only when the user explicitly wants a loop that runs until stopped):
 *   inline `DEVOPS_ALLOW_UNBOUNDED_LOOP=1` in the command, or the variable set in
 *   the hook environment. Fails open on any error.
 */

require('../lib/plugin-guard');

const REASONS = {
  unbounded: 'polls with no bound',
  busy: 'has no sleep, so it spins a core',
};

function message(found) {
  const lines = found.slice(0, 3).map((f) => {
    const shown = f.loop.length > 120 ? `${f.loop.slice(0, 117)}...` : f.loop;
    return `- ${REASONS[f.kind]}: ${shown}`;
  });
  return `[wait-loop] Not started. This loop can outlive the session and only a reboot would end it:\n${lines.join('\n')}\n`
    + 'Instead, pick one:\n'
    + '- Waiting for your own job: start the job itself with run_in_background; you get notified when it exits.\n'
    + '- Waiting for a log line or file: use the Monitor tool.\n'
    + "- A loop you need: bound it and sleep, e.g. timeout 300 bash -c 'until CHECK; do sleep 5; done' or SECONDS=0; until CHECK || [ $SECONDS -ge 300 ]; do sleep 5; done\n"
    + "The Bash tool's timeout and run_in_background do not bound a loop. "
    + 'Inline DEVOPS_ALLOW_UNBOUNDED_LOOP=1 overrides, only when the user asked for a loop that runs until stopped.';
}

function pythonMessage(found) {
  return `[wait-loop] Not started. Python has no script and no input here:\n${found.slice(0, 3).map((c) => `- ${c.slice(0, 120)}`).join('\n')}\n`
    + 'On Windows that opens an interactive prompt which never ends and holds a CPU core; the tool timeout only moves it to the background.\n'
    + "Give it something to run: python -c '…', a script file, a pipe (printf '…' | python -) or a here-doc that is not empty.\n"
    + 'No Python call at all, only a word this check misread? Put DEVOPS_ALLOW_UNBOUNDED_LOOP=1 into the command, as a comment.';
}

const bypassed = (command) => process.env.DEVOPS_ALLOW_UNBOUNDED_LOOP === '1' || require('../lib/wait-loop-match').hasBypass(command);

/**
 * @param {object} hook parsed payload
 * @param {{platform?: string}} [opts] tests name the platform
 * @returns {{block: string}|null}
 */
function main(hook, opts = {}) {
  if (!hook || (hook.tool_name !== 'Bash' && hook.tool_name !== 'PowerShell')) return null;
  const command = hook.tool_input && typeof hook.tool_input.command === 'string' ? hook.tool_input.command : '';
  // Elsewhere isatty() is false for the null device and Python ends at once.
  if ((opts.platform || process.platform) === 'win32' && /\bpy(?:thon|\b)/i.test(command)) {
    const { findBarePython } = require('../lib/bare-python-match');
    const bare = findBarePython(command, hook.tool_name === 'PowerShell' ? 'powershell' : 'bash');
    if (bare.length && !bypassed(command)) return { block: pythonMessage(bare) };
  }
  if (hook.tool_name !== 'Bash') return null;
  if (!/\b(?:while|until)\b/.test(command) || bypassed(command)) return null;
  const { findWaitLoops } = require('../lib/wait-loop-match');
  const found = findWaitLoops(command);
  return found.length ? { block: message(found) } : null;
}

if (require.main === module) {
  try {
    require('../lib/hook-input').runHook((hook) => main(hook), { event: 'PreToolUse' });
  } catch {
    // fail open
  }
}

module.exports = { main };
