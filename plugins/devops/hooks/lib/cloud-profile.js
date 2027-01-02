'use strict';
/**
 * @module cloud-profile
 * @version 0.2.0
 * @plugin devops
 * @description The few settings of the person's computer a cloud container cannot know,
 *   carried by the repo: `.claude/devops-cloud.json`. A container starts with an empty home,
 *   so channel pin, delegation switch, language, thread location, thread effort and the place of a concept are missing there.
 *
 *   A closed list of keys with closed value sets: anything else in the file is ignored, and
 *   `render` cannot write anything else, so no personal data can get in (the repo may be
 *   public). Read ONLY in a cloud container; on the computer the file has no effect. The
 *   container's own files (a pin, `~/.claude/delegation.json`) win over it.
 *   Written on request only: `scripts/cloud-profile.js write`.
 */

const fs = require('fs');
const path = require('path');
const { isCloud, cloudRepo } = require('./environment');

const REL_PATH = '.claude/devops-cloud.json';
const KEYS = Object.freeze({
  channel: Object.freeze(['alpha', 'beta', 'stable']),
  delegation: Object.freeze(['auto', 'ask', 'off']),
  language: Object.freeze(['de', 'en']),
  threadLocation: Object.freeze(['local-first', 'local-only', 'cloud-first', 'ask']),
  threadEffort: Object.freeze(['off', 'by-task']),
  conceptPlace: Object.freeze(['artifact', 'computer']),
});

/** Only known keys with known values. */
function clean(data) {
  const out = {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out;
  for (const [key, values] of Object.entries(KEYS)) if (values.includes(data[key])) out[key] = data[key];
  return out;
}

/** The profile committed in the repo at `root`; {} when absent or unreadable. */
function readFile(root) {
  try { return clean(JSON.parse(fs.readFileSync(path.join(root, REL_PATH), 'utf8').replace(/^\uFEFF/, ''))); } catch { return {}; }
}

/**
 * The profile in effect: {} outside a cloud container. Several clones below the start
 * folder: a value counts only when every clone that names it names the same one.
 */
function readProfile({ cwd, env = process.env } = {}) {
  if (!isCloud(env)) return {};
  for (const dir of [cwd || process.cwd(), env.CLAUDE_PROJECT_DIR]) {
    if (!dir) continue;
    const { root, candidates } = cloudRepo({ cwd: dir, env });
    if (root) return readFile(root);
    if (!candidates.length) continue;
    const all = candidates.map((name) => readFile(path.join(dir, name)));
    const out = {};
    for (const key of Object.keys(KEYS)) {
      const named = [...new Set(all.map((p) => p[key]).filter(Boolean))];
      if (named.length === 1) out[key] = named[0];
    }
    return out;
  }
  return {};
}

/** File text for `values` (cleaned, fixed key order, LF). */
function render(values) {
  return `${JSON.stringify(clean(values), null, 2)}\n`;
}

/** The one refusal of a settings script in a cloud container. */
function lost(what) {
  return `cloud container: ${what} would be lost with the container, nothing saved — set it on your computer`;
}

module.exports = { REL_PATH, KEYS, clean, readFile, readProfile, render, lost };
