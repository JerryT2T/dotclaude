'use strict';
/**
 * @module gh
 * @version 0.1.0
 * @plugin devops
 * @description The one way plugin code asks GitHub about issues, PRs, labels and the repo.
 *
 *   `gh issue`, `gh pr`, `gh label` and `gh repo view` speak GraphQL, which a claude.ai cloud
 *   session answers with HTTP 403; a caller that takes the failure for an empty list then
 *   reports "nothing found". `ghCommand(args)` gives the program to start for one gh call:
 *   on the person's computer `gh` itself with the arguments untouched, in the cloud
 *   scripts/gh-rest.js, which takes the same arguments, asks REST and prints the same JSON.
 *
 *     execFileSync(...ghCommand(['pr', 'list', '--json', 'number']), { cwd, … })
 *
 *   A test (gh.guard.test.js) keeps direct GraphQL calls out of the plugin's code.
 */

const path = require('path');

const CLI = path.join(__dirname, '..', 'gh-rest.js');
/** What the REST stand-in answers; every other gh call goes to gh in the cloud too. */
const TRANSLATED = {
  issue: ['list', 'view'],
  pr: ['list', 'view', 'checks', 'edit'],
  label: ['list'],
  repo: ['view'],
};

/** Same switch as the ship tools (mcp-server/ship/lib/github.js restMode). */
function restMode(env = process.env) {
  return env.CLAUDE_CODE_REMOTE === 'true' || env.DEVOPS_GH_REST === '1';
}

function isTranslated(args) {
  return (TRANSLATED[args[0]] || []).includes(args[1]);
}

/** @param {string[]} args gh arguments @returns {[string, string[]]} program and arguments to start */
function ghCommand(args, env = process.env) {
  return restMode(env) && isTranslated(args) ? [process.execPath, [CLI, ...args]] : ['gh', args];
}

module.exports = { ghCommand, restMode, isTranslated, TRANSLATED, CLI };
