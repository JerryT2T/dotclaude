'use strict';
/**
 * @module dispatch/idle
 * @version 0.3.0
 * @plugin devops
 * @description Main-thread "nothing to do" check that keeps a worker thread
 *   from starting. A worker costs ~55 ms of start-up before the module reads
 *   its first line (measured 2026-11-29), and the hooks that run on EVERY tool
 *   call mostly end in `return null` after one fs read. A module in IDLE_CAPABLE
 *   exports `idle(hook)`: true only when its main() would return without a
 *   reply and without a side effect for this payload. The check is
 *   conservative — anything unexpected (no export, a throw, a non-boolean)
 *   means "run it". Requires only the module's own file in the dispatcher
 *   (its top level has no `require.main` work; plugin-guard is already loaded
 *   by the dispatcher).
 */

/** Modules that export `idle(hook)`. */
const IDLE_CAPABLE = new Set([
  'post.approval.clear',
  'post.concept.title',
  'pre.agent.relay',
  'pre.frustrated.readonly',
  // Every shell call or edit starts these; most have no state file, no crawl, a work branch.
  'pre.cleanup.gate',
  'pre.crawl.guard',
  'pre.edit.branch',
  'pre.run.contract',
  'post.run.contract',
  // Every prompt starts all UserPromptSubmit modules; for an ordinary one these have nothing to do.
  'prompt.burn.resume',
  'prompt.cleanup.gate',
  'prompt.flow.appstart',
  'prompt.flow.open-url',
  'prompt.frustrated.detect',
  'prompt.git.sync',
  'prompt.governor.resume',
  'prompt.hook.hardend',
  'prompt.knowledge.anchor',
  'prompt.plugin.scope',
  'prompt.poweroff.hint',
  'prompt.run.contract',
  'prompt.skill.overrides',
  'prompt.strict.enforce',
  'prompt.thread.notices',
  'prompt.worktree.branch-guard',
]);

/**
 * @param {Array<{name:string, file:string}>} modules selected modules
 * @param {object|null} payload parsed hook payload
 * @returns {Array} the modules that still need a worker
 */
function dropIdle(modules, payload) {
  if (!payload || typeof payload !== 'object' || process.env.DEVOPS_DISPATCH_NO_IDLE === '1') return modules;
  return modules.filter((m) => {
    if (!IDLE_CAPABLE.has(m.name)) return true;
    try {
      const fn = require(m.file).idle;
      return typeof fn === 'function' ? fn(payload) !== true : true;
    } catch { return true; }
  });
}

module.exports = { dropIdle, IDLE_CAPABLE };
