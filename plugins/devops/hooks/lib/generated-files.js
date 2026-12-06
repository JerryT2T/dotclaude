/**
 * @module generated-files
 * @version 0.1.0
 * @description Files the ship itself rewrites: a generator output (project map,
 *   hooks.json) or a file the version bump writes. For these the base's state
 *   wins in a merge and the ship then writes its own part again, so
 *     - the survival check does not report the base's re-generation as a lost
 *       change (no `merge-decisions` question about them), and
 *     - a merge conflict in them is resolved by taking the base's side instead
 *       of ending the ship as `conflict`.
 *   In two weeks these files alone cost 33 blocked ship calls (203 min) as
 *   merge decisions and 6 as conflicts.
 *
 *   Built in: `.claude/project-map.md`, `plugins/devops/hooks/hooks.json`.
 *   Per project: the gitattribute `devops-generated`, e.g. in `.gitattributes`
 *       public/release-notes.json devops-generated
 *   Mark a file only when a build or bump step of the ship rewrites it in full;
 *   a hand-edited file marked this way loses the branch's edits in a conflict.
 *
 *   Interface (CommonJS):
 *     ATTRIBUTE ('devops-generated')
 *     isBuiltinGenerated(file) → boolean
 *     attributeGenerated(cwd, files) → Set<string>   (git check-attr; empty on any error)
 *     generatedSet(cwd, files) → Set<string>          (built in + attribute)
 *
 *   Never throws.
 */

'use strict';

const { execFileSync } = require('child_process');

const ATTRIBUTE = 'devops-generated';
const BUILTIN = [
  /(^|\/)\.claude\/project-map\.md$/,
  /(^|\/)plugins\/devops\/hooks\/hooks\.json$/,
];

const norm = (f) => String(f || '').replace(/\\/g, '/');

function isBuiltinGenerated(file) {
  const p = norm(file);
  return BUILTIN.some((re) => re.test(p));
}

/** The files of `files` that carry the `devops-generated` gitattribute (set, not `unset`/`unspecified`). */
function attributeGenerated(cwd, files) {
  const out = new Set();
  const list = [...new Set((files || []).map(norm).filter(Boolean))];
  if (!cwd || !list.length) return out;
  try {
    // -z: NUL-separated <path> NUL <attribute> NUL <value> NUL, paths unquoted.
    const raw = execFileSync('git', ['check-attr', '-z', '--stdin', ATTRIBUTE], {
      windowsHide: true, cwd, encoding: 'utf8', timeout: 15000, input: list.join('\0') + '\0', stdio: ['pipe', 'pipe', 'pipe'],
    });
    const parts = raw.split('\0');
    for (let i = 0; i + 2 < parts.length; i += 3) {
      const value = parts[i + 2];
      if (value && value !== 'unspecified' && value !== 'unset') out.add(norm(parts[i]));
    }
  } catch { /* no git, not a repo: only the built-in list applies */ }
  return out;
}

function generatedSet(cwd, files) {
  const list = (files || []).map(norm).filter(Boolean);
  const out = new Set(list.filter(isBuiltinGenerated));
  const rest = list.filter((f) => !out.has(f));
  for (const f of attributeGenerated(cwd, rest)) out.add(f);
  return out;
}

module.exports = { ATTRIBUTE, isBuiltinGenerated, attributeGenerated, generatedSet };
