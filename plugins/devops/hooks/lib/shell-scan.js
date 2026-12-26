/**
 * @module shell-scan
 * @version 0.1.0
 * @description The one reading of a shell command for the protective guards
 *   (ship-guard-match, issue-guard-match, thread-rights, wait-loop-match).
 *   A single left-to-right pass that knows quotes, escapes, comments (only at a
 *   word start), here-docs (quoted and unquoted delimiter, `<<-`), `$(…)`,
 *   backticks, `${…}` and PowerShell here-strings / backtick escapes / `<# #>`.
 *
 *   `scanShell(src, shell)` returns the root UNIT. A unit is a stretch of text
 *   the shell runs as commands: the whole input, and every substitution in it,
 *   also one inside double quotes or inside an unquoted here-doc body
 *   (`unit.subs`). In the MASK of a unit (`maskOf`) everything that is no
 *   command text is replaced one to one, so offsets stay valid:
 *     quoted text, escaped specials, `${…}`, nested substitutions → `_`
 *     comments, here-doc operators and bodies, line continuations → space
 *   `commandsOf(unit)` cuts the mask at the separators into simple commands.
 *
 *   Fail closed: a quote, substitution or here-doc that never ends hides
 *   nothing. Its text stays visible in the mask and is read as commands.
 *
 *   Cost: linear in the input. Substitutions nest to MAX_NESTING levels; what
 *   is deeper is left visible instead of being parsed.
 */

'use strict';

/** Per shell: escape character and which constructs exist. */
const DIALECTS = {
  bash: { esc: '\\', single: true, comment: true, bash: true, sub: true },
  powershell: { esc: '`', single: true, comment: true, ps: true, sub: true },
  cmd: { esc: '^' },
};
const MAX_NESTING = 40;
const BLANK = /\s/;
/** What an escape turns from syntax into text; before any other character (`C:\dir`) it stays as typed. */
const ESCAPABLE = /[\s;&|(){}<>"'`$#*?~!\\]/;
/** Words that stand in front of a command. */
const LEADING_WORD = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'time', '!', '{']);

/** The shell a tool runs: `Bash` / `PowerShell`. */
function shellOfTool(tool) {
  return tool === 'PowerShell' ? 'powershell' : 'bash';
}

/**
 * @param {string} src
 * @param {'bash'|'powershell'|'cmd'} [shell] unknown = bash
 * @returns {object} the root unit: {src, shell, start, end, spans, subs, quotes, comments, heredocs}
 */
function scanShell(src, shell) {
  const d = DIALECTS[shell] || DIALECTS.bash;
  const anyShell = !DIALECTS[shell]; // caller does not know: bash, plus PowerShell's line continuation
  const text = String(src || '');
  let depth = 0;
  let pending = []; // here-docs whose body starts at the next newline
  let lines = null; // line text → offsets, built once for the here-doc terminators

  const newUnit = (start, quoted) => ({ src: text, shell: DIALECTS[shell] ? shell : 'bash', start, end: text.length, quoted, spans: [], subs: [], quotes: [], comments: [], heredocs: [] });

  /** indexOf that never looks past `limit`; -1 when `what` is not there. */
  function find(what, from, limit) {
    if (limit === text.length) return text.indexOf(what, from);
    const at = text.slice(from, limit).indexOf(what);
    return at === -1 ? -1 : from + at;
  }

  /** From `at` on nothing could be read: leave it visible as typed, except line continuations. */
  function broken(u, at, limit) {
    while (u.subs.length && u.subs[u.subs.length - 1].start > at) u.subs.pop(); // visible here
    for (const m of text.slice(at, limit).matchAll(/[\\`]\r?\n/g)) u.spans.push({ a: at + m.index, b: at + m.index + m[0].length, t: 'J' });
    return limit;
  }

  function terminator(h, from, limit) {
    if (!lines) {
      lines = new Map();
      const add = (key, at) => { const l = lines.get(key); if (l) l.push(at); else lines.set(key, [at]); };
      for (let a = 0; a <= text.length;) {
        let b = text.indexOf('\n', a);
        if (b === -1) b = text.length;
        const line = text.slice(a, text[b - 1] === '\r' && b > a ? b - 1 : b);
        const bare = line.replace(/^\t+/, '');
        add('=' + line, a);
        if (bare !== line) add('-' + bare, a);
        // `EOF)` closes a here-doc inside `$(…)`
        const paren = bare.indexOf(')');
        if (paren > 0) add(')' + bare.slice(0, paren), a);
        a = b + 1;
      }
    }
    const next = (key) => {
      const l = lines.get(key);
      if (!l) return -1;
      let lo = 0;
      let hi = l.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (l[mid] < from) lo = mid + 1; else hi = mid; }
      return lo < l.length && l[lo] < limit ? l[lo] : -1;
    };
    const hits = [next('=' + h.delim), h.dash ? next('-' + h.delim) : -1].filter((x) => x !== -1);
    if (hits.length) return Math.min(...hits);
    return h.inSub ? next(')' + h.delim) : -1;
  }

  /** `<<[-]WORD` at `i`: records the here-doc, returns the index after the word, or -1 when it is none. */
  function heredocOp(u, i, limit, inSub) {
    let j = i + 2;
    const dash = text[j] === '-';
    if (dash) j++;
    while (text[j] === ' ' || text[j] === '\t') j++;
    let delim = '';
    let quoted = false;
    for (; j < limit; j++) {
      const c = text[j];
      if (c === '"' || c === "'") {
        const q = find(c, j + 1, limit);
        if (q === -1) return -1;
        delim += text.slice(j + 1, q);
        quoted = true;
        j = q;
      } else if (c === '\\') { quoted = true; delim += text[++j] || ''; } else if (/[\s;&|<>()]/.test(c)) break;
      else delim += c;
    }
    if (!delim || delim.includes('\n')) return -1;
    const h = { op: i, delim, quoted, dash, inSub, bodyStart: -1, bodyEnd: -1 };
    u.heredocs.push(h);
    pending.push(h);
    u.spans.push({ a: i, b: j, t: 'H' });
    return j;
  }

  /** The bodies of the pending here-docs after the newline at `i`; returns where code goes on. */
  function heredocBodies(u, i, limit) {
    const docs = pending;
    pending = [];
    let pos = i + 1;
    let after = pos;
    for (const h of docs) {
      const at = terminator(h, pos, limit);
      if (at === -1) break; // never ends: the body stays visible
      h.bodyStart = pos;
      h.bodyEnd = at;
      if (!h.quoted) expansions(u, pos, at);
      after = at + (h.dash ? /^\t*/.exec(text.slice(at, at + 200))[0].length : 0) + h.delim.length;
      if (text[after] === '\r') after++;
      u.spans.push({ a: pos, b: after, t: 'H' });
      pos = text[after] === '\n' ? after + 1 : after;
      if (pos !== after && h !== docs[docs.length - 1]) u.spans.push({ a: after, b: pos, t: 'H' });
    }
    return after;
  }

  /** Text that only expands (`$(…)`, backticks): an unquoted here-doc body, a `@"…"@` here-string. */
  function expansions(u, from, limit) {
    for (let i = from; i < limit;) {
      const c = text[i];
      const at = i;
      if (c === d.esc) { i += 2; continue; }
      if (c === '$' && text[i + 1] === '(') i = substitution(u, i + 1, limit, true);
      else if (d.bash && c === '`') i = backtick(u, i, limit, true);
      else i++;
      if (i === -1) { // never ends: the rest is a unit of its own, all of it visible
        const rest = newUnit(at, true);
        rest.end = limit;
        broken(rest, at, limit);
        u.subs.push(rest);
        return;
      }
    }
  }

  /** `$(` with the paren at `open`: a unit of its own. Returns the index after `)`, or -1. */
  function substitution(u, open, limit, quoted) {
    if (depth >= MAX_NESTING) return -1;
    depth++;
    const child = newUnit(open + 1, quoted);
    const end = code(child, open + 1, limit, true);
    child.end = end;
    depth--;
    if (end >= limit) return -1;
    u.subs.push(child);
    return end + 1;
  }

  /** A backtick substitution starting at `i`. Returns the index after its end, or -1. */
  function backtick(u, i, limit, quoted) {
    if (depth >= MAX_NESTING) return -1;
    let j = i + 1;
    while (j < limit && text[j] !== '`') j += text[j] === '\\' ? 2 : 1;
    if (j >= limit) return -1;
    depth++;
    const child = newUnit(i + 1, quoted);
    child.end = j;
    code(child, i + 1, j, false);
    u.subs.push(child);
    depth--;
    return j + 1;
  }

  /** `${…}` with the brace at `open`. Returns the index after `}`, or -1. */
  function brace(u, open, limit, quoted) {
    if (depth >= MAX_NESTING) return -1;
    depth++;
    let i = open + 1;
    let end = -1;
    while (i < limit) {
      const c = text[i];
      let next = i + 1;
      if (c === '}') { end = i + 1; break; }
      if (d.bash) {
        if (c === '\\') next = i + 2;
        else if (c === '"') next = doubleQuote(u, i, limit);
        else if (c === "'" && !quoted) next = find("'", i + 1, limit) + 1 || -1;
        else if (c === '$' && text[i + 1] === '(') next = substitution(u, i + 1, limit, true);
        else if (c === '$' && text[i + 1] === '{') next = brace(u, i + 1, limit, quoted);
        else if (c === '`') next = backtick(u, i, limit, true);
      }
      if (next === -1) break;
      i = next;
    }
    depth--;
    return end;
  }

  /** A double-quoted string at `i`. Returns the index after its end, or -1. */
  function doubleQuote(u, i, limit) {
    let j = i + 1;
    while (j < limit) {
      const c = text[j];
      if (c === '"') return j + 1;
      let next = j + 1;
      if (c === d.esc && d.sub) next = j + 2;
      else if (d.sub && c === '$' && text[j + 1] === '(') next = substitution(u, j + 1, limit, true);
      else if (d.bash && c === '$' && text[j + 1] === '{') next = brace(u, j + 1, limit, true);
      else if (d.bash && c === '`') next = backtick(u, j, limit, true);
      if (next === -1) return -1;
      j = next;
    }
    return -1;
  }

  /** Any quote starting at `i` in command text. Returns the index after its end, or -1. */
  function quoteAt(u, i, limit, ansi) {
    const c = text[i];
    if (c === '"') return doubleQuote(u, i, limit);
    if (ansi) { // $'…' has escapes
      let j = i + 1;
      while (j < limit && text[j] !== "'") j += text[j] === '\\' ? 2 : 1;
      return j < limit ? j + 1 : -1;
    }
    return find("'", i + 1, limit) + 1 || -1;
  }

  /** PowerShell `@'` / `@"` + newline … newline + `'@` / `"@`: end index, 0 = no here-string, -1 = no end. */
  function hereString(u, i, limit) {
    const q = text[i + 1];
    let j = i + 2;
    while (text[j] === ' ' || text[j] === '\t' || text[j] === '\r') j++;
    if (text[j] !== '\n') return 0;
    const end = find('\n' + q + '@', j, limit);
    if (end === -1) return -1;
    if (q === '"') expansions(u, j, end);
    return end + 3;
  }

  /**
   * Command text of unit `u` from `i`. Returns the index it stopped at: the `)`
   * that closes a `$(…)` (`closer`), or `limit`.
   */
  function code(u, i, limit, closer) {
    const parens = []; // open `(`; true = arithmetic, where `#` and `<<` are operators
    if (closer && d.bash && text[i] === '(') { parens.push(true); i++; }
    let cases = 0; // open `case … esac`: a pattern's `)` closes nothing
    let word = true; // at the start of a word
    let command = true; // at the start of a command
    let dollar = -2; // the last `$` that can start `$'…'`
    const arith = () => parens.length > 0 && parens[parens.length - 1];
    while (i < limit) {
      const c = text[i];
      if (c === '\n' && pending.length) { i = heredocBodies(u, i, limit); word = command = true; if (text[i] === '\n' && i < limit) i++; continue; }
      if (BLANK.test(c) || c === ';' || c === '&' || c === '|') {
        if (c === '\n' || c === ';' || c === '&' || c === '|') command = true;
        word = true;
        i++;
        continue;
      }
      if (c === '(') {
        const inner = d.bash === true && (arith() || (text[i - 1] === '(' && i > u.start));
        if (inner && parens.length) parens[parens.length - 1] = true;
        parens.push(inner);
        word = command = true;
        i++;
        continue;
      }
      if (c === ')') {
        if (parens.length) parens.pop();
        else if (closer && !cases) return i;
        word = command = true;
        i++;
        continue;
      }
      if (word && d.comment && c === '#' && !arith()) {
        let e = find('\n', i, limit);
        if (e === -1) e = limit;
        u.spans.push({ a: i, b: e, t: 'C' });
        u.comments.push({ start: i, end: e });
        i = e;
        continue;
      }
      if (d.ps && c === '<' && text[i + 1] === '#') {
        const e = find('#>', i + 2, limit);
        if (e === -1) return broken(u, i, limit);
        u.spans.push({ a: i, b: e + 2, t: 'C' });
        i = e + 2;
        continue;
      }
      if (word && command) {
        const w = /^[A-Za-z!{]+/.exec(text.slice(i, i + 12));
        const name = w && (i + w[0].length >= limit || /[\s;&|()]/.test(text[i + w[0].length])) ? w[0] : '';
        if (name === 'case') cases++;
        else if (name === 'esac' && cases) cases--;
        command = LEADING_WORD.has(name);
        if (name) { i += name.length; word = false; continue; }
      }
      const fresh = word;
      word = false;
      // PowerShell has no here-doc and rejects the whole command: read it as the bash form it was meant as
      if (d.sub && c === '<' && text[i + 1] === '<' && !arith()) {
        if (text[i + 2] === '<') { i += 3; word = true; continue; }
        const e = heredocOp(u, i, limit, Boolean(closer));
        i = e === -1 ? i + 2 : e;
        continue;
      }
      if (c === '<' || c === '>') { word = true; i++; continue; }
      if (c === d.esc && !(d.bash && c === '`')) {
        const nl = text[i + 1] === '\n' ? 2 : text[i + 1] === '\r' && text[i + 2] === '\n' ? 3 : 0;
        if (nl) { u.spans.push({ a: i, b: i + nl, t: 'J' }); word = fresh; } else if (i + 1 < limit && ESCAPABLE.test(text[i + 1])) u.spans.push({ a: i, b: i + 2, t: 'E' });
        i += nl || 2;
        continue;
      }
      if (d.ps && c === '@' && (text[i + 1] === '"' || text[i + 1] === "'")) {
        const e = hereString(u, i, limit);
        if (e === -1) return broken(u, i, limit);
        if (e) { u.spans.push({ a: i, b: e, t: 'Q' }); i = e; continue; }
      }
      if (c === '"' || (c === "'" && d.single)) {
        const e = quoteAt(u, i, limit, d.bash === true && dollar === i - 1);
        if (e === -1) return broken(u, i, limit);
        u.spans.push({ a: i, b: e, t: 'Q' });
        u.quotes.push({ open: i, close: e - 1 });
        i = e;
        continue;
      }
      if (d.sub && c === '$' && text[i + 1] === '(') {
        const e = substitution(u, i + 1, limit, false);
        if (e === -1) return broken(u, i, limit);
        u.spans.push({ a: i, b: e, t: 'S' });
        i = e;
        continue;
      }
      if (d.sub && c === '$' && text[i + 1] === '{') {
        const e = brace(u, i + 1, limit, false);
        if (e === -1) return broken(u, i, limit);
        u.spans.push({ a: i, b: e, t: 'B' });
        i = e;
        continue;
      }
      if (anyShell && c === '`' && /^\r?\n/.test(text.slice(i + 1, i + 3))) {
        const e = text.indexOf('\n', i) + 1;
        u.spans.push({ a: i, b: e, t: 'J' });
        word = fresh;
        i = e;
        continue;
      }
      if (d.bash && c === '`') {
        const e = backtick(u, i, limit, false);
        if (e === -1) return broken(u, i, limit);
        u.spans.push({ a: i, b: e, t: 'S' });
        i = e;
        continue;
      }
      if (c === '$') dollar = dollar === i - 1 ? -2 : i;
      i++;
    }
    return limit;
  }

  const root = newUnit(0, false);
  code(root, 0, text.length, false);
  return root;
}

const FILL = { Q: '_', E: '_', S: '_', B: '_', C: ' ', H: ' ', J: ' ' };

/**
 * The unit's text with everything that is no command text replaced, same length.
 * @param {object} unit
 * @param {string} [fill] what quoted text becomes (default `_`: one word stays one word)
 */
function maskOf(unit, fill = '_') {
  const out = [];
  let at = unit.start;
  for (const s of unit.spans) {
    if (s.a < at || s.a >= unit.end) continue;
    const b = Math.min(s.b, unit.end);
    out.push(unit.src.slice(at, s.a), (FILL[s.t] === '_' ? fill : ' ').repeat(b - s.a));
    at = b;
  }
  out.push(unit.src.slice(at, unit.end));
  return out.join('');
}

/**
 * maskOf, without the separators that separate nothing: the `&` of a redirect
 * (`2>&1`, `&>f`) and the braces inside a word (`stash@{0}`, `repos/{owner}`).
 */
function commandMask(unit, fill) {
  return maskOf(unit, fill)
    .replace(/([<>])&/g, '$1_').replace(/&(?=>)/g, '_')
    .replace(/([^\s;&|(){}])\{([^\s;&|(){}]*)\}/g, '$1_$2_');
}

/** The value of one word as the shell passes it on; `$…` and a backslash before a normal character stay. */
function unquote(raw, shell = 'bash') {
  if (!/["'\\`^]/.test(raw)) return raw;
  const d = DIALECTS[shell] || DIALECTS.bash;
  const out = [];
  const n = raw.length;
  for (let i = 0; i < n; i++) {
    const c = raw[i];
    if (c === "'" && d.single) {
      const ansi = d.bash && raw[i - 1] === '$';
      if (ansi) out.pop();
      for (i++; i < n && raw[i] !== "'"; i++) {
        if (ansi && raw[i] === '\\' && i + 1 < n) out.push(raw[++i] === 'n' ? '\n' : raw[i]);
        else out.push(raw[i]);
      }
    } else if (c === '"') {
      for (i++; i < n && raw[i] !== '"'; i++) {
        if (raw[i] === d.esc && d.sub && i + 1 < n && (d.ps || '"\\$`\n'.includes(raw[i + 1]))) { if (raw[++i] !== '\n') out.push(raw[i]); } else out.push(raw[i]);
      }
    } else if (c === d.esc && i + 1 < n && (!d.bash || ESCAPABLE.test(raw[i + 1]))) {
      i++;
      if (raw[i] !== '\n' && raw[i] !== '\r') out.push(raw[i]);
    } else out.push(c);
  }
  return out.join('');
}

/**
 * The simple commands of a unit, in order.
 * @param {object} unit
 * @returns {{a: number, b: number, before: string, words: {v: string, m: string}[], herestrings: string[], subs: object[], heredocs: object[]}[]}
 *   `a`/`b` absolute offsets in `unit.src`; `before` the separators since the
 *   command before; `words` value and mask of each word, redirections dropped;
 *   `herestrings` the text after `<<<`;
 *   `subs` the substitutions that run before it; `heredocs` its here-docs.
 *   The last entry may have no words (separators or substitutions at the end).
 */
function commandsOf(unit) {
  const mask = commandMask(unit);
  const out = [];
  let before = '';
  let s = 0;
  let h = 0;
  const take = (from, to, last) => {
    const herestrings = [];
    const words = wordsOf(unit, mask, from, to, herestrings);
    if (!words.length && !last) return false;
    const a = unit.start + from;
    const b = unit.start + to;
    const subs = [];
    const heredocs = [];
    while (s < unit.subs.length && (last || unit.subs[s].start <= b)) subs.push(unit.subs[s++]);
    while (h < unit.heredocs.length && (last || unit.heredocs[h].op < b)) heredocs.push(unit.heredocs[h++]);
    if (words.length || subs.length || before) out.push({ a, b, before, words, herestrings, subs, heredocs });
    before = '';
    return true;
  };
  const re = /[\n;&|(){}`]/g;
  let from = 0;
  for (let m; (m = re.exec(mask)); from = m.index + 1) { take(from, m.index, false); before += m[0]; }
  take(from, mask.length, true);
  return out;
}

const REDIRECT = /^(.*?)([<>]+[|_]?)(.*)$/;

function wordsOf(unit, mask, from, to, herestrings) {
  const out = [];
  const re = /\S+/g;
  const part = mask.slice(from, to);
  let drop = false;
  let here = false; // the dropped word is the text of a `<<<`
  for (let m; (m = re.exec(part));) {
    const start = unit.start + from + m.index;
    if (drop) {
      if (here) herestrings.push(unquote(unit.src.slice(start, start + m[0].length), unit.shell));
      drop = here = false;
      continue;
    }
    let len = m[0].length;
    if (/[<>]/.test(m[0])) {
      const r = REDIRECT.exec(m[0]);
      drop = !r[3] && !r[2].endsWith('_'); // `> file`: the next word is the target
      len = r[1].length;
      if (r[2].startsWith('<<<')) {
        const text = unit.src.slice(start + len + 3, start + m[0].length);
        if (text) herestrings.push(unquote(text, unit.shell)); else here = true;
      }
      if (/^(?:\d+|\*|)$/.test(r[1]) || (r[1] === '_' && unit.src[start] === '&')) continue;
    }
    out.push({ v: unquote(unit.src.slice(start, start + len), unit.shell), m: m[0].slice(0, len) });
  }
  return out;
}

module.exports = { scanShell, maskOf, commandMask, commandsOf, unquote, shellOfTool, MAX_NESTING };
