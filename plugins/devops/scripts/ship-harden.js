#!/usr/bin/env node
/**
 * @script ship-harden
 * @plugin devops
 * @description The ship path of /auto-harden (skills/auto-harden/SKILL.md
 *   § Ship path) as a deterministic script. /do-ship ran it through the
 *   Skill tool, which loaded the whole 23 KB auto-harden skill into every
 *   ship's context — re-read on each of the ~16 calls of a ship — for a
 *   pass that is seven regexes over the added lines. Same checks, same
 *   mechanical fixes, same result shape; no model judgement involved.
 *
 *   node ship-harden.js --base=<branch> [--cwd=<path>] [--strict] [--dry-run] [files…]
 *
 *   Prints one JSON object:
 *     { applicable, checked, reason?, fixed: [{id,file,line,change}],
 *       findings: [{id,file,line,detail}], skipped: [...] }
 *   `checked: false` (reason "not checked: …") means no check ran, the secret
 *   check included — never a pass.
 *   H3 (secret-shaped literal) findings come first. Exit code is always 0 —
 *   a finding is never a gate.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const MAX_FILES = 40;
const SKIP_PATH_RE = /(^|\/)(node_modules|vendor|dist|build|coverage)\/|\.min\.(js|css)$|(^|\/)package-lock\.json$|(^|\/)CHANGELOG\.md$/;
const TEST_FILE_RE = /(\.|_)(test|spec)\.[cm]?[jt]sx?$|(^|\/)__tests__\/|(^|\/)test_[^/]*\.py$|_test\.py$/;
const CODE_FILE_RE = /\.([cm]?[jt]sx?|py|vue|svelte|astro)$/;
// The only languages the auto-fixes (H1, H2) may edit: elsewhere `fit(` or a
// `debugger` line is ordinary code or prose.
const JS_FILE_RE = /\.([cm]?[jt]sx?|vue|svelte|astro)$/;

/**
 * The line with its string literals emptied — a check on code structure must
 * not fire on a fixture string (`"describe.only(…)"` in a test of this very
 * check, a regex source that names the H7 markers). Quotes stay so positions keep a shape.
 */
function codeOf(text) {
  return text.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1/g, '$1$1').replace(/\/(?![/*])(?:\\.|[^/\\\n])+\/[gimsuy]*/g, '/r/');
}

/** The comment part of a line (after //, #, or inside /* … *\/), strings removed first. */
function commentOf(text) {
  const code = codeOf(text);
  const m = code.match(/(\/\/|#|\/\*|^\s*\*)(.*)$/);
  return m ? m[2] : '';
}

// A `/` after one of these (or after nothing) opens a regex, not a division.
const REGEX_PREFIX_RE = /(^|[(,=:[!&|?{};+\-*%>~^]|\b(return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await))\s*$/;

/**
 * The file with the contents of strings, templates, regexes and comments
 * blanked, same length and same line breaks — so a position in the mask is the
 * position in the source. `balanced` is false when the scan ended inside a
 * template or a block comment or `${}`: then the mask cannot be trusted.
 */
function maskJs(src) {
  const out = src.split('');
  const blank = (i) => { if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '; };
  const templates = []; // brace depth of each open ${…}
  let state = 'code';
  let quote = '';
  let inClass = false;
  let depth = 0;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (state === 'code') {
      if (c === '/' && n === '/') { state = 'line'; blank(i); blank(++i); }
      else if (c === '/' && n === '*') { state = 'block'; blank(i); blank(++i); }
      else if (c === '"' || c === "'") { state = 'string'; quote = c; }
      else if (c === '`') state = 'template';
      else if (c === '/' && REGEX_PREFIX_RE.test(out.slice(Math.max(0, i - 40), i).join('')) && /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//.test(src.slice(i, i + 500))) { state = 'regex'; inClass = false; }
      else if (c === '{') depth++;
      else if (c === '}') {
        if (templates.length && depth === templates[templates.length - 1]) { templates.pop(); state = 'template'; }
        else depth--;
      }
    } else if (state === 'line') {
      if (c === '\n') state = 'code'; else blank(i);
    } else if (state === 'block') {
      if (c === '*' && n === '/') { blank(i); blank(++i); state = 'code'; } else blank(i);
    } else if (state === 'string') {
      if (c === '\\') { blank(i); blank(++i); }
      else if (c === quote || c === '\n') state = 'code';
      else blank(i);
    } else if (state === 'template') {
      if (c === '\\') { blank(i); blank(++i); }
      else if (c === '`') state = 'code';
      else if (c === '$' && n === '{') { templates.push(depth); state = 'code'; i++; }
      else blank(i);
    } else if (state === 'regex') {
      if (c === '\\') { blank(i); blank(++i); }
      else if (c === '/' && !inClass) state = 'code';
      else { if (c === '[') inClass = true; else if (c === ']') inClass = false; blank(i); }
    }
  }
  const balanced = state !== 'block' && state !== 'template' && !templates.length;
  return { text: out.join(''), balanced };
}

// Bare calls only: not a method (`clf.fit`), not part of a longer name (`$fit`,
// `profit`), not a declaration (`function fit`). `test.describe.only` is Playwright.
const ONLY_RE = /(?<![\w$.])(?<!\bfunction\s+)((?:test\.)?(?:describe|it|test|context|suite))\.only(?=\s*\()/g;
const F_RE = /(?<![\w$.])(?<!\bfunction\s+)f(it|describe)(?=\s*\((?!\s*\)))/g;

/** Is the call at `from` (after the name) `("title", …`? Looks one line ahead for a wrapped title. */
function hasTitle(mask, idx, from, comma) {
  let rest = mask[idx].slice(from).replace(/^\s*\(\s*/, '');
  if (!rest) rest = (mask[idx + 1] || '').trim();
  const m = rest.match(/^(["'`])[^"'`]*\1/);
  if (!m) return /^["'`]/.test(rest) && !comma; // a template title with ${} or one running on
  return !comma || /^\s*(,|$)/.test(rest.slice(m[0].length));
}

/** The line with its focused-test calls made normal ones, or undefined when that is not certain. */
function fixFocus({ raw, mask, idx, content }) {
  const edits = [];
  for (const m of mask[idx].matchAll(ONLY_RE)) {
    const end = m.index + m[0].length;
    if (!hasTitle(mask, idx, end, false)) return undefined;
    edits.push([m.index + m[1].length, '.only'.length, '']);
  }
  for (const m of mask[idx].matchAll(F_RE)) {
    // A helper of this file with the same name is not the test framework's.
    const own = new RegExp(`\\b(function|const|let|var|class)\\s+f${m[1]}\\b|\\bimport\\b[^;]*\\bf${m[1]}\\b[^;]*\\bfrom\\b`);
    if (own.test(content) || !hasTitle(mask, idx, m.index + m[0].length, true)) return undefined;
    edits.push([m.index, 1, '']);
  }
  if (!edits.length) return undefined;
  return edits.sort((a, b) => b[0] - a[0]).reduce((line, [at, len, by]) => line.slice(0, at) + by + line.slice(at + len), raw);
}

/**
 * null (delete the line) when `debugger` is a statement of its own; undefined
 * when removing it would change the program (`if (x)\n debugger;`), join two
 * semicolon-less lines, or when the line may be markup text.
 */
function fixDebugger({ raw, mask, idx, file }) {
  if (/\.([jt]sx|vue|svelte|astro)$/.test(file) && !/;\s*$/.test(raw)) return undefined;
  let prev = '';
  for (let i = idx - 1; i >= 0 && !prev; i--) prev = mask[i].trim();
  let next = '';
  for (let i = idx + 1; i < mask.length && !next; i++) next = mask[i].trim();
  if (/([)>=:,([?&|+\-*/]|\b(else|do))$/.test(prev)) return undefined;
  if (prev && !/[;{}]$/.test(prev) && /^[([`+\-/]/.test(next)) return undefined;
  return null;
}

const CHECKS = [
  {
    id: 'H1', testOnly: true, jsOnly: true, on: 'code',
    re: new RegExp(`${ONLY_RE.source}|${F_RE.source}`),
    detail: 'focused test left in — it silently disables the rest of the suite',
    fix: fixFocus,
  },
  {
    id: 'H2', jsOnly: true, on: 'code',
    re: /^\s*debugger;?\s*$/,
    detail: '`debugger;` statement',
    fix: fixDebugger, // null = delete the line
  },
  {
    id: 'H3',
    re: /((api[_-]?key|secret|token|password)\s*[:=]\s*['"][^'"\s]{16,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/i,
    detail: 'secret-shaped literal — check before it ships',
  },
  {
    id: 'H4', codeOnly: true, on: 'code',
    re: /catch\s*(\(\s*\w*\s*\))?\s*\{\s*\}|except\s*(\w+\s*)?:\s*pass\b/,
    detail: 'empty catch without a comment — the intent is unknown',
  },
  {
    id: 'H5', testOnly: true, on: 'code',
    re: /\b(describe|it|test)\.skip\s*\(|\bx(it|describe)\s*\(|@pytest\.mark\.skip/,
    detail: 'new skipped test',
  },
  {
    id: 'H7', on: 'comment',
    re: /\b(TODO|FIXME|XXX|HACK)\b/,
    detail: 'new TODO/FIXME/XXX/HACK',
  },
];

function parseArgs(argv) {
  const out = { base: 'main', cwd: process.cwd(), strict: false, dryRun: false, files: [] };
  for (const a of argv) {
    if (a.startsWith('--base=')) out.base = a.slice(7);
    else if (a.startsWith('--cwd=')) out.cwd = a.slice(6);
    else if (a === '--strict') out.strict = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--invoked-by=ship') { /* the caller's own marker */ }
    else out.files.push(a);
  }
  return out;
}

/** stdout of git, or null when the command failed. */
function git(cwd, args) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return null; }
}

/** No check ran — callers must never read this as a pass. */
function notChecked(why) {
  const reason = `not checked: ${why}`;
  return { applicable: false, checked: false, reason, fixed: [], findings: [], skipped: [reason] };
}

/** Added lines per file from a unified diff with -U0: { file → [{ line, text }] }. */
function addedLines(diffText, into = new Map()) {
  let file = null;
  let next = 0;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      file = p === '/dev/null' ? null : p.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('@@')) {
      const m = raw.match(/\+(\d+)(?:,(\d+))?/);
      next = m ? Number(m[1]) : 0;
      continue;
    }
    if (!file || raw.startsWith('---')) continue;
    if (raw.startsWith('+')) {
      if (!into.has(file)) into.set(file, []);
      const list = into.get(file);
      if (!list.some((l) => l.line === next)) list.push({ line: next, text: raw.slice(1).replace(/\r$/, '') });
      next++;
    }
  }
  return into;
}

function run(opts) {
  const { base, cwd, strict, dryRun } = opts;
  const scope = opts.files.map((f) => f.replace(/\\/g, '/'));
  const pathspec = scope.length ? ['--', ...scope] : [];
  // One diff from the merge-base to the WORKING TREE covers committed and
  // uncommitted changes with the line numbers the files have now. Two diffs
  // (base...HEAD plus HEAD→tree) reported lines the tree had already changed.
  if (git(cwd, ['rev-parse', '--verify', '-q', `origin/${base}^{commit}`]) === null) {
    return notChecked(`origin/${base} not found (fetch it, or pass the right --base)`);
  }
  const mergeBase = (git(cwd, ['merge-base', `origin/${base}`, 'HEAD']) || '').trim();
  if (!mergeBase) return notChecked(`no merge base of HEAD and origin/${base} (shallow clone or unrelated history)`);
  const diff = git(cwd, ['-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', mergeBase, ...pathspec]);
  if (diff === null) return notChecked('git diff failed');
  const added = addedLines(diff);

  for (const f of [...added.keys()]) if (SKIP_PATH_RE.test(f)) added.delete(f);
  if (added.size === 0) return { applicable: false, checked: true, reason: 'empty diff', fixed: [], findings: [], skipped: [] };

  const skipped = [];
  let files = [...added.keys()];
  if (files.length > MAX_FILES) {
    files.sort((a, b) => added.get(b).length - added.get(a).length);
    skipped.push(`${files.length - MAX_FILES} files (budget)`);
    files = files.slice(0, MAX_FILES);
  }

  const root = (git(cwd, ['rev-parse', '--show-toplevel']) || '').trim() || cwd;
  const findings = [];
  const fixes = [];
  for (const file of files) {
    const isTest = TEST_FILE_RE.test(file);
    const isCode = CODE_FILE_RE.test(file);
    const isJs = JS_FILE_RE.test(file);
    // The auto-fix checks see the whole file: a line inside a multi-line
    // template or comment is no code. Bytes that are not UTF-8 are never rewritten.
    let source = null;
    let mask = null;
    if (isJs) {
      try {
        source = fs.readFileSync(path.join(root, file), 'utf8');
        const m = maskJs(source);
        if (m.balanced) mask = m.text.split(/\r?\n/);
      } catch { /* deleted */ }
    }
    const lines = source === null ? [] : source.split(/\r?\n/);
    for (const { line, text } of added.get(file)) {
      for (const c of CHECKS) {
        if (c.testOnly && !isTest) continue;
        if (c.codeOnly && !isCode) continue;
        if (c.jsOnly && !isJs) continue;
        const idx = line - 1;
        const masked = c.fix && mask && lines[idx] === text ? mask[idx] : null;
        const subject = masked ?? (c.on === 'code' ? codeOf(text) : c.on === 'comment' ? commentOf(text) : text);
        c.re.lastIndex = 0;
        if (!c.re.test(subject)) continue;
        const next = masked === null || source.includes('\uFFFD') ? undefined : c.fix({ raw: text, mask, idx, file, content: source });
        if (next !== undefined && !strict) fixes.push({ id: c.id, file, line, text, next });
        else findings.push({ id: c.id, file, line, detail: c.detail });
      }
    }
    // H6 — a timer or listener added without its cleanup anywhere in the file.
    const body = added.get(file).map((l) => codeOf(l.text)).join('\n');
    if (isCode) {
      let content = '';
      try { content = fs.readFileSync(path.join(root, file), 'utf8'); } catch { /* deleted */ }
      if (/\bsetInterval\s*\(/.test(body) && !/\bclearInterval\s*\(/.test(content)) {
        findings.push({ id: 'H6', file, line: lineOf(added.get(file), /\bsetInterval\s*\(/), detail: 'setInterval without clearInterval in the file' });
      }
      if (/\baddEventListener\s*\(/.test(body) && !/\bremoveEventListener\s*\(/.test(content)) {
        findings.push({ id: 'H6', file, line: lineOf(added.get(file), /\baddEventListener\s*\(/), detail: 'addEventListener without removeEventListener in the file' });
      }
    }
  }

  const fixed = [];
  if (!dryRun) {
    const byFile = new Map();
    for (const f of fixes) { if (!byFile.has(f.file)) byFile.set(f.file, []); byFile.get(f.file).push(f); }
    for (const [file, list] of byFile) {
      const abs = path.join(root, file);
      let content;
      try { content = fs.readFileSync(abs, 'utf8'); } catch { continue; }
      // Line breaks stay in the array (odd slots), so each line keeps its own ending.
      const parts = content.split(/(\r?\n)/);
      // Bottom-up so a deleted line never shifts the next fix.
      for (const f of list.sort((a, b) => b.line - a.line)) {
        const idx = (f.line - 1) * 2;
        if (parts[idx] !== f.text) {
          findings.push({ id: f.id, file, line: f.line, detail: 'line moved since the diff — not fixed' });
          continue;
        }
        if (f.next === null) { parts.splice(idx, 2); fixed.push({ id: f.id, file, line: f.line, change: 'deleted the line' }); }
        else if (f.next !== parts[idx]) { parts[idx] = f.next; fixed.push({ id: f.id, file, line: f.line, change: `→ ${f.next.trim()}` }); }
      }
      fs.writeFileSync(abs, parts.join(''));
    }
  } else {
    for (const f of fixes) findings.push({ id: f.id, file: f.file, line: f.line, detail: 'mechanical fix available (dry run)' });
  }

  // H3 first, then by id.
  findings.sort((a, b) => (a.id === 'H3' ? -1 : b.id === 'H3' ? 1 : a.id.localeCompare(b.id)));
  return { applicable: true, checked: true, fixed, findings, skipped };
}

function lineOf(lines, re) {
  const hit = lines.find((l) => re.test(l.text));
  return hit ? hit.line : null;
}

if (require.main === module) {
  let result;
  try { result = run(parseArgs(process.argv.slice(2))); }
  catch (e) { result = notChecked(`error: ${e.message}`); }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}

module.exports = { run, parseArgs, addedLines, codeOf, commentOf, CHECKS };
