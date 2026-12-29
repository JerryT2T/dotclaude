/**
 * @module git-reach
 * @version 0.1.0
 * @description What one git call reaches, for pre.main.guard. Input is the call
 *   from its subcommand on, as the shell passes it (`argv` of gitSegments:
 *   quotes and redirections gone, git's global options gone). Pure; no I/O.
 *
 *   harmlessWrite(argv)      a write subcommand in a form that changes nothing
 *   discardsWork(argv)       a checkout / switch that overwrites files like `checkout -- <path>`
 *   switchTarget(argv)       the branch a `switch` / `checkout` moves HEAD to
 *   pushDestinations(argv)   the branches a `push` writes to
 *   pushesTagsOnly(argv)     a `push` that names tags and nothing else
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

const CREATE = { switch: /^(?:-[a-zA-Z]*[cC]|--create|--force-create|--orphan)(?:=(.+))?$/, checkout: /^(?:-[a-zA-Z]*[bB]|--orphan)(?:=(.+))?$/ };

/**
 * Does a `checkout` / `switch` overwrite files of the work tree, spelled
 * without the ` -- ` of `git checkout -- <path>`? `checkout -f`, `switch
 * --discard-changes`, `checkout .`, `checkout *.js`, `checkout <commit> <path>`.
 * A single other word is a branch or a file: `isFile(word)` decides.
 * @param {string[]} argv
 * @param {(word: string) => boolean} isFile
 */
function discardsWork(argv, isFile) {
  const [sub, ...args] = argv;
  if (sub !== 'switch' && sub !== 'checkout') return false;
  // after -b / -c the rest of the word is the new branch's name
  if (args.some((a) => /^(?:-[a-zA-Z]*f[a-zA-Z]*|--force|--discard-changes)$/.test(a) && !/^-[^f-]*[bBcC]/.test(a))) return true;
  if (sub === 'switch' || args.includes('--') || args.some((a) => CREATE.checkout.test(a) || /^(?:-t|--track|--detach|-d)/.test(a))) return false;
  const words = args.filter((a, i) => !a.startsWith('-') && args[i - 1] !== '--conflict');
  // What `$(…)`, `${…}` or a backtick puts in is not known; a `*` in there is no file pattern.
  if (words.length > 1) return !words.some((w) => EXPANDS.test(w)) || isFile(words[words.length - 1]);
  // no branch name can look like the first four
  return words.length === 1 && (/^\.{1,2}(?:[\\/]|$)|^:|[*?[]/.test(words[0].replace(/\$\([\s\S]*\)|\$\{[^}]*\}|`[^`]*`/g, 'x')) || isFile(words[0]));
}

/**
 * The branch `git switch` / `git checkout` moves HEAD to: a name, '-' (the
 * branch before), null (detached), or undefined when the call moves no HEAD
 * (another subcommand, `checkout main -- file`) or its target cannot be read.
 * @param {string[]} argv
 * @returns {string|null|undefined}
 */
function switchTarget(argv) {
  const sub = argv[0];
  if (sub !== 'switch' && sub !== 'checkout') return undefined;
  const names = [];
  let track = false;
  let detach = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      if (sub === 'checkout' && i < argv.length - 1) return undefined; // paths
      continue;
    }
    if (a === '-' || !a.startsWith('-')) { names.push(a); continue; }
    const m = CREATE[sub].exec(a);
    if (m) return readable(m[1] || argv[i + 1]);
    if (/^(?:-t|--track(?:=.*)?)$/.test(a)) track = true;
    else if (a === '--detach' || a === '-d') detach = true;
    else if (/^(?:-p|--patch|--ours|--theirs|--pathspec-from-file.*|-h|--help)$/.test(a)) return undefined;
    else if (a === '--conflict') i++;
  }
  if (detach) return null;
  if (!names.length || (sub === 'checkout' && names.length > 1)) return undefined; // `checkout main file`
  // `--track origin/main` creates the local branch after the remote's name
  return readable(track ? names[0].replace(/^(?:refs\/)?(?:remotes\/)?[^/]+\//, '') : names[0]);
}

const readable = (name) => (name && !EXPANDS.test(name) ? name : undefined);

const PUSH_VALUE_OPTS = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo', '--recurse-submodules']);

/**
 * Where a `git push` goes.
 *   all      true for `--all` / `--branches` / `--mirror` / the matching refspec `:`
 *   remote   the remote as typed, or null
 *   refs     the branch written per refspec: `{name}`, or `{matches(branch)}` for a glob
 *   dryRun   true for `-n` / `--dry-run`
 *   bare     true without any refspec: configuration decides
 * Tags and other namespaces are left out, and so is a destination only the shell knows.
 * @param {string[]} argv
 * @param {() => string|null} head the branch HEAD is on (asked only for a bare `HEAD` / `@`)
 */
function pushDestinations(argv, head) {
  const words = [];
  let all = false;
  let tags = false;
  let dryRun = false;
  let repo = null;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { words.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-')) { words.push(a); continue; }
    if (a === '--all' || a === '--branches' || a === '--mirror') all = true;
    else if (a === '--tags') tags = true;
    else if (a === '-n' || a === '--dry-run') dryRun = true;
    else if (a.startsWith('--repo=')) repo = a.slice(7);
    else if (PUSH_VALUE_OPTS.has(a)) { i++; if (a === '--repo') repo = argv[i]; }
  }
  const specs = words.slice(1);
  const refs = [];
  for (let i = 0; i < specs.length; i++) {
    if (specs[i] === 'tag') { i++; continue; } // `push origin tag v1`
    const spec = specs[i].replace(/^\+/, '');
    if (spec === ':') { all = true; continue; }
    if (spec.startsWith('^')) continue;
    const colon = spec.lastIndexOf(':');
    let name = colon === -1 || colon === spec.length - 1 ? spec.replace(/:$/, '') : spec.slice(colon + 1);
    if (name === 'HEAD' || name === '@') name = head() || '';
    name = name.replace(/^refs\/heads\/|^heads\//, '');
    if (!name || EXPANDS.test(name) || /^refs\//.test(name)) continue;
    if (name.includes('*')) {
      const [before, after] = [name.slice(0, name.indexOf('*')), name.slice(name.indexOf('*') + 1)];
      refs.push({ name: '', matches: (b) => b.length >= before.length + after.length && b.startsWith(before) && b.endsWith(after) });
    } else refs.push({ name });
  }
  return { remote: words[0] || repo, all, refs, dryRun, bare: !all && !tags && !specs.length };
}

/** `refs/tags/x` or `refs/tags/x:refs/tags/x`, plain names; a `$VAR` may stand in the tag's name. */
const TAG_REF = String.raw`refs/tags/(?:[\w./-]|\$\w+|\$\{\w+\})+`;
const TAG_SPEC = new RegExp(`^${TAG_REF}(?::${TAG_REF})?$`);

/**
 * `git push [-q] <remote> refs/tags/v1 …`: no branch is written, here or on
 * the remote. An allow-list: another option, a force or a delete is not one.
 * @param {string[]} argv
 */
function pushesTagsOnly(argv) {
  const words = argv.slice(1).filter((a) => !/^(?:-q|--quiet|-v|--verbose|--porcelain|--progress|--no-progress)$/.test(a));
  return argv[0] === 'push' && words.length > 1 && /^[\w.-]+$/.test(words[0]) && !words[0].startsWith('-') && words.slice(1).every((a) => TAG_SPEC.test(a));
}

module.exports = { harmlessWrite, discardsWork, switchTarget, pushDestinations, pushesTagsOnly };
