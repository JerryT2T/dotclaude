/**
 * @module shell-inner
 * @version 0.3.0
 * @description Which commands a shell call really runs, shared by
 *   ship-guard-match, issue-guard-match and thread-rights. Reads the command
 *   with lib/shell-scan.js and follows
 *     - substitutions: `$(…)` and backticks, also in double quotes and in the
 *       body of an unquoted here-doc;
 *     - shells that run another command: `bash|sh|zsh|dash|ksh -c '…'` (also
 *       `-lc`, `-ce`), `cmd /c …`, `pwsh|powershell -c|-Command …`;
 *     - a here-doc fed to a shell: `bash <<'EOF'`, `bash -s <<EOF`,
 *       `cat <<EOF | bash`. Any other here-doc is data;
 *     - text handed to a shell in the command itself: `echo '…' | bash`,
 *       `bash <<< '…'`, `eval '…'`, PowerShell's `iex '…'` and `'…' | iex`;
 *     - the default of a variable as command: `${x:-git commit}`.
 *   A variable in front of a command may be empty (`$SUDO git push`,
 *   `${x}git push`): the command after it counts.
 *   Wrappers in front of a command (`sudo -u x`, `env A=b`, `timeout 60`,
 *   `xargs -n 1`) and shell keywords (`then`, `do`) are skipped.
 *
 *   Pure string work; no I/O.
 */

'use strict';

const { scanShell, commandsOf } = require('./shell-scan');

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'cmd', 'pwsh', 'powershell']);
/** How many shell levels deep callers follow (`bash -c "sh -c '…'"` is level 2). */
const MAX_DEPTH = 3;

/** Wrapper commands and those of their options that take the next word as value. */
const WRAPPERS = {
  env: /^-[uCS]$/, command: null, builtin: null, exec: /^-a$/, nohup: null, setsid: null,
  sudo: /^-[ugCTDhpRUrt]$/, doas: /^-[uC]$/,
  time: /^-[fo]$/, nice: /^-n$/, ionice: /^-[cnp]$/, stdbuf: /^-[ioe]$/,
  timeout: /^-[sk]$/, wsl: /^(?:-[du]|--(?:distribution|user|cd))$/, xargs: /^-[nIPLdasE]$/,
};
const KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', '!', '{']);
const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;

/** The command name of a token: no directory, no leading backslash, no `.exe`, lower case. */
function headName(tok) {
  return String(tok || '').replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
}

/** Index of the command word in `t`: past env assignments, shell keywords and wrapper commands with their options. */
function skipPrefix(t, shell = 'bash') {
  let i = 0;
  while (i < t.length) {
    if (ASSIGNMENT.test(t[i]) || KEYWORDS.has(t[i].toLowerCase())) { i++; continue; }
    if (shell === 'powershell' && /^\$[\w:]+$/.test(t[i]) && /^\+?=$/.test(t[i + 1] || '')) { i += 2; continue; }
    const name = headName(t[i]);
    if (!Object.prototype.hasOwnProperty.call(WRAPPERS, name)) break;
    i++;
    while (i < t.length && /^-/.test(t[i])) i += WRAPPERS[name] && WRAPPERS[name].test(t[i]) ? 2 : 1;
    if (name === 'timeout' && /^[\d.]+[smhd]?$/.test(t[i] || '')) i++;
  }
  return Math.min(i, t.length);
}

const dialectOf = (head) => (head === 'cmd' ? 'cmd' : head === 'pwsh' || head === 'powershell' ? 'powershell' : 'bash');

/** The inner command of a shell call (`t[0]` is the shell, `head` its name), or ''. */
function innerCommand(t, head) {
  const kind = dialectOf(head);
  const flag = kind === 'cmd' ? /^\/{1,2}[ck]$/i : kind === 'powershell' ? /^-(c|command)$/i : /^-[a-zA-Z]*c[a-zA-Z]*$/;
  const i = t.findIndex((a, n) => n > 0 && flag.test(a));
  if (i === -1) return '';
  const rest = t.slice(i + 1);
  if (kind === 'bash') while (rest.length && /^[-+]/.test(rest[0])) rest.shift();
  return rest.join(' ');
}

/** Does this shell call read its commands from stdin? (`bash`, `bash -s x`, `bash -e -`, not `bash script.sh`) */
function readsStdin(t, head) {
  if (head === 'cmd' || (innerCommand(t, head) || '-') !== '-') return false;
  const rest = [];
  for (let i = 1; i < t.length; i++) { if (/^[-+][oO]$/.test(t[i])) i++; else rest.push(t[i]); }
  return rest.every((a) => /^[-+]/.test(a)) || rest.some((a) => /^-[a-zA-Z]*s$/.test(a));
}

/** A here-doc body as the shell that reads it sees it. */
function bodyText(src, h) {
  const raw = src.slice(h.bodyStart, h.bodyEnd);
  const text = h.dash ? raw.replace(/^\t+/gm, '') : raw;
  return h.quoted ? text : text.replace(/\\([$`\\])/g, '$1');
}

/** What `echo` / `printf` (`head`) writes, as far as it stands in the command. */
function printed(args, head) {
  const words = args.slice(1);
  if (head !== 'printf') {
    while (words.length && /^-[neE]+$/.test(words[0])) words.shift();
    return words.join(' ').replace(/\\n/g, '\n');
  }
  let next = 1;
  const text = (words[0] || '').replace(/%[sbq]/g, () => words[next++] || '');
  return [text, ...words.slice(next)].join('\n').replace(/\\n/g, '\n');
}

const PRINTERS = new Set(['echo', 'printf', 'write-output', 'write-host']);
const EVALS = new Set(['eval', 'iex', 'invoke-expression']);
/** A word that is only expansions: it can be empty. */
const EXPANSION = /^(?:\$\w+|\$\{\w+\}|\$\([^()]*\)|`[^`]*`)+$/;
const DEFAULT_WORD = /^\$\{\w+:?[-=+]([\s\S]+)\}$/;

/** The code `command` hands to a shell or runs itself, as `{src, shell}[]`, or null when it is an ordinary command. */
function innerCode(command, unit, docs, fed) {
  const { head, args, herestrings } = command;
  const own = DEFAULT_WORD.exec(args[0] || '');
  // the default is read as code, the arguments after it stay the single words they are
  if (own && unit.shell === 'bash') return [{ src: [own[1], ...args.slice(1).map((a) => (/[\s;&|<>()'"`#]/.test(a) && !/^[$`]/.test(a) ? `'${a.replace(/'/g, "'\\''")}'` : a))].join(' '), shell: 'bash' }];
  if (EVALS.has(head)) return [{ src: args.slice(1).filter((a) => !/^-command$/i.test(a)).join(' ') || fed, shell: unit.shell }];
  if (!SHELLS.has(head)) return null;
  const shell = dialectOf(head);
  const inner = innerCommand(args, head);
  if (inner && inner !== '-') return [{ src: inner, shell }];
  if (!readsStdin(args, head)) return [];
  return [...docs.filter((h) => h.bodyStart !== -1).map((h) => bodyText(unit.src, h)), ...herestrings, fed].map((src) => ({ src, shell }));
}

/** A pipe between two commands, also behind a closed group and across a newline. */
const PIPED = /^[)}\n]*\|&?\n*$/;

/**
 * Calls `visit(command, state)` for every simple command `src` runs, in the
 * order the shell reaches them: substitutions before the command they are in,
 * the inner command of a shell in place of the shell call.
 *
 * `command`: commandsOf's entry plus `args` (the word values from the command
 * word on), `head` (its name), `unit`, `level` (shell wrappers around it),
 * `parent` (the command whose substitution or wrapper holds it, or null).
 * `state.dir` is the caller's: a substitution, a wrapper and a `( … )` group
 * start with the value in effect there and do not leak their own.
 * @param {string} src
 * @param {string} shell
 * @param {(command: object, state: {dir: *}) => void} visit
 * @param {*} [dir]
 */
function eachCommand(src, shell, visit, dir) {
  walk(scanShell(src, shell), visit, dir, 0, null);
}

function walk(unit, visit, dir, level, parent) {
  const state = { dir, stack: [] };
  const groups = [];
  let docs = [];
  let fed = ''; // what an `echo` in front of the pipe writes
  for (const c of commandsOf(unit)) {
    for (const ch of c.before) {
      if (ch === '(') groups.push(state.dir);
      else if (ch === ')' && groups.length) state.dir = groups.pop();
    }
    const values = c.words.map((w) => w.v);
    let at = skipPrefix(values, unit.shell);
    if (unit.shell === 'bash') {
      for (let k = 0; k < 8 && at + 1 < values.length && EXPANSION.test(values[at]); k++) at += 1 + skipPrefix(values.slice(at + 1), unit.shell);
      const bare = (values[at] || '').replace(/\$\w+|\$\{\w+\}/g, '');
      if (bare) values[at] = bare; // `${x}git`
    }
    const command = { ...c, at, args: values.slice(at), env: values.slice(0, at), head: headName(values[at]), unit, level, parent };
    for (const sub of c.subs) walk(sub, visit, state.dir, level, command);
    const piped = PIPED.test(c.before);
    docs = piped ? [...docs, ...c.heredocs] : c.heredocs;
    if (!values.length) continue;
    const code = innerCode(command, unit, docs, piped ? fed : '');
    if (code) {
      if (level < MAX_DEPTH) for (const { src, shell } of code) if (src) walk(scanShell(src, shell), visit, state.dir, level + 1, command);
      docs = [];
    }
    if (PRINTERS.has(command.head)) fed = printed(command.args, command.head);
    else if (unit.shell === 'powershell' && c.words.length === 1 && /^_/.test(c.words[0].m)) fed = values[0]; // `'…' | iex`
    else if (!piped || code) fed = '';
    visit(command, state);
  }
}

/** git's global options that take the next word as value. */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source']);

/** Index of git's subcommand in `t` (`t[0]` is git), past every global option. */
function gitVerbIndex(t) {
  let i = 1;
  while (i < t.length && /^-/.test(t[i])) i += GIT_VALUE_OPTS.has(t[i]) ? 2 : 1;
  return Math.min(i, t.length);
}

module.exports = { SHELLS, MAX_DEPTH, headName, skipPrefix, innerCommand, eachCommand, gitVerbIndex };
