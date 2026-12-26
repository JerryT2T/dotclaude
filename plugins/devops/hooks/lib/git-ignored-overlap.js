'use strict';
/**
 * @module git-ignored-overlap
 * @version 0.1.0
 * @plugin devops
 * @description Local files git ignores and a merge would destroy.
 *
 *   git counts an ignored file as expendable: when the merge brings a file of
 *   that name it is overwritten, a folder of ignored files in the way of a
 *   file is deleted, and so is an ignored file in the way of a folder, all
 *   without a message (`--no-overwrite-ignore` covers fast-forwards only). An
 *   .env.local or a local build result is nowhere else, so ask first.
 *
 *   Interface (CommonJS):
 *     guardIgnored({ run, top, source, dirty, head? })  for whoever merges
 *       → { restore(), identical } — go ahead, and call restore() when the merge is over,
 *         landed or undone | { blocked: string[] } — do not merge | { error }
 *     ignoredOverlap({ run, top, head, source, dirty, lstat? })
 *       → { blocked: string[], identical: string[] } | { error }
 *     `run` is a git-sync-recover gitRunner in `top`; `dirty` the paths that
 *     are staged, modified or untracked (git or the caller handles those);
 *     `identical` = on disk with exactly the incoming content. A merge that is
 *     undone deletes those again, so guardIgnored keeps a copy.
 */

const fs = require('fs');
const path = require('path');
const { incomingPaths } = require('./git-sync-recover');

/** Above this no copy is held in memory, and the file blocks the merge instead. */
const COPY_MAX_BYTES = 32 * 1024 * 1024;
const GITLINK = '160000';
const list = r => r.out.split('\0').filter(Boolean);

function ignoredOverlap({ run, top, head, source, dirty, lstat = fs.lstatSync }) {
  const incoming = incomingPaths(run, head, source);
  if (!incoming) return { error: 'incoming diff unreadable' };
  const at = file => { try { return lstat(path.join(top, file), { bigint: true }); } catch { return null; } };

  const blocked = new Set();
  const same = [];
  const ancestors = new Map(); // path → 'dir' | 'absent' | 'file'
  let unreadable = false;

  // On a case-insensitive disk `README` finds the tracked `readme` the merge
  // renames; that one is git's business, not a local file in the way. The disk
  // is asked (same file behind both names), not core.ignorecase: that is
  // written at clone time and wrong in a checkout made elsewhere (WSL).
  const isTracked = file => {
    const r = run(['ls-files', '-z', '--', `:(top,literal,icase)${file}`]);
    if (!r.ok) { unreadable = true; return true; }
    const st = at(file);
    return list(r).some(tracked => {
      if (tracked === file || tracked.startsWith(`${file}/`)) return true;
      const other = at(tracked);
      return Boolean(st && other) && other.ino === st.ino && other.dev === st.dev;
    });
  };
  /** What sits where the merge needs a folder: the first non-folder on the way down. */
  const fileInTheWay = file => {
    const parts = file.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = parts.slice(0, i).join('/');
      if (!ancestors.has(dir)) {
        const st = at(dir);
        ancestors.set(dir, !st ? 'absent' : st.isDirectory() ? 'dir' : 'file');
      }
      if (ancestors.get(dir) === 'absent') return null;
      if (ancestors.get(dir) === 'file') return dir;
    }
    return null;
  };

  for (const { file, headId, srcId, srcMode } of incoming) {
    // Only what HEAD does not have: a tracked file is protected by git itself.
    if (headId || !srcId || dirty.has(file)) continue;
    const block = fileInTheWay(file);
    if (block) {
      if (!blocked.has(block) && !dirty.has(block) && !isTracked(block)) blocked.add(block);
      continue;
    }
    const st = at(file);
    if (!st) continue;
    if (st.isDirectory()) {
      if (srcMode === GITLINK) continue; // a submodule moves into its folder, it replaces nothing
      const inside = run(['ls-files', '--others', '-z', '--', `:(top,literal)${file}`]);
      if (!inside.ok) unreadable = true;
      else list(inside).filter(f => !dirty.has(f)).forEach(f => blocked.add(f));
    } else if (!isTracked(file)) {
      if (st.isFile() && /^100/.test(srcMode) && !file.includes('\n')) same.push({ file, srcId });
      else blocked.add(file);
    }
  }
  if (unreadable) return { error: 'ignored files unreadable' };

  const identical = [];
  if (same.length) {
    const h = run(['hash-object', '--stdin-paths'], { input: `${same.map(s => s.file).join('\n')}\n` });
    const ids = h.ok ? h.out.split('\n').map(s => s.trim()).filter(Boolean) : [];
    const known = ids.length === same.length;
    same.forEach(({ file, srcId }, i) => (known && ids[i] === srcId ? identical.push(file) : blocked.add(file)));
  }
  return { blocked: [...blocked], identical };
}

function copyOf(top, file) {
  try {
    const abs = path.join(top, file);
    const st = fs.lstatSync(abs);
    return st.isFile() && st.size <= COPY_MAX_BYTES ? { abs, bytes: fs.readFileSync(abs), mode: st.mode & 0o777 } : null;
  } catch { return null; }
}

/**
 * Ignored files with exactly the incoming content, around a merge: undoing a
 * merge deletes them with the rest of what it added. Returns the restore step,
 * or null when a copy could not be taken (then the merge must not run).
 */
function keepIgnored(top, files) {
  const copies = files.map(f => copyOf(top, f)).filter(Boolean);
  if (copies.length !== files.length) return null;
  return () => {
    for (const { abs, bytes, mode } of copies) {
      try {
        if (!fs.existsSync(abs)) {
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, bytes, { flag: 'wx' });
        }
        // A private file stays private, but the executable bit is content.
        const now = fs.statSync(abs).mode & 0o777;
        if (now !== mode && !((now ^ mode) & 0o100)) fs.chmodSync(abs, mode);
      } catch { /* the content is in the merged ref */ }
    }
  };
}

function guardIgnored({ run, top, source, dirty, head = 'HEAD' }) {
  const { error, blocked, identical } = ignoredOverlap({ run, top, head, source, dirty });
  if (error) return { error };
  if (blocked.length) return { blocked };
  const restore = keepIgnored(top, identical);
  return restore ? { restore, identical } : { blocked: identical };
}

module.exports = { ignoredOverlap, guardIgnored };
