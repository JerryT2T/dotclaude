'use strict';
/**
 * @module dotenv
 * @plugin devops
 * @description Key names of a dotenv text, shared by claude-ignore.js
 *   (`env-example` writes them into a committed file), secret-inventory.js and
 *   hooks/lib/deploy-parity.js.
 *   A line inside a quoted multi-line value is data, never a key: a base64 line
 *   of a PEM key ends in "=" and looks like an assignment. When in doubt
 *   (unclosed quote, open PEM block) nothing further is reported.
 */

const ASSIGNMENT = /^\s*(?:export\s+)?([^\s=#'"`][^=:]*?)\s*(=|:(?=\s))[ \t]*(.*)$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const QUOTES = '"\'`';
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]*-----/;
const PEM_END = /-----END [A-Z0-9 ]*-----/;

/** Index of the first unescaped `quote` in `text` at or after `from`, else -1. */
function closingQuote(text, quote, from) {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === quote) return i;
  }
  return -1;
}

/**
 * @param {string} text
 * @returns {{entries:{name:string, raw:string}[], unclosed:boolean}} `raw` is
 *   the rest of the assignment line — callers must never store or print it.
 */
function parseDotenv(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);
  const entries = [];
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const m = /^\s*#/.test(line) ? null : ASSIGNMENT.exec(line);
    if (m && m[2] === '=' && ENV_NAME.test(m[1])) entries.push({ name: m[1], raw: m[3] });

    let rest = m ? m[3] : '';
    while (rest && QUOTES.includes(rest[0])) {
      const quote = rest[0];
      let end = closingQuote(rest, quote, 1);
      while (end === -1) {
        if (++n >= lines.length) return { entries, unclosed: true };
        rest = lines[n];
        end = closingQuote(rest, quote, 0);
      }
      rest = rest.slice(end + 1);
    }

    // An unquoted (or half commented-out) PEM block: its body is not quoted, skip to END.
    const begin = PEM_BEGIN.exec(lines[n]);
    if (begin && !PEM_END.test(lines[n].slice(begin.index))) {
      do {
        if (++n >= lines.length) return { entries, unclosed: true };
      } while (!PEM_END.test(lines[n]));
    }
  }
  return { entries, unclosed: false };
}

module.exports = { parseDotenv };
