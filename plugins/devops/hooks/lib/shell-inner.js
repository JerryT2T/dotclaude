/**
 * @module shell-inner
 * @version 0.2.0
 * @description Which commands a shell call really runs, shared by
 *   ship-guard-match, issue-guard-match and thread-rights. Reads the command
 *   with lib/shell-scan.js and follows
 *     - substitutions: `$(…)` and backticks, also in double quotes and in the
 *       body of an unquoted here-doc;
 *     - shells that run another command: `bash|sh|zsh|dash|ksh -c '…'` (also
 *       `-lc`, `-ce`), `cmd /c …`, `pwsh|powershell -c|-Command …`;
 *     - a here-doc fed to a shell: `bash <<'EOF'`, `bash -s <<EOF`,
 *       `cat <<EOF | bash`. Any other here-doc is data.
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
  timeout: /^-[sk]$/, xargs: /^-[nIPLdasE]$/,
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
  for (const c of commandsOf(unit)) {
    for (const ch of c.before) {
      if (ch === '(') groups.push(state.dir);
      else if (ch === ')' && groups.length) state.dir = groups.pop();
    }
    const values = c.words.map((w) => w.v);
    const at = skipPrefix(values, unit.shell);
    const command = { ...c, at, args: values.slice(at), env: values.slice(0, at), head: headName(values[at]), unit, level, parent };
    for (const sub of c.subs) walk(sub, visit, state.dir, level, command);
    docs = PIPED.test(c.before) ? [...docs, ...c.heredocs] : c.heredocs;
    if (!values.length) continue;
    if (SHELLS.has(command.head)) {
      const inner = innerCommand(command.args, command.head);
      const bodies = inner && inner !== '-' ? [inner]
        : readsStdin(command.args, command.head) ? docs.filter((h) => h.bodyStart !== -1).map((h) => bodyText(unit.src, h)) : [];
      if (level < MAX_DEPTH) for (const b of bodies) walk(scanShell(b, dialectOf(command.head)), visit, state.dir, level + 1, command);
      docs = [];
    }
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
