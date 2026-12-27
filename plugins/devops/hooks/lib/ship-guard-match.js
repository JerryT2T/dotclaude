/**
 * @module ship-guard-match
 * @version 0.6.0
 * @description Pure matcher for pre.ship.guard — decides whether a Bash command
 *   is a REAL manual PR create/merge invocation that must go through /do-ship.
 *
 *   Holds the gh call matching pre.issue.guard shares (issue-guard-match.js):
 *   line continuations joined, env prefixes and wrappers, a path to the binary,
 *   `gh.exe`, any case, gh's global flags before or after the group.
 *   A `gh api` call to a merge endpoint counts only when it writes: an explicit
 *   write method or a field. A plain GET reads the merge status.
 *
 *   Split out of pre.ship.guard.js so the logic is unit-testable, and to fix the
 *   #198 bonus defect: the old guard tested its patterns against the entire
 *   command string, so it false-positived when "gh pr create" merely appeared
 *   inside quoted text (an issue body, a commit message, a here-string) rather
 *   than as an actual invocation.
 *
 *   Reading (one parser for every guard, lib/shell-scan.js; what a shell call
 *   really runs, lib/shell-inner.js): the command is cut into simple commands
 *   from left to right. Quoted text, comments and here-doc bodies are no
 *   commands; `$(…)`, backticks, `bash -c '…'`, `cmd /c …`, `pwsh -c …` and a
 *   here-doc fed to a shell are. A quote that never ends hides nothing.
 *   The patterns then run on one normalised line per command (`git <verb> …`),
 *   without git's global options, wrappers and redirections.
 *
 *   Every matcher takes `{ shell }` ('bash' | 'powershell'): quotes, escapes
 *   and comments differ. Default is bash.
 *
 *   This is a nudge, not a security boundary — over-stripping quotes is fine; the
 *   goal is zero false positives on documentation/quoted text while still
 *   catching the direct `gh pr create …` invocations Claude actually issues.
 */

const { scanShell, maskOf, commandMask } = require('./shell-scan');
const { eachCommand, gitVerbIndex } = require('./shell-inner');

// A command position: start of string, or immediately after a shell separator
// (newline, ; & | ( ) { }). `&&` / `||` are covered by the single & / | chars.
const BOUNDARY = String.raw`(?:^|[\n;&|(){}])\s*`;

// A gh call at a command position: also after a backtick, behind env assignments
// and wrappers, with a path to the binary.
const GH_CALL = String.raw`(?:^|[\n;&|(){}\x60])[ \t]*`
  + String.raw`(?:(?:env|command|exec|sudo|time|nohup)[ \t]+|[A-Za-z_][A-Za-z0-9_]*=\S*[ \t]+)*`
  + String.raw`(?:[^\s;&|()]*[\\/])?gh(?:\.exe)?`;

/** A gh flag, optionally with a value that is not itself one of `keywords`. */
function ghFlag(keywords) {
  const stop = keywords.map((k) => k + String.raw`\b`).join('|');
  return String.raw`[ \t]+-[\w-]+(?:=\S*|[ \t]+(?!${stop}|-)[^\s;&|]+)?`;
}

/** `gh <group> <verb>` with global flags around the group; `m[1]` is the verb. */
function ghVerbRe(group, verbs) {
  const flag = ghFlag([group, ...verbs, 'api']);
  return new RegExp(
    GH_CALL + `(?:${flag})*` + String.raw`[ \t]+` + group + `(?:${flag})*` + String.raw`[ \t]+(${verbs.join('|')})\b`,
    'gi'
  );
}

/** `gh api` at a command position: the rest of the segment decides. */
function ghApiRe(keywords) {
  return new RegExp(GH_CALL + `(?:${ghFlag(keywords)})*` + String.raw`[ \t]+api\b`, 'gi');
}

const PR_WRITE_RE = ghVerbRe('pr', ['create', 'merge']);
const PR_API_RE = ghApiRe(['pr', 'create', 'merge', 'api']);
const API_MERGE_PATH_RE = /(?:^|\s)\S*pulls\/[^\s/?]+\/merge(?:\?\S*)?(?=\s|$)/i;
const API_METHOD_RE = /(?:^|\s)(?:-X|--method)(?:[ \t]+|=)?([A-Za-z]+)/;
const API_WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);
const API_FIELD_RE = /(?:^|\s)(?:-[fF]|--field|--raw-field|--input)/;
/** Does this `gh api` segment write? An explicit method decides, else a field does. */
function isApiWrite(args) {
  const method = API_METHOD_RE.exec(args);
  if (method) return API_WRITE_METHODS.has(method[1].toUpperCase());
  return API_FIELD_RE.test(args);
}

/** An option whose value is free text: a quoted `--hard` behind it is no option. */
const TEXT_OPTION = /^(?:-[a-zA-Z]*[mFe]|--(?:message|file|exclude|grep|author|trailer|format))$/;

/** One word of a command for the patterns: its value when that is a plain word, else its mask. */
function patternWord({ v, m }, i, words) {
  if (v === m || !/^[\w./:@^~+-][\w./:@^~+=-]*$/.test(v)) return m;
  return v.startsWith('-') && i > 0 && TEXT_OPTION.test(words[i - 1].v) ? m : v;
}

/**
 * Every gh call of `cmd` as one line: `gh <args…>`, quotes removed, whitespace
 * and separators inside an argument as `_`. `command` is eachCommand's entry.
 * @returns {{line: string, command: object}[]}
 */
function ghCalls(cmd, { shell } = {}) {
  const out = [];
  eachCommand(cmd, shell, (command) => {
    if (command.head !== 'gh') return;
    out.push({ line: ['gh', ...command.args.slice(1).map((a) => a.replace(/[\s;&|(){}`]+/g, '_'))].join(' '), command });
  });
  return out;
}

/**
 * The command with quoted text, comments, here-doc bodies and substitutions
 * removed (blanks), so command words inside prose don't match.
 * @param {string} s
 * @returns {string}
 */
function stripQuoted(s, { shell } = {}) {
  return maskOf(scanShell(s, shell), ' ').replace(/ {2,}/g, ' ');
}

/** Like stripQuoted, offsets preserved. */
function maskQuoted(s, { shell } = {}) {
  return maskOf(scanShell(s, shell), ' ');
}

/**
 * Like maskQuoted, but a removed quote becomes underscores, so a quoted
 * argument (`git -C "my dir" commit`) stays one non-space token.
 */
function maskQuotedToken(s, { shell } = {}) {
  return commandMask(scanShell(s, shell));
}

// The global options git takes before its subcommand: `-C <dir>`, `-c k=v`,
// `--git-dir[=]<p>`, `--work-tree[=]<p>`, `--no-pager` and friends. Leading
// `VAR=value` assignments are a command prefix as well.
const ENV_PREFIX = String.raw`(?:[A-Za-z_]\w*=[^\s;&|]*\s+)*`;
// A git call also stands after a backtick substitution and behind a shell keyword
// (`then git commit`, `do …`, `else …`, `! …`, `time …`).
const GIT_BOUNDARY = String.raw`(?:^|[\n;&|(){}\x60])\s*(?:(?:then|do|else|elif|if|while|until|time|!)\s+)*`;
const GIT_GLOBAL_OPTS = String.raw`(?:\s+(?:-C\s+\S+|-c\s+\S+|--(?:git-dir|work-tree|namespace|config-env|attr-source)(?:=\S+|\s+\S+)|--(?:exec-path|super-prefix)=\S+|--no-pager|--paginate|-p|-P|--bare|--no-replace-objects|--no-lazy-fetch|--no-optional-locks|--no-advice|--(?:literal|glob|noglob|icase)-pathspecs))*`;
/** The end of a subcommand word: whitespace, a separator, or the end. */
const WORD_END = String.raw`(?=[\s;&|(){}]|$)`;

/**
 * A regex for a real `git … <subcommand…>` invocation at a command position —
 * chained (`a && git commit`), with global options (`git -C . commit`,
 * `git -c k=v commit`) or env prefixes. Run it on maskQuotedToken() output.
 * @param {string} rest regex source for the subcommand and what follows
 * @returns {RegExp}
 */
function gitCommandRe(rest) {
  return new RegExp(GIT_BOUNDARY + ENV_PREFIX + String.raw`git(?:\.exe)?` + GIT_GLOBAL_OPTS + String.raw`\s+` + rest, 'm');
}

/**
 * Every git call of `cmd`, as one pattern line (`git <verb> <args…>`) each,
 * and what is left of the command text without them (`rest`): a write the
 * walk did not read as a git call (exotic syntax) still matches there.
 */
function readGit(cmd, shell, visit, dir) {
  const units = new Map();
  eachCommand(cmd, shell, (command, state) => {
    if (!units.has(command.unit)) units.set(command.unit, []);
    if (visit(command, state)) units.get(command.unit).push(command);
  }, dir);
  const rest = [];
  for (const [unit, read] of units) {
    const mask = commandMask(unit);
    const parts = [];
    let at = 0;
    for (const c of read) { parts.push(mask.slice(at, c.a - unit.start), ' '); at = c.b - unit.start; }
    parts.push(mask.slice(at));
    // one blank per run: the patterns start with `\s*` at every separator
    rest.push(parts.join('').replace(/\s+/g, (w) => (w.includes('\n') ? '\n' : ' ')));
  }
  return rest;
}

/** The pattern line of a git command, or null when it is none (or has no verb of its own). */
function gitLine(command) {
  if (command.head !== 'git') return null;
  const words = command.words.slice(command.at);
  const verb = gitVerbIndex(command.args);
  return verb < words.length ? ['git', ...words.slice(verb).map(patternWord)].join(' ') : null;
}

/**
 * Does `cmd` invoke git with one of the subcommand patterns, directly, in a
 * substitution or through a shell wrapper? Quoted text, comments, here-doc
 * bodies and here-strings never match.
 * @param {string} cmd
 * @param {RegExp[]} res built by gitCommandRe
 * @param {{shell?: string}} [opts]
 * @returns {boolean}
 */
function matchesGitCommand(cmd, res, { shell } = {}) {
  if (!cmd || typeof cmd !== 'string') return false;
  let hit = false;
  const rest = readGit(cmd, shell, (command) => {
    const line = gitLine(command);
    if (line && !hit) hit = res.some((re) => re.test(line));
    return line !== null;
  });
  return hit || rest.some((text) => res.some((re) => re.test(text)));
}

/**
 * @param {string} cmd  Raw Bash or PowerShell command from the tool input.
 * @param {{shell?: string}} [opts]
 * @returns {boolean}   true only for a real manual PR create/merge invocation.
 */
function isManualShipCommand(cmd, opts) {
  if (!cmd || typeof cmd !== 'string') return false;
  return ghCalls(cmd, opts).some(({ line }) => {
    if (line.search(PR_WRITE_RE) !== -1) return true;
    if (line.search(PR_API_RE) === -1) return false;
    return API_MERGE_PATH_RE.test(line) && isApiWrite(line);
  });
}

// ── the directory a git command acts on ─────────────────────────────────────

const DIR_CHANGERS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl', 'push-location', 'popd', 'pop-location']);
const DIR_PUSHERS = new Set(['pushd', 'push-location']);
const DIR_POPPERS = new Set(['popd', 'pop-location']);

/** Directory a `--git-dir` / `GIT_DIR` value stands for: `<work tree>/.git` → the work tree. */
function gitDirTarget(base, value) {
  const d = resolveDir(base, value);
  if (!d) return null;
  return /^\.git$/i.test(require('path').basename(d)) ? require('path').dirname(d) : d;
}

/**
 * Is this git segment a pure fast-forward of main/master to its remote
 * (`git merge --ff-only <remote>/main`, `git pull --ff-only [<remote> [main]]`)?
 * That moves the ref to what the remote already has and is no own work on
 * main — the post-ship "local main up to date" step. Everything else (another
 * branch, no --ff-only, extra options) is not.
 * @param {string[]} argv the git call from its subcommand on (gitSegments' `argv`)
 * @param {(name: string) => boolean} [isRemote]
 * @param {(name: string) => boolean} [isDefault] is this the checked-out default branch of a repo that names it otherwise?
 * @returns {boolean}
 */
function isFastForwardOfMain(argv, isRemote, isDefault = () => false) {
  const [sub, ...rest] = argv || [];
  if (sub !== 'merge' && sub !== 'pull') return false;
  if (!rest.includes('--ff-only')) return false;
  const args = rest.filter(t => !t.startsWith('-'));
  if (rest.some(t => t.startsWith('-') && !['--ff-only', '-q', '--quiet', '-v', '--verbose'].includes(t))) return false;
  const NAME = /^[A-Za-z0-9._-]+$/;
  const isTarget = (name) => /^(?:main|master)$/i.test(name) || isDefault(name) === true;
  if (sub === 'merge') {
    const full = args.length === 1 ? /^refs\/remotes\/([A-Za-z0-9._-]+)\/(.+)$/.exec(args[0]) : null;
    if (full) return isTarget(full[2]);
    const m = args.length === 1 ? /^([A-Za-z0-9._-]+)\/(.+)$/.exec(args[0]) : null;
    // `<x>/main` is a fast-forward of the remote's main only when <x> IS a remote: a local branch
    // `feature/main` carrying own commits is not. No answer from the caller means not one.
    return Boolean(m) && NAME.test(m[1]) && isTarget(m[2]) && typeof isRemote === 'function' && isRemote(m[1]) === true;
  }
  if (args.length > 2 || args.some(a => !NAME.test(a))) return false;
  return args.length < 2 || isTarget(args[1]);
}

/**
 * `arg` relative to `base`; null when the shell, not this parser, decides it
 * (variable, substitution, `cd -`, glob, unknown base for a relative path).
 */
function resolveDir(base, arg) {
  if (typeof arg !== 'string' || !arg || /[$%\x60*?]/.test(arg) || arg === '-') return null;
  const path = require('path');
  let a = arg;
  if (a === '~' || a.startsWith('~/') || a.startsWith('~\\')) a = require('os').homedir() + a.slice(1);
  // Git Bash writes drive paths as /c/dir.
  if (process.platform === 'win32') a = a.replace(/^\/([A-Za-z])(?=\/|$)/, (_m, d) => `${d.toUpperCase()}:`);
  if (!path.isAbsolute(a) && !base) return null;
  const full = path.resolve(base || '/', a);
  // A target that does not exist is unknown, not a place: the failed `cd typo`
  // leaves the shell where it was, so the write must fall back to the cwd.
  try { if (!require('fs').statSync(full).isDirectory()) return null; } catch { return null; }
  return full;
}

/**
 * Every git call of `cmd` with the directory it acts on: the session's `cwd`
 * moved by earlier `cd <dir>` / `pushd <dir>` / `Set-Location <dir>` commands,
 * then by the `-C <dir>` options of the call itself. `dir` is null when it
 * cannot be read (variable, `--git-dir`, `cd -` …); the caller then falls back
 * to the cwd. Substitutions and shell wrappers are followed; their `cd` does
 * not leak out.
 *
 * `text` is the command as typed, `argv` its words from the subcommand on
 * (values, redirections dropped), `line` what the gitCommandRe patterns run on.
 *
 * @param {string} cmd
 * @param {string} cwd
 * @param {{shell?: string}} [opts]
 * @returns {{text: string, dir: string|null, argv: string[], line: string}[]}
 */
function gitSegments(cmd, cwd, { shell } = {}) {
  if (!cmd || typeof cmd !== 'string') return [];
  const out = [];
  const pushed = new WeakMap(); // the pushd stack of each walk state
  const rest = readGit(cmd, shell, (command, state) => {
    const { head, args } = command;
    if (DIR_POPPERS.has(head)) { const s = pushed.get(state); state.dir = s && s.length ? s.pop() : null; return false; }
    if (DIR_CHANGERS.has(head)) {
      if (DIR_PUSHERS.has(head)) { if (!pushed.has(state)) pushed.set(state, []); pushed.get(state).push(state.dir); }
      const arg = args.slice(1).find((t) => !t.startsWith('-') && !/^\/[a-z]$/i.test(t));
      state.dir = arg === undefined ? null : resolveDir(state.dir, arg);
      return false;
    }
    const line = gitLine(command);
    if (!line) return false;
    const verb = gitVerbIndex(args);
    const { a, b, unit } = command;
    out.push({ text: unit.src.slice(a, b), dir: gitDir(state.dir, command.env, args.slice(1, verb)), argv: args.slice(verb), line });
    return true;
  }, cwd || null);
  Object.defineProperty(out, 'rest', { value: rest });
  return out;
}

/** The directory of one git call: `base` moved by its `-C`, `--git-dir`, `--work-tree` options and env. */
function gitDir(base, env, opts) {
  let dir = base;
  let workTree;
  let repo;
  for (const e of env) {
    const em = /^(GIT_DIR|GIT_WORK_TREE)=(.*)$/.exec(e);
    if (em && em[1] === 'GIT_DIR') repo = em[2];
    else if (em) workTree = em[2];
  }
  // The option beats the env var; a work tree beats a git dir. A value that
  // cannot be read leaves the directory unknown (the caller uses the cwd).
  for (let j = 0; j < opts.length; j++) {
    const m = /^(--git-dir|--work-tree)(?:=(.*))?$/.exec(opts[j]);
    if (opts[j] === '-C') dir = resolveDir(dir, opts[++j]);
    else if (m) {
      const val = m[2] === undefined ? opts[++j] : m[2];
      if (m[1] === '--work-tree') workTree = val; else repo = val;
    } else if (/^(?:-c|--namespace|--config-env|--attr-source)$/.test(opts[j])) j++;
  }
  if (workTree !== undefined) return resolveDir(dir, workTree);
  return repo !== undefined ? gitDirTarget(dir, repo) : dir;
}

/**
 * Does the command still hold a git call matching one of `res` outside of the
 * attributed `segments`? Then a write exists that gitSegments did not account
 * for (exotic syntax): the caller checks the session's folder too.
 * @param {object[]} segments the result of gitSegments
 * @param {RegExp[]} res built by gitCommandRe
 * @returns {boolean}
 */
function unattributedGitWrite(segments, res) {
  return (segments.rest || []).some((text) => res.some((re) => re.test(text)));
}

// Options `git push` may carry in a pure remote-branch delete. Anything else
// (--force, --mirror, --all, --prune, --tags, -u ...) makes the push a real one.
const DELETE_SAFE_OPTS = new Set(['-d', '--delete', '-q', '--quiet', '-v', '--verbose', '-n', '--dry-run', '--no-verify', '--porcelain']);
// A token with shell syntax (substitution, redirect, subshell, leftover quote,
// glob) cannot be read as a plain ref name.
const SHELL_SYNTAX = /[$`<>(){}'"*?\\]/;
// Remote names and ref specs are an allowlist, not a denylist: anything else
// (`,` `@` `[` `~` `!` `#` `%` …) may be read differently by bash, PowerShell
// or git and never counts as a plain name.
const PLAIN_SPEC = /^:?[A-Za-z0-9._/-]+$/;

/**
 * The remote refs a command deletes, when EVERY `git push` in it is a pure
 * delete (`git push <remote> --delete|-d <ref>...` or `git push <remote> :<ref>...`).
 * null when a push in it does anything else, a token is not a plain ref name,
 * or there is no push. Refs are returned without `refs/heads/` / `heads/` and
 * the leading `:`; fully quoted refs are unquoted. A ref in another namespace
 * (`refs/tags/…`, `refs/remotes/…`) makes it null.
 * @param {string} cmd
 * @returns {string[]|null}
 */
function remoteDeleteRefs(cmd, opts) {
  const t = remoteDeleteTargets(cmd, opts);
  return t ? t.refs : null;
}

/**
 * remoteDeleteRefs plus the remotes the deletes go to.
 * @param {string} cmd
 * @returns {{remotes: string[], refs: string[]}|null}
 */
function remoteDeleteTargets(cmd, { shell } = {}) {
  if (!cmd || typeof cmd !== 'string') return null;
  const masked = maskQuotedToken(cmd, { shell });
  const pushRe = gitCommandRe(String.raw`push` + WORD_END);
  const refs = [];
  const remotes = new Set();
  let pushes = 0;
  // Split at shell separators; offsets stay aligned with the original command.
  const sep = /&&|\|\||[;|&\n]/g;
  let start = 0;
  const segments = [];
  for (let m; (m = sep.exec(masked)); start = m.index + m[0].length) segments.push([start, m.index]);
  segments.push([start, masked.length]);
  for (const [a, b] of segments) {
    const seg = masked.slice(a, b);
    const hit = pushRe.exec(seg);
    if (!hit) continue;
    pushes++;
    const tokens = [];
    const tokRe = /\S+/g;
    tokRe.lastIndex = hit.index + hit[0].length;
    for (let t; (t = tokRe.exec(seg));) {
      tokens.push(cmd.slice(a + t.index, a + t.index + t[0].length).replace(/^(['"])(.*)\1$/, '$2'));
    }
    let del = false;
    const pos = [];
    for (const t of tokens) {
      if (SHELL_SYNTAX.test(t)) return null;
      if (t.startsWith('-')) {
        if (!DELETE_SAFE_OPTS.has(t)) return null;
        if (t === '-d' || t === '--delete') del = true;
      } else if (PLAIN_SPEC.test(t)) pos.push(t);
      else return null;
    }
    if (pos.length < 2 || pos[0].startsWith(':')) return null; // remote + at least one ref
    remotes.add(pos[0]);
    for (const spec of pos.slice(1)) {
      if (!del && !spec.startsWith(':')) return null;
      // git DWIMs `heads/main` to refs/heads/main as well
      const name = spec.replace(/^:/, '').replace(/^(?:refs\/)?heads\//, '');
      if (!name || name.includes(':') || name.startsWith('refs/')) return null;
      refs.push(name);
    }
  }
  // A push this reading does not see (in a substitution, behind a wrapper) is no known delete.
  let all = 0;
  eachCommand(cmd, shell, (c) => { if (c.head === 'git' && c.args[gitVerbIndex(c.args)] === 'push') all++; });
  if (all !== pushes) return null;
  return pushes ? { remotes: [...remotes], refs } : null;
}

module.exports = {
  isManualShipCommand, stripQuoted, maskQuoted, maskQuotedToken,
  ghVerbRe, ghApiRe, ghCalls, isApiWrite,
  gitSegments, unattributedGitWrite, isFastForwardOfMain, BOUNDARY, WORD_END, gitCommandRe, matchesGitCommand, remoteDeleteRefs, remoteDeleteTargets,
};
