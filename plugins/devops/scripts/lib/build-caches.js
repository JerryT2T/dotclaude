'use strict';
/**
 * @module scripts/lib/build-caches
 * @version 0.1.0
 * @plugin devops
 * @description Size of a checkout and of the rebuildable cache folders in it, and
 *   the one way to clear such a folder (#1465). A worktree that must stay keeps
 *   gigabytes only for its build output; that part can go without losing work.
 *
 *   A folder is a cache only next to the file that rebuilds it: `node_modules`
 *   beside package.json, `target` beside Cargo.toml, Unity's `Library` beside
 *   Assets and ProjectSettings. `dist`, `build` and `out` may hold releases and
 *   are never one. Before a folder goes it must be ignored by git, hold no
 *   tracked file and no other checkout, be no link, be untouched for a while and
 *   not be in use.
 *
 *   Bytes are what a removal frees: a file with several hard links counts only
 *   when all of them lie inside (uv environments link into the uv cache).
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { safeRemoveDir } = require('./safe-remove');

const CACHES = Object.freeze({
  node_modules: (names) => names.has('package.json'),
  target: (names) => names.has('Cargo.toml'),
  Library: (names) => names.has('Assets') && names.has('ProjectSettings'),
});

/**
 * @param {string} dir
 * @param {number} deadline epoch ms
 * @param {() => number} [clock]
 * @param {string[]} [skip] folders below `dir` to leave out (linked worktrees inside a main checkout)
 * @returns {{bytes:number, caches:{rel:string, bytes:number}[]}|null} null once the deadline passes; links are not followed
 */
function measureTree(dir, deadline, clock = Date.now, skip = []) {
  const out = new Set(skip.map(slashed));
  let bytes = 0;
  const caches = [];
  const linked = new Map(); // dev:ino → { links, size, seen, by: Map(cache → seen) }
  const file = (p, cache) => {
    let st;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.nlink > 1) {
      // the plain inode number loses digits on NTFS, two files would become one
      try { const big = fs.lstatSync(p, { bigint: true }); st = { size: st.size, nlink: st.nlink, id: `${big.dev}:${big.ino}` }; } catch { return; }
      const e = linked.get(st.id) || { links: st.nlink, size: st.size, seen: 0, by: new Map() };
      e.seen++;
      if (cache) e.by.set(cache, (e.by.get(cache) || 0) + 1);
      linked.set(st.id, e);
      return;
    }
    bytes += st.size;
    if (cache) cache.bytes += st.size;
  };
  const walk = (d, cache) => {
    if (clock() > deadline) return false;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return true; }
    const names = cache ? null : new Set(entries.map((e) => e.name));
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isSymbolicLink()) continue;
      if (cache && e.name === '.git') cache.repo = true;
      if (!e.isDirectory()) { file(p, cache); continue; }
      if (out.size && out.has(slashed(p))) continue;
      let inside = cache;
      if (!cache && Object.hasOwn(CACHES, e.name) && CACHES[e.name](names)) {
        inside = { rel: path.relative(dir, p).replace(/\\/g, '/'), bytes: 0, repo: false };
        caches.push(inside);
      }
      if (!walk(p, inside)) return false;
    }
    return true;
  };
  if (!walk(dir, null)) return null;
  for (const e of linked.values()) {
    if (e.seen >= e.links) bytes += e.size;
    for (const [c, n] of e.by) if (n >= e.links) c.bytes += e.size;
  }
  return { bytes, caches: caches.filter((c) => !c.repo).map(({ rel, bytes: b }) => ({ rel, bytes: b })) };
}

const slashed = (p) => {
  const s = path.resolve(String(p)).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

/** Written to within `idleMs`: the folder, its children or theirs (a cargo or Unity build touches those). */
function writtenSince(dir, since, depth = 2) {
  try { if (fs.lstatSync(dir).mtimeMs > since) return true; } catch { return true; }
  if (depth === 0) return false;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
  return entries.some((e) => e.isDirectory() && writtenSince(path.join(dir, e.name), since, depth - 1));
}

/**
 * Why the cache folder `rel` of the checkout `root` must stay, or null.
 * @param {{now?:number, idleMs?:number, checkouts?:string[]}} [o] checkouts: every registered worktree path
 */
function cacheKeepReason(root, rel, { now = Date.now(), idleMs = 0, checkouts = [] } = {}) {
  const parts = String(rel).split('/');
  if (!parts.every((s) => s && s !== '.' && s !== '..' && !/[\\:]/.test(s)) || !Object.hasOwn(CACHES, parts[parts.length - 1])) return 'not-a-cache';
  let at = path.resolve(root);
  try {
    if (!fs.lstatSync(at).isDirectory()) return 'link';
    for (const s of parts) {
      at = path.join(at, s);
      if (!fs.lstatSync(at).isDirectory()) return 'link'; // a junction is no directory for lstat
    }
    if (!CACHES[parts[parts.length - 1]](new Set(fs.readdirSync(path.dirname(at))))) return 'not-a-cache';
  } catch { return 'gone'; }
  const own = `${slashed(at)}/`;
  if (fs.existsSync(path.join(at, '.git')) || checkouts.some((c) => c && `${slashed(c)}/`.startsWith(own))) return 'holds-a-checkout';
  const git = (args) => execFileSync('git', ['--literal-pathspecs', ...args, '--', rel], { cwd: root, encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  try { if (git(['ls-files', '-z']) !== '') return 'tracked-files'; } catch { return 'git-unreadable'; }
  try { execFileSync('git', ['check-ignore', '-q', '--', rel], { cwd: root, timeout: 15_000, windowsHide: true, stdio: 'ignore' }); } catch { return 'not-ignored'; }
  if (idleMs > 0 && writtenSince(at, now - idleMs)) return 'recently-written';
  return null;
}

/**
 * Remove one cache folder after checking it again. Everything else in the checkout stays.
 * @returns {string|null} why it was not (fully) removed
 */
function clearCache(root, rel, opts = {}) {
  const why = cacheKeepReason(root, rel, opts);
  if (why) return why;
  const dir = path.join(path.resolve(root), ...rel.split('/'));
  // Windows refuses to rename a folder with an open file or a process standing in it.
  const probe = `${dir}.devops-probe`;
  try { fs.renameSync(dir, probe); } catch { return 'in-use'; }
  let target = dir;
  try { fs.renameSync(probe, dir); } catch { target = probe; }
  return safeRemoveDir(target, { files: true }).removed ? null : 'partly-removed';
}

module.exports = { CACHES, measureTree, cacheKeepReason, clearCache };
