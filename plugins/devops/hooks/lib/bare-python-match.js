'use strict';
/**
 * @module bare-python-match
 * @version 0.2.0
 * @plugin devops
 * @description Pure matcher for pre.waitloop.guard: a `python` / `python3` / `py`
 *   call that has nothing to run and no input.
 *
 *   Incident (2026-12-30, #1463): two such calls held a CPU core each for 4.5 h
 *   and 1.5 h. The shell tools' stdin is the NUL device, `isatty()` is true for
 *   NUL on Windows, so Python opens its interactive prompt, never sees an end of
 *   input and spins. An empty here-doc and `< /dev/null` end the same way.
 *
 *   Fine: a script, `-c`, `-m`, a version / help flag, `py -0` / `--list`, a
 *   pipe, a here-doc or here-string with content, a real file as stdin, a
 *   `timeout N` in front, `PYTHON_BASIC_REPL=…` (that prompt does end). What
 *   cannot be read counts as fine: a word that is no call (a PowerShell string, an
 *   array element, a regex, a `case` or `switch` arm) and the body of a function.
 */

const { scanShell, commandsOf } = require('./shell-scan');

const PYTHON = /^(?:python(?:\d+(?:\.\d+)*)?w?|py)(?:\.exe)?$/i;
const LEADING = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', '!', '{', 'exec', 'nohup', 'command', 'winpty', '&']);
const ASSIGNMENT = /^[A-Za-z_]\w*=/;
/** Short flags that take no value; one of c, m, V, h, ? behind them means there is something to run or print. */
const RUNS = /^-[bBdEiIOPqRsSuvx]*[cmVh?]/;
const TAKES_VALUE = /^-[bBdEiIOPqRsSuvx]*[WX]$/;
const MAX_DEPTH = 4;
const LOOK_BACK = 5000;

/** Do the arguments leave Python with nothing but its stdin? */
function readsStdin(args, launcher) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-') return true;
    if (launcher && /^(?:-0|--list|-l\b)/.test(a)) return false;
    if (launcher && /^-(?:\d|V:)/.test(a)) continue; // `py -3.12`: which Python, not what to run
    if (a === '--check-hash-based-pycs' || TAKES_VALUE.test(a)) { i++; continue; }
    if (/^--(?:help|version)/.test(a) || RUNS.test(a)) return false;
    if (!a.startsWith('-')) return false; // a script, or a variable that may hold one
  }
  return true;
}

/** The file behind the last `<`, or null. The words of a command come without their redirections. */
function stdinFile(text) {
  const m = [...text.matchAll(/(?:^|[^<&\d])0?<(?![<&(])\s*("[^"]*"|'[^']*'|[^\s;&|<>]+)/g)].pop();
  return m ? m[1].replace(/^["']|["']$/g, '') : null;
}

/** Offset of the bracket that is still open at `at`, or -1. Looks back a bounded stretch and knows no quotes. */
function openBefore(src, at, open, close) {
  let depth = 0;
  for (let i = at - 1, stop = Math.max(0, at - LOOK_BACK); i >= stop; i--) {
    if (src[i] === close) depth++;
    else if (src[i] === open && depth-- === 0) return i;
  }
  return -1;
}

/** Text the scanner cuts out as a command although the shell does not run it there. */
function isNoCall(cmd, src, bare, shell) {
  const start = cmd.a + /^\s*/.exec(src.slice(cmd.a, cmd.b))[0].length;
  const rest = src.slice(cmd.b, cmd.b + 200);
  if (shell === 'powershell') {
    if (/["']/.test(src[start]) && !/(?:^|[^&])&\s*$/.test(cmd.before)) return true; // a string, run only by `&`
    return bare && /^\s*\{/.test(rest); // switch arm
  }
  const paren = openBefore(src, start, '(', ')');
  if (paren > 0 && (/[^\s;&|({$<>`"]/.test(src[paren - 1]) || /=~\s*$/.test(src.slice(Math.max(0, paren - 20), paren)))) return true; // array, regex, glob
  if (paren < 0 && bare && /^\s*(?:\|[^\s|;&()]+\s*)*\)/.test(rest)) return true; // case arm
  const brace = openBefore(src, start, '{', '}');
  return brace > 0 && /(?:\(\s*\)|\bfunction\s+[\w-]+)\s*$/.test(src.slice(Math.max(0, brace - 200), brace)); // who calls it may pipe
}

function hasInput(cmd, src) {
  if (cmd.herestrings.length) return true;
  if (cmd.heredocs.length) return cmd.heredocs.some((h) => h.bodyStart < 0 || /\S/.test(src.slice(h.bodyStart, h.bodyEnd)));
  const text = src.slice(cmd.a, cmd.b);
  if (/<\(/.test(text) || /<&/.test(text) || (/<\s*$/.test(text) && src[cmd.b] === '(')) return true;
  const file = stdinFile(text);
  return file !== null && !/^(?:\/dev\/null|nul)$/i.test(file);
}

function scan(unit, src, found, depth, shell) {
  let piped = false; // inside `… | { … }` / `… | while …` every command may read the pipe
  for (const cmd of commandsOf(unit)) {
    const seps = cmd.before.replace(/\|\|/g, '');
    const fromPipe = /\|&?\s*$/.test(seps);
    const words = cmd.words.map((w) => w.v);
    let i = 0;
    while (i < words.length && (LEADING.has(words[i]) || (ASSIGNMENT.test(words[i]) && !/^PYTHON_BASIC_REPL=./.test(words[i])))) i++;
    if (/\|&?\s*[({]/.test(seps) || (fromPipe && i > 0)) piped = true;
    const name = String(words[i] || '').split(/[\\/]/).pop();
    if (PYTHON.test(name) && !fromPipe && !piped && readsStdin(words.slice(i + 1), /^py(?:\.exe)?$/i.test(name)) && !hasInput(cmd, src) && !isNoCall(cmd, src, i === words.length - 1, shell)) {
      found.push(src.slice(cmd.a, cmd.b).replace(/\s+/g, ' ').trim());
    }
    if (depth < MAX_DEPTH) for (const s of cmd.subs) scan(s, src, found, depth + 1, shell);
  }
}

/**
 * @param {string} command
 * @param {'bash'|'powershell'} [shell]
 * @returns {string[]} the offending calls as typed
 */
function findBarePython(command, shell = 'bash') {
  const src = String(command || '');
  const found = [];
  scan(scanShell(src, shell), src, found, 0, shell);
  return found;
}

module.exports = { findBarePython };
