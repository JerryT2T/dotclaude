'use strict';
/**
 * @module git-sync-land
 * @version 0.1.1
 * @plugin devops
 * @description A background merge that other git work in the same worktree
 *   cannot get in between, for scripts/git-sync.js.
 *
 *   The merge is computed in the object database only (`git merge-tree`, a
 *   private index file): a conflict, a failure or a kill touches neither HEAD
 *   nor index nor worktree. What is staged stays staged all the time, so a
 *   commit made meanwhile holds everything its author staged. Before, the
 *   merge ran on the live index and set staged entries aside for a second; a
 *   commit in that second silently missed them.
 *
 *   Only the finished result lands, in one step under the real index.lock:
 *   HEAD must still be what the merge was computed from, git's own two-tree
 *   checkout (`read-tree -m -u`, a fast-forward) refuses any file that was
 *   saved since and keeps every unrelated staged or modified file, then index
 *   and HEAD move. Another git command meets a held lock, never a half state.
 *
 *   Uncommitted versions of files the merge writes go into a commit of their
 *   own first (`wip(sync): …`), which becomes the merge's first parent.
 *
 *   Interface (CommonJS), `ctx` = { top, gitDir, noHooks, branch,
 *   runner(env) → gitRunner with that env added }:
 *     parkCommit(ctx, { head, overlap, source }) → { ok, ours } | { ok: false, reason }
 *     mergeCommits(ctx, { ours, theirs, source })
 *       → { ok, commit, autoResolved } | { ok: false, conflicts, resolved } | { ok: false, reason }
 *     land(ctx, { head, ours, target, overlap, identical, source, isBusy })
 *       → { ok, older, ref } | { ok: false, moved | refused | reason }, each with
 *         lockLeft = what to tell the user when our index.lock could not be removed
 *     recoverKilled(ctx, { isBusy })
 *       → null | { running: true, why, report? } | { ok, note, stop? } (stop = do not merge now)
 *
 *   What a kill leaves at each point of land(), under the lock from 2 to 5
 *   (recoverKilled asks the repository which one it was, not a phase marker):
 *     1 journal written, no lock     nothing was touched: dropped.
 *     2 lock taken, checkout running HEAD and index old, some files new: the
 *                                    files go back (ours has every old version).
 *     3 checkout done                the same, only all files are new.
 *     4 live index replaced          index and files new, HEAD old: HEAD follows.
 *                                    Were the lock deleted by hand and a commit
 *                                    made first, that commit would hold the merged
 *                                    content. The other order (HEAD first) would
 *                                    make it revert everything that came in.
 *     5 HEAD moved                   complete: only lock and journal go.
 *     6 lock removed                 complete: the journal goes.
 *     7 journal removed              complete: private files are swept.
 *   While an error is put back, HEAD is old and the index is made old again
 *   before any file, so that is 2 or 4 as well.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { firstErrorLine, refusedFiles, restoreIncomingTree } = require('./git-sync-recover');
const { gitProcesses, processStart } = require('./stale-index-lock');
const { parseUnmerged, hasMarkerConflict, resolveText } = require('./git-sync-conflicts');

/** One per process: a second sync that computes meanwhile must not touch the first one's. */
const privateIndexName = pid => `devops-git-sync-${pid}.index`;
/** The live index before the landing. There while the private one is gone = the live one was replaced. */
const oldIndex = (ctx, pid) => path.join(ctx.gitDir, `devops-git-sync-${pid}.old`);
/** Every private file of a sync, by pid: index, old index, second name of the lock, claim. */
const PRIVATE_FILE = /^devops-git-sync-(?:claim-)?(\d+)[.-]/;
/** Written before the lock is taken, removed after it: still there = running, or killed. */
const JOURNAL = 'devops-git-sync.json';
/** Where a process cannot be told from a later one with its pid: longer than a landing takes. */
const LANDING_MAX_MS = 11 * 60_000;
/** git empties its lock for a moment at most; from then on an empty one is worth a word. */
const EMPTY_LOCK_MS = 60_000;
/** Longer than any sync: a private file this old is not its pid's current owner's. */
const PRIVATE_MAX_MS = 2 * 60 * 60_000;
/** An undo that keeps failing is given up (the state gets a ref) after this. */
const RETRY_MAX_MS = 24 * 60 * 60_000;
/** Clocks and `ps` (whole seconds) may put a start this much too late. */
const START_SLACK_MS = process.platform === 'win32' ? 500 : 2000;
const LOCK_MARK = 'devops git-sync ';
const LOCK_WAIT_MS = 3000;
const RENAME_TRIES = 10;
const ABSENT = '000000';
const NO_ID = '0'.repeat(40);

const nul = out => out.split('\0').filter(Boolean);
const wait = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const drop = file => { try { fs.unlinkSync(file); } catch { /* not there */ } };
const readText = file => { try { return fs.readFileSync(file, 'latin1'); } catch { return null; } };
const why = res => (res.timedOut ? 'timed out' : firstErrorLine(res.err) || 'git error');
const revParse = (run, rev) => {
  const r = run(['rev-parse', '--verify', '--quiet', rev]);
  return r.ok ? r.out.trim() : '';
};
/** Renaming over a file another process has open fails on Windows for a moment. */
function renameOver(from, to) {
  for (let i = 1; ; i++) {
    try { fs.renameSync(from, to); return true; } catch {
      if (i >= RENAME_TRIES) return false;
      wait(100);
    }
  }
}
/** A power cut right after a rename must not leave an empty index under its name. */
function flush(file) {
  try {
    const fd = fs.openSync(file, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best effort: git itself does not flush it */ }
}
/** Unlinking fails there as well. '' = gone (or `still()` says it is not ours any more), else the error code. */
function remove(file, still = () => true) {
  for (let i = 1; ; i++) {
    if (!still()) return '';
    try { fs.unlinkSync(file); return ''; } catch (e) {
      if (e.code === 'ENOENT') return '';
      if (i >= RENAME_TRIES) return e.code || 'error';
      wait(100);
    }
  }
}
function writeNew(file, text) {
  const fd = fs.openSync(file, 'wx');
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } catch (e) {
    fs.closeSync(fd);
    remove(file);
    throw e;
  }
  fs.closeSync(fd);
}
/**
 * Create `file` only when it does not exist, never visible without its text:
 * written under the name `side`, then linked. `side` stays and proves that the
 * file is ours even when a power cut emptied it. Without hard links (exFAT)
 * the file is written directly and there is no side.
 */
function createNew(file, side, text) {
  drop(side);
  writeNew(side, text);
  try { fs.linkSync(side, file); return; } catch (e) {
    drop(side);
    if (e.code === 'EEXIST') throw e;
  }
  writeNew(file, text);
}
function sameFile(a, b) {
  try {
    const [x, y] = [a, b].map(f => fs.statSync(f, { bigint: true }));
    return x.ino !== 0n && x.ino === y.ino && x.dev === y.dev;
  } catch { return false; }
}

/** An index of our own: nobody else reads or locks it. */
function privateIndex(ctx) {
  const file = path.join(ctx.gitDir, privateIndexName(process.pid));
  const clear = () => { remove(file); remove(`${file}.lock`); };
  clear();
  const git = ctx.runner({ GIT_INDEX_FILE: file });
  // submodule.recurse=true would let read-tree and checkout switch submodules, too.
  return { file, clear, run: (args, o) => git(['-c', 'submodule.recurse=false', ...args], o) };
}

/** update-index, not `add`: literal names, deletions, force-added and vanished files alike. */
const stageFromDisk = (run, files) => run(
  ['update-index', '--add', '--remove', '--replace', '-z', '--stdin'], { input: `${files.join('\0')}\0` });
/** Set entries without looking at the disk. Removals first: a new `a/b` needs the entry `a` gone. */
const stageEntries = (run, entries) => run(['update-index', '-z', '--index-info'], {
  input: [...entries].sort((a, b) => (b.mode === ABSENT) - (a.mode === ABSENT)).map(e => `${e.mode} ${e.id}\t${e.file}\0`).join(''),
});

/** The entries of `files` in `rev`: Map of file → { file, mode, id }, or null when unreadable. */
function treeEntries(run, rev, files) {
  const r = run(['ls-tree', '-r', '-z', rev]);
  if (!r.ok) return null; // never "all absent": that would be written as deletions
  const out = new Map(files.map(f => [f, { file: f, mode: ABSENT, id: NO_ID }]));
  for (const rec of nul(r.out)) {
    const m = /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(rec);
    if (m && out.has(m[3])) out.set(m[3], { file: m[3], mode: m[1], id: m[2] });
  }
  return out;
}

function parkCommit(ctx, { head, overlap, source }) {
  if (!overlap.length) return { ok: true, ours: head };
  const index = privateIndex(ctx);
  try {
    const { run } = index;
    const no = res => ({ ok: false, reason: `could not commit them first: ${why(res)}` });
    let res = run(['read-tree', head]);
    // With core.fileMode=false (Windows) the disk has no executable bit: a
    // staged chmod is only in the index, and update-index keeps what it finds there.
    const staged = res.ok ? ctx.runner({})(['ls-files', '--stage', '-z']) : res;
    if (staged.ok) {
      const wanted = new Set(overlap);
      const entries = nul(staged.out).map(rec => /^(\d{6}) ([0-9a-f]+) 0\t([\s\S]+)$/.exec(rec)).filter(m => m && wanted.has(m[3]));
      res = stageEntries(run, entries.map(m => ({ mode: m[1], id: m[2], file: m[3] })));
    } else res = staged;
    if (res.ok) res = stageFromDisk(run, overlap);
    if (res.ok) res = run(['write-tree']);
    if (!res.ok) return no(res);
    const tree = res.out.trim();
    // Only the index differed and the file is HEAD's again: nothing to commit.
    if (tree === revParse(run, `${head}^{tree}`)) return { ok: true, ours: head };
    res = run(['commit-tree', tree, '-p', head, '-m', `wip(sync): park work before merging ${source}`]);
    return res.ok ? { ok: true, ours: res.out.trim() } : no(res);
  } finally { index.clear(); }
}

function mergeCommits(ctx, { ours, theirs, source }) {
  const run = ctx.runner({});
  // diff3 whatever the user configured: resolveText needs the base section, and
  // zdiff3 moves lines both sides share out of the hunk while the base keeps them.
  const res = run([...ctx.noHooks, '-c', 'merge.conflictstyle=diff3', 'merge-tree', '--write-tree', '-z', '--no-messages', ours, theirs]);
  if (!res.ok && res.status === 129) {
    const v = run(['version']).out.trim().replace(/^git version /, '');
    return { ok: false, reason: `the background sync needs git 2.38 or newer (this is ${v || 'older'}) — merge by hand or update git` };
  }
  if (!res.ok && res.status !== 1) {
    return { ok: false, reason: res.timedOut ? 'merge timed out before it wrote anything; the next sync retries' : `merge failed (${why(res)}), nothing was written` };
  }
  let tree = nul(res.out)[0];
  const files = parseUnmerged(res.out);
  if (!res.ok && !files.length) return { ok: false, reason: 'merge failed without naming a conflicted file, nothing was written' };

  const settled = [];
  const conflicts = [];
  for (const f of files) {
    const blob = hasMarkerConflict(f) ? run(['cat-file', 'blob', `${tree}:${f.file}`], { encoding: 'latin1' }) : null;
    // latin1 maps every byte to one character and back: other encodings keep their bytes.
    const { content } = blob && blob.ok ? resolveText(blob.out, theirs, ours) : { content: null };
    const written = content === null ? null : run(['hash-object', '-w', '--stdin'], { input: Buffer.from(content, 'latin1') });
    if (written && written.ok) settled.push({ file: f.file, mode: f.stages[2], id: written.out.trim() });
    else conflicts.push(f.file);
  }
  if (conflicts.length) return { ok: false, conflicts, resolved: settled.length };

  if (settled.length) {
    const index = privateIndex(ctx);
    try {
      let r = index.run(['read-tree', tree]);
      if (r.ok) r = stageEntries(index.run, settled);
      if (r.ok) r = index.run(['write-tree']);
      if (!r.ok) return { ok: false, reason: `the resolved merge could not be written (${why(r)}), nothing was changed` };
      tree = r.out.trim();
    } finally { index.clear(); }
  }
  // commit-tree does not look at commit.gpgsign itself.
  const sign = run(['config', '--type=bool', '--get', 'commit.gpgsign']).out.trim() === 'true';
  const commit = run(['commit-tree', tree, '-p', ours, '-p', theirs, ...(sign ? ['-S'] : []),
    '-m', `Merge remote-tracking branch '${source}' into ${ctx.branch}`]);
  if (!commit.ok) return { ok: false, reason: `the merge commit failed (${why(commit)}), nothing was changed` };
  return { ok: true, commit: commit.out.trim(), autoResolved: settled.length };
}

/** Boot, pid namespace and start time tell a process from a later one with its pid. Linux only. */
function procStart(pid) {
  // Field 22; the name before it is in brackets and may hold spaces and brackets.
  const stat = readText(`/proc/${pid}/stat`);
  return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] : undefined;
}
function identity(ctx) {
  let ns;
  try { ns = fs.readlinkSync('/proc/self/ns/pid'); } catch { /* not Linux */ }
  return {
    pid: process.pid, at: Date.now(), host: `${process.platform}:${os.hostname()}`, ns,
    boot: (readText('/proc/sys/kernel/random/boot_id') || '').trim() || undefined, start: procStart(process.pid),
    limit: ctx.writeTimeoutMs ? 2 * ctx.writeTimeoutMs + 60_000 : LANDING_MAX_MS,
  };
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e) && e.code === 'EPERM'; }
}
const isRecent = o => Math.abs(Date.now() - o.at) < (o.limit || LANDING_MAX_MS);
/** Is the sync that wrote this identity still at work? */
function isRunning(ctx, o) {
  const me = identity(ctx);
  // Another machine or container on the same files: its processes cannot be seen from here.
  if (o.host && o.host !== me.host) return isRecent(o);
  if (o.boot && me.boot && o.boot !== me.boot) return false;
  if (o.ns && me.ns && o.ns !== me.ns) return isRecent(o);
  if (o.pid === me.pid || !isAlive(o.pid)) return false;
  const start = o.start && procStart(o.pid);
  if (start) return start === o.start;
  if (!isRecent(o)) return false;
  // Windows gives a pid away within seconds. A process started after the note
  // was written did not write it; asked only here, it costs a process call.
  const since = processStart(o.pid);
  return since === null || since <= o.at + START_SLACK_MS;
}

function parseNotes(text) {
  try {
    const j = JSON.parse(text);
    return j && Number.isInteger(j.pid) && j.pid > 0 && Number.isFinite(j.at) ? j : null;
  } catch { return null; }
}
const isJournal = j => Boolean(j) && [j.branch, j.head, j.ours, j.target, j.source].every(v => typeof v === 'string') && Array.isArray(j.overlap) && Array.isArray(j.identical);
const readNotes = file => { try { return parseNotes(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const lockText = notes => `${LOCK_MARK}${notes.pid} ${JSON.stringify(notes)}\n`;
const sideName = (live, pid) => path.join(path.dirname(live), `devops-git-sync-${pid}.lock`);

function liveIndex(ctx) {
  // --git-path honours a linked worktree and GIT_INDEX_FILE alike.
  const r = ctx.runner({})(['rev-parse', '--git-path', 'index']);
  return r.ok ? path.resolve(ctx.top, r.out.replace(/\r?\n$/, '')) : null;
}
/** Start the private index as a copy of the live one. */
function copyIndex(live, file) {
  const { atimeMs, mtimeMs } = fs.statSync(live);
  fs.copyFileSync(live, file);
  // The old time belongs to the content: git re-reads a file only when it is
  // not older than the index, so a fresh time would hide an edit made in the
  // same second as the `git add` before it. Rounded down = checked once more.
  fs.utimesSync(file, atimeMs / 1000, Math.floor(mtimeMs / 1000));
}
/**
 * git's own index.lock, so that every other git command waits or fails loudly.
 * It carries the whole journal. → { release() → error code or '', held() } or null.
 */
function takeLock(live, notes) {
  const lock = `${live}.lock`;
  const side = sideName(live, notes.pid);
  const text = lockText(notes);
  for (const until = Date.now() + LOCK_WAIT_MS; ; wait(100)) {
    try { createNew(lock, side, text); break; } catch {
      if (Date.now() > until) return null;
    }
  }
  const held = () => sameFile(lock, side) || readText(lock) === Buffer.from(text).toString('latin1');
  return { held, release: () => { const left = remove(lock, held); if (!left) drop(side); return left; } };
}
const lockLeftNote = (live, code) => `the sync's own ${live}.lock could not be removed (${code}) and stops every git command here; the next sync tries again, or delete that file`;

let guarded = false;
/**
 * Everything here is synchronous, so a handler runs only once the script is
 * through: a signal does not cut a landing in half, and a git child that got
 * it too is undone like any failed checkout. Before the first landing a signal
 * ends the sync at once; there is nothing to clean up then.
 */
function deferSignals() {
  if (guarded) return;
  guarded = true;
  for (const name of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
    try { process.on(name, () => process.exit(128 + (os.constants.signals[name] || 0))); } catch { /* not on this platform */ }
  }
}

/** Last step of a landing. ORIG_HEAD as `git merge` sets it; `ours` holds parked work, too. */
function moveHead(ctx, run, { head, ours, target, source }) {
  run([...ctx.noHooks, 'update-ref', 'ORIG_HEAD', ours]);
  for (let i = 1; ; i++) {
    const res = run([...ctx.noHooks, 'update-ref', '-m', `merge ${source}: background sync`, 'HEAD', target, head]);
    if (res.ok || revParse(run, 'HEAD') === target) return '';
    if (i >= 3) return why(res);
    wait(200);
  }
}

function land(ctx, { head, ours, target, overlap, identical, source, isBusy }) {
  const live = liveIndex(ctx);
  if (!live) return { ok: false, reason: 'index unreadable, nothing was changed' };
  const journal = path.join(ctx.gitDir, JOURNAL);
  const notes = { ...identity(ctx), branch: ctx.branch, head, ours, target, overlap, identical, source };
  const journalSide = path.join(ctx.gitDir, `devops-git-sync-${process.pid}.json`);
  const old = oldIndex(ctx, process.pid);
  drop(old); // of an earlier process with this pid
  deferSignals();
  try { createNew(journal, journalSide, JSON.stringify(notes)); } catch (e) {
    return e.code === 'EEXIST' ? { ok: false, moved: 'another sync is at work in this worktree' }
      : { ok: false, reason: `the sync could not write its journal (${e.code || e.message}), nothing was changed` };
  }
  drop(journalSide);
  const lock = takeLock(live, notes);
  if (!lock) { remove(journal); return { ok: false, moved: 'another git command holds the index' }; }
  const index = privateIndex(ctx);
  /** `keep`: the state is not clean, the next sync needs the journal; `replaced`: and the live index is new. */
  const done = (r, { keep = false, replaced = false } = {}) => {
    if (!replaced) remove(old); // before the private index: see oldIndex
    index.clear();
    const left = lock.release();
    if (left) return { ...r, lockLeft: lockLeftNote(live, left) };
    if (!keep) remove(journal);
    return r;
  };
  const { run } = index;
  // From here to done() no other git command can write index or commit.
  if (revParse(run, 'HEAD') !== head || run(['symbolic-ref', '--quiet', 'HEAD']).out.trim() !== `refs/heads/${ctx.branch}`) {
    return done({ ok: false, moved: 'a commit was made meanwhile' });
  }
  const busy = isBusy();
  if (busy) return done({ ok: false, moved: busy });
  try { copyIndex(live, index.file); copyIndex(live, old); } catch { return done({ ok: false, reason: 'index unreadable, nothing was changed' }); }

  const stagedTree = overlap.length ? replacedStaged(run, { head, ours, overlap }) : null;
  const ref = stagedTree ? `refs/devops/staged/${ctx.branch}/${stagedTree.tree.slice(0, 12)}` : null;
  // The parked files count as committed, and an ignored file that already has
  // the incoming content as merged: the checkout then leaves it alone.
  const known = [...overlap, ...identical];
  const prep = known.length ? stageFromDisk(run, known) : { ok: true };
  if (!prep.ok) return done({ ok: false, reason: `the index could not be prepared (${why(prep)}), nothing was changed` });

  const out = run([...ctx.noHooks, 'read-tree', '-m', '-u', ours, target]);
  if (!out.ok) {
    const refused = out.timedOut ? null : refusedFiles(out.err);
    if (refused) return done({ ok: false, refused });
    const undone = undoCheckout(ctx, { run, out, ours, target, source, identical });
    return done({ ok: false, reason: undone.reason }, undone);
  }
  const back = (reason, r = {}) => {
    const undo = run([...ctx.noHooks, 'read-tree', '-m', '-u', target, ours]);
    if (undo.ok) return done({ ok: false, reason: `${reason}, everything was put back`, ...r });
    return done({ ok: false, reason: `${reason}, and the files could not be put back (${why(undo)}); they hold the merged state ${target.slice(0, 7)}, the next sync tries again` }, { keep: true });
  };
  if (ref) run([...ctx.noHooks, 'update-ref', ref, stagedTree.tree]);
  // Somebody deleted our lock and may have staged since: the live index counts.
  if (!lock.held()) return back('the index lock was taken away', { moved: 'the index lock was taken away' });
  flush(index.file);
  if (!renameOver(index.file, live)) return back('the index could not be written');
  const stuck = moveHead(ctx, run, { head, ours, target, source });
  if (stuck) {
    // The old index first: with it and the old HEAD a kill from here on is a cut-off checkout.
    try { copyIndex(live, index.file); } catch { /* back() says so */ }
    if (renameOver(old, live)) return back(`HEAD could not be moved (${stuck})`);
    return done({ ok: false, reason: `HEAD could not be moved (${stuck}); what came in is staged, the next sync completes it` }, { keep: true, replaced: true });
  }
  return done({ ok: true, older: stagedTree ? stagedTree.files : [], ref });
}

/** Staged versions of parked files that neither HEAD nor the parked commit has: { files, tree } or null. */
function replacedStaged(run, { head, ours, overlap }) {
  const r = run(['ls-files', '--stage', '-z']);
  const mine = treeEntries(run, ours, overlap);
  const old = treeEntries(run, head, overlap);
  if (!r.ok || !mine || !old) return null;
  const files = [];
  for (const rec of nul(r.out)) {
    const m = /^\d{6} ([0-9a-f]+) \d\t([\s\S]+)$/.exec(rec);
    if (m && mine.has(m[2]) && m[1] !== mine.get(m[2]).id && m[1] !== old.get(m[2]).id && !isIntent(run, m[2])) files.push(m[2]);
  }
  const tree = files.length ? run(['write-tree']) : null;
  return tree && tree.ok ? { files, tree: tree.out.trim() } : null;
}
/** `add -N`: an entry without content, so nothing of it can be lost. */
const isIntent = (run, file) => nul(run(['diff', '--name-only', '-z', '--no-renames', '--diff-filter=A', '--', `:(top,literal)${file}`]).out).length > 0;

/**
 * The checkout died half-way: stopped by its own error (a smudge filter, a
 * Windows file lock) or by the write timeout. HEAD and the live index never
 * moved; what is already on disk goes back.
 */
function undoCheckout(ctx, { run, out, ours, target, source, identical }) {
  drop(path.join(ctx.gitDir, `${privateIndexName(process.pid)}.lock`)); // left by a killed child
  const cause = out.timedOut ? `merge timed out after ${ctx.writeTimeout || 'its budget'}` : `merge failed (${why(out)})`;
  const rec = restoreIncomingTree({ run, top: ctx.top, preHead: ours, source: target, keep: new Set(identical) });
  const undone = rec.restored.length + rec.removed.length;
  if (rec.error) return { keep: true, reason: `${cause} — could not check what it wrote (${rec.error}), the next sync tries again; check \`git status\`` };
  if (rec.manual.length) {
    return { reason: `${cause} mid-checkout — put ${undone} file(s) back; needs manual repair: ${rec.manual.slice(0, 8).join(', ')}${rec.manual.length > 8 ? ', …' : ''} ` +
      `(compare with \`git show ${source}:<path>\` and \`git show ${ours.slice(0, 12)}:<path>\`; neither matches, so it may hold your own newer edit)` };
  }
  return { reason: undone ? `${cause} mid-checkout — worktree restored to ${ours.slice(0, 7)} (${undone} file(s)); the next sync retries`
    : `${cause} before it wrote anything; the next sync retries` };
}

/** Private files of syncs that are gone. */
function sweepFiles(dir) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* unreadable: nothing to sweep */ }
  for (const name of names) {
    const m = PRIVATE_FILE.exec(name);
    const pid = m && Number(m[1]);
    if (!pid || pid === process.pid) continue;
    const file = path.join(dir, name);
    let age = 0;
    try { age = Date.now() - fs.statSync(file).ctimeMs; } catch { /* gone */ }
    if (!isAlive(pid) || age > PRIVATE_MAX_MS) drop(file);
  }
}

/**
 * Whose index.lock is it? null = there is none, { foreign: true } = not
 * provably a sync's, else { owner, notes, held() }: it carries our mark, or it
 * is the very file a sync still has under its second name (a power cut can
 * empty the content, never the link).
 */
function inspectLock(live) {
  const lock = `${live}.lock`;
  const text = readText(lock);
  if (text === null) return fs.existsSync(lock) ? { foreign: true } : null;
  let at = Date.now();
  try { at = fs.statSync(lock).mtimeMs; } catch { /* gone: held() says so */ }
  if (text.startsWith(LOCK_MARK)) {
    const m = /^(\d+)(?: (\{[\s\S]*\}))?\s*$/.exec(Buffer.from(text, 'latin1').toString('utf8').slice(LOCK_MARK.length));
    if (!m) return { foreign: true };
    const notes = m[2] ? parseNotes(m[2]) : null;
    return { owner: notes || { pid: Number(m[1]), at }, notes, held: () => readText(lock) === text };
  }
  let names = [];
  try { names = fs.readdirSync(path.dirname(live)); } catch { /* foreign then */ }
  for (const name of names) {
    const m = /^devops-git-sync-(\d+)\.lock$/.exec(name);
    const side = path.join(path.dirname(live), name);
    if (m && sameFile(lock, side)) return { owner: { pid: Number(m[1]), at }, notes: null, side, held: () => sameFile(lock, side) };
  }
  return { foreign: true };
}

/** Emptied (or NUL-filled) by a power cut, or left by a killed git: nobody has touched it for a while. */
function isAbandoned(live) {
  const lock = `${live}.lock`;
  try { return Date.now() - fs.statSync(lock).mtimeMs > EMPTY_LOCK_MS && /^\0*$/.test(readText(lock)); } catch { return false; }
}

/**
 * One recovery at a time. The name belongs to the dead sync, so a claim can
 * never be about a later one; a claimer that was killed itself is followed by
 * the next number. → release(), or null when another process recovers.
 */
function claimRecovery(ctx, dead) {
  const name = n => path.join(ctx.gitDir, `devops-git-sync-claim-${dead.pid}-${Math.round(dead.at)}-${n}`);
  const side = path.join(ctx.gitDir, `devops-git-sync-${process.pid}.claim`);
  for (let n = 1; n < 100; n++) {
    try {
      createNew(name(n), side, JSON.stringify(identity(ctx)));
      drop(side);
      return () => { for (let i = n; i > 0; i--) drop(name(i)); };
    } catch (e) {
      if (e.code !== 'EEXIST') return null;
      const other = readNotes(name(n));
      if (!other || isRunning(ctx, other)) {
        let age = 0;
        try { age = Date.now() - fs.statSync(name(n)).mtimeMs; } catch { /* just finished */ }
        if (other || age < LANDING_MAX_MS) return null;
      }
    }
  }
  return null;
}

/** The git child of a killed sync lives on and still writes files. Its command line names the target. */
function isStillWriting(ctx, j) {
  if (!fs.existsSync(path.join(ctx.gitDir, `${privateIndexName(j.pid)}.lock`))) return false;
  const procs = gitProcesses();
  return procs ? procs.some(p => p.cmd.includes(j.target)) : isRecent(j);
}

/**
 * Finish or undo what a sync that was killed while landing left behind: its
 * index.lock (which stops every other git command here), files already
 * written, a moved index without its HEAD. The table at the top says what is
 * found; in every doubt the journal stays for the next run.
 */
function recoverKilled(ctx, { isBusy }) {
  const live = liveIndex(ctx);
  if (!live) return null; // next run
  const journal = path.join(ctx.gitDir, JOURNAL);
  const look = () => ({ text: readText(journal), notes: readNotes(journal), lock: inspectLock(live) });
  const found = look();
  const lock = found.lock && !found.lock.foreign ? found.lock : null;
  const j = [found.notes, lock && lock.notes].find(isJournal);
  if (!j && !lock) {
    // A journal without content and without a lock: only a write that just began may be somebody's.
    try { if (Date.now() - fs.statSync(journal).mtimeMs > 10_000) drop(journal); } catch { /* none */ }
    sweepFiles(ctx.gitDir);
    return null;
  }
  const another = { running: true, why: 'another sync is running in this worktree' };
  if ((j && isRunning(ctx, j)) || (lock && !(j && j.pid === lock.owner.pid) && isRunning(ctx, lock.owner))) return another;
  if (found.lock && !lock) {
    const why = `another git command holds the index (${live}.lock is not from a sync)`;
    return { running: true, why, ...(isAbandoned(live) ? { report: `an earlier sync was cut off, and an empty ${live}.lock stops every git command here. It may be that sync's, which cannot be proven: delete it if no git is running` } : {}) };
  }
  if (j && isStillWriting(ctx, j)) return another;
  const release = claimRecovery(ctx, j || lock.owner);
  if (!release) return another;
  const now = look();
  if (now.text !== found.text || Boolean(now.lock) !== Boolean(found.lock) || (lock && !lock.held())) { release(); return another; }
  // Without a lock (deleted by hand, or the cut came before it) others work here: take one.
  if (!lock && isBusy()) { release(); return { running: true, why: 'a merge/rebase/cherry-pick is in progress; an earlier sync that was cut off is repaired after it' }; }
  const own = lock ? null : takeLock(live, { ...j, ...identity(ctx) });
  if (!lock && !own) { release(); return { running: true, why: 'another git command holds the index' }; }

  deferSignals();
  const cut = 'an earlier sync was cut off';
  const replaced = Boolean(j) && fs.existsSync(oldIndex(ctx, j.pid)) && !fs.existsSync(path.join(ctx.gitDir, privateIndexName(j.pid)));
  const index = privateIndex(ctx);
  const done = (r, { keep = false } = {}) => {
    index.clear();
    // The dead sync's files go by name: Windows gives its pid away at once, and
    // sweepFiles() takes that process for their owner. No living sync has files
    // of this name yet: it meets this journal or lock first and steps aside.
    const dead = j ? j.pid : lock.owner.pid;
    const side = sideName(live, dead);
    if (!keep) {
      const file = path.join(ctx.gitDir, privateIndexName(dead));
      for (const f of [oldIndex(ctx, dead), file, `${file}.lock`]) remove(f);
      if (!lock || !lock.side) remove(side); // else it still proves whose the lock is
    }
    const left = own ? own.release() : remove(`${live}.lock`, lock.held);
    if (left) { release(); return { ok: false, stop: true, note: `${r ? `${r.note}; ` : ''}${lockLeftNote(live, left)}` }; }
    if (!keep && j) remove(side);
    if (!keep) remove(journal);
    release();
    if (!keep) for (const dir of new Set([ctx.gitDir, path.dirname(live)])) sweepFiles(dir);
    return keep ? { ...r, stop: true } : r;
  };
  if (!j) return done({ ok: false, note: `${cut}, its journal is unreadable; its index.lock is removed. Check \`git status\` for changes that are not yours` });

  const plain = ctx.runner({});
  const head = revParse(plain, 'HEAD');
  if (!head) return done({ ok: false, note: `${cut} and HEAD is unreadable; the next sync tries again` }, { keep: true });
  if (head === j.target) return done(null);
  const on = plain(['symbolic-ref', '--quiet', 'HEAD']).out.trim();
  const unmoved = head === j.head && on === `refs/heads/${j.branch}`;
  if (!unmoved && plain(['merge-base', '--is-ancestor', j.target, head]).ok) return done({ ok: true, note: `${cut} after its merge of ${j.source} was complete; nothing was left to do` });

  const names = (...args) => { const r = plain(['diff', '--name-only', '-z', '--no-renames', ...args]); return r.ok ? new Set(nul(r.out)) : null; };
  const incoming = names(j.head, j.target);
  const staged = names('--cached', j.target);
  const since = head === j.head ? new Set() : names(j.head, head);
  const retry = what => done({ ok: false, note: `${cut} and ${what}; the next sync tries again` }, { keep: true });
  const expired = Date.now() - j.at > RETRY_MAX_MS;
  const unstaged = names('--cached', j.head);
  const readable = incoming && staged && since && unstaged;
  if (!readable && !expired) return retry('the repository could not be read');

  // The index has all of the merge, so the files had it before. Were the lock
  // deleted by hand, somebody may have staged on top of it or unstaged parts;
  // unstaged altogether, it counts as never replaced.
  const differs = readable ? [...incoming].filter(f => staged.has(f)) : [];
  if (readable && (!differs.length || (replaced && differs.length < incoming.size))) {
    if (unmoved) {
      // Back at the old commit's version: nothing staged there, so nothing staged on the new one.
      const plainFiles = differs.filter(f => !unstaged.has(f));
      if (plainFiles.length) {
        const wanted = treeEntries(index.run, j.target, plainFiles);
        let ok = Boolean(wanted);
        try { copyIndex(live, index.file); } catch { ok = false; }
        if (!ok || !stageEntries(index.run, wanted.values()).ok || !renameOver(index.file, live)) return retry('the index could not be written');
      }
      const stuck = moveHead(ctx, plain, j);
      return stuck ? retry(`HEAD could not be moved (${stuck}): what came in from ${j.source} is staged`)
        : done({ ok: true, note: `${cut} at its last step; its merge of ${j.source} is complete now` });
    }
    const open = names('--cached', head);
    if (open && ![...incoming].some(f => open.has(f))) return done({ ok: true, note: `${cut}; what it brought in from ${j.source} is part of your commit ${head.slice(0, 7)}` });
    return done({ ok: false, note: `${cut} and HEAD moved before it was finished: the changes from ${j.source} are staged here. Commit them, never revert them` });
  }

  let rec = { error: 'its journal does not fit this repository' };
  const entries = readable && treeEntries(index.run, j.ours, j.overlap);
  let ready = Boolean(entries);
  try { copyIndex(live, index.file); } catch { ready = false; }
  if (ready && j.overlap.length) ready = stageEntries(index.run, entries.values()).ok;
  // What was committed since is not a leftover, even with the incoming content.
  if (ready) rec = restoreIncomingTree({ run: index.run, top: ctx.top, preHead: j.ours, source: j.target, keep: new Set([...j.identical, ...since]) });
  if (rec.error && !expired) return retry(`what it wrote could not be checked (${rec.error})`);
  if (!rec.error && !rec.manual.length) {
    const n = rec.restored.length + rec.removed.length;
    if (n) return done({ ok: true, note: `${cut}; the ${n} file(s) it had already written are back as they were` });
    return done(unmoved ? null : { ok: true, note: `${cut} and HEAD moved since; none of its files were left` });
  }
  const ref = `refs/devops/parked/${j.branch}/${j.ours.slice(0, 12)}`;
  plain([...ctx.noHooks, 'update-ref', ref, j.ours]);
  return done({ ok: false, note: `${cut} while writing files; the state before it is kept in ${ref}: compare with \`git diff ${ref}\`` });
}

module.exports = { parkCommit, mergeCommits, land, recoverKilled, isRunning, JOURNAL, LOCK_MARK, privateIndexName };
