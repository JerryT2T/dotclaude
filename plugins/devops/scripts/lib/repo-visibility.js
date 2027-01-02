'use strict';
/**
 * @module repo-visibility
 * @version 0.1.0
 * @plugin devops
 * @description Who can read the GitHub repo of a checkout. Asked before something that is only for
 *   the person goes into a commit. Unknown (no gh, offline, no GitHub repo) counts as public.
 */

const { execFileSync } = require('child_process');
const { ghCommand } = require('./gh');

/** @returns {'PUBLIC'|'PRIVATE'|'INTERNAL'|null} null: nobody answered */
function ask(cwd) {
  try {
    const [file, args] = ghCommand(['repo', 'view', '--json', 'visibility']);
    const out = execFileSync(file, args, { cwd, encoding: 'utf8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    return String(JSON.parse(out).visibility || '').toUpperCase() || null;
  } catch { return null; }
}

const known = new Map();
/** True only for a repo that GitHub calls private or internal. One question per checkout and process. */
function isPrivateRepo(cwd) {
  if (!known.has(cwd)) known.set(cwd, module.exports.ask(cwd));
  return known.get(cwd) === 'PRIVATE' || known.get(cwd) === 'INTERNAL';
}

module.exports = { ask, isPrivateRepo, forget: () => known.clear() };
