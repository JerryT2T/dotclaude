'use strict';
/**
 * @module git-sync-conflicts
 * @version 0.1.0
 * @plugin devops
 * @description Which conflicts of a background merge scripts/git-sync.js may
 *   settle without a reader, and the text that settles them.
 *
 *   Everything here answers "ambiguous" when in doubt: an ambiguous file ends
 *   in a ⚠ somebody reads, a wrong guess ends in a merge commit nobody saw.
 *
 *   Interface (CommonJS):
 *     parseUnmerged(text)  `git ls-files --unmerged -z` → [{ file, stages: { 1|2|3: mode } }]
 *     hasMarkerConflict(entry)  both sides still hold a regular file of the
 *       same mode — the only shape whose conflict lives in the file's text
 *     resolveText(content, source, own = 'HEAD') → { content, resolved, ambiguous }
 *     splitHunks(lines) → [string | { open, close, ours, base, theirs }], or
 *       null when a hunk cannot be told apart. For the ship's own resolvers
 *       (mcp-server/ship/lib): any label, base null without a ||||||| part.
 */

const REGULAR = new Set(['100644', '100755']);

function parseUnmerged(text) {
  const byFile = new Map();
  for (const rec of String(text || '').split('\0')) {
    const m = /^(\d{6}) [0-9a-f]+ ([123])\t([\s\S]+)$/.exec(rec);
    if (!m) continue;
    if (!byFile.has(m[3])) byFile.set(m[3], { file: m[3], stages: {} });
    byFile.get(m[3]).stages[m[2]] = m[1];
  }
  return [...byFile.values()];
}

/**
 * Modify/delete, rename/rename, a symlink, a submodule or a mode conflict has
 * no marker block: whatever the worktree shows is one side or a leftover, not
 * a merge result.
 */
function hasMarkerConflict({ stages }) {
  return REGULAR.has(stages[2]) && stages[2] === stages[3];
}

/**
 * Trailing blanks and the line ending carry no meaning; everything else does —
 * indentation above all (Python, YAML, Makefiles), but also blanks inside a
 * line. Comparing with ALL whitespace removed used to throw a dedent away.
 */
const trimEnds = lines => lines.map(l => l.replace(/[ \t\r]+$/, ''));
const same = (a, b) => a.length === b.length && a.every((l, i) => l === b[i]);

/** The lines that settle one hunk, or null when somebody has to read it. */
function settle({ ours, base, theirs }) {
  // One side unchanged from base → take the other side's change
  if (same(ours, base)) return theirs;
  if (same(theirs, base)) return ours;
  // Both sides made identical changes → take either
  if (same(ours, theirs)) return ours;
  // One side differs from base only in trailing whitespace / line endings
  if (same(trimEnds(ours), trimEnds(base))) return theirs;
  if (same(trimEnds(theirs), trimEnds(base))) return ours;
  return null;
}

/** `<marker>` or `<marker> <label>`, with the CR of a CRLF file tolerated. */
function isMarker(line, marker, label) {
  const l = line.endsWith('\r') ? line.slice(0, -1) : line;
  if (!label) return l === marker || l.startsWith(`${marker} `);
  // A renamed file's label carries the path: "HEAD:old/name.txt".
  return l === `${marker} ${label}` || l.startsWith(`${marker} ${label}:`);
}

/**
 * Read the hunk that starts at `lines[start]`. `end` is null when no closing
 * marker follows; `sections` is null when the split between base and theirs
 * cannot be told: `=======` is also a heading underline, and only its position
 * makes it the separator. Before the `|||||||` line it is always content.
 */
function readHunk(lines, start, source, { open = 'HEAD', needBase = true } = {}) {
  let baseAt = -1;
  const splits = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (isMarker(lines[i], '>>>>>>>', source)) {
      const split = splits.filter(at => at > baseAt);
      const sections = split.length === 1 && (baseAt >= 0 || !needBase)
        ? {
          ours: lines.slice(start + 1, baseAt >= 0 ? baseAt : split[0]),
          base: baseAt >= 0 ? lines.slice(baseAt + 1, split[0]) : null,
          theirs: lines.slice(split[0] + 1, i),
        }
        : null;
      return { end: i, sections };
    }
    if (isMarker(lines[i], '<<<<<<<', open)) return { end: null, sections: null };
    if (isMarker(lines[i], '|||||||')) {
      if (baseAt >= 0) return { end: null, sections: null };
      baseAt = i;
    } else if (lines[i].replace(/\r$/, '') === '=======') splits.push(i);
  }
  return { end: null, sections: null };
}

/**
 * Settle every hunk of a conflicted file. Only git's own markers for THIS
 * merge count (`HEAD` / `source` as labels), so marker examples in the file's
 * text stay text. No hunk found at all (binary, `-merge`, rerere) counts as
 * one ambiguous conflict: git says the file is unmerged, and nothing here
 * proves otherwise.
 * @param {string} content the file as the merge left it (diff3 markers)
 * @param {string} source the label of the merged side, as it was given to git
 * @param {string} own the label of our side
 */
function resolveText(content, source, own = 'HEAD') {
  const lines = content.split('\n');
  const out = [];
  let resolved = 0;
  let ambiguous = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!isMarker(lines[i], '<<<<<<<', own)) { out.push(lines[i]); continue; }
    const { end, sections } = readHunk(lines, i, source, { open: own });
    const text = sections && settle(sections);
    if (!text) ambiguous++;
    else { resolved++; out.push(...text); }
    if (end === null) break;
    i = end;
  }
  if (!resolved && !ambiguous) ambiguous = 1;
  return { content: ambiguous ? null : out.join('\n'), resolved, ambiguous };
}

function splitHunks(lines) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!isMarker(lines[i], '<<<<<<<')) { out.push(lines[i]); continue; }
    const { end, sections } = readHunk(lines, i, null, { open: null, needBase: false });
    if (!sections) return null;
    out.push({ open: lines[i], close: lines[end], ...sections });
    i = end;
  }
  return out;
}

module.exports = { parseUnmerged, hasMarkerConflict, resolveText, splitHunks };
