/**
 * @module concept-pointer
 * @version 0.1.0
 * @plugin devops
 * @description Cloud container only: the record of an artifact concept
 *   (`.claude/concepts/<slug>/artifact.json`) is gitignored and dies with the
 *   container, while the page stays live and keeps taking submissions. A copy
 *   without anything machine-specific is kept where the next container finds it:
 *   the project's shared folder in a thread, else, in a private repo only,
 *   `docs/concepts/<slug>.artifact.json` on the work branch (committed and pushed by
 *   the session). In a public repo that would publish the address of a private page
 *   for good, so nothing is kept there (#1490). It comes back only
 *   for the same session or the same work branch, so two threads of one repo do
 *   not pick each other's concepts up. A closed concept has no copy.
 *   Never throws: without a copy the concept is found by its link.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { isCloud, cloudRepo } = require('./environment');
const visibility = require('../../scripts/lib/repo-visibility');

const SHARED = '/mnt/project-files';
const SLUG_RE = /^[a-zA-Z0-9._-]{1,80}$/;
const KEPT = ['slug', 'page', 'url', 'recorded_at', 'updated_at', 'open', 'processed', 'last_processed_at', 'implement_order', 'protocol', 'plugin_version'];

const sharedDir = (env) => env.DEVOPS_PROJECT_FILES || SHARED;
const sessionKey = (env) => env.CLAUDE_CODE_REMOTE_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || '';
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/** One spelling per folder: absolute, forward slashes, case-folded on Windows. */
function rootKey(root) {
  const abs = path.resolve(root || process.cwd()).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/** The checked-out work branch; '' on the default branch or when unknown. */
function workBranch(root) {
  try {
    const { git, isProtected } = require('./wip-commit');
    const branch = git(['symbolic-ref', '--short', '-q', 'HEAD'], root);
    return branch && !isProtected(branch, root) ? branch : '';
  } catch { return ''; }
}

const sharedName = (root, slug) => `${path.basename(path.resolve(root))}--${slug}.json`;
const branchFile = (root, slug) => path.join(root, 'docs', 'concepts', `${slug}.artifact.json`);

/**
 * Keep (or, once closed, drop) the durable copy of `rec`.
 * @returns {{kind:'project-files'|'branch', file:string}|{kind:'withheld'}|null} withheld: the repo is
 *   public or nobody says it is private. null: nothing to keep
 */
function savePointer(root, rec, env = process.env) {
  if (!isCloud(env) || !rec || !SLUG_RE.test(String(rec.slug || ''))) return null;
  try {
    const shared = sharedDir(env);
    const inThread = fs.existsSync(shared);
    const file = inThread ? path.join(shared, 'devops', 'concepts', sharedName(root, rec.slug)) : branchFile(root, rec.slug);
    if (rec.open !== true || !rec.url) { fs.rmSync(file, { force: true }); return null; }
    if (!inThread && !visibility.isPrivateRepo(root)) { fs.rmSync(file, { force: true }); return { kind: 'withheld' }; }
    const copy = { session: sessionKey(env), branch: workBranch(root) };
    for (const key of KEPT) if (rec[key] !== undefined) copy[key] = rec[key];
    const text = `${JSON.stringify(copy, null, 2)}\n`;
    let old = null;
    try { old = fs.readFileSync(file, 'utf8'); } catch { /* new */ }
    if (old !== text) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return { kind: inThread ? 'project-files' : 'branch', file };
  } catch { return null; }
}

/** The copies that exist for the clone at `root`. */
function copies(root, env) {
  const list = (dir, match) => { try { return fs.readdirSync(dir).filter(match).map((n) => path.join(dir, n)); } catch { return []; } };
  const prefix = `${path.basename(path.resolve(root))}--`;
  return [
    ...list(path.join(sharedDir(env), 'devops', 'concepts'), (n) => n.startsWith(prefix) && n.endsWith('.json')),
    ...list(path.join(root, 'docs', 'concepts'), (n) => n.endsWith('.artifact.json')),
  ];
}

/**
 * Write back every record this container lost. `dir` is the clone or, in a cloud
 * session, the folder above it.
 * @returns {string[]} the slugs restored
 */
function restoreRecords(dir, env = process.env) {
  if (!isCloud(env)) return [];
  const restored = [];
  try {
    const root = cloudRepo({ cwd: dir, env }).root || path.resolve(dir);
    const owner = rootKey(root);
    let branch;
    for (const file of copies(root, env)) {
      const copy = readJson(file);
      if (!copy || copy.open !== true || !SLUG_RE.test(String(copy.slug || ''))) continue;
      const target = path.join(root, '.claude', 'concepts', copy.slug, 'artifact.json');
      if (fs.existsSync(target)) continue;
      if (branch === undefined) branch = workBranch(root);
      const mine = (copy.session && copy.session === sessionKey(env)) || (copy.branch && copy.branch === branch);
      if (!mine) continue;
      const { session: _session, branch: _branch, ...rec } = copy;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, JSON.stringify({ ...rec, owner: { root: owner, slug: copy.slug } }, null, 2));
      restored.push(copy.slug);
    }
  } catch { /* the concept is still found by its link */ }
  return restored;
}

module.exports = { rootKey, savePointer, restoreRecords };
