'use strict';
/**
 * @module git-sync-park
 * @version 0.1.0
 * @plugin devops
 * @description Uncommitted work around a background merge, for
 *   scripts/git-sync.js: park() puts it into a local commit so the merge can
 *   run over it, unpark() takes that commit back when the merge did not land.
 *
 *   Parked are the uncommitted versions of the files the merge would write
 *   itself, nothing else: a scratch file or an .env.local never enters a
 *   commit nobody asked for.
 *
 *   setAside() / putBack() are for everything else that is staged. git merges
 *   only onto an index that equals HEAD, so those entries go back to HEAD for
 *   the merge (the worktree is not touched) and return after it, landed or
 *   not: staged stays staged. Meanwhile the staged tree hangs on a ref of its
 *   own, which stays, and is named, when an entry cannot be put back. Never
 *   `git stash`: its list is shared by all worktrees of the repo.
 *
 *   unpark() returns HEAD, the index and the parked files to what they were:
 *   the index as a file, because only its bytes keep staged vs unstaged,
 *   `add -N` and skip-worktree apart, and the overlapping files byte by byte,
 *   because a checkout may have normalised their line endings. Until the last
 *   step the commit is what holds the work, so any doubt (HEAD, index or
 *   worktree are not what the park left) stops before HEAD moves, and the
 *   caller names the commit.
 *
 *   Interface (CommonJS):
 *     setAside({ run, top, gitDir, noHooks, branch })
 *       → { ok: true, … } | { ok: false, staged, reason }
 *     putBack(aside, { landed, parked, isBusy })
 *       → { lost: string[], older: string[], ref }  (both empty = all staged
 *       again; `older` = staged versions a parked file has replaced)
 *     park({ run, top, gitDir, noHooks, source, overlap })
 *       → { ok: true, before, commit, … } | { ok: false, staged, reason }
 *     unpark(parked, { isBusy }) → { ok: true } | { ok: false, reason }
 */

const fs = require('fs');
const path = require('path');
const { firstErrorLine, releaseKilledIndexLock } = require('./git-sync-recover');

const STAGED_REFS = 'refs/devops/staged/';
const ABSENT = '000000';
/** Above this a file comes back through git's checkout alone, not byte by byte. */
const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;
const RENAME_TRIES = 10;

const revParse = (run, rev) => {
  const r = run(['rev-parse', '--verify', '--quiet', rev]);
  return r.ok ? r.out.trim() : '';
};
const wait = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

function snapshotFiles(top, files) {
  const out = [];
  for (const file of files) {
    try {
      const abs = path.join(top, file);
      const st = fs.lstatSync(abs);
      if (st.isFile() && st.size <= SNAPSHOT_MAX_BYTES) out.push({ abs, bytes: fs.readFileSync(abs), mode: st.mode & 0o777 });
    } catch { /* deleted or unreadable: git's own copy has to do */ }
  }
  return out;
}

function snapshotIndex(run, top) {
  // --git-path honours a linked worktree and GIT_INDEX_FILE alike.
  const r = run(['rev-parse', '--git-path', 'index']);
  if (!r.ok) return null;
  const file = path.resolve(top, r.out.replace(/\r?\n$/, ''));
  try {
    const st = fs.statSync(file);
    return { file, bytes: fs.readFileSync(file), mtimeMs: st.mtimeMs, mode: st.mode & 0o777 };
  } catch {
    return null;
  }
}

/** Renaming over a file another process has open fails on Windows for a moment. */
function renameOver(from, to) {
  for (let i = 1; ; i++) {
    try { fs.renameSync(from, to); return true; } catch {
      if (i >= RENAME_TRIES) return false;
      wait(100);
    }
  }
}

/**
 * Put the index file back, under git's own lock, if it still holds `tree` —
 * otherwise somebody staged something since, and that stays. `commitStep` runs
 * between the check and the swap; its undo function takes it back should the
 * swap fail. Returns null, or why the index was left alone.
 */
function restoreIndex({ run, index, tree }, commitStep = () => ({ ok: true })) {
  const lock = `${index.file}.lock`;
  let fd;
  try { fd = fs.openSync(lock, 'wx', index.mode); } catch { return 'the index is locked'; } // not ours: hands off
  const giveUp = reason => { try { fs.unlinkSync(lock); } catch { /* gone */ } return reason; };
  try {
    try { fs.writeFileSync(fd, index.bytes); } finally { fs.closeSync(fd); }
    // The old time belongs to the content: git re-reads a file only when it is
    // not older than the index, so a fresh time would hide an edit made in the
    // same second as the `git add` before it. Rounded down = checked once more.
    const t = Math.floor(index.mtimeMs / 1000);
    fs.utimesSync(lock, t, t);
  } catch { return giveUp('the index could not be written'); }
  if (!run(['diff', '--cached', '--quiet', '--ignore-submodules=none', tree]).ok) return giveUp('the index changed meanwhile');
  const step = commitStep();
  if (!step.ok) return giveUp(step.reason);
  if (renameOver(lock, index.file)) return null;
  if (step.undo) step.undo();
  return giveUp('the index could not be written');
}

/** `git update-index` with its input, releasing the lock of a killed call. */
function writeIndex(run, gitDir, args, input) {
  const startedAt = Date.now();
  const res = run(['update-index', ...args], { input });
  if (!res.ok) releaseKilledIndexLock({ gitDir, startedAt, timedOut: res.timedOut });
  return res;
}
/** Removals first: a staged `a/b` needs the entry `a` gone. */
const indexInfo = entries => [...entries].sort((a, b) => (b.mode === ABSENT) - (a.mode === ABSENT))
  .map(e => `${e.mode} ${e.id}\t${e.file}\0`).join('');
const writeEntries = (run, gitDir, entries) => writeIndex(run, gitDir, ['-z', '--index-info'], indexInfo(entries));

/**
 * What the index has staged against HEAD: [{ file, head: {mode,id}, mine: {mode,id} }]
 * or null. An `add -N` entry has no content yet and no `--cached` diff, but
 * git refuses to merge over it all the same: `mine` is null for those.
 */
function stagedEntries(run) {
  const r = run(['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--ignore-submodules=none', 'HEAD']);
  const n = run(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A']);
  if (!r.ok || !n.ok) return null;
  const parts = r.out.split('\0');
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]/.exec(parts[i]);
    if (!m) return null;
    const file = parts[i + 1];
    out.push({ file, head: { file, mode: m[1], id: m[3] }, mine: { file, mode: m[2], id: m[4] } });
  }
  for (const file of n.out.split('\0').filter(Boolean)) {
    out.push({ file, head: { file, mode: ABSENT, id: '0'.repeat(40) }, mine: null });
  }
  return out;
}

function setAside({ run, top, gitDir, noHooks, branch }) {
  const entries = stagedEntries(run);
  if (!entries) return { ok: false, reason: 'staged changes unreadable' };
  if (!entries.length) return { ok: true, entries };
  const before = revParse(run, 'HEAD');
  const index = snapshotIndex(run, top);
  const written = run(['write-tree']);
  if (!before || !index || !written.ok) return { ok: false, reason: 'staged changes unreadable' };
  const tree = written.out.trim();
  // One ref per staged state: a kept one is never overwritten by the next sync.
  const ref = `${STAGED_REFS}${branch}/${tree.slice(0, 12)}`;
  if (!run([...noHooks, 'update-ref', ref, tree]).ok) return { ok: false, reason: 'staged changes could not be saved' };
  const aside = { ok: true, run, gitDir, noHooks, entries, before, index, tree, ref };
  const res = writeEntries(run, gitDir, entries.map(e => e.head));
  if (res.ok) return aside;
  const back = putBack(aside, { landed: false, isBusy: () => false });
  return {
    ok: false,
    staged: back.lost.length > 0,
    reason: `could not set the staged changes aside: ${firstErrorLine(res.err) || 'git error'}` +
      (back.lost.length ? `; the staged state is kept in ${ref}` : ''),
  };
}

function putBack({ run, gitDir, noHooks, entries, before, index, tree, ref }, { landed, parked = null, isBusy }) {
  if (!entries.length) return { lost: [], older: [], ref: null };
  const done = () => { run([...noHooks, 'update-ref', '-d', ref, tree]); return { lost: [], older: [], ref: null }; };
  if (isBusy()) return { lost: entries.map(e => e.file), older: [], ref };
  if (!landed && revParse(run, 'HEAD') === before && restoreIndex({ run, index, tree: before }) === null) return done();

  // Entry by entry onto the new index — each only where the index still holds
  // what the set-aside left there, so nothing staged since is overwritten.
  const now = run(['ls-files', '--stage', '-z']);
  if (!now.ok) return { lost: entries.map(e => e.file), older: [], ref };
  const held = new Map();
  for (const rec of now.out.split('\0')) {
    const m = /^(\d{6}) ([0-9a-f]+) \d\t([\s\S]+)$/.exec(rec);
    if (m) held.set(m[3], `${m[1]} ${m[2]}`);
  }
  const older = [];
  const lost = [];
  const write = [];
  const intents = [];
  for (const { file, head, mine } of entries) {
    if (parked && parked.has(file)) {
      if (mine && parked.get(file) !== mine.id) older.push(file);
    } else if ((held.get(file) || ABSENT) === (head.mode === ABSENT ? ABSENT : `${head.mode} ${head.id}`)) {
      if (mine) write.push(mine);
      else intents.push(file);
    } else if (mine && held.get(file) !== `${mine.mode} ${mine.id}`) lost.push(file);
  }
  if (write.length && !writeEntries(run, gitDir, write).ok) lost.push(...write.map(e => e.file));
  // No content hangs on these; one that cannot be marked again is just untracked.
  if (intents.length) run(['--literal-pathspecs', 'add', '--intent-to-add', '--force', '--ignore-errors', '--', ...intents]);
  return lost.length || older.length ? { lost, older, ref } : done();
}

function park({ run, top, gitDir, noHooks, source, overlap }) {
  const before = revParse(run, 'HEAD');
  const index = snapshotIndex(run, top);
  if (!before || !index) return { ok: false, reason: 'HEAD or index unreadable' };
  const files = snapshotFiles(top, overlap);

  let tree = null; // what the index holds after our last write to it
  const refuse = (what, res) => {
    const left = tree ? restoreIndex({ run, index, tree }) : null;
    return {
      ok: false,
      staged: Boolean(left),
      reason: `could not ${what} the work in progress: ${res.timedOut ? 'timed out' : firstErrorLine(res.err) || 'git error'}` +
        (left ? ` — it is staged now (${left})` : ''),
    };
  };
  // update-index, not `add`: it takes the names literally, records a deletion,
  // and does not mind a file that is gone from both sides or force-added.
  const added = writeIndex(run, gitDir, ['--add', '--remove', '--replace', '-z', '--stdin'], `${overlap.join('\0')}\0`);
  if (!added.ok) return refuse('stage', added);
  const written = run(['write-tree']);
  if (!written.ok) return refuse('stage', written);
  tree = written.out.trim();
  const blobs = new Map(overlap.map(f => [f, null]));
  for (const rec of (run(['ls-tree', '-r', '-z', tree]).out).split('\0')) {
    const m = /^\d{6} \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(rec);
    if (m && blobs.has(m[2])) blobs.set(m[2], m[1]);
  }
  // Only the index differed and the file is HEAD's again: nothing to commit.
  if (tree === revParse(run, 'HEAD^{tree}')) return { ok: true, empty: true, blobs };

  const startedAt = Date.now();
  const res = run([...noHooks, 'commit', '--no-verify', '--no-gpg-sign', '-m', `wip(sync): park work before merging ${source}`, '--quiet']);
  const commit = revParse(run, 'HEAD');
  // A commit cut off after its ref update is made all the same.
  const made = commit && commit !== before && revParse(run, `${commit}^`) === before && revParse(run, `${commit}^{tree}`) === tree;
  if (!res.ok) releaseKilledIndexLock({ gitDir, startedAt, timedOut: res.timedOut });
  if (!made) return refuse('park', res);
  return { ok: true, run, noHooks, before, commit, index, files, blobs };
}

function unpark({ empty, run, noHooks, before, commit, index, files, blobs }, { isBusy }) {
  if (empty) return { ok: true };
  const no = reason => ({ ok: false, reason });
  if (isBusy()) return no('another git operation is in progress');
  if (revParse(run, 'HEAD') !== commit) return no('HEAD moved meanwhile');
  // The parked files must be on disk as the commit holds them. Where one is
  // not, the commit may be the only place left with the user's version.
  const diff = run(['diff', '--name-only', '-z', '--ignore-submodules=dirty', commit]);
  if (!diff.ok) return no('worktree state unreadable');
  const other = diff.out.split('\0').filter(f => blobs.has(f));
  if (other.length) return no(`changed on disk meanwhile: ${other.slice(0, 5).join(', ')}${other.length > 5 ? ', …' : ''}`);

  // Compare-and-swap both ways: a HEAD somebody else moved is left alone.
  const moveHead = (to, from) => run([...noHooks, 'update-ref', '-m', 'git-sync: put parked work back', 'HEAD', to, from]).ok;
  const left = restoreIndex({ run, index, tree: commit }, () => (moveHead(before, commit)
    ? { ok: true, undo: () => moveHead(commit, before) }
    : { ok: false, reason: 'HEAD could not be moved back' }));
  if (left) return no(left);

  for (const { abs, bytes, mode } of files) {
    try {
      if (!fs.readFileSync(abs).equals(bytes)) fs.writeFileSync(abs, bytes);
      if ((fs.statSync(abs).mode & 0o777) !== mode) fs.chmodSync(abs, mode);
    } catch { /* git's checkout of the same content stays */ }
  }
  return { ok: true };
}

/**
 * Ignored files with exactly the incoming content, around a merge: undoing a
 * merge deletes them with the rest of what it added. Returns the restore step,
 * or null when a copy could not be taken (then the merge must not run).
 */
function keepIgnored(top, files) {
  const copies = snapshotFiles(top, files);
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

module.exports = { setAside, putBack, park, unpark, keepIgnored };
