/**
 * @module git-reach
 * @version 0.1.0
 * @description What one git call reaches, for pre.main.guard. Input is the call
 *   from its subcommand on, as the shell passes it (`argv` of gitSegments:
 *   quotes and redirections gone, git's global options gone). Pure; no I/O.
 *
 *   harmlessWrite(argv)      a write subcommand in a form that changes nothing
 */

'use strict';

/** A word the shell still changes: it could turn into an option. */
const EXPANDS = /[$`]/;

/** Per subcommand: the options that keep it harmless, and the one that must be there. */
const HARMLESS = {
  clean: { needs: /^(?:-[dxXq]*n[ndxXq]*|--dry-run)$/, allows: /^(?:-[ndxXq]+|--dry-run|--quiet)$/ },
  restore: { needs: /^(?:--staged|-S)$/, allows: /^(?:--staged|-S|-q|--quiet)$/ },
  apply: { needs: /^--check$/, allows: /^(?:--check|--index|--cached|-R|--reverse|-v|--verbose|-q|--quiet|-p\d+)$/ },
};
const ABORTABLE = new Set(['merge', 'rebase', 'cherry-pick', 'revert', 'am']);

/**
 * `git clean -n`, `git restore --staged <paths>`, `git apply --check <patch>`
 * and `git merge|rebase|cherry-pick|revert|am --abort`. An allow-list: any
 * other option next to them, or a word only the shell knows, is not harmless.
 * @param {string[]} argv
 */
function harmlessWrite(argv) {
  const [sub, ...args] = argv;
  if (ABORTABLE.has(sub)) return args.length === 1 && args[0] === '--abort';
  const rule = Object.prototype.hasOwnProperty.call(HARMLESS, sub) ? HARMLESS[sub] : null;
  if (!rule || args.some((a) => EXPANDS.test(a))) return false;
  const end = args.indexOf('--');
  const opts = (end === -1 ? args : args.slice(0, end)).filter((a) => a.startsWith('-'));
  return opts.every((a) => rule.allows.test(a)) && opts.some((a) => rule.needs.test(a));
}

module.exports = { harmlessWrite };
