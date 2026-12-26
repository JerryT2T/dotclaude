'use strict';
/**
 * @module git-sync-land
 * @version 0.1.0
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
 *   saved since and keeps every unrelated staged or modified file, then HEAD
 *   and index move. Another git command meets a held lock, never a half state.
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
 *       → { ok, older, ref } | { ok: false, moved | refused | reason }
 *     recoverKilled(ctx, { isBusy }) → null | { running: true } | { ok, note }
 */

const fs = require('fs');
const path = require('path');
const { firstErrorLine, refusedFiles, restoreIncomingTree } = require('./git-sync-recover');
const { parseUnmerged, hasMarkerConflict, resolveText } = require('./git-sync-conflicts');

/** One per process: a second sync that computes meanwhile must not touch the first one's. */
const privateIndexName = pid => `devops-git-sync-${pid}.index`;
const PRIVATE_INDEX = /^devops-git-sync-(\d+)\.index(?:\.lock)?$/;
/** Written before the lock is taken, removed after it: still there = running, or killed. */
const JOURNAL = 'devops-git-sync.json';
/** Longer than any sync runs: from then on a live pid is somebody else's. */
const JOURNAL_MAX_AGE_MS = 60 * 60_000;
const LOCK_MARK = 'devops git-sync ';
const LOCK_WAIT_MS = 3000;
const RENAME_TRIES = 10;
const ABSENT = '000000';
const NO_ID = '0'.repeat(40);

const nul = out => out.split('\0').filter(Boolean);
const wait = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const drop = file => { try { fs.unlinkSync(file); } catch { /* not there */ } };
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

/** An index of our own: nobody else reads or locks it. */
function privateIndex(ctx) {
  const file = path.join(ctx.gitDir, privateIndexName(process.pid));
  const clear = () => { drop(file); drop(`${file}.lock`); };
  clear();
  return { file, clear, run: ctx.runner({ GIT_INDEX_FILE: file }) };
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

function readJournal(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e) && e.code === 'EPERM'; }
}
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
/** git's own index.lock, so that every other git command waits or fails loudly. */
function takeLock(lock) {
  for (const until = Date.now() + LOCK_WAIT_MS; ; wait(100)) {
    try { fs.writeFileSync(lock, `${LOCK_MARK}${process.pid}\n`, { flag: 'wx' }); return true; } catch {
      if (Date.now() > until) return false;
    }
  }
}

function land(ctx, { head, ours, target, overlap, identical, source, isBusy }) {
  const live = liveIndex(ctx);
  if (!live) return { ok: false, reason: 'index unreadable, nothing was changed' };
  const lock = `${live}.lock`;
  const journal = path.join(ctx.gitDir, JOURNAL);
  try {
    fs.writeFileSync(journal, JSON.stringify({ pid: process.pid, at: Date.now(), branch: ctx.branch, head, ours, target, overlap, identical, source }), { flag: 'wx' });
  } catch { return { ok: false, moved: 'another sync is at work in this worktree' }; }
  if (!takeLock(lock)) { drop(journal); return { ok: false, moved: 'another git command holds the index' }; }
  const index = privateIndex(ctx);
  const done = r => { index.clear(); drop(lock); drop(journal); return r; };
  const { run } = index;
  // From here to done() no other git command can write index or commit.
  if (revParse(run, 'HEAD') !== head || run(['symbolic-ref', '--quiet', 'HEAD']).out.trim() !== `refs/heads/${ctx.branch}`) {
    return done({ ok: false, moved: 'a commit was made meanwhile' });
  }
  const busy = isBusy();
  if (busy) return done({ ok: false, moved: busy });
  try { copyIndex(live, index.file); } catch { return done({ ok: false, reason: 'index unreadable, nothing was changed' }); }

  const stagedTree = overlap.length ? replacedStaged(run, { head, ours, overlap }) : null;
  // The parked files count as committed, and an ignored file that already has
  // the incoming content as merged: the checkout then leaves it alone.
  const known = [...overlap, ...identical];
  const prep = known.length ? stageFromDisk(run, known) : { ok: true };
  if (!prep.ok) return done({ ok: false, reason: `the index could not be prepared (${why(prep)}), nothing was changed` });

  const out = run([...ctx.noHooks, 'read-tree', '-m', '-u', ours, target]);
  if (!out.ok) {
    const refused = out.timedOut ? null : refusedFiles(out.err);
    if (refused) return done({ ok: false, refused });
    return done({ ok: false, reason: undoCheckout(ctx, { run, out, ours, target, source, identical }) });
  }
  const back = reason => {
    const undo = run([...ctx.noHooks, 'read-tree', '-m', '-u', target, ours]);
    return done({ ok: false, reason: undo.ok ? `${reason}, everything was put back` : `${reason}, and the files could not be put back (${why(undo)}); they hold the merged state ${target.slice(0, 7)}` });
  };
  if (!run([...ctx.noHooks, 'update-ref', '-m', `merge ${source}: background sync`, 'HEAD', target, head]).ok) return back('HEAD could not be moved');
  if (!renameOver(index.file, live)) {
    run([...ctx.noHooks, 'update-ref', 'HEAD', head, target]);
    return back('the index could not be written');
  }
  let ref = null;
  if (stagedTree) {
    ref = `refs/devops/staged/${ctx.branch}/${stagedTree.tree.slice(0, 12)}`;
    run([...ctx.noHooks, 'update-ref', ref, stagedTree.tree]);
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
  if (rec.error) return `${cause} — could not check what it wrote (${rec.error}), check \`git status\``;
  if (rec.manual.length) {
    return `${cause} mid-checkout — put ${undone} file(s) back; needs manual repair: ${rec.manual.slice(0, 8).join(', ')}${rec.manual.length > 8 ? ', …' : ''} ` +
      `(compare with \`git show ${source}:<path>\` and \`git show ${ours.slice(0, 12)}:<path>\`; neither matches, so it may hold your own newer edit)`;
  }
  return undone ? `${cause} mid-checkout — worktree restored to ${ours.slice(0, 7)} (${undone} file(s)); the next sync retries`
    : `${cause} before it wrote anything; the next sync retries`;
}

/** Private indexes of syncs that were killed while computing. */
function sweepIndexes(gitDir, keepPid) {
  let names = [];
  try { names = fs.readdirSync(gitDir); } catch { /* unreadable: nothing to sweep */ }
  for (const name of names) {
    const m = PRIVATE_INDEX.exec(name);
    const pid = m && Number(m[1]);
    if (pid && pid !== keepPid && !isAlive(pid)) drop(path.join(gitDir, name));
  }
}

/**
 * Finish or undo what a sync that was killed while landing left behind: its
 * index.lock (which stops every other git command here), files already
 * written, a moved HEAD without its index.
 */
function recoverKilled(ctx, { isBusy }) {
  const journal = path.join(ctx.gitDir, JOURNAL);
  const j = readJournal(journal);
  sweepIndexes(ctx.gitDir, j && j.pid);
  if (!j) { drop(journal); return null; }
  const index = path.join(ctx.gitDir, privateIndexName(j.pid));
  if (Date.now() - j.at < JOURNAL_MAX_AGE_MS && j.pid !== process.pid && isAlive(j.pid)) return { running: true };
  const live = liveIndex(ctx);
  if (!live) return null; // next run
  const lock = `${live}.lock`;
  const plain = ctx.runner({});
  let held = '';
  try { held = fs.readFileSync(lock, 'latin1'); } catch { /* no lock */ }
  const ours = held.startsWith(LOCK_MARK);
  if (held && !ours) return { running: true }; // somebody removed ours and works here: wait
  const done = r => { drop(index); drop(`${index}.lock`); if (ours) drop(lock); drop(journal); return r; };
  const cut = 'an earlier sync was cut off';
  const head = revParse(plain, 'HEAD');

  if (head === j.target) {
    // Everything but the index is in place, and the finished index lies ready.
    // Without our lock it counts only while nobody wrote the index since.
    if (fs.existsSync(index) && (ours || fs.statSync(live).mtimeMs < j.at) && renameOver(index, live)) return done({ ok: true, note: `${cut} at its last step; its merge of ${j.source} is complete now` });
    if (!ours && !fs.existsSync(index)) return done(null); // the journal was the last thing to go
    return done({ ok: false, note: `${cut} after merging ${j.source}, before its index was in place: \`git status\` shows the merge as undone changes, \`git reset\` corrects that` });
  }
  if (head === j.head && (ours || !isBusy())) {
    const own = privateIndex(ctx);
    const entries = treeEntries(own.run, j.ours, j.overlap);
    let ready = Boolean(entries);
    try { copyIndex(live, own.file); } catch { ready = false; }
    if (ready && j.overlap.length) ready = stageEntries(own.run, entries.values()).ok;
    const rec = ready ? restoreIncomingTree({ run: own.run, top: ctx.top, preHead: j.ours, source: j.target, keep: new Set(j.identical) }) : { error: true };
    if (!rec.error && !rec.manual.length) {
      const n = rec.restored.length + rec.removed.length;
      return done(n ? { ok: true, note: `${cut}; the ${n} file(s) it had already written are back as they were` } : null);
    }
  }
  if (head === j.head || j.ours !== j.head) {
    const ref = `refs/devops/parked/${j.branch}/${j.ours.slice(0, 12)}`;
    plain([...ctx.noHooks, 'update-ref', ref, j.ours]);
    return done({ ok: false, note: `${cut} while writing files; the state before it is kept in ${ref}: compare with \`git diff ${ref}\`` });
  }
  return done(null);
}

module.exports = { parkCommit, mergeCommits, land, recoverKilled, JOURNAL, LOCK_MARK, privateIndexName };
