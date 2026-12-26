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
 *   the index entry by entry, never as a saved file. The entries of files the
 *   merge rewrote must keep the size git noted then: with the old one, a file
 *   checked out with CRLF again (autocrlf) shows as modified for good. The
 *   parked files come back byte by byte, because a checkout may have
 *   normalised their line endings. Until the last step the commit is what
 *   holds the work, so any doubt (HEAD, index or worktree are not what the
 *   park left) stops before HEAD moves, and the caller names the commit.
 *
 *   Interface (CommonJS):
 *     setAside({ run, gitDir, noHooks, branch })
 *       → { ok: true, … } | { ok: false, staged, reason }
 *     putBack(aside, { parked, isBusy })
 *       → { lost: string[], older: string[], ref }  (both empty = all staged
 *       again; `older` = staged versions a parked file has replaced)
 *     recoverKilled({ run, gitDir, noHooks, branch, isBusy })
 *       → null | { running: true } | { ok, note }   what a sync that was killed
 *       between the two halves left behind, put back or named, once
 *     finished(gitDir)   the caller is through: nothing is left half done
 *     park({ run, top, gitDir, noHooks, source, overlap })
 *       → { ok: true, before, commit, … } | { ok: false, staged, reason }
 *     unpark(parked, { isBusy }) → { ok: true, saved: string[] } | { ok: false, reason }
 *       `saved` = parked files somebody saved meanwhile, left as they are
 */

const fs = require('fs');
const path = require('path');
const { firstErrorLine, releaseKilledIndexLock } = require('./git-sync-recover');

const STAGED_REFS = 'refs/devops/staged/';
const ABSENT = '000000';
const PARK_SUBJECT = 'wip(sync): park work before merging';
/**
 * The journal: written before the first change, removed by finished(). One
 * that is still there belongs to a sync that is running, or was killed. It
 * lies in the git dir of the worktree, so parallel worktrees never meet.
 */
const JOURNAL = 'devops-git-sync-parked.json';
/** Longer than any sync runs: from then on a live pid is somebody else's. */
const JOURNAL_MAX_AGE_MS = 60 * 60_000;
/** Above this a file comes back through git's checkout alone, not byte by byte. */
const SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;
const RENAME_TRIES = 10;

const revParse = (run, rev) => {
  const r = run(['rev-parse', '--verify', '--quiet', rev]);
  return r.ok ? r.out.trim() : '';
};
const wait = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

const journalFile = gitDir => path.join(gitDir, JOURNAL);
function readJournal(gitDir) {
  try { return JSON.parse(fs.readFileSync(journalFile(gitDir), 'utf8')); } catch { return null; }
}
/** False = not written; then nothing may be changed either. */
function writeJournal(gitDir, data) {
  const tmp = `${journalFile(gitDir)}.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ pid: process.pid, at: Date.now(), entries: [], overlap: [], ...readJournal(gitDir), ...data }));
    return renameOver(tmp, journalFile(gitDir));
  } catch { return false; }
}
function finished(gitDir) {
  try { fs.unlinkSync(journalFile(gitDir)); } catch { /* there was nothing to do */ }
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e) && e.code === 'EPERM'; }
}

function snapshotFiles(top, files) {
  const out = [];
  for (const file of files) {
    try {
      const abs = path.join(top, file);
      const st = fs.lstatSync(abs);
      if (st.isFile() && st.size <= SNAPSHOT_MAX_BYTES) out.push({ file, abs, bytes: fs.readFileSync(abs), mode: st.mode & 0o777 });
    } catch { /* deleted or unreadable: git's own copy has to do */ }
  }
  return out;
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

function setAside({ run, gitDir, noHooks, branch }) {
  const entries = stagedEntries(run);
  if (!entries) return { ok: false, reason: 'staged changes unreadable' };
  if (!entries.length) return { ok: true, entries };
  const before = revParse(run, 'HEAD');
  const written = run(['write-tree']);
  if (!before || !written.ok) return { ok: false, reason: 'staged changes unreadable' };
  const tree = written.out.trim();
  // One ref per staged state: a kept one is never overwritten by the next sync.
  const ref = `${STAGED_REFS}${branch}/${tree.slice(0, 12)}`;
  if (!run([...noHooks, 'update-ref', ref, tree]).ok) return { ok: false, reason: 'staged changes could not be saved' };
  if (!writeJournal(gitDir, { branch, before, entries, tree, ref })) {
    run([...noHooks, 'update-ref', '-d', ref, tree]);
    return { ok: false, reason: 'staged changes could not be saved' };
  }
  const aside = { ok: true, run, gitDir, noHooks, entries, before, tree, ref };
  const res = writeEntries(run, gitDir, entries.map(e => e.head));
  if (res.ok) return aside;
  const back = putBack(aside, { isBusy: () => false });
  return {
    ok: false,
    staged: back.lost.length > 0,
    reason: `could not set the staged changes aside: ${firstErrorLine(res.err) || 'git error'}` +
      (back.lost.length ? `; the staged state is kept in ${ref}` : ''),
  };
}

function putBack({ run, gitDir, noHooks, entries, tree, ref }, { parked = null, isBusy }) {
  if (!entries.length) return { lost: [], older: [], ref: null };
  const done = () => { run([...noHooks, 'update-ref', '-d', ref, tree]); return { lost: [], older: [], ref: null }; };
  if (isBusy()) return { lost: entries.map(e => e.file), older: [], ref };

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

/** The blob of each of `files` in `rev`: Map of file → { file, mode, id }, null where it is absent. */
function treeEntries(run, rev, files) {
  const out = new Map(files.map(f => [f, null]));
  const r = run(['ls-tree', '-r', '-z', rev]);
  if (!r.ok) return null; // never "all absent": that would be written as deletions
  for (const rec of r.out.split('\0')) {
    const m = /^(\d{6}) \w+ ([0-9a-f]+)\t([\s\S]+)$/.exec(rec);
    if (m && out.has(m[3])) out.set(m[3], { file: m[3], mode: m[1], id: m[2] });
  }
  return out;
}
const blobsOf = entries => entries && new Map([...entries].map(([f, e]) => [f, e && e.id]));

/** Take `files` in the index back to `before`, if it still holds `tree`: what was staged since stays. */
function unstage({ run, gitDir, tree, before, files }) {
  const entries = treeEntries(run, before, files);
  if (!entries) return false;
  const old = [...entries].map(([file, e]) => e || { file, mode: ABSENT, id: '0'.repeat(40) });
  return run(['diff', '--cached', '--quiet', '--ignore-submodules=none', tree]).ok && writeEntries(run, gitDir, old).ok;
}

function park({ run, top, gitDir, noHooks, branch, source, overlap }) {
  const before = revParse(run, 'HEAD');
  if (before && !writeJournal(gitDir, { branch, before, overlap })) return { ok: false, reason: 'the git dir is not writable' };
  if (!before) return { ok: false, reason: 'HEAD unreadable' };

  let tree = null; // what the index holds after our last write to it
  const refuse = (what, res) => {
    const left = tree && !unstage({ run, gitDir, tree, before, files: overlap }) ? 'the index changed or is locked' : '';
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
  const blobs = blobsOf(treeEntries(run, tree, overlap));
  if (!blobs) return refuse('read', { err: '' });
  // Only the index differed and the file is HEAD's again: nothing to commit.
  if (tree === revParse(run, 'HEAD^{tree}')) return { ok: true, empty: true, blobs };

  const startedAt = Date.now();
  const res = run([...noHooks, 'commit', '--no-verify', '--no-gpg-sign', '-m', `${PARK_SUBJECT} ${source}`, '--quiet']);
  const commit = revParse(run, 'HEAD');
  // A commit cut off after its ref update is made all the same.
  const made = commit && commit !== before && revParse(run, `${commit}^`) === before && revParse(run, `${commit}^{tree}`) === tree;
  if (!res.ok) releaseKilledIndexLock({ gitDir, startedAt, timedOut: res.timedOut });
  // Copied only now, and kept only where the copy is what the commit holds: a
  // file saved since the staging is newer, and an old copy must not replace it.
  const files = made ? snapshotFiles(top, overlap).filter(({ file, bytes }) => {
    const h = run(['hash-object', '--stdin', `--path=${file}`], { input: bytes });
    return h.ok && h.out.trim() === blobs.get(file);
  }) : [];
  if (!made) return refuse('park', res);
  return { ok: true, run, gitDir, noHooks, before, commit, files, blobs };
}

function unpark({ empty, run, gitDir, noHooks, before, commit, files, blobs }, { isBusy }) {
  if (empty) return { ok: true, saved: [] };
  const no = reason => ({ ok: false, reason });
  if (isBusy()) return no('another git operation is in progress');
  if (revParse(run, 'HEAD') !== commit) return no('HEAD moved meanwhile');
  // The parked files must be on disk as the commit holds them. Where one is
  // not, the commit may be the only place left with the user's version.
  // Read before that check: these are the bytes git's checkout left. A save
  // after it shows as a difference below, and the copy is not written over it.
  const read = abs => { try { return fs.readFileSync(abs); } catch { return null; } };
  const checkedOut = new Map(files.map(({ abs }) => [abs, read(abs)]));
  const diff = run(['diff', '--name-only', '-z', '--ignore-submodules=dirty', commit]);
  if (!diff.ok) return no('worktree state unreadable');
  const other = diff.out.split('\0').filter(f => blobs.has(f));
  if (other.length) return no(`changed on disk meanwhile: ${other.slice(0, 5).join(', ')}${other.length > 5 ? ', …' : ''}`);

  // Compare-and-swap both ways: a HEAD somebody else moved is left alone.
  const moveHead = (to, from) => run([...noHooks, 'update-ref', '-m', 'git-sync: put parked work back', 'HEAD', to, from]).ok;
  if (!run(['diff', '--cached', '--quiet', '--ignore-submodules=none', commit]).ok) return no('the index changed meanwhile');
  if (!moveHead(before, commit)) return no('HEAD could not be moved back');
  if (!unstage({ run, gitDir, tree: commit, before, files: [...blobs.keys()] })) {
    if (moveHead(commit, before)) return no('the index is locked');
  }

  const saved = [];
  for (const { file, abs, bytes, mode } of files) {
    const was = checkedOut.get(abs);
    const now = read(abs);
    if (!was || !now || !now.equals(was)) { saved.push(file); continue; }
    try {
      if (!now.equals(bytes)) fs.writeFileSync(abs, bytes);
      if ((fs.statSync(abs).mode & 0o777) !== mode) fs.chmodSync(abs, mode);
    } catch { /* git's checkout of the same content stays */ }
  }
  return { ok: true, saved };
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

/**
 * The other half of a sync that was killed. Everything goes entry by entry
 * and only where the repo still is as that sync left it; the rest is named,
 * with the commit or ref that holds it, and named once.
 */
function recoverKilled({ run, gitDir, noHooks, branch, isBusy }) {
  const j = readJournal(gitDir);
  if (!j) { finished(gitDir); return null; } // absent, or cut off while written: before any change
  if (Date.now() - j.at < JOURNAL_MAX_AGE_MS && j.pid !== process.pid && isAlive(j.pid)) return { running: true };

  const staged = j.ref ? `the staged changes it had set aside are in ${j.ref} (\`git show ${j.ref}:<path>\`)` : '';
  const named = (...parts) => ({ ok: false, note: ['an earlier sync was cut off', ...parts, staged].filter(Boolean).join('; ') });
  if (isBusy()) {
    // Perhaps its own half-done merge, perhaps the user already works on it.
    if (j.named) return null;
    writeJournal(gitDir, { named: true });
    return named('a merge is still open here: finish it or run `git merge --abort`');
  }
  const wip = run(['log', '--first-parent', '--format=%H %s', `${j.before}..HEAD`]).out.split('\n')
    .find(l => l.slice(41).startsWith(PARK_SUBJECT));
  const commit = j.overlap.length && wip ? wip.slice(0, 40) : '';
  const inCommit = commit ? `your uncommitted work is in local commit ${commit.slice(0, 7)}` : '';
  if (j.branch !== branch || !run(['merge-base', '--is-ancestor', j.before, 'HEAD']).ok) {
    finished(gitDir);
    return staged || inCommit ? named(inCommit) : null;
  }

  const blobs = commit ? blobsOf(treeEntries(run, commit, j.overlap)) : null;
  if (commit && !blobs) return named(inCommit); // unreadable now: the journal stays for the next run
  let back = null;
  if (commit && revParse(run, 'HEAD') === commit) back = unpark({ run, gitDir, noHooks, before: j.before, commit, files: [], blobs }, { isBusy });
  const { lost, older } = putBack(
    { run, gitDir, noHooks, entries: j.entries, tree: j.tree, ref: j.ref },
    { parked: back && back.ok ? null : blobs, isBusy },
  );
  finished(gitDir);
  const kept = [...lost, ...older];
  if ((back && !back.ok) || lost.length) return named(back && !back.ok ? `${inCommit} (${back.reason})` : inCommit, lost.length ? `not staged again: ${lost.join(', ')}` : '');
  if (!commit && !j.entries.length) return null; // killed before it changed anything
  return {
    ok: true,
    note: ['an earlier sync was cut off', back ? 'your uncommitted work is back as it was' : inCommit,
      j.entries.length ? 'staged changes are staged again' : '', kept.length ? `an older staged version of ${kept.join(', ')} is kept in ${j.ref}` : '',
    ].filter(Boolean).join('; '),
  };
}

module.exports = { recoverKilled, finished, setAside, putBack, park, unpark, keepIgnored };
