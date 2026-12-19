'use strict';
/**
 * @module scripts/lib/safe-remove
 * @version 0.1.0
 * @plugin devops
 * @description The one delete helper for worktree and plugin-data folders (#1276).
 *   Worktrees hold `node_modules` directory junctions into shared plugin data;
 *   a recursive delete that follows such a junction wipes the plugin's installed
 *   dependencies. This walks with lstat, unlinks every reparse point (junction,
 *   symlink) as a link and never descends into it, and removes a directory only
 *   when it is empty after that. Regular files are kept unless `files: true`
 *   (for folders the caller owns outright, e.g. a broken node_modules copy).
 */
const fs = require('fs');
const path = require('path');

/**
 * Reparse points (junctions, symlinks) below `dir`, found without following any.
 * @param {string} dir
 * @returns {string[]} absolute link paths
 */
function findReparsePoints(dir, opts = {}) {
  const out = [];
  const walk = (d) => {
    // a budget (opts.stop) cuts the walk short; the list says so with `incomplete`
    if (opts.stop && opts.stop()) { out.incomplete = true; return; }
    let names;
    try { names = fs.readdirSync(d); } catch { return; }
    for (const n of names) {
      const p = path.join(d, n);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) out.push(p);
      else if (st.isDirectory() && n !== 'node_modules' && n !== '.git') walk(p);
    }
  };
  walk(dir);
  return out;
}

/** Unlink a file; on EPERM/EACCES (read-only on Windows) chmod 0o666 and retry once. */
function unlinkFile(p) {
  try { fs.unlinkSync(p); } catch (e) {
    if (e && (e.code === 'EPERM' || e.code === 'EACCES')) { fs.chmodSync(p, 0o666); fs.unlinkSync(p); } else throw e;
  }
}

/**
 * Remove `dir` safely. Links are unlinked, never followed.
 * @param {string} dir
 * @param {{files?: boolean}} [opts] files: also delete regular files
 * @returns {{removed: boolean, links: string[], kept: string[]}} `kept` = what stopped the removal
 */
function safeRemoveDir(dir, { files = false } = {}) {
  const links = [];
  const kept = [];
  const walk = (d) => {
    let names;
    try { names = fs.readdirSync(d); } catch { kept.push(d); return false; }
    let empty = true;
    for (const n of names) {
      const p = path.join(d, n);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      try {
        if (st.isSymbolicLink()) { fs.unlinkSync(p); links.push(p); } // link only, target untouched
        else if (st.isDirectory()) { if (!walk(p)) empty = false; }
        else if (files) unlinkFile(p);
        else { kept.push(p); empty = false; }
      } catch { kept.push(p); empty = false; }
    }
    if (!empty) return false;
    try { fs.rmdirSync(d); return true; } catch { kept.push(d); return false; }
  };
  let st;
  try { st = fs.lstatSync(dir); } catch { return { removed: true, links, kept }; }
  if (st.isSymbolicLink()) {
    try { fs.unlinkSync(dir); links.push(dir); return { removed: true, links, kept }; } catch { return { removed: false, links, kept: [dir] }; }
  }
  return { removed: walk(dir), links, kept };
}

module.exports = { safeRemoveDir, findReparsePoints };
