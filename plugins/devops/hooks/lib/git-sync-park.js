'use strict';
/**
 * @module git-sync-park
 * @version 0.1.0
 * @plugin devops
 * @description Uncommitted work around a background merge, for
 *   scripts/git-sync.js: park() puts it into a local commit so the merge can
 *   run over it, unpark() takes that commit back when the merge did not land.
 *
 *   Parked are the tracked changes (git merges only onto a clean index) and
 *   the untracked files the merge would write itself, nothing else: a scratch
 *   file or an .env.local never enters a commit nobody asked for.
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
 *     park({ run, top, gitDir, noHooks, source, overlap, untracked })
 *       → { ok: true, before, commit, … } | { ok: false, reason }
 *     unpark(parked, { isBusy }) → { ok: true } | { ok: false, reason }
 */

const fs = require('fs');
const path = require('path');
const { firstErrorLine, releaseKilledIndexLock } = require('./git-sync-recover');

/** Paths per `git add` call — stays far below Windows' command-line limit. */
const PATH_CHUNK = 100;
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

function park({ run, top, gitDir, noHooks, source, overlap, untracked }) {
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
  const stage = args => {
    const startedAt = Date.now();
    const res = run(args);
    if (!res.ok) { releaseKilledIndexLock({ gitDir, startedAt, timedOut: res.timedOut }); return res; }
    const written = run(['write-tree']);
    if (written.ok) tree = written.out.trim();
    return written;
  };

  const steps = [['add', '--update']];
  for (let i = 0; i < untracked.length; i += PATH_CHUNK) {
    steps.push(['--literal-pathspecs', 'add', '--', ...untracked.slice(i, i + PATH_CHUNK)]);
  }
  for (const args of steps) {
    const res = stage(args);
    if (!res.ok) return refuse('stage', res);
  }

  const startedAt = Date.now();
  const res = run([...noHooks, 'commit', '--no-verify', '--no-gpg-sign', '-m', `wip(sync): park work before merging ${source}`, '--quiet']);
  const commit = revParse(run, 'HEAD');
  // A commit cut off after its ref update is made all the same.
  const made = commit && commit !== before && revParse(run, `${commit}^`) === before && revParse(run, `${commit}^{tree}`) === tree;
  if (!res.ok) releaseKilledIndexLock({ gitDir, startedAt, timedOut: res.timedOut });
  if (!made) return refuse('park', res);
  return { ok: true, run, noHooks, before, commit, index, files };
}

function unpark({ run, noHooks, before, commit, index, files }, { isBusy }) {
  const no = reason => ({ ok: false, reason });
  if (isBusy()) return no('another git operation is in progress');
  if (revParse(run, 'HEAD') !== commit) return no('HEAD moved meanwhile');
  // The worktree must hold what the commit holds. Where it does not, the
  // commit may be the only place left with the user's version.
  const diff = run(['diff', '--name-only', '-z', '--ignore-submodules=dirty', commit]);
  if (!diff.ok) return no('worktree state unreadable');
  const other = diff.out.split('\0').filter(Boolean);
  if (other.length) return no(`the worktree changed meanwhile: ${other.slice(0, 5).join(', ')}${other.length > 5 ? ', …' : ''}`);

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

module.exports = { park, unpark };
