'use strict';
/**
 * @module git-sync-old-journal
 * @version 0.1.0
 * @plugin devops
 * @description What a background sync up to 0.462.0 left when it was killed,
 *   for scripts/git-sync.js after an update. Those syncs merged on the live
 *   index: staged entries were set aside on a ref, overlapping edits went into
 *   a wip(sync) commit, and a journal of another name said so.
 *
 *   Each entry is staged again only where the index still holds what the
 *   set-aside left there; the rest is named with its ref. The wip commit stays:
 *   the sync of today makes the same one below its merge.
 *
 *   recoverOldJournal(ctx, { isBusy, isRunning })
 *     → null | { running: true, why } | { ok, note, stop? }, `ctx` as in git-sync-land
 */
const fs = require('fs');
const path = require('path');

const OLD_JOURNAL = 'devops-git-sync-parked.json';
const PARK_SUBJECT = 'wip(sync): park work before merging';
const ABSENT = '000000';

const isEntry = e => Boolean(e) && [e.mode, e.id, e.file].every(v => typeof v === 'string');
function readJournal(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    return j && Number.isInteger(j.pid) && typeof j.before === 'string' && Array.isArray(j.entries) && Array.isArray(j.overlap)
      && j.entries.every(e => e && isEntry(e.head) && (!e.mine || isEntry(e.mine))) ? j : null;
  } catch { return null; }
}

function recoverOldJournal(ctx, { isBusy, isRunning }) {
  const file = path.join(ctx.gitDir, OLD_JOURNAL);
  if (!fs.existsSync(file)) return null;
  const drop = () => { try { fs.unlinkSync(file); } catch { /* the next sync does */ } };
  const j = readJournal(file);
  if (!j) { drop(); return null; } // cut off while written: before any change
  if (isRunning(ctx, j)) return { running: true, why: 'another sync is running in this worktree' };

  const run = ctx.runner({});
  const cut = 'an earlier sync was cut off';
  const say = (ok, ...parts) => ({ ok, note: [cut, ...parts].filter(Boolean).join('; ') });
  const kept = j.ref ? `the staged changes it had set aside are in ${j.ref} (\`git show ${j.ref}:<path>\`)` : '';
  if (isBusy()) {
    if (j.named) return null;
    try { fs.writeFileSync(file, JSON.stringify({ ...j, named: true })); } catch { /* said again then */ }
    return say(false, 'a merge is still open here: finish it or run `git merge --abort`', kept);
  }

  const log = run(['log', '--first-parent', '--format=%H %s', `${j.before}..HEAD`]);
  const wip = j.overlap.length ? log.out.split('\n').find(l => l.slice(l.indexOf(' ') + 1).startsWith(PARK_SUBJECT)) : '';
  const work = wip ? `your uncommitted work is in local commit ${wip.slice(0, 7)}` : '';
  if (j.branch !== ctx.branch || !run(['merge-base', '--is-ancestor', j.before, 'HEAD']).ok) {
    drop();
    return kept || work ? say(false, work, kept) : null;
  }
  if (!j.entries.length) { drop(); return work ? say(true, work) : null; }

  const again = why => ({ ...say(false, `its staged changes could not be staged again (${why}), the next sync tries again`, kept), stop: true });
  const now = run(['ls-files', '--stage', '-z']);
  if (!now.ok) return again('the index is unreadable');
  const held = new Map();
  for (const rec of now.out.split('\0')) {
    const m = /^(\d{6}) ([0-9a-f]+) \d\t([\s\S]+)$/.exec(rec);
    if (m) held.set(m[3], `${m[1]} ${m[2]}`);
  }
  const is = e => (held.get(e.file) || ABSENT) === (e.mode === ABSENT ? ABSENT : `${e.mode} ${e.id}`);
  const write = j.entries.filter(e => e.mine && is(e.head)).map(e => e.mine);
  const lost = j.entries.filter(e => e.mine && !is(e.head) && !is(e.mine)).map(e => e.mine.file);
  // `add -N` marks: no content hangs on them.
  const intents = j.entries.filter(e => !e.mine && is(e.head)).map(e => e.head.file);
  if (write.length) {
    // Removals first: a staged `a/b` needs the entry `a` gone.
    const input = write.sort((a, b) => (b.mode === ABSENT) - (a.mode === ABSENT)).map(e => `${e.mode} ${e.id}\t${e.file}\0`).join('');
    const res = run(['update-index', '-z', '--index-info'], { input });
    if (!res.ok) return again(res.err.trim().split('\n')[0] || 'git error');
  }
  if (intents.length) run(['--literal-pathspecs', 'add', '--intent-to-add', '--force', '--ignore-errors', '--', ...intents]);
  drop();
  if (lost.length) return say(false, work, `not staged again, changed since: ${lost.join(', ')}`, kept);
  if (j.ref && j.tree) run([...ctx.noHooks, 'update-ref', '-d', j.ref, j.tree]);
  return say(true, 'staged changes are staged again', work);
}

module.exports = { recoverOldJournal, OLD_JOURNAL };
