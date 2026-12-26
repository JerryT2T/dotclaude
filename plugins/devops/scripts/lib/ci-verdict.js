'use strict';
/**
 * @module scripts/lib/ci-verdict
 * @version 0.1.0
 * @plugin devops
 * @description One verdict over all GitHub Actions runs of a merge commit,
 *   shared by post-merge-watcher (writer) and ss.ship.verify (reconcile).
 */

/** A skipped or neutral run did not fail; everything else but success did. */
const PASSING = Object.freeze(['success', 'skipped', 'neutral']);
const isPassing = (conclusion) => PASSING.includes(conclusion);

/** Worst first: the first status present is the verdict. */
const RANK = ['failed', 'timeout', 'watching', 'success'];

/**
 * The `ci` block of the watcher state file. The flat fields name the run that
 * decides the verdict (all names on success), `runs` lists every run.
 * @param {Array<{runId:number, runUrl:string, workflowName:string, conclusion:?string, status:string}>} runs non-empty
 */
function summarize(runs) {
  const status = RANK.find((s) => runs.some((r) => r.status === s)) || 'failed';
  const decisive = runs.find((r) => r.status === status) || runs[0];
  const allPassed = status === 'success' && runs.length > 1;
  return {
    status,
    runId: decisive.runId,
    runUrl: decisive.runUrl,
    workflowName: allPassed ? [...new Set(runs.map((r) => r.workflowName))].join(', ') : decisive.workflowName,
    conclusion: allPassed ? 'success' : decisive.conclusion,
    runs,
  };
}

module.exports = { PASSING, isPassing, summarize };
