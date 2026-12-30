#!/usr/bin/env node
/**
 * @script project-folders
 * @version 0.1.0
 * @plugin devops
 * @description The folder projects of this machine: every main git checkout
 *   under `wipWatch.roots` (the folder and its direct children), or without
 *   roots every repo Claude Code has worked in. Temp folders (test and eval
 *   runs), the Desktop app's scratch workspaces and the home folder are no
 *   projects. The devops Home pane's project picker reads it, so a project
 *   without a listed session (its settings work all the same) can be chosen.
 *
 *   Usage: node project-folders.js [--json]
 *   Output: JSON [{ path, name }] by name, or one path per line.
 */

'use strict';

const os = require('os');
const path = require('path');

const slash = (p) => path.resolve(p).replace(/\\/g, '/');

/** Is `dir` a throwaway folder: below a temp folder, or a scratch workspace of the Desktop app? */
function isThrowaway(dir, tmpDir = os.tmpdir()) {
  const p = `${slash(dir)}/`.toLowerCase();
  if (p.startsWith(`${slash(tmpDir)}/`.toLowerCase())) return true;
  return /\/appdata\/local\/temp\/|^(?:\/private)?\/tmp\/|^(?:\/private)?\/var\/folders\/|\/scratch[-/]workspaces\//.test(p);
}

/**
 * @param {{home?:string, roots?:string[], throwaway?:(dir:string)=>boolean}} [o] tests pass all three
 * @returns {{path:string, name:string}[]}
 */
function projectFolders(o = {}) {
  const home = o.home || os.homedir();
  let roots = o.roots;
  if (!roots) {
    try { roots = require('../hooks/lib/devops-config').load(home, { home }).values.wipWatch.roots; } catch { roots = []; }
  }
  if (!roots.length) {
    const root = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    roots = require('./recent-projects').recentProjects({ root }).map((p) => p.path);
  }
  // the project list must not depend on the case a path was typed in
  const same = (a, b) => slash(a).toLowerCase() === slash(b).toLowerCase();
  return require('./wip-watch').discoverRepos(roots, home)
    .filter((p) => !same(p, home) && !(o.throwaway || isThrowaway)(p))
    .map((p) => ({ path: p, name: path.basename(p) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

if (require.main === module) {
  const list = projectFolders();
  process.stdout.write((process.argv.includes('--json') ? JSON.stringify(list) : list.map((p) => p.path).join('\n')) + '\n');
}

module.exports = { isThrowaway, projectFolders };
