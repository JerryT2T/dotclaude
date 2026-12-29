/**
 * @module shell-vars
 * @version 0.1.0
 * @description Which variables of a bash command have one certain value: named
 *   once in the whole command, by `NAME=/literal/path` (or `NAME=$(mktemp -d)`)
 *   as a statement of its own that always runs. `S=/tmp/x; ls $S/a` is then
 *   readable. Everything else (a condition, a loop, a pipe, `read`, `export`,
 *   `eval`, a second assignment) leaves the variable unread, and the caller
 *   treats it as unsafe. The temp folder's own variables (TEMP, TMP, TMPDIR)
 *   have the value of the environment while the command never names them
 *   otherwise.
 */

const { eachCommand } = require('./shell-inner');

const STANDALONE = /^([A-Za-z_]\w*)=(.*)$/;
const PLAIN_PATH = /^\/[\w./@+-]*$/;
const FRESH_DIR = /^\$\(\s*mktemp\s+-d\s*\)$/;
/** Bash gives these their value itself. */
const SPECIAL = /^(?:_|RANDOM|SRANDOM|SECONDS|LINENO|E?UID|PPID|GROUPS|PWD|OLDPWD|SHELLOPTS|HISTCMD|DIRSTACK|FUNCNAME|REPLY|MAPFILE|COPROC|OPTARG|OPTIND|EPOCH\w*|BASH\w*|COMP_\w*)$/;
/** Set by the system: the shell of the tool call gets them from the same environment as the hook. */
const TEMP_VARS = ['TEMP', 'TMP', 'TMPDIR'];
/** Words after which a statement may not run, or runs in a scope of its own. */
const BLOCK = /^(?:if|then|elif|else|while|until|do|for|select|case|function|coproc|\{|!)$/;
/** Commands that can set any variable unseen. */
const UNSEEN = new Set(['eval', 'source', '.', 'trap', 'alias']);
/** Commands that set the variables their arguments name; a name read from a variable is unseen. */
const SETTERS = new Set(['read', 'printf', 'mapfile', 'readarray', 'getopts', 'let', 'unset', 'export', 'declare', 'typeset', 'local', 'readonly']);

/** How often each name stands in `src` other than as a plain `$NAME` / `${NAME}` / `${NAME:?…}`. */
function mentions(src) {
  const count = new Map();
  const re = /(['\\]?)(\$\{?)?([A-Za-z_]\w*)(\}|:?\?)?/g;
  for (let m; (m = re.exec(src));) {
    const [, quote, dollar, name, end] = m;
    const read = dollar && !quote && (dollar === '$' || end);
    if (!read) count.set(name, (count.get(name) || 0) + 1);
  }
  return count;
}

function setsUnseen(c) {
  if (UNSEEN.has(c.head)) return true;
  if (!SETTERS.has(c.head)) return false;
  return c.head === 'printf' ? c.args[1] === '-v' && /[$`]/.test(c.args[2] || '') : c.args.slice(1).some((a) => /^[^=]*[$`]/.test(a));
}

/**
 * @param {string} src a bash command
 * @returns {Map<string, {at: number, value: string, fresh: boolean}>} name -> value and the place it is set
 */
function certainVars(src) {
  const found = new Map();
  let open = false; // a block, group or function began: what follows may not run
  let unseen = /\bIFS\b/.test(src);
  let chain = []; // names set in the current and-or list: a `&` or `|` behind it takes them back
  eachCommand(src, 'bash', (c) => {
    if (setsUnseen(c)) unseen = true;
    if (c.level || c.parent) return;
    if (/(?:^|[^&])&(?!&)|(?:^|[^|])\|(?!\|)/.test(c.before)) for (const name of chain) found.delete(name);
    const words = c.words.map((w) => w.v);
    if (/[(){}]/.test(c.before) || BLOCK.test(words[0])) open = true;
    if (/^[;\n]*$/.test(c.before)) chain = [];
    else return;
    if (open) return;
    const sets = words.map((w) => STANDALONE.exec(w));
    if (!sets.every(Boolean)) return;
    for (const [, name, value] of sets) {
      const fresh = FRESH_DIR.test(value);
      if (SPECIAL.test(name) || !(fresh || PLAIN_PATH.test(value))) continue;
      found.set(name, { at: c.a, value, fresh });
      chain.push(name);
    }
  });
  if (unseen) return new Map();
  const count = mentions(src);
  for (const name of [...found.keys()]) if (count.get(name) !== 1) found.delete(name);
  for (const name of TEMP_VARS) if (process.env[name] && !count.has(name)) found.set(name, { at: -1, value: process.env[name], fresh: false });
  return found;
}

/**
 * `word` with every certain variable of `vars` that is set before `at` filled
 * in; an unread one stays as `$NAME`. A `mktemp -d` folder counts only as the
 * whole word: were mktemp to fail, `$D/x` would be `/x`.
 */
function fillIn(word, vars, at) {
  return word.replace(/\$(?:(\w+)|\{(\w+)(?::?\?[^{}]*)?\})/g, (whole, plain, braced, pos) => {
    const v = vars.get(plain || braced);
    if (!v || v.at >= at || pos !== 0) return whole;
    if (!v.fresh) return v.value;
    return whole === word ? '/tmp/mktemp-d' : whole;
  });
}

module.exports = { certainVars, fillIn };
